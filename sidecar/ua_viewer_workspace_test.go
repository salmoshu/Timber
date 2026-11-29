package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestUAWorkspaceReadsUncommittedGraphAndLiveSource(t *testing.T) {
	repo := uaTestRepo(t)
	const file = "src/历元.cpp"
	knowledgeTestFile(t, repo, file, "// at the Git commit\n")
	knowledgeTestGit(t, repo, "add", "-f", ".")
	knowledgeTestGit(t, repo, "commit", "-qm", "analysis")
	analysis := knowledgeTestGit(t, repo, "rev-parse", "HEAD")

	s, mux, id := newTestAPI(t, repo)
	base := "/api/projects/" + id + "/ua/"
	graphURL := base + "workspace/graph"
	getSource := func(root string, params url.Values) uaViewerSource {
		t.Helper()
		return knowledgeTestAPI[uaViewerSource](t, s, mux, "GET", base+root+"source?"+params.Encode(), nil, 200)
	}
	missing := knowledgeTestAPI[map[string]string](t, s, mux, "GET", graphURL, nil, 404)
	if !strings.Contains(missing["error"], "没有 Understand-Anything 图谱") {
		t.Fatalf("unexpected missing graph message: %+v", missing)
	}

	// The graph has never been committed or staged. The source must come
	// from the worktree, not the staged version or the analysis commit.
	knowledgeTestFile(t, repo, ".ua/knowledge-graph.json", "\uFEFF"+uaTestGraphJSON(t, analysis))
	knowledgeTestFile(t, repo, ".ua/config.json", "\uFEFF"+`{"outputLanguage":"zh-TW"}`)
	knowledgeTestFile(t, repo, file, "// staged text\n")
	knowledgeTestGit(t, repo, "add", "--", file)
	const live = "// 工作区内容\r\nint align() { return 2; }\r\n"
	knowledgeTestFile(t, repo, file, live)

	graph := knowledgeTestAPI[uaViewerGraph](t, s, mux, "GET", graphURL, nil, 200)
	if graph.ArtifactCommit != "" || graph.AnalysisCommit != analysis || graph.GraphPath != ".ua/knowledge-graph.json" ||
		graph.Language != "zh-TW" || !graph.SourceAvailable || !strings.Contains(string(graph.Graph["tour"]), "对齐历元") {
		t.Fatalf("unexpected workspace graph: %+v", graph)
	}
	source := getSource("workspace/", url.Values{"path": {file}})
	if source.Path != file || source.Content != live || source.SizeBytes != len(live) || source.LineCount != 3 || source.Language != "cpp" {
		t.Fatalf("wrong workspace source: %+v", source)
	}
	if pinned := getSource("", url.Values{"commit": {analysis}, "path": {file}}); pinned.Content != "// at the Git commit\n" {
		t.Fatalf("pinned source changed: %+v", pinned)
	}
	knowledgeTestAPI[map[string]string](t, s, mux, "GET", base+"graph?ref=HEAD", nil, 404)
}

func TestUAWorkspaceLoadsGraphFromFolderWithoutGit(t *testing.T) {
	folder := t.TempDir()
	knowledgeTestFile(t, folder, ".understand-anything/knowledge-graph.json", uaTestGraphJSON(t, ""))
	knowledgeTestFile(t, folder, ".understand-anything/config.json", `{"outputLanguage":"en"}`)
	knowledgeTestFile(t, folder, "src/历元.cpp", "int align() { return 0; }")
	s, mux, id := newTestAPI(t, folder)
	base := "/api/projects/" + id + "/ua/workspace/"
	graph := knowledgeTestAPI[uaViewerGraph](t, s, mux, "GET", base+"graph", nil, 200)
	if graph.ArtifactCommit != "" || graph.AnalysisCommit != "" || graph.GraphPath != ".understand-anything/knowledge-graph.json" ||
		graph.Language != "en" || !graph.SourceAvailable {
		t.Fatalf("wrong metadata for no-Git legacy folder: %+v", graph)
	}
	var nodes []map[string]any
	if err := json.Unmarshal(graph.Graph["nodes"], &nodes); err != nil {
		t.Fatal(err)
	}
	if len(nodes) != 4 || nodes[0]["filePath"] != "src/历元.cpp" || nodes[1]["filePath"] != nil || nodes[2]["filePath"] != nil || nodes[3]["filePath"] != nil {
		t.Fatalf("unexpected sanitized graph paths: %+v", nodes)
	}
	knowledgeTestAPI[uaViewerSource](t, s, mux, "GET", base+"source?"+url.Values{"path": {"src/历元.cpp"}}.Encode(), nil, 200)
	for _, route := range []string{"graph", "source?path=src/anything.txt"} {
		unauthorized := httptest.NewRecorder()
		mux.ServeHTTP(unauthorized, httptest.NewRequest(http.MethodGet, base+route, nil))
		if unauthorized.Code != http.StatusUnauthorized {
			t.Fatalf("unauthenticated %s returned HTTP %d", route, unauthorized.Code)
		}
	}
	knowledgeTestFile(t, folder, ".ua/knowledge-graph.json", "{bad")
	knowledgeTestAPI[map[string]string](t, s, mux, "GET", base+"graph", nil, 422)
}

func TestUAWorkspaceRejectsUnsafeOrUnsupportedSource(t *testing.T) {
	root := t.TempDir()
	folder := filepath.Join(root, "project")
	knowledgeTestFile(t, folder, ".git/config", "repository metadata")
	knowledgeTestFile(t, folder, "nested/.gIt", "linked worktree metadata")
	knowledgeTestFile(t, folder, "src/binary.txt", "contains\x00nul")
	knowledgeTestFile(t, folder, "src/large.txt", strings.Repeat("A", uaSourceLimit+1))
	knowledgeTestFile(t, root, "external/src.txt", "outside project")

	s, mux, id := newTestAPI(t, folder)
	base := "/api/projects/" + id + "/ua/workspace/"
	check := func(t *testing.T, file string, code int) {
		t.Helper()
		knowledgeTestAPI[map[string]string](t, s, mux, "GET", base+"source?"+url.Values{"path": {file}}.Encode(), nil, code)
	}
	for _, file := range []string{"", "../external/src.txt", "/external/src.txt", "C:/other.txt", "src/../other.txt", "./other.txt",
		"src\\binary.txt", "src//binary.txt", ".git/config", "nested/.gIt", "nested/.git. ", "src/file:stream"} {
		check(t, file, 400)
	}
	if runtime.GOOS == "windows" {
		check(t, "src/.. /other.txt", 400)
		check(t, "src/NUL.txt", 400)
	}
	check(t, "src", 404)
	check(t, "src/missing.txt", 404)
	check(t, "src/binary.txt", 415)
	check(t, "src/large.txt", 413)

	t.Run("hard link", func(t *testing.T) {
		if err := os.Link(filepath.Join(root, "external", "src.txt"), filepath.Join(folder, "hardlink.txt")); err != nil {
			t.Skipf("hard links unavailable: %v", err)
		}
		check(t, "hardlink.txt", 404)
	})
	t.Run("symbolic file link", func(t *testing.T) {
		if err := os.Symlink(filepath.Join(root, "external", "src.txt"), filepath.Join(folder, "linked.txt")); err != nil {
			t.Skipf("symbolic links unavailable: %v", err)
		}
		check(t, "linked.txt", 404)
	})
	t.Run("linked directory and graph directory", func(t *testing.T) {
		knowledgeTestFile(t, root, "external/knowledge-graph.json", uaTestGraphJSON(t, ""))
		target, link := filepath.Join(root, "external"), filepath.Join(folder, ".ua")
		if err := os.Symlink(target, link); err != nil && runtime.GOOS == "windows" {
			// A directory junction doesn't require Windows symlink privilege.
			junction := exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
				`$ErrorActionPreference = 'Stop'; New-Item -ItemType Junction -Path $env:TIMBER_TEST_UA_LINK -Target $env:TIMBER_TEST_UA_TARGET | Out-Null`)
			junction.Env = append(os.Environ(), "TIMBER_TEST_UA_LINK="+link, "TIMBER_TEST_UA_TARGET="+target)
			if output, err := junction.CombinedOutput(); err != nil {
				t.Skipf("junctions unavailable: %v (%s)", err, output)
			}
		} else if err != nil {
			t.Skipf("symbolic directory links unavailable: %v", err)
		}
		check(t, ".ua/src.txt", 404)
		knowledgeTestAPI[map[string]string](t, s, mux, "GET", base+"graph", nil, 422)
	})
}
