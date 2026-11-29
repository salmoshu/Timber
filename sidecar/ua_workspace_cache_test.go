package main

import (
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestUAAutoPreviewUsesProjectCacheAndKeepsExternalGraph(t *testing.T) {
	repo := uaTestRepo(t)
	knowledgeTestFile(t, repo, "src/epoch.c", "int align_epoch(void) { return 0; }\n")
	knowledgeTestGit(t, repo, "add", ".")
	knowledgeTestGit(t, repo, "commit", "-qm", "analysis input")
	head := knowledgeTestGit(t, repo, "rev-parse", "HEAD")
	s, mux, id := newTestAPI(t, repo)
	base := "/api/projects/" + id + "/ua/"
	workspace := base + "workspace/"

	before := knowledgeTestGit(t, repo, "status", "--porcelain")
	knowledgeTestAPI[map[string]string](t, s, mux, "GET", workspace+"graph", nil, 404)
	unauthorized := httptest.NewRecorder()
	mux.ServeHTTP(unauthorized, httptest.NewRequest(http.MethodPost, workspace+"generate", nil))
	if unauthorized.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated generation returned HTTP %d", unauthorized.Code)
	}
	knowledgeTestAPI[map[string]bool](t, s, mux, "POST", workspace+"generate", nil, 200)
	preview := knowledgeTestAPI[uaViewerGraph](t, s, mux, "GET", workspace+"graph", nil, 200)
	if preview.Origin != "timber" || preview.GraphPath != uaProjectFolder+uaGraphFile || preview.AnalysisCommit != "" ||
		!preview.SourceAvailable || !strings.Contains(string(preview.Graph["nodes"]), "src/epoch.c") {
		t.Fatalf("wrong generated preview: %+v", preview)
	}
	if after := knowledgeTestGit(t, repo, "status", "--porcelain"); after != before {
		t.Fatalf("local generation changed the project: %s", after)
	}
	if _, err := os.Stat(filepath.Join(repo, ".ua")); !os.IsNotExist(err) {
		t.Fatalf("local generation should not create an external UA artifact: %v", err)
	}
	cache := filepath.Join(repo, ".timber", "ua", uaGraphFile)
	if _, err := os.Stat(cache); err != nil {
		t.Fatalf("expected a persisted project preview: %v", err)
	}
	knowledgeTestAPI[map[string]string](t, s, mux, "GET", base+"graph?ref=HEAD", nil, 404)

	knowledgeTestFile(t, repo, "src/new.c", "int new_epoch(void) { return 1; }\n")
	knowledgeTestAPI[map[string]bool](t, s, mux, "POST", workspace+"generate?refresh=1", nil, 200)
	preview = knowledgeTestAPI[uaViewerGraph](t, s, mux, "GET", workspace+"graph", nil, 200)
	if !strings.Contains(string(preview.Graph["nodes"]), "src/new.c") {
		t.Fatalf("refresh missed a new worktree file: %+v", preview)
	}
	knowledgeTestFile(t, repo, ".ua/knowledge-graph.json", uaTestGraphJSON(t, head))
	knowledgeTestFile(t, repo, "src/refreshed.c", "int refreshed(void) { return 2; }\n")
	knowledgeTestAPI[map[string]bool](t, s, mux, "POST", workspace+"generate?refresh=1", nil, 200)
	external := knowledgeTestAPI[uaViewerGraph](t, s, mux, "GET", workspace+"graph", nil, 200)
	if external.Origin != "understand-anything" || external.GraphPath != ".ua/knowledge-graph.json" || external.AnalysisCommit != head {
		t.Fatalf("cached preview masked the external graph: %+v", external)
	}
	refreshed := knowledgeTestAPI[uaViewerGraph](t, s, mux, "GET", workspace+"graph?structureSource=timber", nil, 200)
	if refreshed.Origin != "timber" || !strings.Contains(string(refreshed.Graph["nodes"]), "src/refreshed.c") {
		t.Fatalf("explicit reanalysis did not provide the new local preview")
	}
}

func TestUAProjectCacheMigratesOldPreview(t *testing.T) {
	repo := uaTestRepo(t)
	s, mux, id := newTestAPI(t, repo)
	p := s.registry.get(id)
	key := sha256.Sum256([]byte(id + "\x00" + p.Path))
	legacy := "ua-previews/" + hex.EncodeToString(key[:]) + ".json"
	raw := uaTestGraphJSON(t, "")
	root := filepath.Dir(s.registry.file)
	knowledgeTestFile(t, root, legacy, raw)
	graph := knowledgeTestAPI[uaViewerGraph](t, s, mux, "GET", "/api/projects/"+id+"/ua/workspace/graph", nil, 200)
	saved, err := os.ReadFile(filepath.Join(p.Path, ".timber", "ua", uaGraphFile))
	if graph.Origin != "timber" || err != nil || string(saved) != raw {
		t.Fatalf("legacy preview was not migrated: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(legacy))); !os.IsNotExist(err) {
		t.Fatalf("migrated preview remains in the profile: %v", err)
	}
}
