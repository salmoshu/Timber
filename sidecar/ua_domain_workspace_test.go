package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func uaTestDomainModelJSON(name string) string {
	return fmt.Sprintf(`{"domains":[{"name":%q,"summary":"处理定位观测","flows":[{"name":"历元解算","summary":"读入并处理历元","steps":[{"name":"读取历元","summary":"读取接收机观测","source":1}]}]}]}`, name)
}

func uaTestDomainGraphHasName(t *testing.T, graph map[string]json.RawMessage, name string) bool {
	t.Helper()
	var nodes []struct {
		Name string `json:"name"`
	}
	if err := json.Unmarshal(graph["nodes"], &nodes); err != nil {
		t.Fatalf("parse domain nodes: %v", err)
	}
	for _, node := range nodes {
		if node.Name == name {
			return true
		}
	}
	return false
}

func TestUAWorkspaceGenerateDomainCachesAndSelectsSources(t *testing.T) {
	repo := uaTestRepo(t)
	sourceFile := "src/epoch.c"
	source := "int align_epoch(int rover, int base) { return rover - base; }\n"
	knowledgeTestFile(t, repo, sourceFile, source)
	knowledgeTestFile(t, repo, "README.md", "# GNSS\n\nAlign receiver and reference-station observation epochs.\n")
	knowledgeTestGit(t, repo, "add", ".")
	knowledgeTestGit(t, repo, "commit", "-qm", "source")
	analysis := knowledgeTestGit(t, repo, "rev-parse", "HEAD")
	importedDomain := uaTestDomainJSON(t, analysis, "external fixture")
	knowledgeTestFile(t, repo, ".ua/knowledge-graph.json", uaTestGraphJSON(t, analysis))
	knowledgeTestFile(t, repo, ".ua/domain-graph.json", importedDomain)
	knowledgeTestGit(t, repo, "add", "-f", ".ua")
	knowledgeTestGit(t, repo, "commit", "-qm", "external artifacts")
	artifact := knowledgeTestGit(t, repo, "rev-parse", "HEAD")
	gitState := knowledgeTestGit(t, repo, "status", "--porcelain=v1", "--untracked-files=all")

	const token = "model-fixture-not-for-error-output"
	const focus = "定位观测重点"
	var revision atomic.Int32
	fakeModel := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload struct {
			Model    string                           `json:"model"`
			Messages []struct{ Role, Content string } `json:"messages"`
		}
		if r.Method != http.MethodPost || r.URL.Path != "/chat/completions" || r.Header.Get("Authorization") != "Bearer "+token ||
			json.NewDecoder(r.Body).Decode(&payload) != nil || payload.Model != "chosen" || len(payload.Messages) != 1 ||
			payload.Messages[0].Role != "user" || !strings.Contains(payload.Messages[0].Content, focus) ||
			!strings.Contains(payload.Messages[0].Content, sourceFile) {
			t.Error("unexpected model request")
			http.Error(w, "invalid request", http.StatusBadRequest)
			return
		}
		switch revision.Add(1) {
		case 1:
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []any{map[string]any{"message": map[string]string{"content": uaTestDomainModelJSON("第一次生成")}}},
			})
		case 2:
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []any{map[string]any{"message": map[string]string{"content": uaTestDomainModelJSON("更新成功")}}},
			})
		default:
			w.WriteHeader(http.StatusBadGateway)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]string{"message": "provider rejected " + token}})
		}
	}))
	defer fakeModel.Close()

	s, mux, id := newTestAPI(t, repo)
	workspace := "/api/projects/" + id + "/ua/workspace/"
	input := uaDomainGenerateInput{
		Agent:   "api",
		AI:      aiConfig{BaseURL: fakeModel.URL, APIKey: token, Model: "default"},
		Options: aiCliOptions{Model: "chosen"},
		Focus:   focus,
	}
	external := knowledgeTestAPI[uaViewerGraph](t, s, mux, "GET", workspace+"graph?domainSource=timber", nil, 200)
	if external.DomainOrigin != uaDomainExternal || !slices.Equal(external.DomainSources, []string{uaDomainExternal}) {
		t.Fatalf("expected imported fallback before first generation: %+v", external)
	}
	first := knowledgeTestAPI[map[string]bool](t, s, mux, "POST", workspace+"domain/generate", input, 200)
	if !first["ok"] {
		t.Fatal("expected generation success")
	}
	defaultSource := knowledgeTestAPI[uaViewerGraph](t, s, mux, "GET", workspace+"graph", nil, 200)
	got := knowledgeTestAPI[uaViewerGraph](t, s, mux, "GET", workspace+"graph?domainSource=timber", nil, 200)
	if got.Origin != uaDomainExternal || got.DomainOrigin != uaDomainTimber || !slices.Equal(got.DomainSources, []string{uaDomainExternal, uaDomainTimber}) ||
		!uaTestDomainGraphHasName(t, got.DomainGraph, "第一次生成") ||
		defaultSource.DomainOrigin != uaDomainExternal || !strings.Contains(string(defaultSource.DomainGraph["project"]), "external fixture") {
		t.Fatalf("selection changed the structural or default external graph: chosen=%+v default=%+v", got, defaultSource)
	}
	_ = knowledgeTestAPI[map[string]bool](t, s, mux, "POST", workspace+"domain/generate", input, 200)
	got = knowledgeTestAPI[uaViewerGraph](t, s, mux, "GET", workspace+"graph?domainSource=timber", nil, 200)
	if !uaTestDomainGraphHasName(t, got.DomainGraph, "更新成功") {
		t.Fatal("a successful update did not replace the cached version")
	}
	failed := knowledgeTestAPI[map[string]string](t, s, mux, "POST", workspace+"domain/generate", input, http.StatusBadGateway)
	if !strings.Contains(failed["error"], "provider rejected") || strings.Contains(failed["error"], token) {
		t.Fatalf("unexpected or unredacted model error: %v", failed)
	}
	got = knowledgeTestAPI[uaViewerGraph](t, s, mux, "GET", workspace+"graph?domainSource=timber", nil, 200)
	if !uaTestDomainGraphHasName(t, got.DomainGraph, "更新成功") {
		t.Fatal("failed update replaced the last good cached version")
	}
	pinned := knowledgeTestAPI[uaViewerGraph](t, s, mux, "GET", "/api/projects/"+id+"/ua/graph?ref="+artifact, nil, 200)
	if pinned.DomainOrigin != uaDomainExternal || !slices.Equal(pinned.DomainSources, []string{uaDomainExternal}) {
		t.Fatalf("fixed versions should not load native workspace cache: %+v", pinned)
	}
	after, err := os.ReadFile(filepath.Join(repo, ".ua", "domain-graph.json"))
	if err != nil || string(after) != importedDomain || knowledgeTestGit(t, repo, "status", "--porcelain=v1", "--untracked-files=all") != gitState {
		t.Fatalf("domain generation must not alter workspace files: %v", err)
	}
	invalid := knowledgeTestAPI[map[string]string](t, s, mux, "GET", workspace+"graph?domainSource=bad", nil, http.StatusBadRequest)
	if invalid["error"] == "" {
		t.Fatal("expected bad source selection error")
	}
}

func TestUAWorkspaceDomainCacheWithoutStructuralPreview(t *testing.T) {
	project := t.TempDir()
	knowledgeTestFile(t, project, "src/epoch.c", "int align_ep(void) { return 1; }\n")
	fakeModel := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []any{map[string]any{"message": map[string]string{"content": uaTestDomainModelJSON("工作区生成")}}},
		})
	}))
	defer fakeModel.Close()
	s, mux, id := newTestAPI(t, project)
	workspace := "/api/projects/" + id + "/ua/workspace/"
	input := uaDomainGenerateInput{Agent: "api", AI: aiConfig{BaseURL: fakeModel.URL, Model: "fake", APIKey: "test"}}
	_ = knowledgeTestAPI[map[string]bool](t, s, mux, "POST", workspace+"domain/generate", input, 200)
	domainOnly := knowledgeTestAPI[uaViewerGraph](t, s, mux, "GET", workspace+"graph", nil, 200)
	if string(domainOnly.Graph["kind"]) != `"domain"` || domainOnly.DomainOrigin != uaDomainTimber || !domainOnly.SourceAvailable || domainOnly.GraphPath != uaProjectFolder+uaDomainFile {
		t.Fatalf("domain-only graph should be openable: %+v", domainOnly)
	}
	_ = knowledgeTestAPI[map[string]bool](t, s, mux, "POST", workspace+"generate", nil, 200)
	withStructure := knowledgeTestAPI[uaViewerGraph](t, s, mux, "GET", workspace+"graph", nil, 200)
	if string(withStructure.Graph["kind"]) == `"domain"` || withStructure.DomainOrigin != uaDomainTimber ||
		!uaTestDomainGraphHasName(t, withStructure.DomainGraph, "工作区生成") {
		t.Fatalf("domain should supplement the native structural graph: %+v", withStructure)
	}
	if _, err := os.Stat(filepath.Join(project, ".ua")); !os.IsNotExist(err) {
		t.Fatalf("native analysis overwrote an external UA artifact: %v", err)
	}
	if _, err := os.Stat(filepath.Join(project, filepath.FromSlash(uaProjectFolder+uaDomainFile))); err != nil {
		t.Fatalf("project business graph not saved: %v", err)
	}
}

func TestUAWorkspaceDomainCancellationStopsModelAndLeavesNoCache(t *testing.T) {
	project := t.TempDir()
	knowledgeTestFile(t, project, "src/epoch.c", "int align_ep(void) { return 1; }\n")
	started, stopped := make(chan struct{}), make(chan struct{})
	fakeModel := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Read the request so the server notices the client's canceled
		// connection rather than waiting for an unread request body.
		_, _ = io.Copy(io.Discard, r.Body)
		close(started)
		select {
		case <-r.Context().Done():
			close(stopped)
		case <-time.After(8 * time.Second):
			http.Error(w, "request did not cancel", http.StatusGatewayTimeout)
		}
	}))
	defer fakeModel.Close()
	s, mux, id := newTestAPI(t, project)
	workspace := "/api/projects/" + id + "/ua/workspace/"
	raw, err := json.Marshal(uaDomainGenerateInput{Agent: "api", AI: aiConfig{
		BaseURL: fakeModel.URL, Model: "fake", APIKey: "test",
	}})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	request := httptest.NewRequest(http.MethodPost, workspace+"domain/generate", strings.NewReader(string(raw))).WithContext(ctx)
	request.Header.Set("X-Timber-Token", s.token)
	done := make(chan struct{})
	go func() {
		defer close(done)
		mux.ServeHTTP(httptest.NewRecorder(), request)
	}()
	select {
	case <-started:
	case <-done:
		t.Fatal("generation returned before contacting the model")
	case <-time.After(5 * time.Second):
		t.Fatal("generation did not contact the model")
	}
	cancel()
	for _, signal := range []<-chan struct{}{stopped, done} {
		select {
		case <-signal:
		case <-time.After(5 * time.Second):
			t.Fatal("cancellation did not stop generation")
		}
	}
	_ = knowledgeTestAPI[map[string]string](t, s, mux, "GET", workspace+"graph", nil, http.StatusNotFound)
}
