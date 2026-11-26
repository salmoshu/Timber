package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

func putArchFixture(t *testing.T, root, rel, text string) {
	t.Helper()
	file := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
}

func getArchFixture[T any](t *testing.T, s *server, mux *http.ServeMux, id, endpoint string) T {
	t.Helper()
	rec := callAPI(s, mux, "GET", "/api/projects/"+id+endpoint, "")
	var result T
	if err := json.Unmarshal(rec.Body.Bytes(), &result); rec.Code != 200 || err != nil {
		t.Fatalf("%s: HTTP %d, body %s (%v)", endpoint, rec.Code, rec.Body, err)
	}
	return result
}

func TestPlainDirectoryArchitectureWithoutGitExecutable(t *testing.T) {
	root := t.TempDir()
	t.Setenv("PATH", t.TempDir())
	putArchFixture(t, root, "浏览页/index.ts", "import { read } from '../服务/core'\nexport const value = read()\n")
	putArchFixture(t, root, "服务/core.ts", "export function read() { return 42 }\n")
	putArchFixture(t, root, "node_modules/fake/index.js", "module.exports = {}\n")
	putArchFixture(t, root, ".venv/lib/skip.py", "skip = True\n")
	s, mux, id := newTestAPI(t, root)

	spec := getArchFixture[archSpec](t, s, mux, id, "/arch/spec")
	if spec.DiagramType != "architecture" || spec.Meta.Repository != nil || !strings.Contains(spec.Meta.Title, "当前目录") ||
		len(spec.Components) != 2 || len(spec.Connections) != 1 {
		t.Fatalf("expected a working-directory graph with no Git metadata: %+v", spec)
	}
	ids := map[string]string{}
	validID := regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9_-]*$`)
	for _, c := range spec.Components {
		if !validID.MatchString(c.ID) || strings.Contains(c.Sublabel, "热 ") {
			t.Fatalf("invalid non-Git component: %+v", c)
		}
		ids[c.Label] = c.ID
	}
	if edge := spec.Connections[0]; edge.From != ids["浏览页"] || edge.To != ids["服务"] || edge.From == edge.To {
		t.Fatalf("wrong component dependency: %+v, ids %+v", edge, ids)
	}
	insights := getArchFixture[insightsResp](t, s, mux, id, "/arch/insights?ref=HEAD")
	if !insights.OK || insights.Sha != "" || insights.Stats.Components != 2 ||
		insights.Stats.Edges != 1 || insights.Stats.Hotspots != 0 || insights.Edges[0].Kind != "import" {
		t.Fatalf("non-Git insights missing static dependencies: %+v", insights)
	}
	for _, endpoint := range []string{"/arch/refs", "/git/log", "/arch/spec?ref=main", "/arch/insights?ref=main"} {
		got := getArchFixture[map[string]any](t, s, mux, id, endpoint)
		if got["ok"] != false || got["error"] != "not-a-repo" {
			t.Fatalf("%s should still require Git: %v", endpoint, got)
		}
	}

	putArchFixture(t, root, "refresh/added.ts", "export const added = true\n")
	fresh := getArchFixture[archSpec](t, s, mux, id, "/arch/spec?ref=HEAD")
	if len(fresh.Components) != 3 {
		t.Fatalf("the current-folder response did not pick up new source: %+v", fresh.Components)
	}
	digest := s.projectDigest(context.Background(), s.registry.get(id), "")
	if !strings.Contains(digest, "源码静态分析生成") || !strings.Contains(digest, "refresh/added.ts") {
		t.Fatalf("AI did not receive the current non-Git source context: %s", digest)
	}
	for _, dir := range []string{".git", ".timber"} {
		if _, err := os.Lstat(filepath.Join(root, dir)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("analysis created or modified project metadata %s: %v", dir, err)
		}
	}
}

func TestGitArchitectureKeepsSnapshotsSeparateFromCurrentFiles(t *testing.T) {
	root := t.TempDir()
	if _, err := gitRun(root, 10*time.Second, "init", "-q"); err != nil {
		t.Skipf("git unavailable: %v", err)
	}
	putArchFixture(t, root, "app/go.mod", "module module.test/old\n")
	putArchFixture(t, root, "app/调用/main.go", "package call\nimport _ \"module.test/old/storage\"\n")
	putArchFixture(t, root, "app/storage/data.go", "package storage\n")
	putArchFixture(t, root, "outside/ignore.ts", "export const ignored = true\n")
	s, mux, id := newTestAPI(t, filepath.Join(root, "app"))
	readRefs := func() struct {
		OK   bool   `json:"ok"`
		Head string `json:"head"`
	} {
		return getArchFixture[struct {
			OK   bool   `json:"ok"`
			Head string `json:"head"`
		}](t, s, mux, id, "/arch/refs")
	}
	if refs := readRefs(); !refs.OK || refs.Head != "" {
		t.Fatalf("initialized repo should have Git capability but no commits: %+v", refs)
	}
	if spec := getArchFixture[archSpec](t, s, mux, id, "/arch/spec"); len(spec.Components) != 2 || len(spec.Connections) != 1 || spec.Meta.Repository != nil {
		t.Fatalf("a repo with no commits must still support current-source analysis: %+v", spec)
	}
	runGit := func(args ...string) string {
		t.Helper()
		out, err := gitRun(root, 10*time.Second, args...)
		if err != nil {
			t.Fatal(err)
		}
		return strings.TrimSpace(out)
	}
	runGit("add", ".")
	runGit("-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "original source")
	sha := runGit("rev-parse", "HEAD")
	runGit("tag", "arch-original")
	if refs := readRefs(); !refs.OK || refs.Head != sha {
		t.Fatalf("expected Git refs with current head: %+v", refs)
	}
	putArchFixture(t, root, "app/go.mod", "module module.test/renamed\n")
	putArchFixture(t, root, "app/working/local.go", "package working\n")
	current := getArchFixture[archSpec](t, s, mux, id, "/arch/spec")
	if len(current.Components) != 3 || len(current.Connections) != 0 || current.Meta.Repository == nil || current.Meta.Repository.Revision != sha {
		t.Fatalf("HEAD should reflect the current directory and real Git metadata: %+v", current)
	}
	snapshot := getArchFixture[archSpec](t, s, mux, id, "/arch/spec?ref="+url.QueryEscape("refs/tags/arch-original"))
	if len(snapshot.Components) != 2 || len(snapshot.Connections) != 1 || snapshot.Meta.Repository == nil || snapshot.Meta.Repository.Revision != sha {
		t.Fatalf("historical analysis included uncommitted files or the current go.mod: %+v", snapshot)
	}
	again := getArchFixture[archSpec](t, s, mux, id, "/arch/spec?ref=HEAD")
	if len(again.Components) != 3 || len(again.Connections) != 0 {
		t.Fatalf("historical cache leaked into the current-directory result: %+v", again)
	}
	if got := getArchFixture[map[string]any](t, s, mux, id, "/arch/spec?ref=missing-ref"); got["error"] != "unknown-ref" {
		t.Fatalf("missing Git reference should error, not fall back to the live tree: %+v", got)
	}
	if got := getArchFixture[map[string]any](t, s, mux, id, "/git/log"); got["total"] != 1.0 {
		t.Fatalf("Git log no longer works: %+v", got)
	}
}

func TestPlainDirectoryWithoutSourceHasUsefulEmptyState(t *testing.T) {
	root := t.TempDir()
	putArchFixture(t, root, "README.md", "# Documentation only\n")
	s, mux, id := newTestAPI(t, root)
	for _, endpoint := range []string{"/arch/spec", "/arch/insights"} {
		if got := getArchFixture[map[string]any](t, s, mux, id, endpoint); got["error"] != "no-source" {
			t.Fatalf("expected no-source, not a Git error: %+v", got)
		}
	}
}
