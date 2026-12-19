package main

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sync"
	"time"

	"github.com/aymanbagabas/go-pty"
)

type projectTerminal struct {
	projectID string
	console   pty.Pty
	cancel    context.CancelFunc
}

type projectTerminals struct {
	sessions sync.Map
	slots    chan struct{}
}

type terminalControl struct {
	Cols int    `json:"cols"`
	Rows int    `json:"rows"`
	Data string `json:"data"`
}

func (c terminalControl) validSize() bool {
	return c.Cols >= 2 && c.Cols <= 1024 && c.Rows >= 1 && c.Rows <= 1024
}

func (s *server) registerProjectTerminals(mux *http.ServeMux) {
	s.terminals.slots = make(chan struct{}, 32)
	mux.HandleFunc("POST /api/projects/{id}/terminal", s.auth(s.handleStartTerminal))
	mux.HandleFunc("POST /api/projects/{id}/terminal/{session}", s.auth(s.handleTerminalControl))
}

func projectTerminalShell() (string, []string) {
	if runtime.GOOS == "windows" {
		return "cmd.exe", []string{"/D", "/K", "chcp 65001>nul"}
	}
	shell := os.Getenv("SHELL")
	if shell == "" {
		shell = "/bin/sh"
	}
	return shell, []string{"-i"}
}

func (s *server) handleStartTerminal(w http.ResponseWriter, r *http.Request) {
	project := s.project(w, r)
	if project == nil {
		return
	}
	if s.token == "" || project.Kind == "file" || !filepath.IsAbs(project.Path) {
		writeError(w, 400, "当前项目无法启动终端")
		return
	}
	var size terminalControl
	if err := readJSON(r, &size); err != nil || !size.validSize() || size.Data != "" {
		writeError(w, 400, "终端尺寸无效")
		return
	}
	select {
	case s.terminals.slots <- struct{}{}:
		defer func() { <-s.terminals.slots }()
	default:
		writeError(w, 429, "终端会话过多，请先关闭不再使用的会话")
		return
	}

	shell, args := projectTerminalShell()
	executable, err := exec.LookPath(shell)
	if err != nil {
		writeError(w, 500, "找不到项目环境的 Shell")
		return
	}
	console, err := pty.New()
	if err != nil {
		writeError(w, 500, "无法创建项目终端："+err.Error())
		return
	}
	ctx, cancel := context.WithCancel(r.Context())
	var closeOnce sync.Once
	var waited chan struct{}
	closeConsole := func() { closeOnce.Do(func() { _ = console.Close() }) }
	defer func() {
		cancel()
		if windowsConsole, ok := console.(pty.ConPty); ok {
			// Closing a ConPTY can wait for its reader to drain the output pipe.
			_ = windowsConsole.OutputPipe().Close()
		}
		closeConsole()
		if waited != nil {
			<-waited
		}
	}()
	if err := console.Resize(size.Cols, size.Rows); err != nil {
		writeError(w, 500, "无法设置项目终端尺寸："+err.Error())
		return
	}

	// go-pty's Windows CommandContext races its cancellation callback against
	// Wait. Keep all exit-state reads in one goroutine and cancel the OS process.
	if ctx.Err() != nil {
		return
	}
	cmd := console.Command(executable, args...)
	cmd.Dir = project.Path
	cmd.Env = append(os.Environ(), "TERM=xterm-256color", "COLORTERM=truecolor")
	if filepath.Base(executable) == "bash" {
		cmd.Env = append(cmd.Env, `PROMPT_COMMAND=printf '\033]7;file://%s%s\033\\' "$HOSTNAME" "$PWD"`)
	}
	process, wait, err := startTerminalShell(console, cmd)
	if err != nil {
		writeError(w, 500, "无法在项目根目录启动终端："+err.Error())
		return
	}
	stopKill := context.AfterFunc(ctx, func() { _ = process.Kill() })
	waited = make(chan struct{})
	exited := make(chan int, 1)
	go func() {
		defer close(waited)
		state, _ := wait()
		stopKill()
		code := -1
		if state != nil {
			code = state.ExitCode()
		}
		exited <- code
		if _, ok := console.(pty.ConPty); ok {
			closeConsole()
		}
	}()

	id := randHex(16)
	s.terminals.sessions.Store(id, projectTerminal{projectID: project.ID, console: console, cancel: cancel})
	defer s.terminals.sessions.Delete(id)
	if current := s.registry.get(project.ID); current == nil || !current.AddedAt.Equal(project.AddedAt) {
		writeError(w, http.StatusNotFound, "项目已移除")
		return
	}
	streamTerminal(ctx, w, console, id, project.Path, exited)
}

func (t *projectTerminals) closeProject(projectID string) {
	t.sessions.Range(func(_, value any) bool {
		session := value.(projectTerminal)
		if session.projectID == projectID {
			session.cancel()
		}
		return true
	})
}

func (s *server) handleTerminalControl(w http.ResponseWriter, r *http.Request) {
	value, ok := s.terminals.sessions.Load(r.PathValue("session"))
	if !ok || value.(projectTerminal).projectID != r.PathValue("id") {
		writeError(w, 404, "终端会话已关闭")
		return
	}
	console := value.(projectTerminal).console
	var control terminalControl
	if err := readJSON(r, &control); err != nil || len(control.Data) > 4<<20 ||
		((control.Cols != 0 || control.Rows != 0) && !control.validSize()) {
		writeError(w, 400, "终端控制参数无效")
		return
	}
	if control.Cols != 0 {
		if err := console.Resize(control.Cols, control.Rows); err != nil {
			writeError(w, 409, "无法调整终端尺寸")
			return
		}
	}
	if control.Data != "" {
		if _, err := console.Write([]byte(control.Data)); err != nil {
			writeError(w, 409, "无法写入终端")
			return
		}
	}
	w.WriteHeader(http.StatusNoContent)
}

func streamTerminal(ctx context.Context, w http.ResponseWriter, console pty.Pty, id, cwd string, exited <-chan int) {
	w.Header().Set("Content-Type", "application/x-ndjson")
	w.Header().Set("Cache-Control", "no-store")
	response := http.NewResponseController(w)
	encoder := json.NewEncoder(w)
	send := func(event map[string]any) bool {
		_ = response.SetWriteDeadline(time.Now().Add(10 * time.Second))
		return encoder.Encode(event) == nil && response.Flush() == nil
	}
	if !send(map[string]any{"event": "ready", "id": id, "cwd": cwd}) {
		return
	}
	output := make(chan []byte, 8)
	go func() {
		defer close(output)
		buffer := make([]byte, 8192)
		for {
			n, err := console.Read(buffer)
			if n > 0 {
				select {
				case output <- append([]byte(nil), buffer[:n]...):
				case <-ctx.Done():
					return
				}
			}
			if err != nil {
				return
			}
		}
	}()
	ping := time.NewTicker(5 * time.Second)
	defer ping.Stop()
	var drain *time.Timer
	var drained <-chan time.Time
	var exitCode int
	defer func() {
		if drain != nil {
			drain.Stop()
		}
	}()
	for {
		select {
		case <-ctx.Done():
			return
		case code := <-exited:
			exitCode, exited = code, nil
			// A background process can keep the PTY open after the shell exits.
			drain = time.NewTimer(300 * time.Millisecond)
			drained = drain.C
		case data, ok := <-output:
			if !ok {
				if exited != nil {
					select {
					case exitCode = <-exited:
					case <-ctx.Done():
						return
					}
				}
				send(map[string]any{"event": "exit", "exitCode": exitCode})
				return
			}
			if !send(map[string]any{"event": "output", "data": data}) {
				return
			}
		case <-drained:
			send(map[string]any{"event": "exit", "exitCode": exitCode})
			return
		case <-ping.C:
			if !send(map[string]any{"event": "ping"}) {
				return
			}
		}
	}
}
