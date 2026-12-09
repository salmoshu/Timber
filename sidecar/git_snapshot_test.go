package main

import (
	"encoding/json"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func writeGitSnapshotFile(t *testing.T, root, name, content string) {
	t.Helper()
	file := filepath.Join(root, filepath.FromSlash(name))
	if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func commitGitSnapshotFixture(t *testing.T, root, message string) string {
	t.Helper()
	if _, err := gitRun(root, 10*time.Second, "add", "-A"); err != nil {
		t.Fatal(err)
	}
	if _, err := gitRun(root, 10*time.Second, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", message); err != nil {
		t.Fatal(err)
	}
	sha, err := gitRun(root, 10*time.Second, "rev-parse", "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	return strings.TrimSpace(sha)
}

func TestGitSnapshotReadOnlyTreeDocsAndRaw(t *testing.T) {
	root := t.TempDir()
	if _, err := gitRun(root, 10*time.Second, "init", "-q"); err != nil {
		t.Skipf("git unavailable: %v", err)
	}
	writeGitSnapshotFile(t, root, "README.md", "# first\n")
	writeGitSnapshotFile(t, root, "src/main.ts", "export const version = 'one'\n")
	writeGitSnapshotFile(t, root, "src/old.txt", "old\n")
	writeGitSnapshotFile(t, root, "docs/指南.md", "# 旧文档\n")
	writeGitSnapshotFile(t, root, "assets/logo.svg", "<svg>old</svg>\n")
	first := commitGitSnapshotFixture(t, root, "first")
	writeGitSnapshotFile(t, root, "README.md", "# second\n")
	writeGitSnapshotFile(t, root, "src/new.txt", "new\n")
	if err := os.Remove(filepath.Join(root, "src", "old.txt")); err != nil {
		t.Fatal(err)
	}
	writeGitSnapshotFile(t, root, "assets/logo.svg", "<svg>new</svg>\n")
	second := commitGitSnapshotFixture(t, root, "second")
	writeGitSnapshotFile(t, root, "README.md", "# working tree\n")
	writeGitSnapshotFile(t, root, "src/untracked.ts", "untracked\n")

	s, mux, id := newTestAPI(t, root)
	resolve := callAPI(s, mux, http.MethodGet, "/api/projects/"+id+"/git/resolve?ref="+first[:8], "")
	var resolved struct{ Sha string }
	if resolve.Code != http.StatusOK || json.Unmarshal(resolve.Body.Bytes(), &resolved) != nil || resolved.Sha != first {
		t.Fatalf("short commit did not resolve: %d %s", resolve.Code, resolve.Body)
	}
	base := "/api/projects/" + id + "/tree?all=1&ref=" + url.QueryEscape(first)
	page := resourceTreePage{}
	rec := callAPI(s, mux, http.MethodGet, base+"&dir=", "")
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &page) != nil || page.Revision != first {
		t.Fatalf("snapshot root failed: %d %s", rec.Code, rec.Body)
	}
	if !slices.Contains(resourcePagePaths(page), "src") || slices.Contains(resourcePagePaths(page), "src/untracked.ts") {
		t.Fatalf("snapshot root included an invalid path set: %+v", page.Children)
	}
	src := resourceTreePage{}
	rec = callAPI(s, mux, http.MethodGet, base+"&dir=src", "")
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &src) != nil ||
		!slices.Contains(resourcePagePaths(src), "src/old.txt") || slices.Contains(resourcePagePaths(src), "src/new.txt") || slices.Contains(resourcePagePaths(src), "src/untracked.ts") {
		t.Fatalf("snapshot directory did not preserve the commit tree: %d %s", rec.Code, rec.Body)
	}
	names := resourceTreeNames{}
	rec = callAPI(s, mux, http.MethodGet, base+"&nameQuery="+url.QueryEscape("指南"), "")
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &names) != nil || len(names.Matches) != 1 || names.Matches[0].Path != "docs/指南.md" {
		t.Fatalf("snapshot Unicode name search failed: %d %s", rec.Code, rec.Body)
	}
	var doc struct {
		Content  string
		Revision string
		ReadOnly bool
		Mtime    string
	}
	rec = callAPI(s, mux, http.MethodGet, "/api/projects/"+id+"/doc?path=README.md&ref="+first, "")
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &doc) != nil || doc.Content != "# first\n" || doc.Revision != first || !doc.ReadOnly || doc.Mtime != "" {
		t.Fatalf("snapshot document did not come from Git: %d %s", rec.Code, rec.Body)
	}
	rec = callAPI(s, mux, http.MethodGet, "/api/projects/"+id+"/doc?path=src/old.txt&ref="+second, "")
	if rec.Code != http.StatusNotFound {
		t.Fatalf("deleted file remained readable in the newer commit: %d %s", rec.Code, rec.Body)
	}
	rec = callAPI(s, mux, http.MethodGet, "/raw/"+id+"/git/"+first+"/assets/logo.svg", "")
	if rec.Code != http.StatusOK || rec.Body.String() != "<svg>old</svg>\n" || !strings.Contains(rec.Header().Get("Cache-Control"), "immutable") {
		t.Fatalf("versioned raw file failed: %d %s", rec.Code, rec.Body)
	}
	for _, endpoint := range []string{
		"/api/projects/" + id + "/tree?all=1&ref=" + first + "&dir=../",
		"/api/projects/" + id + "/doc?path=../outside&ref=" + first,
	} {
		if rec = callAPI(s, mux, http.MethodGet, endpoint, ""); rec.Code != http.StatusBadRequest {
			t.Errorf("snapshot path escaped validation %q: %d %s", endpoint, rec.Code, rec.Body)
		}
	}
	rec = callAPI(s, mux, http.MethodGet, "/raw/"+id+"/git/"+first+"/../outside", "")
	if rec.Code == http.StatusOK {
		t.Fatalf("raw snapshot path escaped validation: %d %s", rec.Code, rec.Body)
	}
}

func TestGitSnapshotRespectsImportedProjectSubdirectory(t *testing.T) {
	root := t.TempDir()
	if _, err := gitRun(root, 10*time.Second, "init", "-q"); err != nil {
		t.Skipf("git unavailable: %v", err)
	}
	writeGitSnapshotFile(t, root, "docs/指南.md", "# docs\n")
	writeGitSnapshotFile(t, root, "src/secret.txt", "outside project\n")
	sha := commitGitSnapshotFixture(t, root, "subdirectory")
	s, mux, id := newTestAPI(t, filepath.Join(root, "docs"))
	rec := callAPI(s, mux, http.MethodGet, "/api/projects/"+id+"/doc?path="+url.QueryEscape("指南.md")+"&ref="+sha, "")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "# docs") {
		t.Fatalf("subdirectory snapshot document failed: %d %s", rec.Code, rec.Body)
	}
	page := resourceTreePage{}
	rec = callAPI(s, mux, http.MethodGet, "/api/projects/"+id+"/tree?all=1&dir=&ref="+sha, "")
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &page) != nil || !slices.Contains(resourcePagePaths(page), "指南.md") || slices.Contains(resourcePagePaths(page), "src") {
		t.Fatalf("subdirectory snapshot tree escaped its project: %d %s", rec.Code, rec.Body)
	}
	rec = callAPI(s, mux, http.MethodGet, "/api/projects/"+id+"/doc?path="+url.QueryEscape("../src/secret.txt")+"&ref="+sha, "")
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("subdirectory parent path was accepted: %d %s", rec.Code, rec.Body)
	}
}
