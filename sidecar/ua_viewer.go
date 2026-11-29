package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"path"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	uaGraphFile        = "knowledge-graph.json"
	uaGraphConfigLimit = 64 << 10
	uaSourceLimit      = 1 << 20
)

var (
	errUAMissingBlob = errors.New("未找到文件")
	errUANotBlob     = errors.New("此路径不是普通 Git 文件")
	errUALargeBlob   = errors.New("文件过大，无法在图谱中查看")
	errUANotText     = errors.New("此文件不是可预览的 UTF-8 文本")
)

type uaViewerGraph struct {
	ArtifactCommit  string                     `json:"artifactCommit"`
	AnalysisCommit  string                     `json:"analysisCommit"`
	GraphPath       string                     `json:"graphPath"`
	Language        string                     `json:"language"`
	SourceAvailable bool                       `json:"sourceAvailable"`
	Origin          string                     `json:"origin,omitempty"`
	Graph           map[string]json.RawMessage `json:"graph"`
	DomainGraph     map[string]json.RawMessage `json:"domainGraph,omitempty"`
	DomainOrigin    string                     `json:"domainOrigin,omitempty"`
	DomainSources   []string                   `json:"domainSources,omitempty"`
	CodeLessons     *uaCodeLessons             `json:"codeLessons,omitempty"`
	DiffOverlay     *uaDiffOverlay             `json:"diffOverlay,omitempty"`
}

type uaViewerSource struct {
	Path      string `json:"path"`
	Language  string `json:"language"`
	Content   string `json:"content"`
	SizeBytes int    `json:"sizeBytes"`
	LineCount int    `json:"lineCount"`
}

func (s *server) registerUAViewer(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/projects/{id}/ua/graph", s.auth(s.handleUAViewerGraph))
	mux.HandleFunc("GET /api/projects/{id}/ua/source", s.auth(s.handleUAViewerSource))
	mux.HandleFunc("GET /api/projects/{id}/ua/workspace/graph", s.auth(s.handleUAWorkspaceGraph))
	mux.HandleFunc("GET /api/projects/{id}/ua/workspace/freshness", s.auth(s.handleUAWorkspaceFreshness))
	mux.HandleFunc("GET /api/projects/{id}/ua/workspace/source", s.auth(s.handleUAWorkspaceSource))
	mux.HandleFunc("POST /api/projects/{id}/ua/workspace/generate", s.auth(s.handleUAWorkspaceGenerate))
	mux.HandleFunc("POST /api/projects/{id}/ua/workspace/domain/generate", s.auth(s.handleUAWorkspaceDomainGenerate))
}

func uaGit(ctx context.Context, project *Project, args ...string) (string, error) {
	// Replaced objects would make the same commit ID refer to different code.
	return knowledgeGit(ctx, project.Path, 15*time.Second, append([]string{"--no-replace-objects"}, args...)...)
}

func uaValidRef(ref string) bool {
	// Branch and tag names (both short and full) and SHAs are enough for the
	// version picker. Never pass Git revision expressions or options through.
	return ref != "" && len(ref) <= 512 && ref != "@" && !strings.HasPrefix(ref, "-") &&
		!strings.Contains(ref, "..") && !strings.Contains(ref, "@{") &&
		!strings.ContainsAny(ref, "~^:?*[\\") &&
		strings.IndexFunc(ref, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }) < 0
}

func uaResolveCommit(ctx context.Context, project *Project, ref string) string {
	out, err := uaGit(ctx, project, "rev-parse", "--verify", "--end-of-options", ref+"^{commit}")
	oid := strings.TrimSpace(out)
	if err != nil || !knowledgeIsOID(oid) {
		return ""
	}
	return oid
}

func uaScopePrefix(ctx context.Context, project *Project) (string, error) {
	prefix, err := uaGit(ctx, project, "rev-parse", "--show-prefix")
	return strings.TrimRight(prefix, "\r\n"), err
}

func uaPath(input string) string {
	if len(input) > 4096 || strings.ContainsRune(input, ':') || strings.IndexFunc(input, unicode.IsControl) >= 0 {
		return ""
	}
	return knowledgeGraphSourcePath(input)
}

type uaTreeObject struct {
	mode string
	kind string
	oid  string
}

// uaTreeObjects uses literal paths and accepts only exact names within this
// project's Git prefix. It doesn't search or read any working-tree file.
func uaTreeObjects(ctx context.Context, project *Project, commit, prefix string, names ...string) (map[string]uaTreeObject, error) {
	args := []string{"--literal-pathspecs", "ls-tree", "-z", "--full-tree", commit, "--"}
	wanted := make(map[string]string, len(names))
	for _, name := range names {
		full := prefix + name
		wanted[full] = name
		args = append(args, full)
	}
	raw, err := uaGit(ctx, project, args...)
	if err != nil {
		return nil, err
	}
	objects := make(map[string]uaTreeObject, len(names))
	for _, entry := range strings.Split(raw, "\x00") {
		metadata, name, ok := strings.Cut(entry, "\t")
		rel, requested := wanted[name]
		if !ok || !requested {
			continue
		}
		fields := strings.Fields(metadata)
		if len(fields) == 3 && knowledgeIsOID(fields[2]) {
			objects[rel] = uaTreeObject{mode: fields[0], kind: fields[1], oid: fields[2]}
		}
	}
	return objects, nil
}

func uaReadBlob(ctx context.Context, project *Project, obj uaTreeObject, maxBytes int) (string, error) {
	if obj.oid == "" {
		return "", errUAMissingBlob
	}
	if obj.kind != "blob" || (obj.mode != "100644" && obj.mode != "100755") {
		return "", errUANotBlob
	}
	sizeText, err := uaGit(ctx, project, "cat-file", "-s", obj.oid)
	if err != nil {
		return "", err
	}
	size, err := strconv.Atoi(strings.TrimSpace(sizeText))
	if err != nil || size < 0 || size > maxBytes {
		return "", errUALargeBlob
	}
	data, err := uaGit(ctx, project, "cat-file", "blob", obj.oid)
	if err != nil {
		return "", err
	}
	if len(data) != size {
		return "", errors.New("Git 文件大小不一致")
	}
	if !utf8.ValidString(data) || strings.ContainsRune(data, 0) || strings.HasPrefix(data, "version https://git-lfs.github.com/spec/") {
		return "", errUANotText
	}
	return data, nil
}

func uaSanitizeGraph(raw string) (map[string]json.RawMessage, string, error) {
	return uaSanitizeGraphPaths(raw, uaPath)
}

func uaSanitizeGraphPaths(raw string, normalizePath func(string) string) (map[string]json.RawMessage, string, error) {
	var graph map[string]json.RawMessage
	if err := json.Unmarshal([]byte(raw), &graph); err != nil || graph == nil {
		return nil, "", errors.New("图谱不是有效的 JSON 对象")
	}

	var ver string
	var project struct {
		Name          string          `json:"name"`
		GitCommitHash json.RawMessage `json:"gitCommitHash"`
	}
	if json.Unmarshal(graph["version"], &ver) != nil || strings.TrimSpace(ver) == "" ||
		json.Unmarshal(graph["project"], &project) != nil || strings.TrimSpace(project.Name) == "" {
		return nil, "", errors.New("图谱缺少版本或项目信息")
	}

	var nodes []json.RawMessage
	if err := json.Unmarshal(graph["nodes"], &nodes); err != nil || len(nodes) == 0 {
		return nil, "", errors.New("图谱没有可显示的节点")
	}
	for _, key := range []string{"edges", "layers", "tour"} {
		var entries []json.RawMessage
		if len(graph[key]) == 0 && key != "edges" {
			graph[key] = json.RawMessage("[]")
			continue
		}
		if json.Unmarshal(graph[key], &entries) != nil || entries == nil {
			return nil, "", errors.New("图谱关系、分层或导览格式无效")
		}
	}
	for i, value := range nodes {
		var node map[string]json.RawMessage
		if err := json.Unmarshal(value, &node); err != nil || node == nil {
			return nil, "", errors.New("图谱节点格式无效")
		}
		if candidate, ok := node["filePath"]; ok {
			var file string
			if json.Unmarshal(candidate, &file) != nil {
				file = ""
			}
			if clean := normalizePath(file); clean == "" {
				delete(node, "filePath")
			} else if clean != file {
				node["filePath"], _ = json.Marshal(clean)
			} else {
				continue
			}
			// Preserve any extra node metadata used by the upstream renderer.
			nodes[i], _ = json.Marshal(node)
		}
	}
	graph["nodes"], _ = json.Marshal(nodes)

	var commit string
	_ = json.Unmarshal(project.GitCommitHash, &commit)
	commit = strings.ToLower(strings.TrimSpace(commit))
	if !knowledgeIsOID(commit) {
		commit = ""
	}
	return graph, commit, nil
}

func uaGraphLanguage(raw string) string {
	var config struct {
		Language string `json:"outputLanguage"`
	}
	if json.Unmarshal([]byte(raw), &config) == nil {
		locale := strings.TrimSpace(config.Language)
		if len(locale) <= 32 && locale != "" && strings.IndexFunc(locale, func(r rune) bool {
			return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-')
		}) < 0 {
			return locale
		}
	}
	return "zh"
}

func (s *server) handleUAViewerGraph(w http.ResponseWriter, r *http.Request) {
	p := s.project(w, r)
	if p == nil {
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	if p.Kind == "file" {
		writeError(w, 400, "请选择 Git 项目目录")
		return
	}
	ref := strings.TrimSpace(r.URL.Query().Get("ref"))
	if ref == "" {
		ref = "HEAD"
	}
	if !uaValidRef(ref) {
		writeError(w, 400, "无效的 Git 版本")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	commit := uaResolveCommit(ctx, p, ref)
	if commit == "" {
		writeError(w, 422, "无法读取所选 Git 提交")
		return
	}
	prefix, err := uaScopePrefix(ctx, p)
	if err != nil {
		writeError(w, 422, "无法确定此项目的 Git 目录范围")
		return
	}

	var names []string
	for _, folder := range uaArtifactFolders {
		for _, name := range []string{uaGraphFile, uaDomainFile, uaLessonsFile, "config.json"} {
			names = append(names, folder+name)
		}
	}
	objects, err := uaTreeObjects(ctx, p, commit, prefix, names...)
	if err != nil {
		writeError(w, 422, "无法读取所选提交的图谱文件")
		return
	}
	var dir, file, analysis string
	var graph map[string]json.RawMessage
	for _, folder := range uaArtifactFolders {
		candidate := folder + uaGraphFile
		if _, ok := objects[candidate]; !ok {
			continue
		}
		raw, err := uaReadBlob(ctx, p, objects[candidate], knowledgeGraphLimit)
		if err != nil {
			writeError(w, 422, "无法读取所选提交的图谱，文件可能过大或不可用")
			return
		}
		graph, analysis, err = uaSanitizeGraph(raw)
		if err != nil {
			writeError(w, 422, err.Error())
			return
		}
		dir, file = folder, candidate
		break
	}
	var domain map[string]json.RawMessage
	var domainAnalysis string
	for _, folder := range uaArtifactFolders {
		if dir != "" && dir != folder {
			continue
		}
		candidate := folder + uaDomainFile
		raw, err := uaReadBlob(ctx, p, objects[candidate], knowledgeGraphLimit)
		if err != nil {
			continue
		}
		domain, domainAnalysis = uaReadDomainGraph(raw)
		if domain == nil {
			continue
		}
		if graph == nil {
			dir, file, analysis = folder, candidate, domainAnalysis
		}
		break
	}
	if graph == nil && domain == nil {
		writeError(w, 404, "所选提交没有 Understand-Anything 图谱，请先生成并提交图谱")
		return
	}
	available := analysis != "" && (analysis == commit || uaResolveCommit(ctx, p, analysis) == analysis)
	config, _ := uaReadBlob(ctx, p, objects[dir+"config.json"], uaGraphConfigLimit)
	item := uaViewerGraph{
		ArtifactCommit: commit, AnalysisCommit: analysis, GraphPath: file,
		Language: uaGraphLanguage(config), SourceAvailable: available, Graph: graph,
	}
	uaAttachGitViewerExtras(ctx, p, &item, prefix, domain, domainAnalysis, objects[dir+uaLessonsFile])
	if item.DomainGraph != nil {
		item.DomainOrigin = uaDomainExternal
		item.DomainSources = []string{uaDomainExternal}
	}
	item.DiffOverlay = uaBuildDiffOverlay(ctx, p, item, false)
	writeJSON(w, 200, item)
}

var uaSourceLanguages = map[string]string{
	".bash": "bash", ".c": "c", ".cc": "cpp", ".cpp": "cpp", ".cxx": "cpp", ".cs": "csharp",
	".css": "css", ".go": "go", ".h": "c", ".hh": "cpp", ".hpp": "cpp", ".html": "markup", ".htm": "markup",
	".java": "java", ".js": "javascript", ".jsx": "jsx", ".json": "json", ".kt": "kotlin",
	".mjs": "javascript", ".cjs": "javascript", ".md": "markdown", ".py": "python", ".rb": "ruby",
	".rs": "rust", ".sh": "bash", ".ts": "typescript", ".tsx": "tsx", ".txt": "text",
	".toml": "toml", ".xml": "markup", ".yaml": "yaml", ".yml": "yaml",
}

func (s *server) handleUAViewerSource(w http.ResponseWriter, r *http.Request) {
	p := s.project(w, r)
	if p == nil {
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	query := r.URL.Query()
	commit, file := query.Get("commit"), query.Get("path")
	if p.Kind == "file" || !knowledgeIsOID(commit) || file == "" || uaPath(file) != file {
		writeError(w, 400, "需要完整的 Git 提交号和相对项目路径")
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	if uaResolveCommit(ctx, p, commit) != commit {
		writeError(w, 404, "图谱分析对应的 Git 提交不可用")
		return
	}
	prefix, err := uaScopePrefix(ctx, p)
	if err != nil {
		writeError(w, 422, "无法确定此项目的 Git 目录范围")
		return
	}
	objects, err := uaTreeObjects(ctx, p, commit, prefix, file)
	if err != nil {
		writeError(w, 422, "无法读取图谱分析对应的 Git 文件列表")
		return
	}
	text, err := uaReadBlob(ctx, p, objects[file], uaSourceLimit)
	switch {
	case errors.Is(err, errUAMissingBlob), errors.Is(err, errUANotBlob):
		writeError(w, 404, "分析提交中没有可预览的此文件")
	case errors.Is(err, errUALargeBlob):
		writeError(w, 413, err.Error())
	case errors.Is(err, errUANotText):
		writeError(w, 415, err.Error())
	case err != nil:
		writeError(w, 422, "无法读取分析提交中的此文件")
	default:
		writeJSON(w, 200, makeUAViewerSource(file, text))
	}
}

func makeUAViewerSource(file, text string) uaViewerSource {
	language := uaSourceLanguages[strings.ToLower(path.Ext(file))]
	if language == "" {
		language = "text"
	}
	lineCount := 0
	if text != "" {
		lineCount = 1 + strings.Count(text, "\n") + strings.Count(text, "\r") - strings.Count(text, "\r\n")
	}
	return uaViewerSource{Path: file, Language: language, Content: text, SizeBytes: len(text), LineCount: lineCount}
}
