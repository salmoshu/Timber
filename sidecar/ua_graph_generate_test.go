package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestUAWorkspaceGraphBuildUsesRealSourceLinks(t *testing.T) {
	folder := t.TempDir()
	sources := map[string]string{
		"app/main.cpp": "// #include \"comment-only.h\"\n#include \"rtklib.h\"\n#include \"rtklib.h\"\n" +
			"static int alignEpoch(\n    int n)\n{\n    return n;\n}\n",
		"include/rtklib.h":       "int alignEpoch(int n);\n",
		"include/comment-only.h": "int unrelated();\n",
		"frontend/main.ts":       "// import './ghost.js';\nimport {format} from './format.js';\nexport function Main() { return format(2); }\n",
		"frontend/format.ts":     "export function format(n: number) { return String(n); }\n",
		"frontend/ghost.ts":      "export const ghost = 1;\n",
		"go.mod":                 "module example.org/gnss\n",
		"cmd/main.go":            "package main\nimport \"example.org/gnss/engine\"\nfunc main() {\n  engine.Run()\n}\n",
		"engine/engine.go":       "package engine\nfunc Run() {}\n",
		"vendor/lib/ignored.go":  "package lib\n",
		"build/tmp/ignored.c":    "int ignored(){}\n",
		".git/status.c":          "int ignored(){}\n",
		".ua/config.c":           "int ignored(){}\n",
		".env.ts":                "export const rawSecret = 'secret';\n",
	}
	for file, text := range sources {
		knowledgeTestFile(t, folder, file, text)
	}
	p := &Project{Name: "Open-GNSS", Path: folder}
	build := func() uaQuickGraph {
		t.Helper()
		raw, err := uaBuildWorkspaceGraph(context.Background(), p)
		if err != nil {
			t.Fatalf("build workspace graph: %v", err)
		}
		var g uaQuickGraph
		if err := json.Unmarshal(raw, &g); err != nil {
			t.Fatalf("decode workspace graph: %v", err)
		}
		sanitized, analysis, err := uaSanitizeGraphPaths(string(raw), uaWorkspacePath)
		if err != nil || len(sanitized["nodes"]) == 0 || analysis != "" {
			t.Fatalf("graph rejected by current viewer: graph=%v, analysis=%q, err=%v", sanitized, analysis, err)
		}
		return g
	}
	g := build()
	if g.Version != "1.0.0" || g.Kind != "codebase" || g.Project.Name != p.Name || g.Project.GitCommitHash != "" ||
		g.Project.AnalyzedAt == "" || len(g.Project.Languages) != 4 || g.Project.Frameworks == nil || !strings.Contains(g.Project.Description, "本地静态分析") {
		t.Fatalf("unexpected project metadata: %+v", g.Project)
	}
	nodes := make(map[string]uaQuickNode, len(g.Nodes))
	for _, node := range g.Nodes {
		if _, exists := nodes[node.ID]; exists || node.Summary == "" || len(node.Tags) == 0 {
			t.Fatalf("duplicate or incomplete graph node: %+v", node)
		}
		if node.FilePath != "" && (uaWorkspacePath(node.FilePath) != node.FilePath || !uaQuickSourceExt(filepath.Ext(node.FilePath))) {
			t.Fatalf("invalid graph source path: %+v", node)
		}
		nodes[node.ID] = node
	}
	for _, excluded := range []string{"vendor/lib/ignored.go", "build/tmp/ignored.c", ".git/status.c", ".ua/config.c", ".env.ts"} {
		if _, exists := nodes["file:"+excluded]; exists {
			t.Fatalf("ignored file appeared in graph: %s", excluded)
		}
	}
	cFunc := nodes["function:app/main.cpp:4:alignEpoch"]
	goFunc := nodes["function:cmd/main.go:3:main"]
	if !reflect.DeepEqual(cFunc.LineRange, []int{4, 4}) || !reflect.DeepEqual(goFunc.LineRange, []int{3, 5}) {
		t.Fatalf("incorrect function source anchors: c=%+v, go=%+v", cFunc, goFunc)
	}
	type edgeID struct{ source, target, kind string }
	edges := map[edgeID]bool{}
	for _, edge := range g.Edges {
		id := edgeID{edge.Source, edge.Target, edge.Type}
		if edges[id] || nodes[edge.Source].ID == "" || nodes[edge.Target].ID == "" || edge.Direction != "forward" {
			t.Fatalf("duplicate or dangling graph edge: %+v", edge)
		}
		edges[id] = true
	}
	for _, edge := range []edgeID{
		{"file:app/main.cpp", "file:include/rtklib.h", "imports"},
		{"file:frontend/main.ts", "file:frontend/format.ts", "imports"},
		{"file:cmd/main.go", "module:engine", "imports"},
		{"file:app/main.cpp", cFunc.ID, "contains"},
		{"module:cmd", "file:cmd/main.go", "contains"},
	} {
		if !edges[edge] {
			t.Errorf("missing expected edge: %+v", edge)
		}
	}
	if edges[edgeID{"file:app/main.cpp", "file:include/comment-only.h", "imports"}] ||
		edges[edgeID{"file:frontend/main.ts", "file:frontend/ghost.ts", "imports"}] {
		t.Fatal("commented-out imports appeared as real edges")
	}
	if len(g.Layers) == 0 || len(g.Tour) == 0 {
		t.Fatal("generated graph lacks layers or a tour")
	}
	for _, layer := range g.Layers {
		for _, id := range layer.NodeIDs {
			if nodes[id].ID == "" {
				t.Fatalf("layer contains unknown node: %s", id)
			}
		}
	}
	for i, step := range g.Tour {
		if step.Order != i+1 || len(step.NodeIDs) == 0 {
			t.Fatalf("invalid tour step: %+v", step)
		}
		for _, id := range step.NodeIDs {
			if nodes[id].FilePath == "" {
				t.Fatalf("tour does not point to source nodes: %+v", step)
			}
		}
	}
	repeat := build()
	g.Project.AnalyzedAt, repeat.Project.AnalyzedAt = "", ""
	if !reflect.DeepEqual(g, repeat) {
		t.Fatal("static graph structure changed between unchanged runs")
	}
	if _, err := os.Stat(filepath.Join(folder, ".ua", "knowledge-graph.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("builder wrote to the project: %v", err)
	}
}

func TestUAWorkspaceGraphBuildIsBoundedAndCancelable(t *testing.T) {
	folder := t.TempDir()
	p := &Project{Name: "Fixture", Path: folder}
	knowledgeTestFile(t, folder, "readme.md", "Only docs")
	if _, err := uaBuildWorkspaceGraph(context.Background(), p); !errors.Is(err, errUAWorkspaceNoSource) {
		t.Fatalf("unexpected no-source result: %v", err)
	}
	knowledgeTestFile(t, folder, "src/large.c", strings.Repeat("x", uaQuickMaxFile+1))
	knowledgeTestFile(t, folder, "src/binary.c", "a\x00b")
	for i := 0; i < uaQuickMaxFiles+3; i++ {
		knowledgeTestFile(t, folder, fmt.Sprintf("src/file%04d.c", i), "int test(void) { return 0; }\n")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := uaBuildWorkspaceGraph(ctx, p); !errors.Is(err, context.Canceled) {
		t.Fatalf("unexpected canceled result: %v", err)
	}
	data, err := uaBuildWorkspaceGraph(context.Background(), p)
	if err != nil {
		t.Fatal(err)
	}
	var g uaQuickGraph
	if err := json.Unmarshal(data, &g); err != nil {
		t.Fatal(err)
	}
	files := 0
	for _, node := range g.Nodes {
		if node.Type != "file" {
			continue
		}
		files++
		if strings.Contains(node.FilePath, "binary") || strings.Contains(node.FilePath, "large") {
			t.Fatalf("oversized/binary file appeared in graph: %+v", node)
		}
	}
	if files != uaQuickMaxFiles || len(g.Edges) > uaQuickMaxEdges || !strings.Contains(g.Project.Description, "已略过部分文件") {
		t.Fatalf("graph did not apply its limits: files=%d edges=%d desc=%s", files, len(g.Edges), g.Project.Description)
	}
}
