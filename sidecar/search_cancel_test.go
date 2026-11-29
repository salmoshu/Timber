package main

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestResourceContentSearchCancellationAndScanScope(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{"src", "release-v1", "node_modules"} {
		if err := os.Mkdir(filepath.Join(root, name), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for file, contents := range map[string]string{
		"src/main.ts":       "// title\r\nconst 配置 = true\n",
		"src/binary.ts":     "\x00配置\x00",
		"release-v1/out.ts": "配置",
		"node_modules/x.ts": "配置",
	} {
		if err := os.WriteFile(filepath.Join(root, filepath.FromSlash(file)), []byte(contents), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	s, mux, id := newTestAPI(t, root)
	url := "/api/projects/" + id + "/search?q=%E9%85%8D%E7%BD%AE&exts=.ts"
	response := callAPI(s, mux, "GET", url, "")
	var result struct {
		Files []SearchFileResult `json:"files"`
	}
	if response.Code != 200 || json.Unmarshal(response.Body.Bytes(), &result) != nil ||
		len(result.Files) != 1 || result.Files[0].Path != "src/main.ts" ||
		len(result.Files[0].Matches) != 1 || result.Files[0].Matches[0].Line != 2 {
		t.Fatalf("unexpected search scope or line numbers: %d %s", response.Code, response.Body)
	}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	req := httptest.NewRequest("GET", url, nil).WithContext(ctx)
	req.Header.Set("X-Timber-Token", s.token)
	stopped := httptest.NewRecorder()
	mux.ServeHTTP(stopped, req)
	if stopped.Body.Len() != 0 {
		t.Fatalf("canceled search continued to an HTTP response: %s", stopped.Body)
	}
}
