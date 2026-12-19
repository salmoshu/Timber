package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func TestRegistryReturnsIndependentCopies(t *testing.T) {
	r := newRegistry(filepath.Join(t.TempDir(), "projects.json"))
	root := t.TempDir()
	first, err := r.add(root)
	if err != nil {
		t.Fatal(err)
	}
	id := first.ID
	first.Name = "mutated"
	r.get(id).Path = "mutated"
	r.list()[0].DocCount = 42
	got := r.get(id)
	if got.Name == "mutated" || got.Path != root || got.DocCount != 0 {
		t.Fatalf("a caller mutated the shared registry: %+v", got)
	}
}

func TestRegistryRemoveRollsBackOnWriteFailure(t *testing.T) {
	s, mux, id := newTestAPI(t, t.TempDir())
	file := s.registry.file
	s.registry.file = filepath.Join(t.TempDir(), "missing", "projects.json")
	response := callAPI(s, mux, http.MethodDelete, "/api/projects/"+id, "")
	if response.Code != http.StatusInternalServerError || s.registry.get(id) == nil || newRegistry(file).get(id) == nil {
		t.Fatalf("failed removal changed registration or reported success: %d %s", response.Code, response.Body)
	}
	s.registry.file = file
	response = callAPI(s, mux, http.MethodDelete, "/api/projects/"+id, "")
	if response.Code != 200 || s.registry.get(id) != nil || newRegistry(file).get(id) != nil {
		t.Fatalf("retry not committed: %d %s", response.Code, response.Body)
	}
}

func TestProjectTerminalReleaseIsScoped(t *testing.T) {
	s, mux, id := newTestAPI(t, t.TempDir())
	selected, cancelSelected := context.WithCancel(context.Background())
	defer cancelSelected()
	other, cancelOther := context.WithCancel(context.Background())
	defer cancelOther()
	s.terminals.sessions.Store("selected", projectTerminal{projectID: id, cancel: cancelSelected})
	s.terminals.sessions.Store("other", projectTerminal{projectID: "other", cancel: cancelOther})
	file := s.registry.file
	s.registry.file = filepath.Join(t.TempDir(), "missing", "projects.json")
	rec := callAPI(s, mux, http.MethodDelete, "/api/projects/"+id, "")
	if rec.Code != http.StatusInternalServerError || selected.Err() != nil || other.Err() != nil {
		t.Fatal("a failed removal must leave both terminals running")
	}
	s.registry.file = file
	rec = callAPI(s, mux, http.MethodDelete, "/api/projects/"+id, "")
	if rec.Code != http.StatusOK || selected.Err() != context.Canceled || other.Err() != nil {
		t.Fatal("removal should stop only the removed project's terminal")
	}
}

func TestRegistryHonorsFilesystemCaseAndExistingIDs(t *testing.T) {
	parent := t.TempDir()
	upper, lower := filepath.Join(parent, "Test"), filepath.Join(parent, "test")
	if err := os.Mkdir(upper, 0755); err != nil {
		t.Fatal(err)
	}
	err := os.Mkdir(lower, 0755)
	if err != nil && !os.IsExist(err) {
		t.Fatal(err)
	}
	sensitive := err == nil
	file := filepath.Join(t.TempDir(), "projects.json")
	r := newRegistry(file)
	a, err := r.add(upper)
	if err != nil {
		t.Fatal(err)
	}
	b, err := r.add(lower)
	if err != nil {
		t.Fatal(err)
	}
	if (a.ID != b.ID) != sensitive {
		t.Fatalf("sensitive=%v: %+v %+v", sensitive, a, b)
	}
	restored, err := newRegistry(file).add(upper)
	if err != nil || restored.ID != a.ID {
		t.Fatalf("lost existing ID: %+v %v", restored, err)
	}
}

func TestRegistryRescanWhileListing(t *testing.T) {
	root := t.TempDir()
	s, mux, id := newTestAPI(t, root)
	knowledgeTestFile(t, root, "readme.md", "text")
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 3; j++ {
				if rec := callAPI(s, mux, "POST", "/api/projects/"+id+"/rescan", "{}"); rec.Code != 200 {
					t.Errorf("rescan: %v", rec.Code)
				}
				if rec := callAPI(s, mux, "GET", "/api/projects", ""); rec.Code != 200 {
					t.Errorf("list: %v", rec.Code)
				}
			}
		}()
	}
	wg.Wait()
	if p := newRegistry(s.registry.file).get(id); p == nil || p.DocCount != 1 {
		t.Fatalf("rescan was not committed: %+v", p)
	}
}

func TestConcurrentDocSavesWithSameHash(t *testing.T) {
	root := t.TempDir()
	original := strings.Repeat("previous", 200000)
	knowledgeTestFile(t, root, "shared.md", original)
	s, mux, id := newTestAPI(t, root)
	single, err := s.registry.add(filepath.Join(root, "shared.md"))
	if err != nil {
		t.Fatal(err)
	}
	base := fmt.Sprintf("%x", sha256.Sum256([]byte(original)))
	const writers = 8
	start := make(chan struct{})
	results := make(chan int, writers)
	for i := 0; i < writers; i++ {
		project := id
		if i%2 == 1 {
			project = single.ID
		}
		body, _ := json.Marshal(map[string]string{"path": "shared.md", "content": fmt.Sprintf("writer-%d", i), "baseHash": base})
		go func() {
			<-start
			results <- callAPI(s, mux, "PUT", "/api/projects/"+project+"/doc", string(body)).Code
		}()
	}
	close(start)
	counts := map[int]int{}
	for i := 0; i < writers; i++ {
		counts[<-results]++
	}
	if counts[200] != 1 || counts[409] != writers-1 {
		t.Fatalf("expected exactly one winner, got %v", counts)
	}
	if files, _ := filepath.Glob(filepath.Join(root, ".timber-edit-*")); len(files) > 0 {
		t.Fatalf("temporary files left behind: %v", files)
	}
}

func TestFsNameConflictsHaveStableCode(t *testing.T) {
	root := t.TempDir()
	knowledgeTestFile(t, root, "file.md", "keep")
	s, mux, id := newTestAPI(t, root)
	for _, op := range []string{"copy", "create", "mkdir"} {
		response := callAPI(s, mux, "POST", "/api/projects/"+id+"/fs", fmt.Sprintf(`{"op":%q,"from":"file.md","to":"file.md"}`, op))
		if response.Code != 409 || !strings.Contains(response.Body.String(), "target-exists") {
			t.Errorf("%s collision: %d %s", op, response.Code, response.Body)
		}
	}
}

func TestExternalEditDuringStagedSaveIsPreserved(t *testing.T) {
	root := t.TempDir()
	name := filepath.Join(root, "manual.md")
	knowledgeTestFile(t, root, "manual.md", "base")
	info, err := os.Stat(name)
	if err != nil {
		t.Fatal(err)
	}
	knowledgeTestFile(t, root, "manual.md", "user")
	if err := os.Chtimes(name, info.ModTime(), info.ModTime()); err != nil {
		t.Fatal(err)
	}
	hash := fmt.Sprintf("%x", sha256.Sum256([]byte("base")))
	if err := replaceDocument(name, "mine", hash, info); err != errDocumentConflict {
		t.Fatalf("unexpected result after external edit: %v", err)
	}
	data, err := os.ReadFile(name)
	if err != nil || string(data) != "user" {
		t.Fatalf("external edit lost: %q, %v", data, err)
	}
}

func TestProjectCountDoesNotBlockReadsOrReviveRemovedProjects(t *testing.T) {
	s, mux, existing := newTestAPI(t, t.TempDir())
	r := s.registry
	// Hold all scanner slots. Import, listing and removal must still complete.
	for i := 0; i < cap(r.scanSlots); i++ {
		r.scanSlots <- struct{}{}
	}
	root := t.TempDir()
	knowledgeTestFile(t, root, "doc.md", "one")
	created := knowledgeTestAPI[Project](t, s, mux, "POST", "/api/projects", map[string]string{"path": root}, 200)
	if !created.CountPending || r.get(existing) == nil || len(r.list()) != 2 {
		t.Fatalf("registration blocked: %+v", created)
	}
	if removed, err := r.remove(created.ID); err != nil || !removed {
		t.Fatalf("remove: %v %v", removed, err)
	}
	for i := 0; i < cap(r.scanSlots); i++ {
		<-r.scanSlots
	}
	fresh, err := r.add(root)
	if err != nil || fresh.DocCount != 1 || fresh.CountPending {
		t.Fatalf("re-add: %+v %v", fresh, err)
	}
	created.DocCount = 99
	if ok, err := r.updateCount(&created, true); err != nil || ok || r.get(fresh.ID).DocCount != 1 {
		t.Fatalf("stale count overwrote re-add: %v %v", ok, err)
	}
}

func TestRegistryCorruptSourceIsPreserved(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "projects.json")
	knowledgeTestFile(t, dir, "projects.json", "{broken")
	r := newRegistry(file)
	if _, err := r.add(t.TempDir()); err == nil {
		t.Fatal("silently replaced malformed registry")
	}
	if data, err := os.ReadFile(file); err != nil || string(data) != "{broken" {
		t.Fatalf("lost registry: %q %v", data, err)
	}
}

func TestCopyCannotRecurseIntoDestination(t *testing.T) {
	root := t.TempDir()
	knowledgeTestFile(t, root, "folder/file.txt", "unchanged")
	s, mux, id := newTestAPI(t, root)
	rec := callAPI(s, mux, "POST", "/api/projects/"+id+"/fs", `{"op":"copy","from":"folder","to":"folder/duplicate"}`)
	if rec.Code != http.StatusBadRequest || strings.Contains(rec.Body.String(), "target-exists") {
		t.Fatalf("unexpected recursive copy result: %d %s", rec.Code, rec.Body)
	}
	if _, err := os.Stat(filepath.Join(root, "folder", "duplicate")); !os.IsNotExist(err) {
		t.Fatal("unexpected partial destination")
	}
}
