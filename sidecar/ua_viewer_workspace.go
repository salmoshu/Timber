package main

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
	"unicode/utf8"
)

var errUAWorkspaceLink = errors.New("此路径不是工作区内的普通文件")

func uaWorkspaceGitName(part string) bool {
	return strings.EqualFold(strings.TrimRight(part, " ."), ".git")
}

func uaAmbiguousWindowsPart(part string) bool {
	// IsLocal may accept device aliases with an extension on some Windows
	// versions. Reject those consistently by checking the bare name too.
	base, _, _ := strings.Cut(part, ".")
	base = strings.TrimRight(base, " ")
	return strings.ContainsAny(part, `<>"|?*`) || strings.TrimRight(part, " .") != part ||
		base != "" && !filepath.IsLocal(base)
}

func uaWorkspacePath(input string) string {
	canonical := uaPath(input)
	if canonical == "" || !filepath.IsLocal(filepath.FromSlash(canonical)) {
		return ""
	}
	for _, part := range strings.Split(canonical, "/") {
		// .git can also be a regular file in linked worktrees. It is not source.
		// Reject ambiguous Windows filename aliases before opening anything.
		if uaWorkspaceGitName(part) || runtime.GOOS == "windows" && uaAmbiguousWindowsPart(part) {
			return ""
		}
	}
	return canonical
}

func uaReadWorkspaceFile(root, path string, maxBytes int) (string, error) {
	if path == "" || uaWorkspacePath(path) != path {
		return "", errUAWorkspaceLink
	}
	file, err := uaOpenWorkspaceFile(root, strings.Split(path, "/"))
	if err != nil {
		return "", err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() {
		return "", errUAWorkspaceLink
	}
	if info.Size() > int64(maxBytes) {
		return "", errUALargeBlob
	}
	// A working file can grow between Stat and Read. Bound both checks.
	raw, err := io.ReadAll(io.LimitReader(file, int64(maxBytes)+1))
	if err != nil {
		return "", err
	}
	if len(raw) > maxBytes {
		return "", errUALargeBlob
	}
	if !utf8.Valid(raw) || bytes.IndexByte(raw, 0) >= 0 || bytes.HasPrefix(raw, []byte("version https://git-lfs.github.com/spec/")) {
		return "", errUANotText
	}
	return string(raw), nil
}

func uaExternalWorkspaceGraph(p *Project) (uaViewerGraph, bool, error) {
	for _, dir := range uaArtifactFolders {
		file := dir + uaGraphFile
		raw, err := uaReadWorkspaceFile(p.Path, file, knowledgeGraphLimit)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return uaViewerGraph{}, false, errors.New("无法读取工作区中的图谱，文件可能过大或不是普通文本文件")
		}
		graph, analysis, err := uaSanitizeGraphPaths(strings.TrimPrefix(raw, "\uFEFF"), uaWorkspacePath)
		if err != nil {
			return uaViewerGraph{}, false, err
		}
		config, _ := uaReadWorkspaceFile(p.Path, dir+"config.json", uaGraphConfigLimit)
		return uaViewerGraph{
			AnalysisCommit: analysis, GraphPath: file, Language: uaGraphLanguage(strings.TrimPrefix(config, "\uFEFF")),
			SourceAvailable: true, Origin: "understand-anything", Graph: graph,
		}, true, nil
	}
	// A user may run /understand-domain without /understand. The Viewer
	// still needs its primary graph endpoint, so it can load the domain
	// graph in both places. A real structural graph always takes priority.
	for _, dir := range uaArtifactFolders {
		file := dir + uaDomainFile
		raw, err := uaReadWorkspaceFile(p.Path, file, knowledgeGraphLimit)
		if err != nil {
			continue
		}
		domain, analysis := uaReadDomainGraph(raw)
		if domain == nil {
			continue
		}
		config, _ := uaReadWorkspaceFile(p.Path, dir+"config.json", uaGraphConfigLimit)
		return uaViewerGraph{
			AnalysisCommit: analysis, GraphPath: file, Language: uaGraphLanguage(strings.TrimPrefix(config, "\uFEFF")),
			SourceAvailable: true, Origin: "understand-anything", DomainGraph: domain,
		}, true, nil
	}
	return uaViewerGraph{}, false, nil
}

func (s *server) handleUAWorkspaceGraph(w http.ResponseWriter, r *http.Request) {
	p := s.project(w, r)
	if p == nil {
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	if p.Kind == "file" {
		writeError(w, 400, "请选择项目目录")
		return
	}
	domainSource := r.URL.Query().Get("domainSource")
	preferGenerated := r.URL.Query().Get("structureSource") == "timber"
	if domainSource != "" && domainSource != uaDomainExternal && domainSource != uaDomainTimber {
		writeError(w, 400, "不支持的业务图来源")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	graph, found, err := uaExternalWorkspaceGraph(p)
	if preferGenerated || !found && err == nil {
		if cached, ok := uaCachedWorkspaceGraph(p, s.uaWorkspaceCachePath(p)); ok {
			if found {
				uaAttachWorkspaceViewerExtras(ctx, p, &graph)
				cached.DomainGraph = graph.DomainGraph
			}
			s.uaSelectWorkspaceDomain(p, &cached, domainSource)
			uaAttachCachedWorkspaceLessons(ctx, p, &cached)
			cached.DiffOverlay = uaBuildDiffOverlay(ctx, p, cached, true)
			writeJSON(w, 200, cached)
			return
		}
	}
	switch {
	case err != nil:
		writeError(w, 422, err.Error())
	case found:
		uaAttachWorkspaceViewerExtras(ctx, p, &graph)
		s.uaSelectWorkspaceDomain(p, &graph, domainSource)
		graph.DiffOverlay = uaBuildDiffOverlay(ctx, p, graph, true)
		writeJSON(w, 200, graph)
	default:
		generated := uaViewerGraph{Language: "zh", SourceAvailable: true, Origin: uaDomainTimber}
		s.uaSelectWorkspaceDomain(p, &generated, domainSource)
		if generated.DomainGraph != nil {
			generated.Graph = generated.DomainGraph
			generated.GraphPath = uaProjectFolder + uaDomainFile
			generated.DiffOverlay = uaBuildDiffOverlay(ctx, p, generated, true)
			writeJSON(w, 200, generated)
			return
		}
		writeError(w, 404, "当前工作区没有 Understand-Anything 图谱")
	}
}

func (s *server) handleUAWorkspaceSource(w http.ResponseWriter, r *http.Request) {
	p := s.project(w, r)
	if p == nil {
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	file := r.URL.Query().Get("path")
	if p.Kind == "file" || file == "" || uaWorkspacePath(file) != file {
		writeError(w, 400, "需要相对于工作区的源码路径")
		return
	}
	text, err := uaReadWorkspaceFile(p.Path, file, uaSourceLimit)
	switch {
	case errors.Is(err, os.ErrNotExist), errors.Is(err, errUAWorkspaceLink):
		writeError(w, 404, "工作区中没有可预览的此文件")
	case errors.Is(err, errUALargeBlob):
		writeError(w, 413, err.Error())
	case errors.Is(err, errUANotText):
		writeError(w, 415, err.Error())
	case err != nil:
		writeError(w, 422, "无法读取工作区中的此文件")
	default:
		writeJSON(w, 200, makeUAViewerSource(file, text))
	}
}
