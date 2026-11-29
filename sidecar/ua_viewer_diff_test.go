package main

import (
	"context"
	"encoding/json"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func TestUADiffOverlayWorkspaceScopeAndDependencyNeighbors(t *testing.T) {
	repo := uaTestRepo(t)
	const sub = "工程 A"
	for _, file := range []string{
		sub + "/src/前.go", sub + "/src/修改.go", sub + "/src/移出.go", sub + "/src/受影响.go", "outside.go",
	} {
		knowledgeTestFile(t, repo, file, "original\n")
	}
	knowledgeTestFile(t, repo, ".gitignore", "*.ignored\n")
	knowledgeTestGit(t, repo, "add", ".")
	knowledgeTestGit(t, repo, "commit", "-m", "baseline")
	knowledgeTestGit(t, repo, "mv", sub+"/src/前.go", sub+"/src/后.go")
	knowledgeTestGit(t, repo, "mv", sub+"/src/移出.go", "移出.go")
	for _, file := range []string{
		sub + "/src/修改.go", sub + "/src/新增 → 文件.go", sub + "/ignore.ignored", sub + "/.ua/diff-overlay.json",
		sub + "/nested/.understand-anything/code-lessons.json", "outside.go",
	} {
		knowledgeTestFile(t, repo, file, "new version\n")
	}

	snapshot := uaViewerGraph{Graph: map[string]json.RawMessage{
		"nodes": json.RawMessage(`[
			{"id":"file:rename-old","filePath":"src/前.go"},
			{"id":"file:rename-new","filePath":"src/后.go"},
			{"id":"file:edit","filePath":"./src\\修改.go"},
			{"id":"function:edit","filePath":"src/修改.go"},
			{"id":"file:added","filePath":"src/新增 → 文件.go"},
			{"id":"file:moved-out","filePath":"src/移出.go"},
			{"id":"file:dependent","filePath":"src/受影响.go"},
			{"id":"file:ignored","filePath":"ignore.ignored"},
			{"id":"generated","filePath":".ua/diff-overlay.json"},
			{"id":"generated-nested","filePath":"nested/.understand-anything/code-lessons.json"},
			{"id":"outside","filePath":"../outside.go"},
			{"id":"dependency"}, {"id":"transitive"}, {"id":"related"}, {"id":"container"}
		]`),
		"edges": json.RawMessage(`[
			{"source":"file:edit","target":"file:dependent","type":"calls"},
			{"source":"file:dependent","target":"file:edit","type":"imports"},
			{"source":"dependency","target":"function:edit","type":"depends_on"},
			{"source":"file:dependent","target":"transitive","type":"depends_on"},
			{"source":"file:edit","target":"related","type":"related"},
			{"source":"container","target":"file:edit","type":"contains"},
			{"source":"function:edit","target":"file:edit","type":"calls"},
			{"source":"file:edit","target":"generated","type":"imports"},
			{"source":"file:edit","target":"generated-nested","type":"calls"},
			{"source":"file:edit","target":"outside","type":"imports"},
			{"source":"file:edit","target":"nonexistent","type":"imports"}
		]`),
	}}
	project := &Project{Path: filepath.Join(repo, sub)}
	overlay := uaBuildDiffOverlay(context.Background(), project, snapshot, true)
	if overlay == nil || overlay.Version != "1.0.0" || overlay.BaseBranch != "HEAD" {
		t.Fatalf("workspace overlay missing or malformed: %+v", overlay)
	}
	if _, err := time.Parse(time.RFC3339, overlay.GeneratedAt); err != nil {
		t.Fatal(err)
	}
	if want := []string{"src/修改.go", "src/前.go", "src/后.go", "src/新增 → 文件.go", "src/移出.go"}; !slices.Equal(overlay.ChangedFiles, want) {
		t.Errorf("changed files = %v, want %v", overlay.ChangedFiles, want)
	}
	if want := []string{"file:added", "file:edit", "file:moved-out", "file:rename-new", "file:rename-old", "function:edit"}; !slices.Equal(overlay.ChangedNodeIDs, want) {
		t.Errorf("changed nodes = %v, want %v", overlay.ChangedNodeIDs, want)
	}
	if want := []string{"dependency", "file:dependent"}; !slices.Equal(overlay.AffectedNodeIDs, want) {
		t.Errorf("affected nodes = %v, want %v", overlay.AffectedNodeIDs, want)
	}
}

func TestUADiffOverlayFixedTargetsArtifactCommitNotAnalysisOrWorkspace(t *testing.T) {
	repo := uaTestRepo(t)
	for _, file := range []string{"project/旧名.go", "project/history.go", "project/live.go", "outside.go"} {
		knowledgeTestFile(t, repo, file, "initial\n")
	}
	knowledgeTestGit(t, repo, "add", ".")
	knowledgeTestGit(t, repo, "commit", "-m", "initial")
	initial := knowledgeTestGit(t, repo, "rev-parse", "HEAD")
	knowledgeTestFile(t, repo, "project/history.go", "analysis change\n")
	knowledgeTestGit(t, repo, "add", ".")
	knowledgeTestGit(t, repo, "commit", "-m", "analysis")
	analysis := knowledgeTestGit(t, repo, "rev-parse", "HEAD")
	knowledgeTestGit(t, repo, "mv", "project/旧名.go", "project/新名.go")
	knowledgeTestFile(t, repo, "outside.go", "outside change\n")
	knowledgeTestFile(t, repo, "project/.UA/knowledge-graph.json", "generated in artifact\n")
	knowledgeTestGit(t, repo, "add", ".")
	knowledgeTestGit(t, repo, "commit", "-m", "artifact")
	artifact := knowledgeTestGit(t, repo, "rev-parse", "HEAD")
	knowledgeTestFile(t, repo, "project/live.go", "only a local change\n")

	snapshot := uaViewerGraph{ArtifactCommit: artifact, AnalysisCommit: analysis, Graph: map[string]json.RawMessage{
		"nodes": json.RawMessage(`[
			{"id":"old","filePath":"旧名.go"}, {"id":"new","filePath":"新名.go"},
			{"id":"history","filePath":"history.go"}, {"id":"live","filePath":"live.go"}
		]`),
		"edges": json.RawMessage(`[]`),
	}}
	project := &Project{Path: filepath.Join(repo, "project")}
	overlay := uaBuildDiffOverlay(context.Background(), project, snapshot, false)
	if overlay == nil || overlay.BaseBranch != analysis {
		t.Fatalf("fixed overlay missing or wrong first parent: %+v", overlay)
	}
	if want := []string{"新名.go", "旧名.go"}; !slices.Equal(overlay.ChangedFiles, want) {
		t.Errorf("changed files = %v, want %v", overlay.ChangedFiles, want)
	}
	if want := []string{"new", "old"}; !slices.Equal(overlay.ChangedNodeIDs, want) || overlay.AffectedNodeIDs == nil || len(overlay.AffectedNodeIDs) != 0 {
		t.Errorf("unexpected fixed node overlay: %+v", overlay)
	}
	snapshot.ArtifactCommit = initial
	if first := uaBuildDiffOverlay(context.Background(), project, snapshot, false); first != nil {
		t.Fatalf("initial commit should not invent a parent: %+v", first)
	}
}

func TestUADiffChangedPathsTreatsNamesAsNULTokens(t *testing.T) {
	raw := []byte("R  project/new.go\x00outside/old.go\x00C  project/copied.go\x00project/unchanged.go\x00?? project/odd\n?? forged.go\x00?? project/real.go\x00?? project/slash\\synthetic.go\x00")
	if got, want := uaDiffValues(uaDiffChangedPaths(raw, "project/", true)), []string{"copied.go", "new.go", "real.go"}; !slices.Equal(got, want) {
		t.Fatalf("paths = %v, want %v", got, want)
	}
	if got := uaDiffChangedPaths([]byte("R  project/new.go\x00"), "project/", true); got != nil {
		t.Fatalf("truncated rename was not rejected: %v", got)
	}
}
