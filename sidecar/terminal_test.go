package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/aymanbagabas/go-pty"
)

// The control and stream protocols can be tested without starting the user's login shell.
type recordingTerminal struct {
	pty.Pty
	input                 strings.Builder
	output                io.Reader
	cols, rows            int
	failResize, failWrite bool
}

func (p *recordingTerminal) Resize(cols, rows int) error {
	if p.failResize {
		return io.ErrClosedPipe
	}
	p.cols, p.rows = cols, rows
	return nil
}

func (p *recordingTerminal) Write(data []byte) (int, error) {
	if p.failWrite {
		return 0, io.ErrClosedPipe
	}
	return p.input.Write(data)
}

func (p *recordingTerminal) Read(data []byte) (int, error) {
	return p.output.Read(data)
}

func TestTerminalStartBoundsAndCapacity(t *testing.T) {
	s, mux, id := newTestAPI(t, t.TempDir())
	endpoint := "/api/projects/" + id + "/terminal"
	for _, body := range []string{`{}`, `{"cols":1,"rows":1}`, `{"cols":80,"rows":1025}`, `{"cols":80,"rows":24,"data":"unexpected"}`} {
		if rec := callAPI(s, mux, "POST", endpoint, body); rec.Code != http.StatusBadRequest {
			t.Fatalf("invalid dimensions or startup data accepted: %s, status %d", body, rec.Code)
		}
	}
	if cap(s.terminals.slots) != 32 || len(s.terminals.slots) != 0 {
		t.Fatal("invalid startup requests must not take up any of the 32 slots")
	}
	for i := 0; i < cap(s.terminals.slots); i++ {
		s.terminals.slots <- struct{}{}
	}
	if rec := callAPI(s, mux, "POST", endpoint, `{"cols":80,"rows":24}`); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("expected capacity error, got %d", rec.Code)
	}
}

func TestTerminalControlIsBoundToTheOriginProject(t *testing.T) {
	s, mux, id := newTestAPI(t, t.TempDir())
	other, err := s.registry.add(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	console := &recordingTerminal{}
	s.terminals.sessions.Store("fixture", projectTerminal{projectID: id, console: console})
	control := func(project, body string, want int) {
		t.Helper()
		rec := callAPI(s, mux, "POST", "/api/projects/"+project+"/terminal/fixture", body)
		if rec.Code != want {
			t.Fatalf("expected %d, got %d (%s)", want, rec.Code, rec.Body.String())
		}
	}
	const request = `{"cols":100,"rows":32,"data":"日志\r"}`
	control(other.ID, request, http.StatusNotFound)
	control(id, `{"cols":100,"data":"partial"}`, http.StatusBadRequest)
	console.failResize = true
	control(id, request, http.StatusConflict)
	console.failResize = false
	console.failWrite = true
	control(id, request, http.StatusConflict)
	console.failWrite = false
	if console.input.Len() != 0 {
		t.Fatal("a failed command wrote to a shell")
	}
	control(id, request, http.StatusNoContent)
	if console.cols != 100 || console.rows != 32 || console.input.String() != "日志\r" {
		t.Fatal("terminal input or dimensions changed in transit")
	}
	s.terminals.sessions.Delete("fixture")
	control(id, request, http.StatusNotFound)
}

func TestTerminalStreamDeliversFinalOutputBeforeExit(t *testing.T) {
	const text = "最后一行\r\n"
	console := &recordingTerminal{output: strings.NewReader(text)}
	rec := httptest.NewRecorder()
	exit := make(chan int, 1)
	exit <- 7
	streamTerminal(context.Background(), rec, console, "fixture", "/tmp/终端", exit)
	if !rec.Flushed || rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("terminal output must be flushed and never cached")
	}
	dec := json.NewDecoder(rec.Body)
	var ready struct{ Event, ID, Cwd string }
	var output struct {
		Event string
		Data  []byte
	}
	var done struct {
		Event    string
		ExitCode int
	}
	if err := dec.Decode(&ready); err != nil || ready.Event != "ready" || ready.ID != "fixture" || ready.Cwd != "/tmp/终端" {
		t.Fatalf("invalid terminal handshake: %+v %v", ready, err)
	}
	if err := dec.Decode(&output); err != nil || output.Event != "output" || string(output.Data) != text {
		t.Fatalf("missing last bytes before shell shutdown: %+v %v", output, err)
	}
	if err := dec.Decode(&done); err != nil || done.Event != "exit" || done.ExitCode != 7 {
		t.Fatalf("expected one exit with the original code: %+v %v", done, err)
	}
	if dec.Decode(&done) != io.EOF {
		t.Fatal("unexpected trailing event")
	}
}

type liveTerminal struct {
	server       *server
	mux          *http.ServeMux
	endpoint, id string
	body         io.ReadCloser
	events       *json.Decoder
}

func openLiveTerminal(t *testing.T) *liveTerminal {
	t.Helper()
	// Exercise the actual PTY and the HTTP lifetime with a fresh directory and no user profile.
	root := t.TempDir()
	t.Setenv("SHELL", "/bin/sh")
	t.Setenv("HOME", t.TempDir())
	t.Setenv("ENV", "")
	t.Setenv("BASH_ENV", "")
	s, mux, id := newTestAPI(t, root)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	t.Cleanup(cancel)
	endpoint := "/api/projects/" + id
	req, err := http.NewRequestWithContext(ctx, "POST", srv.URL+endpoint+"/terminal", strings.NewReader(`{"cols":80,"rows":24}`))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("X-Timber-Token", s.token)
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = resp.Body.Close() })
	if resp.StatusCode != http.StatusOK {
		detail, _ := io.ReadAll(resp.Body)
		t.Fatalf("terminal start failed: %d %s", resp.StatusCode, detail)
	}
	var ready struct{ Event, ID, Cwd string }
	events := json.NewDecoder(resp.Body)
	if err := events.Decode(&ready); err != nil || ready.Event != "ready" || ready.Cwd != root || ready.ID == "" {
		t.Fatalf("bad ready event %+v, err %v", ready, err)
	}
	if len(s.terminals.slots) != 1 {
		t.Fatal("expected a live shell")
	}
	return &liveTerminal{s, mux, endpoint, ready.ID, resp.Body, events}
}

func (live *liveTerminal) checkReleased(t *testing.T) {
	t.Helper()
	if _, ok := live.server.terminals.sessions.Load(live.id); ok || len(live.server.terminals.slots) != 0 {
		t.Fatal("the stream finished without releasing its session and capacity")
	}
}

func TestRemovingProjectReleasesLiveTerminalStream(t *testing.T) {
	live := openLiveTerminal(t)
	if removed := callAPI(live.server, live.mux, "DELETE", live.endpoint, ""); removed.Code != http.StatusOK {
		t.Fatalf("remove: %d %s", removed.Code, removed.Body)
	}
	if _, err := io.Copy(io.Discard, live.body); err != nil {
		t.Fatalf("stream did not close on removal: %v", err)
	}
	live.checkReleased(t)
}

func TestLiveTerminalShellExit(t *testing.T) {
	live := openLiveTerminal(t)
	// The marker must come from the command's output, even if the PTY echoes input.
	cmd := `{"data":"printf 'timber-%s\\n' end\rexit 7\r"}`
	if runtime.GOOS == "windows" {
		cmd = `{"data":"echo timber-^end\rexit 7\r"}`
	}
	result := callAPI(live.server, live.mux, "POST", live.endpoint+"/terminal/"+live.id, cmd)
	if result.Code != http.StatusNoContent {
		t.Fatalf("terminal input: %d %s", result.Code, result.Body)
	}
	var output strings.Builder
	for {
		var event struct {
			Event    string
			Data     []byte
			ExitCode int
		}
		if err := live.events.Decode(&event); err != nil {
			t.Fatalf("terminal ended without exit: %v (%q)", err, output.String())
		}
		if event.Event == "output" {
			output.Write(event.Data)
		}
		if event.Event == "exit" {
			if event.ExitCode != 7 || !strings.Contains(output.String(), "timber-end") {
				t.Fatalf("wrong exit or lost output: %d %q", event.ExitCode, output.String())
			}
			break
		}
	}
	if _, err := io.Copy(io.Discard, live.body); err != nil {
		t.Fatalf("stream did not close after exit: %v", err)
	}
	live.checkReleased(t)
}

func TestLiveTerminalClientDisconnect(t *testing.T) {
	live := openLiveTerminal(t)
	if err := live.body.Close(); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(10 * time.Second)
	for len(live.server.terminals.slots) > 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	live.checkReleased(t)
}
