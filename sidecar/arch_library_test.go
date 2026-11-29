package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestArchLibraryIsProjectOwnedAndMigrationDoesNotOverwrite(t *testing.T) {
	root := uaTestRepo(t)
	s, mux, id := newTestAPI(t, root)
	url := "/api/projects/" + id + "/arch/library"
	if value := knowledgeTestAPI[json.RawMessage](t, s, mux, "GET", url, nil, 200); string(value) != "null" {
		t.Fatalf("missing library should return null: %s", value)
	}
	first := `{"activeId":"first","diagrams":[{"id":"first"}]}`
	request := httptest.NewRequest(http.MethodPut, url, strings.NewReader(first))
	request.Header.Set("X-Timber-Token", s.token)
	recorder := httptest.NewRecorder()
	mux.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusNoContent {
		t.Fatal(recorder.Code, recorder.Body)
	}
	second := httptest.NewRequest(http.MethodPut, url, strings.NewReader(`{"activeId":null,"diagrams":[]}`))
	second.Header.Set("X-Timber-Token", s.token)
	second.Header.Set("If-None-Match", "*")
	rejected := httptest.NewRecorder()
	mux.ServeHTTP(rejected, second)
	if rejected.Code != http.StatusPreconditionFailed {
		t.Fatal(rejected.Code, rejected.Body)
	}
	saved, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(archLibraryFile)))
	if err != nil || string(saved) != first {
		t.Fatalf("first library lost: %s, %v", saved, err)
	}
	if status := knowledgeTestGit(t, root, "status", "--porcelain"); status != "" {
		t.Fatalf("app data leaked into Git status: %s", status)
	}
}
