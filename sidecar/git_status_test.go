package main

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func TestGitStatusExpandsUntrackedDirectories(t *testing.T) {
	root := t.TempDir()
	if _, err := gitRun(root, 10*time.Second, "init", "-q"); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(root, "docs", "questions")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"Q1-双差.md", "Q2-宽巷.md"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("# question\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	status := gitStatus(root)
	if !status.Repo {
		t.Fatal("temporary Git repository was not detected")
	}
	var paths []string
	for _, change := range status.Changes {
		paths = append(paths, change.Path)
	}
	for _, want := range []string{"docs/questions/Q1-双差.md", "docs/questions/Q2-宽巷.md"} {
		if !slices.Contains(paths, want) {
			t.Errorf("untracked file %q missing from status: %v", want, paths)
		}
	}
	if slices.Contains(paths, "docs/questions/") {
		t.Fatalf("collapsed untracked directory was not expanded: %v", paths)
	}
}
