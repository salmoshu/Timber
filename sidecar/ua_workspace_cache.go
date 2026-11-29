package main

import (
	"context"
	"errors"
	"io"
	"net/http"
	"sync"
	"time"
)

func (s *server) uaWorkspaceCachePath(p *Project) string {
	return s.uaProjectCache(p, uaGraphFile, "ua-previews", knowledgeGraphLimit)
}

func uaCachedWorkspaceGraph(p *Project, cachePath string) (uaViewerGraph, bool) {
	raw, err := readUAProjectCache(p, cachePath, knowledgeGraphLimit)
	if err != nil {
		return uaViewerGraph{}, false
	}
	graph, _, err := uaSanitizeGraphPaths(raw, uaWorkspacePath)
	if err != nil {
		return uaViewerGraph{}, false
	}
	return uaViewerGraph{Language: "zh", SourceAvailable: true, Origin: "timber", GraphPath: uaProjectFolder + uaGraphFile, Graph: graph}, true
}

var uaPreviewInFlight sync.Map
var uaPreviewWorkers = make(chan struct{}, 2)

func (s *server) handleUAWorkspaceGenerate(w http.ResponseWriter, r *http.Request) {
	p := s.project(w, r)
	if p == nil {
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	if p.Kind == "file" {
		writeError(w, 400, "请选择项目目录")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 45*time.Second)
	defer cancel()
	cachePath := s.uaWorkspaceCachePath(p)
	refresh := r.URL.Query().Get("refresh") == "1"
	done := make(chan struct{})
	for {
		// A real graph may have appeared since the viewer first checked.
		if !refresh {
			if _, found, err := uaExternalWorkspaceGraph(p); err != nil {
				writeError(w, 422, err.Error())
				return
			} else if found {
				writeJSON(w, 200, map[string]bool{"ok": true})
				return
			}
			if _, ok := uaCachedWorkspaceGraph(p, cachePath); ok {
				writeJSON(w, 200, map[string]bool{"ok": true})
				return
			}
		}
		prior, busy := uaPreviewInFlight.LoadOrStore(cachePath, done)
		if !busy {
			break
		}
		select {
		case <-prior.(chan struct{}):
			refresh = false
		case <-ctx.Done():
			writeError(w, 503, "等待项目图谱分析超时，请重试")
			return
		}
	}
	defer func() {
		uaPreviewInFlight.Delete(cachePath)
		close(done)
	}()

	select {
	case uaPreviewWorkers <- struct{}{}:
		defer func() { <-uaPreviewWorkers }()
	case <-ctx.Done():
		writeError(w, 503, "等待项目图谱分析超时，请重试")
		return
	}
	if !refresh {
		// A preceding request may have saved its result before we claimed
		// the slot, after the earlier cache check.
		if _, ok := uaCachedWorkspaceGraph(p, cachePath); ok {
			writeJSON(w, 200, map[string]bool{"ok": true})
			return
		}
	}
	data, err := uaBuildWorkspaceGraph(ctx, p)
	if ctx.Err() != nil || errors.Is(err, context.DeadlineExceeded) {
		writeError(w, 503, "项目图谱分析超时或已取消，请重试")
		return
	}
	if err != nil {
		writeError(w, 422, err.Error())
		return
	}
	if len(data) > knowledgeGraphLimit {
		writeError(w, 422, "生成的图谱过大，无法预览")
		return
	}
	if _, _, err := uaSanitizeGraphPaths(string(data), uaWorkspacePath); err != nil {
		writeError(w, 500, "本地分析没有生成有效的图谱")
		return
	}
	if err := writeUAProjectCache(p, cachePath, func(file io.Writer) error {
		_, err := file.Write(data)
		return err
	}); err != nil {
		writeError(w, 500, "无法保存本地图谱预览")
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}
