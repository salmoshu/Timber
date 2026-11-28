package main

import (
	"bufio"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

// Limits bound the size of an index. The workspace shows skipped files and
// notifies the user when the snapshot-wide budget has been reached.
const knowledgeIndexVersion = 1
const knowledgeFileLimit = 768 << 10
const knowledgeSnapshotLimit = 48 << 20
const knowledgeChunkBytes = 4200
const knowledgeChunkLines = 52

type knowledgeStore struct {
	dir       string
	mu        sync.Mutex
	build     chan struct{}
	cacheMu   sync.Mutex
	cache     map[string]*knowledgeSnapshot
	cacheKeys []string
}

func newKnowledgeStore(dir string) *knowledgeStore {
	return &knowledgeStore{dir: dir, build: make(chan struct{}, 1), cache: make(map[string]*knowledgeSnapshot)}
}

type knowledgeRange struct {
	First int `json:"first"`
	Last  int `json:"last"`
	Start int `json:"start"`
	End   int `json:"end"`
}

type knowledgeIndexedFile struct {
	Path   string           `json:"path"`
	OID    string           `json:"oid"`
	Text   string           `json:"text"`
	Ranges []knowledgeRange `json:"ranges"`
}

type knowledgeSnapshot struct {
	Version int                    `json:"version"`
	Commit  string                 `json:"commit"`
	Files   []knowledgeIndexedFile `json:"files"`
	Skipped int                    `json:"skipped"`
	Limited bool                   `json:"limited"`
}

type knowledgeChanges struct {
	Added    int `json:"added"`
	Modified int `json:"modified"`
	Removed  int `json:"removed"`
	Reused   int `json:"reused"`
}

type knowledgeIndexResult struct {
	Commit     string           `json:"commit"`
	FileCount  int              `json:"fileCount"`
	ChunkCount int              `json:"chunkCount"`
	Skipped    int              `json:"skipped"`
	Limited    bool             `json:"limited"`
	Changes    knowledgeChanges `json:"changes"`
}

type knowledgeHead struct {
	Ref    string `json:"ref"`
	Commit string `json:"commit"`
}

func knowledgeIsOID(value string) bool {
	if len(value) != 40 && len(value) != 64 {
		return false
	}
	for _, c := range value {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

func knowledgeTrackRef(ref string) bool {
	return ref == "HEAD" || strings.HasPrefix(ref, "refs/heads/") || strings.HasPrefix(ref, "refs/tags/") ||
		strings.HasPrefix(ref, "refs/remotes/")
}

func knowledgeGitCommand(ctx context.Context, dir string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "GIT_NO_LAZY_FETCH=1", "GIT_OPTIONAL_LOCKS=0", "GIT_TERMINAL_PROMPT=0")
	return cmd
}

func knowledgeGit(ctx context.Context, dir string, timeout time.Duration, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := knowledgeGitCommand(ctx, dir, args...)
	data, err := cmd.Output()
	if err == nil {
		return string(data), nil
	}
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	if exit, ok := err.(*exec.ExitError); ok {
		if message := strings.TrimSpace(string(exit.Stderr)); message != "" {
			return "", errors.New(message)
		}
	}
	return "", err
}

func resolveKnowledgeHead(ctx context.Context, p *Project, ref string) (knowledgeHead, error) {
	if p.Kind == "file" {
		return knowledgeHead{}, errors.New("请选择已经有 Git 提交的工程目录")
	}
	requested := strings.TrimSpace(ref)
	if requested == "" {
		requested = "HEAD"
	}
	if !knowledgeTrackRef(requested) || len(requested) > 512 || strings.ContainsAny(requested, "\x00\r\n") {
		return knowledgeHead{}, errors.New("无效的 Git 分支或标签")
	}
	if requested == "HEAD" {
		if name, err := knowledgeGit(ctx, p.Path, 12*time.Second, "symbolic-ref", "-q", "HEAD"); err == nil {
			if branch := strings.TrimSpace(name); knowledgeTrackRef(branch) {
				requested = branch
			}
		}
	}
	result, err := knowledgeGit(ctx, p.Path, 20*time.Second, "rev-parse", "--verify", "--end-of-options", requested+"^{commit}")
	sha := strings.TrimSpace(result)
	if err != nil || !knowledgeIsOID(sha) {
		if ref != "" && ref != "HEAD" {
			return knowledgeHead{}, fmt.Errorf("无法读取已选版本 %s，请检查该分支是否仍存在", requested)
		}
		return knowledgeHead{}, errors.New("此项目没有可读取的 Git 提交，请先提交至少一次")
	}
	return knowledgeHead{Ref: requested, Commit: sha}, nil
}

func (s *knowledgeStore) snapshotPath(id, commit string) string {
	hash := sha256.Sum256([]byte("v1\x00" + id + "\x00" + commit))
	return filepath.Join(s.dir, "snapshots", hex.EncodeToString(hash[:])+".json.gz")
}

func (s *knowledgeStore) cacheSnapshot(key string, item *knowledgeSnapshot) {
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	if s.cache[key] == nil {
		s.cacheKeys = append(s.cacheKeys, key)
	}
	s.cache[key] = item
	for len(s.cacheKeys) > 2 {
		delete(s.cache, s.cacheKeys[0])
		s.cacheKeys = s.cacheKeys[1:]
	}
}

func (s *knowledgeStore) loadSnapshot(id, commit string) (*knowledgeSnapshot, error) {
	if !knowledgeIsOID(commit) {
		return nil, errors.New("无效的索引版本")
	}
	name := s.snapshotPath(id, commit)
	s.cacheMu.Lock()
	item := s.cache[name]
	s.cacheMu.Unlock()
	if item != nil {
		return item, nil
	}
	file, err := os.Open(name)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	reader, err := gzip.NewReader(file)
	if err != nil {
		return nil, err
	}
	defer reader.Close()
	item = new(knowledgeSnapshot)
	err = json.NewDecoder(io.LimitReader(reader, 8*knowledgeSnapshotLimit)).Decode(item)
	if err != nil {
		return nil, err
	}
	if item.Version != knowledgeIndexVersion || item.Commit != commit {
		return nil, errors.New("索引版本不一致")
	}
	s.cacheSnapshot(name, item)
	return item, nil
}

func knowledgeAtomicFile(name string, write func(io.Writer) error) error {
	if err := os.MkdirAll(filepath.Dir(name), 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(name), ".knowledge-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	writeErr := write(tmp)
	closeErr := tmp.Close()
	if writeErr != nil {
		return writeErr
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(tmp.Name(), name)
}

func (s *knowledgeStore) saveSnapshot(id string, item *knowledgeSnapshot) error {
	name := s.snapshotPath(id, item.Commit)
	err := knowledgeAtomicFile(name, func(w io.Writer) error {
		compressed := gzip.NewWriter(w)
		if err := json.NewEncoder(compressed).Encode(item); err != nil {
			_ = compressed.Close()
			return err
		}
		return compressed.Close()
	})
	if err == nil {
		s.cacheSnapshot(name, item)
	}
	return err
}

var knowledgeExts = func() map[string]bool {
	values := strings.Fields(".md .markdown .mdx .txt .rst .adoc .org .tex .html .xml .svg .c .cc .cpp .cxx .h .hh .hpp .hxx .ipp .inl .s .asm .go .rs .py .pyi .js .mjs .cjs .jsx .ts .tsx .vue .svelte .css .scss .less .java .kt .kts .cs .swift .m .mm .dart .rb .php .lua .zig .cu .cuh .sh .bat .cmd .ps1 .pl .r .jl .sql .proto .graphql .gql .cmake .json .jsonc .yaml .yml .toml .ini .cfg .conf .properties .gradle .mod .tf .service .dockerfile .ipynb")
	out := make(map[string]bool, len(values))
	for _, ext := range values {
		out[ext] = true
	}
	return out
}()

func knowledgeEligible(rel string) bool {
	parts := strings.Split(strings.ToLower(rel), "/")
	for _, part := range parts[:len(parts)-1] {
		switch part {
		case ".git", ".timber", ".entire", ".codex", "node_modules", "dist", "build", "target", "coverage", "vendor", "__pycache__":
			return false
		}
	}
	base := parts[len(parts)-1]
	if base == ".env" || strings.HasPrefix(base, ".env.") || strings.HasSuffix(base, ".min.js") ||
		strings.HasSuffix(base, ".min.css") || base == "package-lock.json" || base == "pnpm-lock.yaml" || base == "yarn.lock" {
		return false
	}
	switch base {
	case "cmakelists.txt", "makefile", "dockerfile", "readme", "changelog", "configure", "gemfile", ".gitignore", ".gitmodules":
		return true
	}
	return knowledgeExts[path.Ext(base)]
}

type knowledgeTreeEntry struct {
	path string
	oid  string
}

func knowledgeTree(ctx context.Context, p *Project, commit string) ([]knowledgeTreeEntry, int, error) {
	prefix, err := knowledgeGit(ctx, p.Path, 20*time.Second, "rev-parse", "--show-prefix")
	if err != nil {
		return nil, 0, fmt.Errorf("无法确定项目在 Git 树中的范围：%w", err)
	}
	prefix = strings.TrimRight(prefix, "\r\n")
	// Do not ask ls-tree to inspect the size of every object. Many engineering
	// repositories track large binary datasets that won't be indexed.
	args := []string{"ls-tree", "-r", "-z", "--full-tree", commit, "--"}
	if prefix != "" {
		args = append(args, ":(top,literal)"+strings.TrimSuffix(prefix, "/"))
	}
	data, err := knowledgeGit(ctx, p.Path, 90*time.Second, args...)
	if err != nil {
		return nil, 0, fmt.Errorf("无法读取本地 Git 文件列表：%w", err)
	}
	tree := []knowledgeTreeEntry{}
	skipped := 0
	for _, record := range strings.Split(data, "\x00") {
		meta, name, ok := strings.Cut(record, "\t")
		if !ok || !strings.HasPrefix(name, prefix) {
			continue
		}
		rel := strings.TrimPrefix(name, prefix)
		fields := strings.Fields(meta)
		if len(fields) != 3 || fields[1] != "blob" || (fields[0] != "100644" && fields[0] != "100755") ||
			!knowledgeIsOID(fields[2]) || !utf8.ValidString(rel) || !knowledgeEligible(rel) {
			skipped++
			continue
		}
		tree = append(tree, knowledgeTreeEntry{path: rel, oid: fields[2]})
	}
	return tree, skipped, nil
}

type knowledgeBlobReader struct {
	cmd    *exec.Cmd
	input  io.WriteCloser
	output *bufio.Reader
}

func openKnowledgeBlobs(ctx context.Context, dir, mode string) (*knowledgeBlobReader, error) {
	cmd := knowledgeGitCommand(ctx, dir, "cat-file", mode)
	in, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		_ = in.Close()
		return nil, err
	}
	if err = cmd.Start(); err != nil {
		_ = in.Close()
		_ = out.Close()
		return nil, err
	}
	return &knowledgeBlobReader{cmd: cmd, input: in, output: bufio.NewReader(out)}, nil
}

func (reader *knowledgeBlobReader) objectSize(entry knowledgeTreeEntry) (int, error) {
	if _, err := io.WriteString(reader.input, entry.oid+"\n"); err != nil {
		return 0, err
	}
	line, err := reader.output.ReadString('\n')
	if err != nil {
		return 0, err
	}
	header := strings.Fields(line)
	if len(header) == 2 && header[0] == entry.oid && header[1] == "missing" {
		return -1, nil
	}
	if len(header) != 3 || header[0] != entry.oid || header[1] != "blob" {
		return 0, fmt.Errorf("Git 对象不可读：%s", entry.path)
	}
	return strconv.Atoi(header[2])
}

func (reader *knowledgeBlobReader) read(entry knowledgeTreeEntry, expected int) ([]byte, error) {
	size, err := reader.objectSize(entry)
	if err != nil {
		return nil, err
	}
	if size != expected {
		return nil, fmt.Errorf("Git 对象大小发生变化：%s", entry.path)
	}
	data := make([]byte, size)
	if _, err := io.ReadFull(reader.output, data); err != nil {
		return nil, err
	}
	if newline, err := reader.output.ReadByte(); err != nil || newline != '\n' {
		return nil, errors.New("读取 Git 文件时遇到不完整数据")
	}
	return data, nil
}

func (reader *knowledgeBlobReader) close() {
	_ = reader.input.Close()
	_ = reader.cmd.Wait()
}

func knowledgeLineStarts(text string) []int {
	if text == "" {
		return nil
	}
	starts := []int{0}
	for i := 0; i < len(text)-1; i++ {
		if text[i] == '\n' {
			starts = append(starts, i+1)
		}
	}
	return starts
}

func knowledgeUTF8Boundary(text string, end int) int {
	for end > 0 && end < len(text) && !utf8.RuneStart(text[end]) {
		end--
	}
	return end
}

func knowledgeRanges(text string) []knowledgeRange {
	starts := append(knowledgeLineStarts(text), len(text))
	last := len(starts) - 1
	ranges := []knowledgeRange{}
	for i := 0; i < last; {
		start, end := starts[i], starts[i+1]
		if end-start > knowledgeChunkBytes {
			for from := start; from < end; {
				to := knowledgeUTF8Boundary(text, min(end, from+knowledgeChunkBytes))
				if strings.TrimSpace(text[from:to]) != "" {
					ranges = append(ranges, knowledgeRange{First: i + 1, Last: i + 1, Start: from, End: to})
				}
				from = to
			}
			i++
			continue
		}
		j := i + 1
		for j < last && j-i < knowledgeChunkLines && starts[j+1]-start <= knowledgeChunkBytes {
			j++
		}
		if strings.TrimSpace(text[start:starts[j]]) != "" {
			ranges = append(ranges, knowledgeRange{First: i + 1, Last: j, Start: start, End: starts[j]})
		}
		if j >= last {
			break
		}
		i = max(i+1, j-min(8, (j-i)/4))
	}
	return ranges
}

func knowledgeIndexStats(current, previous *knowledgeSnapshot) knowledgeIndexResult {
	changes := knowledgeChanges{}
	seen := map[string]string{}
	if previous != nil {
		for _, file := range previous.Files {
			seen[file.Path] = file.OID
		}
	}
	result := knowledgeIndexResult{Commit: current.Commit, FileCount: len(current.Files), Skipped: current.Skipped, Limited: current.Limited}
	for _, file := range current.Files {
		result.ChunkCount += len(file.Ranges)
		switch old := seen[file.Path]; old {
		case "":
			changes.Added++
		case file.OID:
			changes.Reused++
		default:
			changes.Modified++
		}
		delete(seen, file.Path)
	}
	changes.Removed = len(seen)
	result.Changes = changes
	return result
}

func (s *knowledgeStore) indexCommit(ctx context.Context, p *Project, commit, previous string) (knowledgeIndexResult, error) {
	if p.Kind == "file" || !knowledgeIsOID(commit) || (previous != "" && !knowledgeIsOID(previous)) {
		return knowledgeIndexResult{}, errors.New("需要有效的工程和提交版本")
	}
	select {
	case s.build <- struct{}{}:
		defer func() { <-s.build }()
	case <-ctx.Done():
		return knowledgeIndexResult{}, ctx.Err()
	}

	var old *knowledgeSnapshot
	if previous != "" {
		old, _ = s.loadSnapshot(p.ID, previous)
	}
	if existing, err := s.loadSnapshot(p.ID, commit); err == nil {
		return knowledgeIndexStats(existing, old), nil
	}

	resolved, err := knowledgeGit(ctx, p.Path, 20*time.Second, "rev-parse", "--verify", "--end-of-options", commit+"^{commit}")
	if err != nil || strings.TrimSpace(resolved) != commit {
		return knowledgeIndexResult{}, errors.New("无法读取该 Git 提交，请确认提交仍存在于项目所在机器")
	}
	tree, skipped, err := knowledgeTree(ctx, p, commit)
	if err != nil {
		return knowledgeIndexResult{}, err
	}
	reusable := map[string]knowledgeIndexedFile{}
	if old != nil {
		for _, file := range old.Files {
			reusable[file.OID] = file
		}
	}
	objects, err := openKnowledgeBlobs(ctx, p.Path, "--batch-check")
	if err != nil {
		return knowledgeIndexResult{}, fmt.Errorf("无法检查 Git 对象大小：%w", err)
	}
	defer objects.close()
	reader, err := openKnowledgeBlobs(ctx, p.Path, "--batch")
	if err != nil {
		return knowledgeIndexResult{}, fmt.Errorf("无法启动 Git 对象读取：%w", err)
	}
	defer reader.close()
	current := &knowledgeSnapshot{Version: knowledgeIndexVersion, Commit: commit, Files: []knowledgeIndexedFile{}, Skipped: skipped}
	total := 0
	for _, entry := range tree {
		if err := ctx.Err(); err != nil {
			return knowledgeIndexResult{}, err
		}
		file, found := reusable[entry.oid]
		if !found {
			size, err := objects.objectSize(entry)
			if err != nil {
				return knowledgeIndexResult{}, fmt.Errorf("无法检查 Git 文件 %s：%w", entry.path, err)
			}
			if size < 0 {
				return knowledgeIndexResult{}, fmt.Errorf("Git 文件 %s 的对象不在本地，请补齐该提交后重试", entry.path)
			}
			if size == 0 || size > knowledgeFileLimit {
				current.Skipped++
				continue
			}
			if total+size > knowledgeSnapshotLimit {
				current.Skipped++
				current.Limited = true
				continue
			}
			raw, err := reader.read(entry, size)
			if err != nil {
				return knowledgeIndexResult{}, fmt.Errorf("无法读取 Git 文件 %s：%w", entry.path, err)
			}
			plain := string(raw)
			if !utf8.Valid(raw) || strings.IndexByte(plain, 0) >= 0 || strings.HasPrefix(plain, "version https://git-lfs.github.com/spec/") {
				current.Skipped++
				continue
			}
			file = knowledgeIndexedFile{OID: entry.oid, Text: strings.ReplaceAll(plain, "\r\n", "\n")}
			file.Ranges = knowledgeRanges(file.Text)
			if len(file.Ranges) == 0 {
				current.Skipped++
				continue
			}
			reusable[entry.oid] = file
		}
		if total+len(file.Text) > knowledgeSnapshotLimit {
			current.Skipped++
			current.Limited = true
			continue
		}
		file.Path = entry.path
		current.Files = append(current.Files, file)
		total += len(file.Text)
	}
	if err := ctx.Err(); err != nil {
		return knowledgeIndexResult{}, err
	}
	if err := s.saveSnapshot(p.ID, current); err != nil {
		return knowledgeIndexResult{}, err
	}
	return knowledgeIndexStats(current, old), nil
}
