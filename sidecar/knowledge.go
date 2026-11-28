package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"
)

type knowledgePin struct {
	ProjectID  string `json:"projectId"`
	Name       string `json:"name"`
	Ref        string `json:"ref"`
	Commit     string `json:"commit"`
	FileCount  int    `json:"fileCount"`
	ChunkCount int    `json:"chunkCount"`
	Skipped    int    `json:"skipped"`
	Limited    bool   `json:"limited"`
}

type knowledgeBase struct {
	ID        string         `json:"id"`
	Name      string         `json:"name"`
	Sources   []knowledgePin `json:"sources"`
	Revision  int            `json:"revision"`
	CreatedAt time.Time      `json:"createdAt"`
	UpdatedAt time.Time      `json:"updatedAt"`
}

type knowledgeBaseInput struct {
	Name     string         `json:"name"`
	Sources  []knowledgePin `json:"sources"`
	Revision int            `json:"revision"`
}

func (s *server) registerKnowledge(mux *http.ServeMux) {
	if s.registry == nil {
		return
	}
	s.knowledge = newKnowledgeStore(filepath.Join(filepath.Dir(s.registry.file), "knowledge"))
	mux.HandleFunc("GET /api/knowledge/bases", s.auth(s.handleKnowledgeList))
	mux.HandleFunc("POST /api/knowledge/bases", s.auth(s.handleKnowledgeSave))
	mux.HandleFunc("PUT /api/knowledge/bases/{base}", s.auth(s.handleKnowledgeSave))
	mux.HandleFunc("DELETE /api/knowledge/bases/{base}", s.auth(s.handleKnowledgeDelete))
	mux.HandleFunc("POST /api/knowledge/answer", s.auth(s.handleKnowledgeAnswer))
	mux.HandleFunc("GET /api/projects/{id}/knowledge/head", s.auth(s.handleKnowledgeHead))
	mux.HandleFunc("POST /api/projects/{id}/knowledge/index", s.auth(s.handleKnowledgeIndex))
	mux.HandleFunc("GET /api/projects/{id}/knowledge/search", s.auth(s.handleKnowledgeSearch))
	mux.HandleFunc("GET /api/projects/{id}/knowledge/file", s.auth(s.handleKnowledgeFile))
}

func (s *knowledgeStore) basesPath() string { return filepath.Join(s.dir, "bases.json") }

func (s *knowledgeStore) readBases() ([]knowledgeBase, error) {
	list := []knowledgeBase{}
	raw, err := os.ReadFile(s.basesPath())
	if errors.Is(err, os.ErrNotExist) {
		return list, nil
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(raw, &list); err != nil {
		return nil, err
	}
	if list == nil {
		list = []knowledgeBase{}
	}
	return list, nil
}

func (s *knowledgeStore) writeBases(list []knowledgeBase) error {
	return knowledgeAtomicFile(s.basesPath(), func(w io.Writer) error { return json.NewEncoder(w).Encode(list) })
}

func (s *server) handleKnowledgeList(w http.ResponseWriter, _ *http.Request) {
	s.knowledge.mu.Lock()
	defer s.knowledge.mu.Unlock()
	list, err := s.knowledge.readBases()
	if err != nil {
		writeError(w, 500, "无法读取已保存的知识库")
		return
	}
	writeJSON(w, 200, list)
}

func validateKnowledgeBase(input knowledgeBaseInput) error {
	if input.Name == "" || utf8.RuneCountInString(input.Name) > 80 || len(input.Sources) == 0 {
		return errors.New("请填写知识库名称并选择至少一个项目")
	}
	seen := map[string]bool{}
	for _, pin := range input.Sources {
		if pin.ProjectID == "" || len(pin.ProjectID) > 256 || pin.Name == "" || !knowledgeIsOID(pin.Commit) ||
			!knowledgeTrackRef(pin.Ref) || len(pin.Ref) > 512 || pin.FileCount < 0 || pin.ChunkCount < 0 || pin.Skipped < 0 || seen[pin.ProjectID] {
			return errors.New("知识库来源或 Git 版本无效")
		}
		seen[pin.ProjectID] = true
	}
	return nil
}

func (s *server) handleKnowledgeSave(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 512<<10)
	var input knowledgeBaseInput
	if err := readJSON(r, &input); err != nil {
		writeError(w, 400, "无法读取知识库配置")
		return
	}
	input.Name = strings.TrimSpace(input.Name)
	if err := validateKnowledgeBase(input); err != nil {
		writeError(w, 400, err.Error())
		return
	}
	s.knowledge.mu.Lock()
	defer s.knowledge.mu.Unlock()
	list, err := s.knowledge.readBases()
	if err != nil {
		writeError(w, 500, "现有知识库配置无法读取，未写入改动")
		return
	}
	id := r.PathValue("base")
	now := time.Now().UTC()
	item := knowledgeBase{Name: input.Name, Sources: input.Sources, UpdatedAt: now}
	index := -1
	if r.Method == http.MethodPost {
		var key [16]byte
		if _, err := rand.Read(key[:]); err != nil {
			writeError(w, 500, "无法创建知识库标识")
			return
		}
		item.ID, item.CreatedAt, item.Revision = hex.EncodeToString(key[:]), now, 1
	} else {
		for i := range list {
			if list[i].ID == id {
				index = i
				break
			}
		}
		if index < 0 {
			writeError(w, 404, "知识库不存在")
			return
		}
		previous := list[index]
		if input.Revision != previous.Revision {
			writeError(w, 409, "知识库已被更新，请重新打开后重试")
			return
		}
		item.ID, item.CreatedAt, item.Revision = id, previous.CreatedAt, previous.Revision+1
	}
	if index < 0 {
		list = append(list, item)
	} else {
		list[index] = item
	}
	if r.Context().Err() != nil {
		return
	}
	if err := s.knowledge.writeBases(list); err != nil {
		writeError(w, 500, "无法保存知识库")
		return
	}
	writeJSON(w, 200, item)
}

func (s *server) handleKnowledgeDelete(w http.ResponseWriter, r *http.Request) {
	s.knowledge.mu.Lock()
	defer s.knowledge.mu.Unlock()
	list, err := s.knowledge.readBases()
	if err != nil {
		writeError(w, 500, "无法读取知识库")
		return
	}
	for i, item := range list {
		if item.ID != r.PathValue("base") {
			continue
		}
		if err := s.knowledge.writeBases(append(list[:i], list[i+1:]...)); err != nil {
			writeError(w, 500, "无法移除知识库")
			return
		}
		writeJSON(w, 200, map[string]bool{"ok": true})
		return
	}
	writeError(w, 404, "知识库不存在")
}

func (s *server) handleKnowledgeHead(w http.ResponseWriter, r *http.Request) {
	p := s.project(w, r)
	if p == nil {
		return
	}
	result, err := resolveKnowledgeHead(r.Context(), p, r.URL.Query().Get("ref"))
	if err != nil {
		writeError(w, 409, err.Error())
		return
	}
	writeJSON(w, 200, result)
}

func (s *server) handleKnowledgeIndex(w http.ResponseWriter, r *http.Request) {
	p := s.project(w, r)
	if p == nil {
		return
	}
	var input struct {
		Commit   string `json:"commit"`
		Previous string `json:"previousCommit"`
	}
	if err := readJSON(r, &input); err != nil {
		writeError(w, 400, "无法读取索引请求")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 8*time.Minute)
	defer cancel()
	result, err := s.knowledge.indexCommit(ctx, p, input.Commit, input.Previous)
	if r.Context().Err() != nil {
		return
	}
	if err != nil {
		writeError(w, 422, fmt.Sprintf("无法索引该提交：%s", err))
		return
	}
	writeJSON(w, 200, result)
}
