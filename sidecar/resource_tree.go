package main

import (
	"container/list"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
)

const (
	resourceTreePageSize       = 200
	resourceTreePageLimit      = 500
	resourceTreeNameLimit      = 200
	resourceTreeCheckLimit     = 256
	resourceTreePathLimit      = 4096
	resourceTreeCacheSlots     = 64
	resourceTreeCacheByteLimit = 32 << 20
)

var errResourceTreePath = errors.New("目录路径超出项目范围或已被排除")

type resourceTreePage struct {
	Mode       string    `json:"mode"`
	Path       string    `json:"path"`
	Children   []DocNode `json:"children"`
	Revision   string    `json:"revision"`
	Offset     int       `json:"offset"`
	NextOffset int       `json:"nextOffset,omitempty"`
	Total      int       `json:"total"`
}

type resourceTreeNames struct {
	Mode      string    `json:"mode"`
	Matches   []DocNode `json:"matches"`
	Revision  string    `json:"revision,omitempty"`
	Truncated bool      `json:"truncated"`
}

type resourceDirectoryEntry struct {
	name, lower string
	directory   bool
}

func (e resourceDirectoryEntry) node(parent string) DocNode {
	path := e.name
	if parent != "" {
		path = parent + "/" + e.name
	}
	node := DocNode{Name: e.name, Path: path, Type: "doc"}
	if e.directory {
		node.Type = "dir"
	} else {
		node.Ext = filepath.Ext(e.lower)
	}
	return node
}

type resourceDirectoryKey struct{ root, relative, filter string }

type resourceDirectorySnapshot struct {
	key      resourceDirectoryKey
	revision string
	entries  []resourceDirectoryEntry
	cost     int
}

// Entries are immutable and cached once per selected directory revision. The
// byte budget and LRU keep readdir sorting from recurring for each page, without
// retaining an unbounded copy of the filesystem across projects and filters.
type resourceDirectoryCache struct {
	mu    sync.Mutex
	used  int
	lru   list.List
	items map[resourceDirectoryKey]*list.Element
}

func (c *resourceDirectoryCache) get(key resourceDirectoryKey, revision string) ([]resourceDirectoryEntry, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	item := c.items[key]
	if item == nil {
		return nil, false
	}
	snapshot := item.Value.(*resourceDirectorySnapshot)
	if snapshot.revision != revision {
		c.remove(item)
		return nil, false
	}
	c.lru.MoveToFront(item)
	return snapshot.entries, true
}

func (c *resourceDirectoryCache) remove(item *list.Element) {
	snapshot := item.Value.(*resourceDirectorySnapshot)
	delete(c.items, snapshot.key)
	c.lru.Remove(item)
	c.used -= snapshot.cost
}

func (c *resourceDirectoryCache) put(key resourceDirectoryKey, revision string, entries []resourceDirectoryEntry, cost int) {
	if cost > resourceTreeCacheByteLimit {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.items == nil {
		c.items = make(map[resourceDirectoryKey]*list.Element)
	}
	if previous := c.items[key]; previous != nil {
		c.remove(previous)
	}
	for c.lru.Len() >= resourceTreeCacheSlots || c.used+cost > resourceTreeCacheByteLimit {
		c.remove(c.lru.Back())
	}
	c.items[key] = c.lru.PushFront(&resourceDirectorySnapshot{key: key, revision: revision, entries: entries, cost: cost})
	c.used += cost
}

func resourceTreeSkipDir(name string) bool {
	if runtime.GOOS == "windows" {
		name = strings.ToLower(name)
	}
	return skipName(name) || strings.EqualFold(name, ".git")
}

func resourceTreeNameAllowed(name string) bool {
	return name != "" && name != "." && name != ".." && !strings.ContainsAny(name, "/\\\x00") &&
		!strings.EqualFold(name, ".git") && (runtime.GOOS != "windows" || !uaAmbiguousWindowsPart(name))
}

func resourceTreeDirectoryParts(relative string) ([]string, error) {
	if relative == "" {
		return nil, nil
	}
	if len(relative) > resourceTreePathLimit || !filepath.IsLocal(filepath.FromSlash(relative)) {
		return nil, errResourceTreePath
	}
	parts := strings.Split(relative, "/")
	for _, part := range parts {
		if !resourceTreeNameAllowed(part) || resourceTreeSkipDir(part) {
			return nil, errResourceTreePath
		}
	}
	return parts, nil
}

func resourceTreeSelector(query url.Values) (string, map[string]bool) {
	if query.Get("all") == "1" {
		return "all", nil
	}
	value := query.Get("exts")
	return "exts=" + value, parseExts(value)
}

func resourceTreeRegularFileProject(p *Project) (DocNode, string, error) {
	if !resourceTreeNameAllowed(p.File) || !filepath.IsLocal(p.File) {
		return DocNode{}, "", errResourceTreePath
	}
	info, err := os.Lstat(filepath.Join(p.Path, p.File))
	if err != nil {
		return DocNode{}, "", err
	}
	if !info.Mode().IsRegular() {
		return DocNode{}, "", errResourceTreePath
	}
	node := resourceDirectoryEntry{name: p.File, lower: strings.ToLower(p.File)}.node("")
	node.Size = info.Size()
	return node, resourceTreeRevision(nil, info), nil
}

func resourceTreeOpenDirectory(p *Project, path string) (*os.File, error) {
	parts, err := resourceTreeDirectoryParts(path)
	if err != nil {
		return nil, err
	}
	return openResourceTreeDirectory(p.Path, parts)
}

func resourceTreeRevision(f *os.File, info os.FileInfo) string {
	return fmt.Sprintf("%x-%x-%s", info.ModTime().UnixNano(), info.Size(), resourceTreeIdentity(f, info))
}

func resourceTreeDirectoryRevision(p *Project, path string) (string, error) {
	if p.Kind == "file" {
		if path != "" {
			return "", errResourceTreePath
		}
		_, revision, err := resourceTreeRegularFileProject(p)
		return revision, err
	}
	f, err := resourceTreeOpenDirectory(p, path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return "", err
	}
	if !info.IsDir() {
		return "", errResourceTreePath
	}
	return resourceTreeRevision(f, info), nil
}

func resourceTreeReadEntries(ctx context.Context, f *os.File, exts map[string]bool) ([]resourceDirectoryEntry, int, error) {
	entries := make([]resourceDirectoryEntry, 0, resourceTreePageSize)
	cost := 512
	for {
		if err := ctx.Err(); err != nil {
			return nil, 0, err
		}
		chunk, err := f.ReadDir(512)
		for _, entry := range chunk {
			name := entry.Name()
			dir := entry.IsDir()
			if !resourceTreeNameAllowed(name) || dir && resourceTreeSkipDir(name) || !dir &&
				(!entry.Type().IsRegular() || exts != nil && !matchesFileType(name, exts)) {
				continue
			}
			lower := strings.ToLower(name)
			entries = append(entries, resourceDirectoryEntry{name, lower, dir})
			cost += 64 + len(name) + len(lower)
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, 0, err
		}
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
	return entries, cost, ctx.Err()
}

func (s *server) resourceTreeSnapshot(ctx context.Context, p *Project, path, filter string, exts map[string]bool) ([]resourceDirectoryEntry, string, error) {
	key := resourceDirectoryKey{p.Path, path, filter}
	for attempt := 0; ; attempt++ {
		f, err := resourceTreeOpenDirectory(p, path)
		if err != nil {
			return nil, "", err
		}
		info, err := f.Stat()
		if err != nil || !info.IsDir() {
			f.Close()
			if err != nil {
				return nil, "", err
			}
			return nil, "", errResourceTreePath
		}
		revision := resourceTreeRevision(f, info)
		if entries, ok := s.resourceTree.get(key, revision); ok {
			f.Close()
			return entries, revision, nil
		}
		entries, cost, err := resourceTreeReadEntries(ctx, f, exts)
		if err != nil {
			f.Close()
			return nil, "", err
		}
		endInfo, statErr := f.Stat()
		sameRevision := statErr == nil && resourceTreeRevision(f, endInfo) == revision
		f.Close()
		if sameRevision {
			s.resourceTree.put(key, revision, entries, cost+len(path)+len(filter))
			return entries, revision, nil
		}
		if attempt == 1 {
			// A continually changing directory still gets a usable page. Do
			// not cache it, and make the next stale-offset request restart.
			return entries, revision, nil
		}
	}
}

func resourceTreePageError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, errResourceTreePath):
		writeError(w, http.StatusBadRequest, errResourceTreePath.Error())
	case errors.Is(err, os.ErrNotExist):
		writeError(w, http.StatusNotFound, "找不到目录或文件")
	case errors.Is(err, os.ErrPermission):
		writeError(w, http.StatusForbidden, "目录不可读")
	case errors.Is(err, context.Canceled):
		return
	default:
		writeError(w, http.StatusInternalServerError, "无法读取项目目录")
	}
}

func resourceTreePageNumber(query url.Values, key string, fallback, minimum int) (int, bool) {
	value := query.Get(key)
	if value == "" {
		return fallback, true
	}
	n, err := strconv.Atoi(value)
	return n, err == nil && n >= minimum
}

func (s *server) handleResourceTreePage(w http.ResponseWriter, r *http.Request, p *Project, query url.Values) {
	path := query.Get("dir")
	focus := query.Get("focus")
	offset, offsetOK := resourceTreePageNumber(query, "offset", 0, 0)
	limit, limitOK := resourceTreePageNumber(query, "limit", resourceTreePageSize, 1)
	if !offsetOK || !limitOK || len(query.Get("revision")) > 200 || len(query.Get("exts")) > resourceTreePathLimit ||
		len(focus) > resourceTreePathLimit || focus == "." || focus == ".." || strings.ContainsAny(focus, "/\\\x00") {
		writeError(w, http.StatusBadRequest, "目录分页参数无效")
		return
	}
	limit = min(limit, resourceTreePageLimit)
	page := resourceTreePage{Mode: "directory", Path: path, Children: make([]DocNode, 0)}
	filter, exts := resourceTreeSelector(query)
	if p.Kind == "file" {
		if path != "" {
			resourceTreePageError(w, errResourceTreePath)
			return
		}
		node, revision, err := resourceTreeRegularFileProject(p)
		if err != nil {
			resourceTreePageError(w, err)
			return
		}
		page.Revision = revision
		if known := query.Get("revision"); known != "" && known != revision {
			offset = 0
		}
		if exts == nil || matchesFileType(node.Name, exts) {
			page.Total = 1
			page.Offset = min(offset, page.Total)
			if page.Offset == 0 {
				page.Children = append(page.Children, node)
			}
		}
		if focus != "" && (page.Total == 0 || focus != node.Name) {
			writeError(w, http.StatusNotFound, "此文件不在当前资源列表中")
			return
		}
		writeJSON(w, http.StatusOK, page)
		return
	}
	entries, revision, err := s.resourceTreeSnapshot(r.Context(), p, path, filter, exts)
	if err != nil {
		resourceTreePageError(w, err)
		return
	}
	if known := query.Get("revision"); known != "" && known != revision {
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
	page.Revision, page.Total = revision, len(entries)
	page.Offset = min(offset, page.Total)
	end := min(page.Offset+limit, page.Total)
	for _, entry := range entries[page.Offset:end] {
		page.Children = append(page.Children, entry.node(path))
	}
	if end < page.Total {
		page.NextOffset = end
	}
	writeJSON(w, http.StatusOK, page)
}

type resourceTreeVersionHint struct {
	Path     string `json:"path"`
	Revision string `json:"revision"`
}

func (s *server) handleResourceTreeChanges(w http.ResponseWriter, r *http.Request) {
	p := s.project(w, r)
	if p == nil {
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 256<<10)
	var request struct {
		Directories []resourceTreeVersionHint `json:"directories"`
	}
	if err := readJSON(r, &request); err != nil || len(request.Directories) > resourceTreeCheckLimit {
		writeError(w, http.StatusBadRequest, "目录变更检查参数无效")
		return
	}
	changed := make([]string, 0)
	checked := make(map[string]bool, len(request.Directories))
	for _, directory := range request.Directories {
		if r.Context().Err() != nil {
			return
		}
		if _, err := resourceTreeDirectoryParts(directory.Path); err != nil || len(directory.Revision) > 200 {
			writeError(w, http.StatusBadRequest, "目录变更检查参数无效")
			return
		}
		if checked[directory.Path] {
			continue
		}
		checked[directory.Path] = true
		// Open and stat only the named folder; never enumerate its contents
		// during an idle check. A removed or unreadable folder also changed.
		revision, err := resourceTreeDirectoryRevision(p, directory.Path)
		if err != nil || directory.Revision != revision {
			changed = append(changed, directory.Path)
		}
	}
	writeJSON(w, http.StatusOK, map[string][]string{"changed": changed})
}

func findResourceTreeNames(ctx context.Context, p *Project, needle string, exts map[string]bool) (resourceTreeNames, error) {
	result := resourceTreeNames{Mode: "name-search", Matches: make([]DocNode, 0)}
	if err := ctx.Err(); err != nil {
		return result, err
	}
	if needle == "" {
		return result, nil
	}
	if p.Kind == "file" {
		node, _, err := resourceTreeRegularFileProject(p)
		if err != nil {
			return result, err
		}
		if (exts == nil || matchesFileType(node.Name, exts)) && strings.Contains(strings.ToLower(node.Name), needle) {
			result.Matches = append(result.Matches, node)
		}
		return result, nil
	}
	pending := []string{""}
	for len(pending) > 0 && !result.Truncated {
		if err := ctx.Err(); err != nil {
			return result, err
		}
		i := len(pending) - 1
		path := pending[i]
		pending = pending[:i]
		f, err := resourceTreeOpenDirectory(p, path)
		if err != nil {
			if path == "" {
				return result, err
			}
			continue
		}
		prefix := ""
		if path != "" {
			prefix = strings.ToLower(path) + "/"
		}
		stackStart := len(pending)
		for !result.Truncated && ctx.Err() == nil {
			chunk, readErr := f.ReadDir(512)
			for _, entry := range chunk {
				name := entry.Name()
				if !resourceTreeNameAllowed(name) {
					continue
				}
				if entry.IsDir() {
					if !resourceTreeSkipDir(name) && len(prefix)+len(name) <= resourceTreePathLimit {
						pending = append(pending, resourceDirectoryEntry{name: name, directory: true}.node(path).Path)
					}
					continue
				}
				if !entry.Type().IsRegular() || exts != nil && !matchesFileType(name, exts) {
					continue
				}
				lower := strings.ToLower(name)
				if !strings.Contains(prefix+lower, needle) {
					continue
				}
				if len(result.Matches) == resourceTreeNameLimit {
					result.Truncated = true
					break
				}
				result.Matches = append(result.Matches, resourceDirectoryEntry{name: name, lower: lower}.node(path))
			}
			if readErr != nil {
				if readErr != io.EOF && path == "" {
					f.Close()
					return result, readErr
				}
				break
			}
		}
		f.Close()
		// Prefer a predictable folder order without materializing a metadata
		// record for every non-matching file in a large directory.
		sort.Sort(sort.Reverse(sort.StringSlice(pending[stackStart:])))
	}
	sort.Slice(result.Matches, func(i, j int) bool { return result.Matches[i].Path < result.Matches[j].Path })
	return result, ctx.Err()
}

func (s *server) handleResourceTreeNames(w http.ResponseWriter, r *http.Request, p *Project, query url.Values) {
	needle := strings.ToLower(strings.ReplaceAll(strings.TrimSpace(query.Get("nameQuery")), "\\", "/"))
	if len(needle) > 512 || len(query.Get("exts")) > resourceTreePathLimit {
		writeError(w, http.StatusBadRequest, "文件名查询过长")
		return
	}
	_, exts := resourceTreeSelector(query)
	result, err := findResourceTreeNames(r.Context(), p, needle, exts)
	if err != nil {
		resourceTreePageError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, result)
}
