package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func uaTestRepo(t *testing.T) string {
	t.Helper()
	repo := t.TempDir()
	if _, err := gitRun(repo, 10*time.Second, "init", "-q", "-b", "main"); err != nil {
		t.Skipf("git unavailable: %v", err)
	}
	knowledgeTestGit(t, repo, "config", "core.autocrlf", "false")
	return repo
}

func uaTestGraphJSON(t *testing.T, analysis string) string {
	t.Helper()
	data, err := json.Marshal(map[string]any{
		"version": "1.0.0",
		"project": map[string]any{"name": "GNSS", "languages": []string{"C++"}, "gitCommitHash": analysis},
		"nodes": []map[string]any{
			{"id": "align", "type": "function", "name": "align", "filePath": `./src\历元.cpp`, "lineRange": []int{1, 2}, "tags": []string{"历元"}},
			{"id": "outside", "type": "file", "name": "outside", "filePath": "../other.txt"},
			{"id": "absolute", "type": "file", "name": "absolute", "filePath": "C:/machine/secret.cpp"},
			{"id": "absoluteUnix", "type": "file", "name": "absoluteUnix", "filePath": "/machine/secret.cpp"},
		},
		"edges":  []map[string]any{{"source": "align", "target": "outside", "type": "calls"}},
		"layers": []map[string]any{{"id": "obs", "name": "观测", "nodeIds": []string{"align"}}},
		"tour":   []map[string]any{{"order": 1, "title": "对齐历元", "nodeIds": []string{"align"}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func TestUAViewerReadsCommittedGraphAndExactAnalysisSource(t *testing.T) {
	repo := uaTestRepo(t)
	scoped := filepath.Join(repo, "定位 [模块]")
	sourcePath := "src/历元.cpp"
	const original = "// 分析版本\r\nint align() { return 1; }\r\n"
	knowledgeTestFile(t, scoped, sourcePath, original)
	knowledgeTestFile(t, repo, "other.txt", "outside project\n")
	knowledgeTestGit(t, repo, "add", "-f", ".")
	knowledgeTestGit(t, repo, "commit", "-qm", "analysis")
	analysis := knowledgeTestGit(t, repo, "rev-parse", "HEAD")

	knowledgeTestFile(t, scoped, ".ua/knowledge-graph.json", uaTestGraphJSON(t, analysis))
	knowledgeTestFile(t, scoped, ".ua/config.json", `{"outputLanguage":"zh-TW"}`)
	knowledgeTestFile(t, scoped, sourcePath, "// changed since graph analysis\n")
	knowledgeTestGit(t, repo, "add", "-f", ".")
	knowledgeTestGit(t, repo, "commit", "-qm", "graph")
	artifact := knowledgeTestGit(t, repo, "rev-parse", "HEAD")
	knowledgeTestGit(t, repo, "tag", "viewer", artifact)
	knowledgeTestGit(t, repo, "replace", analysis, artifact)

	// Workspace copies and Git replacement refs can't alter the committed
	// graph or what its analysis commit ID refers to.
	knowledgeTestFile(t, scoped, ".ua/knowledge-graph.json", `{"dirty":"ignore"}`)
	knowledgeTestFile(t, scoped, ".ua/config.json", `{"outputLanguage":"dirty"}`)
	knowledgeTestFile(t, scoped, sourcePath, "dirty content")

	s, mux, id := newTestAPI(t, scoped)
	base := "/api/projects/" + id + "/ua/"
	readGraph := func(ref string) uaViewerGraph {
		t.Helper()
		return knowledgeTestAPI[uaViewerGraph](t, s, mux, "GET", base+"graph?"+url.Values{"ref": {ref}}.Encode(), nil, 200)
	}
	for _, ref := range []string{"HEAD", "main", "refs/heads/main", "viewer", artifact} {
		item := readGraph(ref)
		if item.ArtifactCommit != artifact || item.AnalysisCommit != analysis || !item.SourceAvailable ||
			item.Language != "zh-TW" || item.GraphPath != ".ua/knowledge-graph.json" {
			t.Fatalf("incorrect metadata for %s: %+v", ref, item)
		}
		var nodes []map[string]any
		if err := json.Unmarshal(item.Graph["nodes"], &nodes); err != nil {
			t.Fatal(err)
		}
		if len(nodes) != 4 || nodes[0]["filePath"] != sourcePath || nodes[0]["name"] != "align" ||
			nodes[1]["filePath"] != nil || nodes[2]["filePath"] != nil || nodes[3]["filePath"] != nil {
			t.Fatalf("unsafe or incorrect node paths: %+v", nodes)
		}
		if !strings.Contains(string(item.Graph["layers"]), "观测") || !strings.Contains(string(item.Graph["tour"]), "对齐历元") ||
			!strings.Contains(string(item.Graph["edges"]), "calls") {
			t.Fatalf("graph interaction data was lost: %+v", item.Graph)
		}
	}
	read := func(commit, path string, status int) uaViewerSource {
		t.Helper()
		return knowledgeTestAPI[uaViewerSource](t, s, mux, "GET", base+"source?"+url.Values{"commit": {commit}, "path": {path}}.Encode(), nil, status)
	}
	src := read(analysis, sourcePath, 200)
	if src.Path != sourcePath || src.Content != original || src.SizeBytes != len(original) || src.LineCount != 3 || src.Language != "cpp" {
		t.Fatalf("wrong analysis source: %+v", src)
	}
	for _, path := range []string{"../other.txt", "/other.txt", "C:/other.txt", "src/../other.txt", "./other.txt", "src\\历元.cpp", "src//历元.cpp"} {
		read(analysis, path, 400)
	}
	read(analysis, "other.txt", 404)
	read("HEAD", sourcePath, 400)
	knowledgeTestAPI[map[string]string](t, s, mux, "GET", base+"graph?ref="+url.QueryEscape("HEAD~1"), nil, 400)
	knowledgeTestAPI[map[string]string](t, s, mux, "GET", base+"graph?ref="+analysis, nil, 404)

	unauthorized := httptest.NewRecorder()
	mux.ServeHTTP(unauthorized, httptest.NewRequest(http.MethodGet, base+"graph", nil))
	if unauthorized.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated graph request returned HTTP %d", unauthorized.Code)
	}
}

func TestUAViewerLegacyGraphAndUnavailableAnalysis(t *testing.T) {
	repo := uaTestRepo(t)
	scoped := filepath.Join(repo, "sub")
	knowledgeTestFile(t, scoped, "src.c", "int main() {}\n")
	knowledgeTestFile(t, repo, ".ua/knowledge-graph.json", uaTestGraphJSON(t, "HEAD"))
	knowledgeTestGit(t, repo, "add", "-f", ".")
	knowledgeTestGit(t, repo, "commit", "-qm", "root graph only")

	s, mux, id := newTestAPI(t, scoped)
	endpoint := "/api/projects/" + id + "/ua/graph"
	knowledgeTestAPI[map[string]string](t, s, mux, "GET", endpoint, nil, 404)

	fakeSHA := strings.Repeat("1", 40)
	knowledgeTestFile(t, scoped, ".understand-anything/knowledge-graph.json", uaTestGraphJSON(t, fakeSHA))
	knowledgeTestGit(t, repo, "add", "-f", ".")
	knowledgeTestGit(t, repo, "commit", "-qm", "legacy graph")
	item := knowledgeTestAPI[uaViewerGraph](t, s, mux, "GET", endpoint, nil, 200)
	if item.GraphPath != ".understand-anything/knowledge-graph.json" || item.AnalysisCommit != fakeSHA ||
		item.SourceAvailable || item.Language != "zh" {
		t.Fatalf("incorrect legacy graph with missing analysis commit: %+v", item)
	}

	knowledgeTestFile(t, scoped, ".ua/knowledge-graph.json", uaTestGraphJSON(t, "HEAD"))
	knowledgeTestGit(t, repo, "add", "-f", ".")
	knowledgeTestGit(t, repo, "commit", "-qm", "current graph")
	item = knowledgeTestAPI[uaViewerGraph](t, s, mux, "GET", endpoint, nil, 200)
	if item.GraphPath != ".ua/knowledge-graph.json" || item.AnalysisCommit != "" || item.SourceAvailable {
		t.Fatalf("mutable provenance was accepted: %+v", item)
	}
	knowledgeTestFile(t, scoped, ".ua/knowledge-graph.json", "{invalid")
	knowledgeTestGit(t, repo, "add", "-f", ".")
	knowledgeTestGit(t, repo, "commit", "-qm", "broken graph")
	knowledgeTestAPI[map[string]string](t, s, mux, "GET", endpoint, nil, 422)
}

func TestUAViewerRejectsUnsupportedGitSource(t *testing.T) {
	repo := uaTestRepo(t)
	knowledgeTestFile(t, repo, "binary.txt", "with\x00null")
	knowledgeTestFile(t, repo, "large.txt", strings.Repeat("A", uaSourceLimit+1))
	knowledgeTestFile(t, repo, "link-target.txt", "target")
	knowledgeTestGit(t, repo, "add", "-f", ".")
	link := knowledgeTestGit(t, repo, "hash-object", "link-target.txt")
	knowledgeTestGit(t, repo, "update-index", "--add", "--cacheinfo", "120000,"+link+",link.txt")
	knowledgeTestGit(t, repo, "commit", "-qm", "source inputs")
	commit := knowledgeTestGit(t, repo, "rev-parse", "HEAD")

	s, mux, id := newTestAPI(t, repo)
	base := "/api/projects/" + id + "/ua/source?"
	test := func(commit, file string, status int) {
		t.Helper()
		knowledgeTestAPI[map[string]string](t, s, mux, "GET", base+url.Values{"commit": {commit}, "path": {file}}.Encode(), nil, status)
	}
	test(commit, "binary.txt", 415)
	test(commit, "large.txt", 413)
	test(commit, "link.txt", 404)
	test(link, "link-target.txt", 404) // A well-formed SHA is not necessarily a commit.
}
