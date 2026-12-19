package main

import (
	"context"
	"encoding/json"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func writeGitSnapshotFile(t testing.TB, root, name, content string) {
	t.Helper()
	file := filepath.Join(root, filepath.FromSlash(name))
	if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func commitGitSnapshotFixture(t testing.TB, root, message string) string {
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

func TestGitSnapshotRawStreamingAndRanges(t *testing.T) {
	root := t.TempDir()
	if _, err := gitRun(root, 10*time.Second, "init", "-q"); err != nil {
		t.Skip(err)
	}
	payload := strings.Repeat("0123456789", 100000)
	writeGitSnapshotFile(t, root, "网页 资源/data.bin", payload)
	writeGitSnapshotFile(t, root, "网页 资源/site.css", "body{color:red}")
	sha := commitGitSnapshotFixture(t, root, "assets")
	_, mux, id := newTestAPI(t, root)
	base := "/raw/" + id + "/git/" + sha + "/" + url.PathEscape("网页 资源") + "/"
	request := func(method, name, byteRange, tag string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, base+name, nil)
		if byteRange != "" {
			req.Header.Set("Range", byteRange)
		}
		if tag != "" {
			req.Header.Set("If-None-Match", tag)
		}
		response := httptest.NewRecorder()
		mux.ServeHTTP(response, req)
		return response
	}
	header := request("HEAD", "data.bin", "", "")
	if header.Code != 200 || header.Body.Len() != 0 || header.Header().Get("Content-Length") != "1000000" || header.Header().Get("ETag") == "" {
		t.Fatalf("invalid HEAD: %d %v", header.Code, header.Header())
	}
	if rec := request("GET", "data.bin", "bytes=999923-999939", ""); rec.Code != 206 || rec.Body.String() != payload[999923:999940] {
		t.Fatalf("bad range: %d %d", rec.Code, rec.Body.Len())
	}
	if rec := request("GET", "data.bin", "bytes=0-0", ""); rec.Code != 206 || rec.Body.String() != "0" {
		t.Fatalf("bad range probe: %d", rec.Code)
	}
	if rec := request("GET", "data.bin", "", header.Header().Get("ETag")); rec.Code != 304 || rec.Body.Len() != 0 {
		t.Fatalf("bad etag: %d", rec.Code)
	}
	if rec := request("GET", "data.bin", "bytes=1000000-", ""); rec.Code != 416 {
		t.Fatalf("bad invalid range: %d", rec.Code)
	}
	multi := request("GET", "data.bin", "bytes=999980-999989,1-4", "")
	typ, params, err := mime.ParseMediaType(multi.Header().Get("Content-Type"))
	if err != nil || typ != "multipart/byteranges" || multi.Code != http.StatusPartialContent {
		t.Fatalf("failed reverse multipart response: %d %v", multi.Code, err)
	}
	reader := multipart.NewReader(multi.Body, params["boundary"])
	for _, want := range []string{payload[999980:999990], payload[1:5]} {
		part, err := reader.NextPart()
		if err != nil {
			t.Fatal(err)
		}
		got, err := io.ReadAll(part)
		if err != nil || string(got) != want {
			t.Fatalf("wrong range %q, want %q, err %v", got, want, err)
		}
	}
	if rec := request("GET", "site.css", "", ""); rec.Code != 200 || !strings.Contains(rec.Header().Get("Content-Type"), "text/css") || rec.Body.String() != "body{color:red}" {
		t.Fatalf("bad CSS: %d %v", rec.Code, rec.Header())
	}
}

type disconnectedResponse struct{ *httptest.ResponseRecorder }

func (w disconnectedResponse) Write([]byte) (int, error) { return 0, io.ErrClosedPipe }

func TestGitSnapshotMultipartClosesOnDisconnect(t *testing.T) {
	root := t.TempDir()
	if _, err := gitRun(root, 10*time.Second, "init", "-q"); err != nil {
		t.Skip(err)
	}
	writeGitSnapshotFile(t, root, "multi.txt", strings.Repeat("0123456789", 100000))
	sha := commitGitSnapshotFixture(t, root, "ranges")
	blob, err := snapshotBlob(context.Background(), root, sha+":multi.txt")
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodGet, "/raw/multi.txt", nil)
	req.Header.Set("Range", "bytes=999980-999989,1-4")
	rec := httptest.NewRecorder()
	serveSnapshotBlob(disconnectedResponse{rec}, req, blob, sha, "multi.txt")
	if rec.Code != http.StatusPartialContent {
		t.Fatalf("expected multipart response, got %d", rec.Code)
	}
	if _, err := blob.Seek(0, io.SeekStart); err != io.ErrClosedPipe {
		t.Fatalf("a late multipart read can reopen the stream: %v", err)
	}
	if _, err := blob.Read(make([]byte, 1)); err != io.ErrClosedPipe {
		t.Fatalf("reader remained live after response finished: %v", err)
	}
}

func TestSnapshotLimitsCheckedBeforeOpeningBlob(t *testing.T) {
	for _, tc := range []struct {
		size   int64
		ranges string
		status int
	}{
		{maxSnapshotRawBytes + 1, "", http.StatusRequestEntityTooLarge},
		{maxSnapshotRawBytes, "bytes=" + strings.Repeat("0-0,", 8) + "0-0", http.StatusRequestedRangeNotSatisfiable},
		{maxSnapshotRawBytes, "", http.StatusOK},
	} {
		req := httptest.NewRequest(http.MethodHead, "/raw/large.bin", nil)
		req.Header.Set("Range", tc.ranges)
		rec := httptest.NewRecorder()
		blob := &gitBlob{size: tc.size, oid: strings.Repeat("a", 40)}
		serveSnapshotBlob(rec, req, blob, "commit", "large.bin")
		if rec.Code != tc.status || blob.cmd != nil || blob.streamed != 0 {
			t.Fatalf("expected %d without opening a blob, got %d", tc.status, rec.Code)
		}
	}
}

func BenchmarkSnapshotStream(b *testing.B) {
	for _, size := range []struct {
		name string
		mib  int
	}{{"1MiB", 1}, {"16MiB", 16}} {
		b.Run(size.name, func(b *testing.B) {
			root := b.TempDir()
			if _, err := gitRun(root, 10*time.Second, "init", "-q"); err != nil {
				b.Skip(err)
			}
			writeGitSnapshotFile(b, root, "sample.bin", strings.Repeat("a", size.mib<<20))
			sha := commitGitSnapshotFixture(b, root, "asset")
			b.SetBytes(int64(size.mib << 20))
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				blob, err := snapshotBlob(context.Background(), root, sha+":sample.bin")
				if err != nil {
					b.Fatal(err)
				}
				n, err := io.Copy(io.Discard, blob)
				blob.close()
				if err != nil || n != int64(size.mib<<20) {
					b.Fatalf("streamed %d bytes, err %v", n, err)
				}
			}
		})
	}
}
