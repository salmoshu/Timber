package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

// Only the inputs of Timber's bounded static analyzer determine whether its
// preview is out of date. A dirty Git worktree can already be fully reflected.
func uaWorkspaceFingerprint(files []srcFile, goModule string) string {
	sum := sha256.New()
	fmt.Fprintf(sum, "%d:%s", len(goModule), goModule)
	for _, file := range files {
		fmt.Fprintf(sum, "%d:%s:%d:", len(file.path), file.path, len(file.content))
		_, _ = sum.Write(file.content)
	}
	return hex.EncodeToString(sum.Sum(nil))
}

func (s *server) handleUAWorkspaceFreshness(w http.ResponseWriter, r *http.Request) {
	project := s.project(w, r)
	if project == nil {
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	if project.Kind == "file" {
		writeError(w, 400, "请选择项目目录")
		return
	}
	query := r.URL.Query()
	fingerprint := query.Get("fingerprint")
	analyzedAt, timeErr := time.Parse(time.RFC3339Nano, query.Get("analyzedAt"))
	if fingerprint == "" && timeErr != nil || fingerprint != "" && (len(fingerprint) != sha256.Size*2 || !knowledgeIsOID(fingerprint)) {
		writeError(w, 400, "缺少有效的图谱分析记录")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 6*time.Second)
	defer cancel()
	files, _, err := uaQuickReadSources(ctx, project.Path)
	if err != nil {
		writeError(w, 503, "暂时无法检查图谱是否同步")
		return
	}
	var outdated bool
	if fingerprint != "" {
		outdated = fingerprint != uaWorkspaceFingerprint(files, uaQuickGoModule(project.Path))
	} else {
		// Older caches have only a timestamp rounded to whole seconds. Flag
		// positive evidence of changes, without treating the HEAD diff as age.
		cutoff := analyzedAt.Add(time.Second)
		changedAfter := func(rel string) bool {
			info, err := os.Lstat(filepath.Join(project.Path, filepath.FromSlash(rel)))
			return err == nil && info.Mode().IsRegular() && info.ModTime().After(cutoff)
		}
		outdated = len(files) == 0 || changedAfter("go.mod")
		for _, file := range files {
			if outdated || ctx.Err() != nil {
				break
			}
			outdated = changedAfter(file.path)
		}
	}
	if ctx.Err() != nil {
		writeError(w, 503, "暂时无法检查图谱是否同步")
		return
	}
	writeJSON(w, 200, map[string]bool{"outdated": outdated})
}
