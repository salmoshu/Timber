package main

import (
	"encoding/json"
	"net/url"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestUAWorkspaceFreshnessUsesAnalyzedSources(t *testing.T) {
	repo := uaTestRepo(t)
	const source = "src/epoch.c"
	knowledgeTestFile(t, repo, source, "int epoch(void) { return 0; }\n")
	knowledgeTestGit(t, repo, "add", ".")
	knowledgeTestGit(t, repo, "commit", "-qm", "initial source")
	const dirty = "int epoch(void) { return 1; }\n"
	knowledgeTestFile(t, repo, source, dirty)

	s, mux, id := newTestAPI(t, repo)
	workspace := "/api/projects/" + id + "/ua/workspace/"
	generate := func() string {
		t.Helper()
		knowledgeTestAPI[map[string]bool](t, s, mux, "POST", workspace+"generate?refresh=1", nil, 200)
		graph := knowledgeTestAPI[uaViewerGraph](t, s, mux, "GET", workspace+"graph", nil, 200)
		var info uaQuickProject
		if err := json.Unmarshal(graph.Graph["project"], &info); err != nil || len(info.TimberSourceFingerprint) != 64 {
			t.Fatalf("preview did not record its sources: %+v, %v", info, err)
		}
		return info.TimberSourceFingerprint
	}
	assertOutdated := func(fingerprint string, expected bool) {
		t.Helper()
		result := knowledgeTestAPI[map[string]bool](t, s, mux, "GET", workspace+"freshness?fingerprint="+fingerprint, nil, 200)
		if outdated, ok := result["outdated"]; !ok || outdated != expected {
			t.Fatalf("expected outdated=%t, got %+v", expected, result)
		}
	}

	before := generate()
	assertOutdated(before, false) // Dirty relative to Git, current relative to the graph.
	knowledgeTestFile(t, repo, source, "int epoch(void) { return 2; }\n")
	assertOutdated(before, true)
	knowledgeTestFile(t, repo, source, dirty)
	assertOutdated(before, false)
	knowledgeTestFile(t, repo, "src/new.c", "int sample(void) { return 4; }\n")
	assertOutdated(before, true)
	after := generate()
	assertOutdated(before, true) // Rebuilding must not make an older open graph look current.
	assertOutdated(after, false)
	if err := os.Remove(filepath.Join(repo, "src", "new.c")); err != nil {
		t.Fatal(err)
	}
	assertOutdated(after, true)
}

func TestUAWorkspaceLegacyFreshnessUsesPositiveTimestampEvidence(t *testing.T) {
	folder := t.TempDir()
	knowledgeTestFile(t, folder, "main.go", "package main\n")
	s, mux, id := newTestAPI(t, folder)
	stamp := time.Now().Truncate(time.Second)
	endpoint := "/api/projects/" + id + "/ua/workspace/freshness?analyzedAt=" + url.QueryEscape(stamp.Format(time.RFC3339))
	for _, tc := range []struct {
		modified time.Time
		outdated bool
	}{{stamp, false}, {stamp.Add(2 * time.Second), true}} {
		if err := os.Chtimes(filepath.Join(folder, "main.go"), tc.modified, tc.modified); err != nil {
			t.Fatal(err)
		}
		result := knowledgeTestAPI[map[string]bool](t, s, mux, "GET", endpoint, nil, 200)
		if outdated, ok := result["outdated"]; !ok || outdated != tc.outdated {
			t.Fatalf("expected outdated=%t, got %+v", tc.outdated, result)
		}
	}
}
