package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"mime"
	"net/http"
	"net/url"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

var errGitSnapshotRef = errors.New("未找到分支、标签或提交")

func resolveGitSnapshot(ctx context.Context, projectPath, ref string) (string, error) {
	ref = strings.TrimSpace(ref)
	if ref == "" || len(ref) > 512 || strings.HasPrefix(ref, "-") || !isGitRepo(projectPath) {
		return "", errGitSnapshotRef
	}
	out, err := gitRunContext(ctx, projectPath, 15*time.Second, "rev-parse", "--verify", "--end-of-options", ref+"^{commit}")
	if err != nil {
		return "", errGitSnapshotRef
	}
	sha := strings.TrimSpace(out)
	if !shaRe.MatchString(sha) {
		return "", errGitSnapshotRef
	}
	return sha, nil
}

func snapshotRepoPath(p *Project, relative string, directory bool) (string, error) {
	if len(relative) > resourceTreePathLimit || strings.Contains(relative, "\\") {
		return "", errResourceTreePath
	}
	if relative != "" {
		if !filepath.IsLocal(filepath.FromSlash(relative)) {
			return "", errResourceTreePath
		}
		parts := strings.Split(relative, "/")
		for index, part := range parts {
			if !resourceTreeNameAllowed(part) || (directory || index < len(parts)-1) && resourceTreeSkipDir(part) {
				return "", errResourceTreePath
			}
		}
	}
	prefix := repoPrefix(p.Path)
	if relative == "" {
		return prefix, nil
	}
	return prefix + relative, nil
}

func snapshotTreeEntries(ctx context.Context, p *Project, sha, directory string, exts map[string]bool) ([]resourceDirectoryEntry, error) {
	repoDir, err := snapshotRepoPath(p, directory, true)
	if err != nil {
		return nil, err
	}
	args := []string{"ls-tree", "-z", "--full-tree", sha}
	if repoDir != "" {
		args = append(args, "--", strings.TrimSuffix(repoDir, "/")+"/")
	}
	out, err := gitRunContext(ctx, p.Path, 30*time.Second, args...)
	if err != nil {
		return nil, err
	}
	prefix := repoPrefix(p.Path)
	entries := []resourceDirectoryEntry{}
	for _, record := range strings.Split(out, "\x00") {
		if record == "" {
			continue
		}
		meta, repoRel, ok := strings.Cut(record, "\t")
		if !ok {
			continue
		}
		fields := strings.Fields(meta)
		if len(fields) != 3 {
			continue
		}
		mode, kind := fields[0], fields[1]
		if kind != "tree" && (kind != "blob" || mode != "100644" && mode != "100755") {
			continue
		}
		rel := strings.TrimPrefix(repoRel, prefix)
		if prefix != "" && rel == repoRel {
			continue
		}
		name := path.Base(rel)
		if name == "" || name == "." || name == "/" {
			continue
		}
		directory := kind == "tree"
		if !resourceTreeNameAllowed(name) || directory && resourceTreeSkipDir(name) || !directory && exts != nil && !matchesFileType(name, exts) {
			continue
		}
		entries = append(entries, resourceDirectoryEntry{name: name, lower: strings.ToLower(name), directory: directory})
	}
	sort.Slice(entries, func(i, j int) bool {
		a, b := entries[i], entries[j]
		if a.directory != b.directory {
			return a.directory
		}
		if a.lower != b.lower {
			return a.lower < b.lower
		}
		return a.name < b.name
	})
	return entries, nil
}

func (s *server) handleGitResolve(w http.ResponseWriter, r *http.Request) {
	p := s.project(w, r)
	if p == nil {
		return
	}
	if p.Kind == "file" {
		writeError(w, http.StatusBadRequest, "folder-required")
		return
	}
	sha, err := resolveGitSnapshot(r.Context(), p.Path, r.URL.Query().Get("ref"))
	if err != nil {
		writeError(w, http.StatusNotFound, errGitSnapshotRef.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "sha": sha})
}

func (s *server) handleGitSnapshotTree(w http.ResponseWriter, r *http.Request, p *Project, query url.Values) {
	if p.Kind == "file" {
		writeError(w, http.StatusBadRequest, "folder-required")
		return
	}
	sha, err := resolveGitSnapshot(r.Context(), p.Path, query.Get("ref"))
	if err != nil {
		writeError(w, http.StatusNotFound, errGitSnapshotRef.Error())
		return
	}
	_, exts := resourceTreeSelector(query)
	if query.Has("nameQuery") {
		s.handleGitSnapshotNames(w, r, p, query, sha, exts)
		return
	}
	directory := query.Get("dir")
	entries, err := snapshotTreeEntries(r.Context(), p, sha, directory, exts)
	if err != nil {
		resourceTreePageError(w, err)
		return
	}
	offset, offsetOK := resourceTreePageNumber(query, "offset", 0, 0)
	limit, limitOK := resourceTreePageNumber(query, "limit", resourceTreePageSize, 1)
	focus := query.Get("focus")
	if !offsetOK || !limitOK || len(focus) > resourceTreePathLimit || focus == "." || focus == ".." || strings.ContainsAny(focus, "/\\\x00") {
		writeError(w, http.StatusBadRequest, "目录分页参数无效")
		return
	}
	limit = min(limit, resourceTreePageLimit)
	if known := query.Get("revision"); known != "" && known != sha {
		offset = 0
	}
	if focus != "" {
		found := false
		for index, entry := range entries {
			if entry.name == focus {
				offset, found = index/limit*limit, true
				break
			}
		}
		if !found {
			writeError(w, http.StatusNotFound, "此文件或目录不在当前资源列表中")
			return
		}
	}
	page := resourceTreePage{Mode: "directory", Path: directory, Children: make([]DocNode, 0), Revision: sha}
	page.Total = len(entries)
	page.Offset = min(offset, page.Total)
	end := min(page.Offset+limit, page.Total)
	for _, entry := range entries[page.Offset:end] {
		page.Children = append(page.Children, entry.node(directory))
	}
	if end < page.Total {
		page.NextOffset = end
	}
	writeJSON(w, http.StatusOK, page)
}

func (s *server) handleGitSnapshotNames(w http.ResponseWriter, r *http.Request, p *Project, query url.Values, sha string, exts map[string]bool) {
	needle := strings.ToLower(strings.ReplaceAll(strings.TrimSpace(query.Get("nameQuery")), "\\", "/"))
	if len(needle) > 512 || len(query.Get("exts")) > resourceTreePathLimit {
		writeError(w, http.StatusBadRequest, "文件名查询过长")
		return
	}
	result := resourceTreeNames{Mode: "name-search", Matches: []DocNode{}, Revision: sha}
	if needle == "" {
		writeJSON(w, http.StatusOK, result)
		return
	}
	prefix := repoPrefix(p.Path)
	args := []string{"ls-tree", "-r", "-z", "--full-tree", "--name-only", sha}
	if prefix != "" {
		args = append(args, "--", prefix)
	}
	out, err := gitRunContext(r.Context(), p.Path, 45*time.Second, args...)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	for _, repoRel := range strings.Split(out, "\x00") {
		rel := strings.TrimPrefix(repoRel, prefix)
		if rel == "" || prefix != "" && rel == repoRel {
			continue
		}
		parts := strings.Split(rel, "/")
		allowed := true
		for index, part := range parts {
			if !resourceTreeNameAllowed(part) || index < len(parts)-1 && resourceTreeSkipDir(part) {
				allowed = false
				break
			}
		}
		if !allowed || exts != nil && !matchesFileType(rel, exts) || !strings.Contains(strings.ToLower(rel), needle) {
			continue
		}
		if len(result.Matches) == resourceTreeNameLimit {
			result.Truncated = true
			break
		}
		name := path.Base(rel)
		parent := path.Dir(rel)
		if parent == "." {
			parent = ""
		}
		result.Matches = append(result.Matches, resourceDirectoryEntry{name: name, lower: strings.ToLower(name)}.node(parent))
	}
	sort.Slice(result.Matches, func(i, j int) bool { return result.Matches[i].Path < result.Matches[j].Path })
	writeJSON(w, http.StatusOK, result)
}

func (s *server) handleGitSnapshotDoc(w http.ResponseWriter, r *http.Request, p *Project) {
	if p.Kind == "file" {
		writeError(w, http.StatusBadRequest, "folder-required")
		return
	}
	query := r.URL.Query()
	sha, err := resolveGitSnapshot(r.Context(), p.Path, query.Get("ref"))
	if err != nil {
		writeError(w, http.StatusNotFound, errGitSnapshotRef.Error())
		return
	}
	repoRel, err := snapshotRepoPath(p, query.Get("path"), false)
	if err != nil || repoRel == "" {
		writeError(w, http.StatusBadRequest, errResourceTreePath.Error())
		return
	}
	object := sha + ":" + repoRel
	sizeText, err := gitRunContext(r.Context(), p.Path, 15*time.Second, "cat-file", "-s", object)
	if err != nil {
		writeError(w, http.StatusNotFound, "文档不存在于此提交")
		return
	}
	size, parseErr := strconv.ParseInt(strings.TrimSpace(sizeText), 10, 64)
	if parseErr != nil {
		writeError(w, http.StatusInternalServerError, "无法读取文档大小")
		return
	}
	if size > maxDocBytes {
		writeError(w, http.StatusRequestEntityTooLarge, "文档过大（>8MB），暂不支持")
		return
	}
	data, err := gitRunContext(r.Context(), p.Path, 30*time.Second, "cat-file", "blob", object)
	if err != nil {
		writeError(w, http.StatusNotFound, "文档不存在于此提交")
		return
	}
	dataBytes := []byte(data)
	if !utf8.Valid(dataBytes) || bytes.IndexByte(dataBytes, 0) >= 0 {
		writeError(w, http.StatusUnsupportedMediaType, "无法按文本预览此文件，仅支持 UTF-8 文本")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"path": query.Get("path"), "ext": strings.ToLower(strings.TrimPrefix(path.Ext(repoRel), ".")),
		"content": data, "hash": fmt.Sprintf("%x", sha256.Sum256(dataBytes)), "size": size,
		"mtime": "", "revision": sha, "readOnly": true,
	})
}

func (s *server) handleGitSnapshotRaw(w http.ResponseWriter, r *http.Request) {
	p := s.registry.get(r.PathValue("id"))
	if p == nil || p.Kind == "file" {
		writeError(w, http.StatusNotFound, "项目不存在")
		return
	}
	sha, err := resolveGitSnapshot(r.Context(), p.Path, r.PathValue("sha"))
	if err != nil {
		writeError(w, http.StatusNotFound, errGitSnapshotRef.Error())
		return
	}
	repoRel, err := snapshotRepoPath(p, r.PathValue("path"), false)
	if err != nil || repoRel == "" {
		writeError(w, http.StatusBadRequest, errResourceTreePath.Error())
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
	defer cancel()
	blob, err := snapshotBlob(ctx, p.Path, sha+":"+repoRel)
	if err != nil {
		writeError(w, http.StatusNotFound, "文件不存在于此提交")
		return
	}
	serveSnapshotBlob(w, r, blob, sha, repoRel)
}

func serveSnapshotBlob(w http.ResponseWriter, r *http.Request, blob *gitBlob, sha, repoRel string) {
	defer blob.close()
	if blob.size > maxSnapshotRawBytes {
		writeError(w, http.StatusRequestEntityTooLarge, "历史资源超过 256 MiB，暂不支持预览")
		return
	}
	w.Header().Set("ETag", `"`+blob.oid+`"`)
	if r.PathValue("sha") == sha {
		w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	} else {
		w.Header().Set("Cache-Control", "private, no-cache")
	}
	// Avoid spawning an unbounded number of Git readers for reverse-order multipart ranges.
	if strings.Count(r.Header.Get("Range"), ",") >= 8 {
		writeError(w, http.StatusRequestedRangeNotSatisfiable, "请求的范围过多")
		return
	}
	// ServeContent otherwise reads bytes to sniff an unknown type, even on HEAD.
	if r.Method == http.MethodHead && mime.TypeByExtension(path.Ext(repoRel)) == "" {
		w.Header().Set("Content-Type", "application/octet-stream")
	}
	http.ServeContent(w, r, path.Base(repoRel), time.Time{}, blob)
}
