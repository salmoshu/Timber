package main

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sync"
)

const archLibraryFile = ".timber/arch/diagrams.json"
const archLibraryLimit = 32 * 1024 * 1024

var archLibraryWrites sync.Mutex

func (s *server) handleReadArchLibrary(w http.ResponseWriter, r *http.Request) {
	p := s.project(w, r)
	if p == nil {
		return
	}
	raw, err := uaReadWorkspaceFile(p.Path, archLibraryFile, archLibraryLimit)
	if errors.Is(err, os.ErrNotExist) {
		writeJSON(w, http.StatusOK, nil)
		return
	}
	if err != nil || !json.Valid([]byte(raw)) {
		writeError(w, http.StatusConflict, "无法读取项目架构图列表")
		return
	}
	writeJSON(w, http.StatusOK, json.RawMessage(raw))
}

func (s *server) handleWriteArchLibrary(w http.ResponseWriter, r *http.Request) {
	p := s.project(w, r)
	if p == nil {
		return
	}
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, archLibraryLimit))
	var shape struct {
		Diagrams []json.RawMessage `json:"diagrams"`
	}
	if err != nil || json.Unmarshal(raw, &shape) != nil || shape.Diagrams == nil {
		writeError(w, http.StatusBadRequest, "架构图列表格式不正确或过大")
		return
	}
	archLibraryWrites.Lock()
	defer archLibraryWrites.Unlock()
	if err := prepareProjectData(p.Path, "arch"); err != nil {
		writeError(w, http.StatusConflict, "无法创建项目架构数据目录")
		return
	}
	dest := filepath.Join(p.Path, filepath.FromSlash(archLibraryFile))
	if _, err := os.Lstat(dest); err == nil {
		if r.Header.Get("If-None-Match") == "*" {
			w.WriteHeader(http.StatusPreconditionFailed)
			return
		}
		// Do not overwrite a link or unreadable pre-existing project file.
		if _, err := uaReadWorkspaceFile(p.Path, archLibraryFile, archLibraryLimit); err != nil {
			writeError(w, http.StatusConflict, "无法安全写入项目架构图列表")
			return
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		writeError(w, http.StatusConflict, "无法安全写入项目架构图列表")
		return
	}
	ensureGitIgnore(p.Path)
	if err := knowledgeAtomicFile(dest, func(w io.Writer) error { _, err := w.Write(raw); return err }); err != nil {
		writeError(w, http.StatusInternalServerError, "无法保存项目架构图列表")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
