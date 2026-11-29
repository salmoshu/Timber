package main

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
)

func uaTestDomainJSON(t *testing.T, analysis, name string) string {
	t.Helper()
	raw, err := json.Marshal(map[string]any{
		"version": "1.0.0",
		"project": map[string]any{
			"name": name, "gitCommitHash": analysis, "languages": []string{"cpp"},
			"frameworks": []string{}, "description": "业务流程", "analyzedAt": "2026-01-01T00:00:00Z",
		},
		"nodes": []map[string]any{
			{"id": "domain:fix", "type": "domain", "name": "坐标解算", "summary": "定位业务", "tags": []string{}, "complexity": "simple",
				"domainMeta": map[string]any{"entities": []string{"历元"}}},
			{"id": "step:align", "type": "step", "name": "对齐", "summary": "对齐观测历元", "tags": []string{}, "complexity": "simple",
				"filePath": `./src\历元.cpp`, "lineRange": []int{1, 2}},
			{"id": "step:outside", "type": "step", "name": "不安全的路径", "summary": "", "tags": []string{}, "complexity": "simple",
				"filePath": "../other.txt", "lineRange": []int{1, 1}},
			{"id": "step:missing", "type": "step", "name": "找不到文件", "summary": "", "tags": []string{}, "complexity": "simple",
				"filePath": "missing.cpp", "lineRange": []int{1, 1}},
		},
		"edges": []map[string]any{}, "layers": []map[string]any{}, "tour": []map[string]any{},
	})
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func uaTestDomainNodes(t *testing.T, graph map[string]json.RawMessage) []map[string]any {
	t.Helper()
	var nodes []map[string]any
	if err := json.Unmarshal(graph["nodes"], &nodes); err != nil {
		t.Fatalf("expected domain nodes: %v", err)
	}
	if len(nodes) != 4 {
		t.Fatalf("expected all domain nodes: %+v", nodes)
	}
	return nodes
}

func uaTestLessonsJSON(t *testing.T, digest string) string {
	t.Helper()
	raw, err := json.Marshal(map[string]any{
		"version": 1, "generatedAt": "2026-01-01T00:00:00Z",
		"files": map[string]any{
			`./src\历元.cpp`: map[string]any{
				"overview": "计算说明", "sourceSha256": digest,
				"sections": []map[string]any{
					{"title": "对齐", "explanation": "对齐时间戳。", "lineRange": []int{1, 2}, "tourOrder": 1},
					{"title": "旧范围", "explanation": "旧范围的文本仍可阅读。", "lineRange": []int{1, 500}},
					{"title": "错误范围", "explanation": "错误范围的文本仍可阅读。", "lineRange": "1-2"},
				},
			},
			"../other.txt":  map[string]any{"overview": "绝不应展示"},
			"unindexed.txt": map[string]any{"overview": "不属于此图谱"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func TestUAViewerExtrasRespectGitScopeAndAnalysisVersion(t *testing.T) {
	repo := uaTestRepo(t)
	project := filepath.Join(repo, "sub [GNSS]")
	const sourceName = "src/历元.cpp"
	const sourceText = "// 首行\r\nint align() { return 1; }"
	knowledgeTestFile(t, project, sourceName, sourceText)
	knowledgeTestFile(t, repo, "other.txt", "outside")
	knowledgeTestFile(t, project, "unindexed.txt", "not represented by the graph")
	knowledgeTestGit(t, repo, "add", "-f", ".")
	knowledgeTestGit(t, repo, "commit", "-qm", "analysis")
	analysis := knowledgeTestGit(t, repo, "rev-parse", "HEAD")
	digest := fmt.Sprintf("%x", sha256.Sum256([]byte(sourceText)))
	knowledgeTestFile(t, project, ".ua/knowledge-graph.json", uaTestGraphJSON(t, analysis))
	knowledgeTestFile(t, project, ".ua/domain-graph.json", uaTestDomainJSON(t, analysis, "pinned"))
	knowledgeTestFile(t, project, ".ua/code-lessons.json", uaTestLessonsJSON(t, digest))
	knowledgeTestFile(t, project, ".understand-anything/domain-graph.json", uaTestDomainJSON(t, analysis, "legacy"))
	knowledgeTestGit(t, repo, "add", "-f", ".")
	knowledgeTestGit(t, repo, "commit", "-qm", "artifacts")
	artifact := knowledgeTestGit(t, repo, "rev-parse", "HEAD")
	knowledgeTestFile(t, project, sourceName, "// changed working file")
	knowledgeTestFile(t, project, ".ua/domain-graph.json", uaTestDomainJSON(t, analysis, "dirty"))
	knowledgeTestFile(t, project, ".ua/code-lessons.json", "{bad")

	s, mux, id := newTestAPI(t, project)
	endpoint := "/api/projects/" + id + "/ua/graph"
	got := knowledgeTestAPI[uaViewerGraph](t, s, mux, "GET", endpoint+"?ref="+artifact, nil, 200)
	nodes := uaTestDomainNodes(t, got.DomainGraph)
	if !strings.Contains(string(got.DomainGraph["project"]), "pinned") || nodes[0]["domainMeta"] == nil ||
		nodes[1]["filePath"] != sourceName || nodes[1]["lineRange"] == nil ||
		nodes[2]["filePath"] != nil || nodes[2]["lineRange"] != nil ||
		nodes[3]["filePath"] != nil || nodes[3]["lineRange"] != nil {
		t.Fatalf("unexpected pinned domain content: project=%s nodes=%+v", got.DomainGraph["project"], nodes)
	}
	if got.CodeLessons == nil || len(got.CodeLessons.Files) != 1 {
		t.Fatalf("only represented source paths should have lessons: %+v", got.CodeLessons)
	}
	lesson := got.CodeLessons.Files[sourceName]
	if len(lesson.Sections) != 1 || lesson.Sections[0].Title != "对齐" || lesson.Sections[0].LineRange[1] != 2 ||
		!strings.Contains(lesson.Overview, "旧范围的文本仍可阅读。") || !strings.Contains(lesson.Overview, "错误范围的文本仍可阅读。") {
		t.Fatalf("expected one exact range and the remaining lesson prose: %+v", lesson)
	}

	knowledgeTestFile(t, project, ".ua/domain-graph.json", uaTestDomainJSON(t, artifact, "newer separate domain"))
	knowledgeTestFile(t, project, ".ua/code-lessons.json", uaTestLessonsJSON(t, strings.Repeat("0", 64)))
	knowledgeTestGit(t, repo, "add", "-f", "--", "sub [GNSS]/.ua")
	knowledgeTestGit(t, repo, "commit", "-qm", "independently regenerated domain")
	got = knowledgeTestAPI[uaViewerGraph](t, s, mux, "GET", endpoint, nil, 200)
	nodes = uaTestDomainNodes(t, got.DomainGraph)
	lesson = got.CodeLessons.Files[sourceName]
	if nodes[1]["filePath"] != nil || nodes[1]["lineRange"] != nil ||
		len(lesson.Sections) != 0 || !strings.Contains(lesson.Overview, "对齐时间戳。") {
		t.Fatalf("mismatched artifact versions must not expose stale highlights: %+v %+v", nodes, lesson)
	}

	knowledgeTestFile(t, project, ".ua/domain-graph.json", "{bad")
	knowledgeTestFile(t, project, ".ua/code-lessons.json", "{bad")
	knowledgeTestGit(t, repo, "add", "-f", "--", "sub [GNSS]/.ua")
	knowledgeTestGit(t, repo, "commit", "-qm", "corrupt optional artifacts")
	got = knowledgeTestAPI[uaViewerGraph](t, s, mux, "GET", endpoint, nil, 200)
	if got.Graph == nil || got.DomainGraph != nil || got.CodeLessons != nil {
		t.Fatalf("bad optional data should not mix folders or block the main graph: %+v", got)
	}
}

func TestUAViewerDomainOnlyAndWorkspaceLessons(t *testing.T) {
	repo := uaTestRepo(t)
	const sourceName = "src/历元.cpp"
	const sourceText = "// live\nint align() { return 1; }"
	knowledgeTestFile(t, repo, sourceName, sourceText)
	knowledgeTestGit(t, repo, "add", "-f", ".")
	knowledgeTestGit(t, repo, "commit", "-qm", "analysis")
	analysis := knowledgeTestGit(t, repo, "rev-parse", "HEAD")
	knowledgeTestFile(t, repo, ".understand-anything/domain-graph.json", uaTestDomainJSON(t, analysis, "domain only"))
	knowledgeTestGit(t, repo, "add", "-f", ".")
	knowledgeTestGit(t, repo, "commit", "-qm", "business domain only")
	knowledgeTestFile(t, repo, ".ua/code-lessons.json", uaTestLessonsJSON(t, ""))
	s, mux, id := newTestAPI(t, repo)
	endpoint := "/api/projects/" + id + "/ua/"

	gitGraph := knowledgeTestAPI[uaViewerGraph](t, s, mux, "GET", endpoint+"graph", nil, 200)
	nodes := uaTestDomainNodes(t, gitGraph.Graph)
	if gitGraph.DomainGraph == nil || gitGraph.GraphPath != ".understand-anything/domain-graph.json" ||
		!gitGraph.SourceAvailable || nodes[1]["filePath"] != sourceName || nodes[1]["lineRange"] == nil || gitGraph.CodeLessons != nil {
		t.Fatalf("unexpected Git domain-only graph: %+v", gitGraph)
	}

	workspace := knowledgeTestAPI[uaViewerGraph](t, s, mux, "GET", endpoint+"workspace/graph", nil, 200)
	nodes = uaTestDomainNodes(t, workspace.Graph)
	if workspace.DomainGraph == nil || workspace.CodeLessons != nil || workspace.GraphPath != gitGraph.GraphPath ||
		nodes[1]["filePath"] != sourceName || nodes[1]["lineRange"] != nil {
		t.Fatalf("unexpected domain-only workspace graph: %+v", workspace)
	}
	digest := fmt.Sprintf("%x", sha256.Sum256([]byte(sourceText)))
	knowledgeTestFile(t, repo, ".understand-anything/code-lessons.json", uaTestLessonsJSON(t, digest))
	workspace = knowledgeTestAPI[uaViewerGraph](t, s, mux, "GET", endpoint+"workspace/graph", nil, 200)
	if workspace.CodeLessons == nil {
		t.Fatal("expected local lessons from the selected graph folder")
	}
	lesson := workspace.CodeLessons.Files[sourceName]
	if len(lesson.Sections) != 0 || !strings.Contains(lesson.Overview, "对齐时间戳。") {
		t.Fatalf("lessons against the mutable worktree must be narrative-only even with a matching digest: %+v", lesson)
	}
}

func TestUAViewerNativePreviewCanShowUncommittedLessons(t *testing.T) {
	project := t.TempDir()
	const sourceName = "src/历元.cpp"
	knowledgeTestFile(t, project, sourceName, "int align() { return 0; }")
	knowledgeTestFile(t, project, "local.go", "package local")
	knowledgeTestFile(t, project, ".ua/code-lessons.json", uaTestLessonsJSON(t, ""))
	knowledgeTestFile(t, project, ".understand-anything/code-lessons.json",
		`{"version":1,"files":{"local.go":{"overview":"not from the chosen artifacts"}}}`)
	s, mux, id := newTestAPI(t, project)
	endpoint := "/api/projects/" + id + "/ua/workspace/"
	knowledgeTestAPI[map[string]bool](t, s, mux, "POST", endpoint+"generate", nil, 200)
	workspace := knowledgeTestAPI[uaViewerGraph](t, s, mux, "GET", endpoint+"graph", nil, 200)
	if workspace.Origin != "timber" || workspace.CodeLessons == nil || len(workspace.CodeLessons.Files) != 1 {
		t.Fatalf("the cached graph should carry only one set of matching local lessons: %+v", workspace)
	}
	lesson := workspace.CodeLessons.Files[sourceName]
	if len(lesson.Sections) != 0 || !strings.Contains(lesson.Overview, "对齐时间戳。") {
		t.Fatalf("expected local overview-only lesson for the native preview: %+v", lesson)
	}
}
