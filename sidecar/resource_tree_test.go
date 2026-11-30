package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

func writeResourceFixture(t *testing.T, root, path string) {
	t.Helper()
	p := filepath.Join(root, filepath.FromSlash(path))
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, nil, 0o644); err != nil {
		t.Fatal(err)
	}
}

func resourcePagePaths(page resourceTreePage) []string {
	paths := make([]string, 0, len(page.Children))
	for _, child := range page.Children {
		paths = append(paths, child.Path)
	}
	return paths
}

func TestResourceTreePagedAPI(t *testing.T) {
	root := t.TempDir()
	for _, path := range []string{"src/main.ts", "src/nested/def.go", "README.md", "LICENSE", "package.json", "node_modules/dep.js", ".git/config"} {
		writeResourceFixture(t, root, path)
	}
	s, mux, id := newTestAPI(t, root)
	base := "/api/projects/" + id + "/tree"
	page := func(raw string) resourceTreePage {
		t.Helper()
		rec := callAPI(s, mux, http.MethodGet, base+raw, "")
		var result resourceTreePage
		if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &result) != nil || result.Mode != "directory" || result.Revision == "" {
			t.Fatalf("bad page response %s: %d %s", raw, rec.Code, rec.Body)
		}
		return result
	}

	first := page("?dir=&all=1&exts=.md&limit=2")
	if first.Offset != 0 || first.Total != 4 || first.NextOffset != 2 || !reflect.DeepEqual(resourcePagePaths(first), []string{"src", "LICENSE"}) {
		t.Fatalf("unexpected root listing: %+v", first)
	}
	if first.Children[0].Type != "dir" || first.Children[0].Children != nil || first.Children[1].Type != "doc" {
		t.Fatalf("root listing materialized descendants: %+v", first.Children)
	}
	key := resourceDirectoryKey{root, "", "all"}
	cacheEntry := s.resourceTree.items[key]
	second := page("?dir=&all=1&limit=2&offset=2&revision=" + url.QueryEscape(first.Revision))
	if second.Offset != 2 || second.Total != 4 || second.NextOffset != 0 || !reflect.DeepEqual(resourcePagePaths(second), []string{"package.json", "README.md"}) {
		t.Fatalf("unexpected second page: %+v", second)
	}
	if cacheEntry == nil || cacheEntry != s.resourceTree.items[key] {
		t.Fatal("unchanged page did not reuse its cached snapshot")
	}
	filter := page("?dir=&exts=.md")
	if !reflect.DeepEqual(resourcePagePaths(filter), []string{"src", "README.md"}) {
		t.Fatalf("directory view did not apply docs selector: %+v", filter)
	}
	src := page("?dir=src&all=1")
	if src.Path != "src" || !reflect.DeepEqual(resourcePagePaths(src), []string{"src/nested", "src/main.ts"}) || src.Children[0].Children != nil {
		t.Fatalf("nested listing was not shallow: %+v", src)
	}
	legacy := callAPI(s, mux, http.MethodGet, base+"?all=1", "")
	var tree DocNode
	if legacy.Code != http.StatusOK || json.Unmarshal(legacy.Body.Bytes(), &tree) != nil || resourceTreeTestNodes(&tree)["src/nested/def.go"] != "doc" {
		t.Fatalf("legacy listing changed: %d %s", legacy.Code, legacy.Body)
	}

	check := func(hints []resourceTreeVersionHint) []string {
		t.Helper()
		body, _ := json.Marshal(map[string]any{"directories": hints})
		record := callAPI(s, mux, http.MethodPost, base+"/changes", string(body))
		var result struct{ Changed []string }
		if record.Code != http.StatusOK || json.Unmarshal(record.Body.Bytes(), &result) != nil || result.Changed == nil {
			t.Fatalf("bad change check: %d %s", record.Code, record.Body)
		}
		return result.Changed
	}
	hints := []resourceTreeVersionHint{{"", first.Revision}, {"src", src.Revision}}
	if changed := check(hints); len(changed) != 0 {
		t.Fatalf("unchanged directories reported stale: %v", changed)
	}
	writeResourceFixture(t, root, "added.txt")
	// Some filesystems have coarse modification clocks. Give this synthetic
	// change an unmistakable timestamp without pausing the test.
	syntheticTime := time.Now().Add(30 * time.Second)
	if err := os.Chtimes(root, syntheticTime, syntheticTime); err != nil {
		t.Fatal(err)
	}
	if changed := check(hints); !reflect.DeepEqual(changed, []string{""}) {
		t.Fatalf("change check did not isolate the root: %v", changed)
	}
	if s.resourceTree.items[key] != cacheEntry {
		t.Fatal("metadata-only change check touched the cached listing")
	}
	fresh := page("?dir=&all=1&limit=2&offset=2&revision=" + url.QueryEscape(first.Revision))
	if fresh.Offset != 0 || fresh.Total != 5 || fresh.Revision == first.Revision || !reflect.DeepEqual(resourcePagePaths(fresh), []string{"src", "added.txt"}) {
		t.Fatalf("changed directory did not reset stale pagination: %+v", fresh)
	}
	missing := check([]resourceTreeVersionHint{{"gone", "not-empty"}})
	if !reflect.DeepEqual(missing, []string{"gone"}) {
		t.Fatalf("removed directory not marked changed: %v", missing)
	}
	for _, path := range []string{"../outside", "src/../src", "src/", "/abs", `src\nested`, ".git", "node_modules"} {
		if res := callAPI(s, mux, http.MethodGet, base+"?dir="+url.QueryEscape(path), ""); res.Code != http.StatusBadRequest {
			t.Errorf("disallowed directory %q: %d %s", path, res.Code, res.Body)
		}
	}
	if res := callAPI(s, mux, http.MethodPost, base+"/changes", `{"directories":[{"path":"../outside","revision":"rev"}]}`); res.Code != http.StatusBadRequest {
		t.Fatalf("change probe accepted a parent outside the project: %d %s", res.Code, res.Body)
	}
}

func TestResourceTreeNamesBeyondLegacyLimit(t *testing.T) {
	root := t.TempDir()
	s, mux, id := newTestAPI(t, root)
	base := "/api/projects/" + id + "/tree"
	noise := filepath.Join(root, "a-large")
	if err := os.Mkdir(noise, 0o755); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 20_005; i++ {
		p := filepath.Join(noise, fmt.Sprintf("noise-%05d.txt", i))
		if err := os.WriteFile(p, nil, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	writeResourceFixture(t, root, "z-src/nested/needle.ts")
	writeResourceFixture(t, root, "node_modules/hidden-needle.ts")
	writeResourceFixture(t, root, "out/hidden-needle.ts")
	find := func(raw string) resourceTreeNames {
		t.Helper()
		rec := callAPI(s, mux, http.MethodGet, base+raw, "")
		var result resourceTreeNames
		if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &result) != nil || result.Mode != "name-search" || result.Matches == nil {
			t.Fatalf("bad name search response: %d %s", rec.Code, rec.Body)
		}
		return result
	}
	result := find("?nameQuery=NEEDLE&all=1")
	if result.Truncated || len(result.Matches) != 1 || result.Matches[0].Path != "z-src/nested/needle.ts" {
		t.Fatalf("filename search missed a delayed or collapsed directory: %+v", result)
	}
	if result := find("?nameQuery=z-src%5Cnested&exts=.ts"); len(result.Matches) != 1 || result.Matches[0].Name != "needle.ts" {
		t.Fatalf("filename search did not match relative path: %+v", result)
	}
	if result := find("?nameQuery=needle&exts=.md"); len(result.Matches) != 0 {
		t.Fatalf("name search ignored the current document filter: %+v", result)
	}
	if result := find("?nameQuery=noise&all=1"); !result.Truncated || len(result.Matches) != resourceTreeNameLimit {
		t.Fatalf("broad filename search did not cap results: %+v", result)
	}
	rec := callAPI(s, mux, http.MethodGet, base+"?dir=a-large&all=1&limit=900", "")
	var max resourceTreePage
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &max) != nil || max.Total != 20_005 || max.NextOffset != 500 || len(max.Children) != 500 {
		t.Fatalf("large directory was truncated or did not cap its page: %d %+v", rec.Code, max)
	}
	rec = callAPI(s, mux, http.MethodGet, base+"?dir=a-large&all=1&offset=20000&revision="+url.QueryEscape(max.Revision), "")
	var last resourceTreePage
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &last) != nil || last.Offset != 20_000 || last.Total != 20_005 || last.NextOffset != 0 || len(last.Children) != 5 || last.Children[4].Name != "noise-20004.txt" {
		t.Fatalf("cannot page past the legacy tree cap: %d %+v", rec.Code, last)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := findResourceTreeNames(ctx, &Project{Path: root}, "noise", nil); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled name search was not stopped: %v", err)
	}
}

func TestResourceTreeFocusOnThePageContainingEachPathPart(t *testing.T) {
	root := t.TempDir()
	for i := range 430 {
		writeResourceFixture(t, root, fmt.Sprintf("dir-%03d/ref.md", i))
		writeResourceFixture(t, root, fmt.Sprintf("zz-deep/nested/ref-%03d.md", i))
	}
	writeResourceFixture(t, root, "zz-deep/nested/zz target.ts")
	s, mux, id := newTestAPI(t, root)
	base := "/api/projects/" + id + "/tree"
	for _, params := range []struct{ dir, focus string }{
		{"", "zz-deep"}, {"zz-deep/nested", "zz target.ts"},
	} {
		query := url.Values{"dir": {params.dir}, "focus": {params.focus}, "all": {"1"}, "limit": {"200"}}
		rec := callAPI(s, mux, http.MethodGet, base+"?"+query.Encode(), "")
		var page resourceTreePage
		matched := false
		if json.Unmarshal(rec.Body.Bytes(), &page) == nil {
			for _, node := range page.Children {
				matched = matched || node.Name == params.focus
			}
		}
		if rec.Code != http.StatusOK || page.Offset != 400 || !matched {
			t.Fatalf("focus not on its page: %d offset %d, %s", rec.Code, page.Offset, rec.Body)
		}
	}
	for _, input := range []struct {
		focus string
		code  int
	}{{"../outside", http.StatusBadRequest}, {"gone", http.StatusNotFound}} {
		if rec := callAPI(s, mux, http.MethodGet, base+"?dir=&focus="+url.QueryEscape(input.focus), ""); rec.Code != input.code {
			t.Fatalf("unexpected focus response for %s: %d %s", input.focus, rec.Code, rec.Body)
		}
	}
}

func TestResourceTreeRejectsSymlinkDirectories(t *testing.T) {
	testResourceTreeRejectsLinkedDirectories(t, os.Symlink)
}

func testResourceTreeRejectsLinkedDirectories(t *testing.T, link func(target, path string) error) {
	t.Helper()
	root, outside := t.TempDir(), t.TempDir()
	writeResourceFixture(t, outside, "nested/target-outside.txt")
	if err := link(outside, filepath.Join(root, "link")); err != nil {
		t.Skipf("directory link creation unavailable: %v", err)
	}
	s, mux, id := newTestAPI(t, root)
	base := "/api/projects/" + id + "/tree"
	for _, query := range []string{"?dir=link&all=1", "?dir=link%2Fnested&all=1"} {
		if rec := callAPI(s, mux, http.MethodGet, base+query, ""); rec.Code == http.StatusOK {
			t.Errorf("directory listing followed a link: %s", rec.Body)
		}
	}
	page := callAPI(s, mux, http.MethodGet, base+"?dir=&all=1", "")
	names := callAPI(s, mux, http.MethodGet, base+"?nameQuery=outside&all=1", "")
	var directory resourceTreePage
	var results resourceTreeNames
	if page.Code != 200 || json.Unmarshal(page.Body.Bytes(), &directory) != nil || directory.Total != 0 ||
		names.Code != 200 || json.Unmarshal(names.Body.Bytes(), &results) != nil || len(results.Matches) != 0 {
		t.Fatalf("project listing or search traversed a link: %s / %s", page.Body, names.Body)
	}
}

func TestResourceTreeSingleFileVirtualRoot(t *testing.T) {
	root := t.TempDir()
	writeResourceFixture(t, root, "document.md")
	writeResourceFixture(t, root, "not-in-project.md")
	s, mux, id := newTestAPI(t, filepath.Join(root, "document.md"))
	base := "/api/projects/" + id + "/tree"
	res := callAPI(s, mux, http.MethodGet, base+"?dir=&all=1", "")
	var page resourceTreePage
	if res.Code != 200 || json.Unmarshal(res.Body.Bytes(), &page) != nil || page.Total != 1 || !reflect.DeepEqual(resourcePagePaths(page), []string{"document.md"}) {
		t.Fatalf("virtual root exposed its sibling: %d %s", res.Code, res.Body)
	}
	res = callAPI(s, mux, http.MethodGet, base+"?dir=&exts=.ts", "")
	if res.Code != 200 || json.Unmarshal(res.Body.Bytes(), &page) != nil || page.Total != 0 || len(page.Children) != 0 {
		t.Fatalf("virtual root ignored its filter: %d %s", res.Code, res.Body)
	}
	res = callAPI(s, mux, http.MethodGet, base+"?nameQuery=.md&all=1", "")
	var names resourceTreeNames
	if res.Code != 200 || json.Unmarshal(res.Body.Bytes(), &names) != nil || len(names.Matches) != 1 || names.Matches[0].Path != "document.md" {
		t.Fatalf("virtual name search exposed its sibling: %d %s", res.Code, res.Body)
	}
}
