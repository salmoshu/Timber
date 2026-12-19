package main

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestHistorySearchReusesIndexAndHandlesAdvancesAndRefChanges(t *testing.T) {
	root := t.TempDir()
	if _, err := gitRun(root, 10*time.Second, "init", "-q"); err != nil {
		t.Skip(err)
	}
	commit := func(msg string) string {
		writeGitSnapshotFile(t, root, "a.txt", msg+"\n")
		return commitGitSnapshotFixture(t, root, msg)
	}
	a := commit("Timber Alpha")
	b := commit("Timber Beta")
	s, mux, id := newTestAPI(t, root)
	type result struct {
		Commits []CommitInfo
		Total   int
	}
	page := func(q string) result {
		return knowledgeTestAPI[result](t, s, mux, "GET", "/api/projects/"+id+"/git/log?"+q, nil, 200)
	}
	if p := page("q=TIMBER&limit=1"); p.Total != 2 || len(p.Commits) != 1 || p.Commits[0].Sha != b || p.Commits[0].Files != 1 {
		t.Fatalf("bad first page: %+v", p)
	}
	key := root + "\x00HEAD"
	old := s.history.lookup(key)
	if old == nil || len(old.rows) != 2 {
		t.Fatal("missing cache")
	}
	if p := page("q=Timber&skip=1&limit=1"); p.Total != 2 || len(p.Commits) != 1 || p.Commits[0].Sha != a || s.history.lookup(key) != old {
		t.Fatalf("bad cached page: %+v", p)
	}
	if p := page("q=" + b[:10]); p.Total != 1 || p.Commits[0].Sha != b {
		t.Fatalf("SHA prefix: %+v", p)
	}
	if p := page("q=test%40example.com"); p.Total != 2 {
		t.Fatalf("author email: %+v", p)
	}
	c := commit("Timber Gamma")
	if p := page("q=Timber"); p.Total != 3 || p.Commits[0].Sha != c || len(old.rows) != 2 {
		t.Fatalf("bad fast-forward: %+v", p)
	}
	if _, err := gitRun(root, 10*time.Second, "branch", "retained", c); err != nil {
		t.Fatal(err)
	}
	if _, err := gitRun(root, 10*time.Second, "checkout", "-q", "--detach", a); err != nil {
		t.Fatal(err)
	}
	if p := page("q=Timber"); p.Total != 1 || p.Commits[0].Sha != a {
		t.Fatalf("rewound HEAD: %+v", p)
	}
	if p := page("q=Timber&ref=all-branches"); p.Total != 3 {
		t.Fatalf("all branches: %+v", p)
	}
	d := commit("Timber Delta")
	if p := page("q=Timber&ref=all-branches"); p.Total != 4 {
		t.Fatalf("detached HEAD ignored: %+v", p)
	}
	if p := page("q=Timber"); p.Total != 2 || p.Commits[0].Sha != d {
		t.Fatalf("diverged HEAD: %+v", p)
	}
}

func TestHistoryIndexRejectsStalePagesAndBoundsMemory(t *testing.T) {
	var cache historyCache
	for i := 0; i < historyCacheEntries+4; i++ {
		cache.store(fmt.Sprint(i), &commitIndex{bytes: 1})
	}
	if len(cache.entries) != historyCacheEntries || cache.lookup("0") != nil {
		t.Fatal("entry budget exceeded")
	}
	cache.store("last", &commitIndex{bytes: historyCacheBytes})
	if len(cache.entries) != 1 {
		t.Fatal("byte budget exceeded")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, _, err := cache.search(ctx, t.TempDir(), "HEAD", []string{strings.Repeat("1", 40)}, "keyword", 0, 100); err == nil {
		t.Fatal("ignored cancellation")
	}
}

func BenchmarkHistoryCachedPage(b *testing.B) {
	rows := make([]commitSummary, 100000)
	for i := range rows {
		rows[i] = commitSummary{sha: fmt.Sprintf("%040x", i), fields: fmt.Sprintf("author %d fix performance", i)}
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		page := historyPage{query: "performance", skip: 100, limit: 100}
		for _, row := range rows {
			page.consider(row)
		}
		if len(page.matches) != 100 || page.total != len(rows) {
			b.Fatal("wrong page")
		}
	}
}

func TestHistoryMergeSearchAndStatsUseFirstParentWithoutHidingBranches(t *testing.T) {
	root := t.TempDir()
	initTestRepo(t, root, "main")
	writeGitSnapshotFile(t, root, "root.md", "base\n")
	commitGitSnapshotFixture(t, root, "Timber base")
	s, mux, id := newTestAPI(t, root)
	type result struct {
		Commits []CommitInfo
		Total   int
	}
	page := func(q string) result {
		return knowledgeTestAPI[result](t, s, mux, "GET", "/api/projects/"+id+"/git/log?"+q, nil, 200)
	}
	page("q=timber")
	knowledgeTestGit(t, root, "checkout", "-q", "-b", "side")
	writeGitSnapshotFile(t, root, "side.txt", "side\n")
	side := commitGitSnapshotFixture(t, root, "Timber side")
	knowledgeTestGit(t, root, "checkout", "-q", "main")
	writeGitSnapshotFile(t, root, "main.txt", "main\nline2\n")
	commitGitSnapshotFixture(t, root, "Timber main")
	knowledgeTestGit(t, root, "merge", "--no-ff", "-m", "Timber merge", "side")
	sha := knowledgeTestGit(t, root, "rev-parse", "HEAD")
	for _, q := range []string{"q=timber", ""} {
		p := page(q)
		if p.Total != 4 || len(p.Commits) != 4 || p.Commits[0].Sha != sha || p.Commits[0].Files != 1 || p.Commits[0].Insertions != 1 ||
			(p.Commits[1].Sha != side && p.Commits[2].Sha != side) {
			t.Fatalf("merge page %q: %+v", q, p)
		}
	}
	if files := showFiles(root, sha); len(files) != 1 || files[0].Path != "side.txt" || files[0].Insertions != 1 {
		t.Fatalf("merge shown against wrong parent: %+v", files)
	}
}
