package main

import (
	"context"
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
	"unicode"
)

// Publish immutable snapshots only after the replacement projects.json is durable.
type registry struct {
	mu        sync.RWMutex
	addMu     sync.Mutex
	file      string
	projects  []*Project
	loadErr   error
	scans     map[string]context.CancelFunc
	scanSlots chan struct{}
}

type registryData struct {
	Projects []*Project `json:"projects"`
}

func newRegistry(file string) *registry {
	r := &registry{file: file, scans: make(map[string]context.CancelFunc), scanSlots: make(chan struct{}, 2)}
	data, err := os.ReadFile(file)
	if os.IsNotExist(err) {
		return r
	}
	var disk registryData
	if err == nil {
		err = json.Unmarshal(data, &disk)
	}
	if err == nil {
		for _, p := range disk.Projects {
			if p == nil || p.ID == "" || p.Path == "" {
				err = fmt.Errorf("无效的项目记录")
				break
			}
		}
	}
	if err != nil {
		r.loadErr = fmt.Errorf("无法读取项目列表，已保留原文件: %w", err)
		return r
	}
	r.projects = disk.Projects
	r.mu.Lock()
	for _, p := range r.projects {
		if p.CountPending {
			r.queueCountLocked(*p)
		}
	}
	r.mu.Unlock()
	return r
}

func (r *registry) commitLocked(projects []*Project) error {
	if r.loadErr != nil {
		return r.loadErr
	}
	data, err := json.MarshalIndent(registryData{Projects: projects}, "", "  ")
	if err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(r.file), ".timber-projects-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.Write(data); err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err == nil {
		err = os.Rename(f.Name(), r.file)
	}
	if err == nil {
		r.projects = projects
	}
	return err
}

func cloneProject(p *Project) *Project {
	copy := *p
	return &copy
}

func (r *registry) list() []*Project {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]*Project, len(r.projects))
	for i, p := range r.projects {
		out[i] = cloneProject(p)
	}
	return out
}

func (r *registry) get(id string) *Project {
	r.mu.RLock()
	defer r.mu.RUnlock()
	for _, p := range r.projects {
		if p.ID == id {
			return cloneProject(p)
		}
	}
	return nil
}

// create makes only the explicitly named child of an existing directory. It
// does not reuse existing folders or initialize Git or a template.
func (r *registry) create(parent, name string) (*Project, error) {
	name = strings.TrimSpace(name)
	if name == "" || name == "." || name == ".." || len(name) > 240 || strings.HasSuffix(name, ".") ||
		strings.ContainsAny(name, "<>:\"/\\|?*") || strings.IndexFunc(name, unicode.IsControl) >= 0 {
		return nil, fmt.Errorf("请输入有效的项目名称")
	}
	parent = filepath.Clean(parent)
	if !filepath.IsAbs(parent) {
		return nil, fmt.Errorf("请选择现有的绝对目录作为保存位置")
	}
	info, err := os.Stat(parent)
	if err != nil || !info.IsDir() {
		return nil, fmt.Errorf("保存位置不是可访问的目录")
	}
	dir := filepath.Join(parent, name)
	if err := os.Mkdir(dir, 0o755); err != nil {
		if os.IsExist(err) {
			return nil, fmt.Errorf("所选位置已经有名为「%s」的目录或文件", name)
		}
		return nil, fmt.Errorf("无法创建项目目录: %w", err)
	}
	p, err := r.add(dir)
	if err != nil {
		_ = os.Remove(dir) // Only removes the newly created directory if still empty.
	}
	return p, err
}

// add 注册项目目录并扫描文档数；同路径幂等复用。
func (r *registry) add(path string) (*Project, error) {
	return r.register(path, false)
}

func (r *registry) register(path string, background bool) (*Project, error) {
	abs := path
	if !filepath.IsAbs(path) && !strings.HasPrefix(path, `\\`) {
		var err error
		abs, err = filepath.Abs(path)
		if err != nil {
			return nil, err
		}
	}
	st, err := os.Stat(abs)
	if err != nil {
		return nil, fmt.Errorf("路径不存在或不可读: %s", path)
	}
	abs = filepath.Clean(abs)
	if !st.IsDir() {
		ext := strings.ToLower(filepath.Ext(abs))
		if !st.Mode().IsRegular() || (ext != ".md" && ext != ".markdown" && ext != ".mdown" && ext != ".mkd" && ext != ".docx") {
			return nil, fmt.Errorf("请选择项目文件夹、Markdown 或 .docx 文件")
		}
	}

	// Checking a case-only alias can touch a slow filesystem. Do not hold the reader lock.
	r.addMu.Lock()
	defer r.addMu.Unlock()
	for _, p := range r.list() {
		registered := p.Path
		if p.Kind == "file" {
			registered = filepath.Join(p.Path, p.File)
		}
		same := registered == abs
		if !same && strings.EqualFold(registered, abs) {
			info, err := os.Stat(registered)
			same = err == nil && os.SameFile(st, info)
		}
		if same {
			if existing := r.get(p.ID); existing != nil {
				return existing, nil
			}
		}
	}
	p := &Project{Name: filepath.Base(abs), Path: abs, AddedAt: time.Now()}
	if !st.IsDir() {
		p.Kind, p.File, p.Path, p.DocCount = "file", filepath.Base(abs), filepath.Dir(abs), 1
	} else if background {
		p.CountPending = true
	} else {
		p.DocCount = countDocs(abs)
	}

	r.mu.Lock()
	defer r.mu.Unlock()
	seed := abs
	if runtime.GOOS == "windows" {
		seed = strings.ToLower(abs)
	}
	// Existing IDs are kept above, including IDs from the older lower-case scheme.
	used := make(map[string]bool, len(r.projects))
	for _, item := range r.projects {
		used[item.ID] = true
	}
	for i := 0; ; i++ {
		sum := sha1.Sum([]byte(seed))
		p.ID = hex.EncodeToString(sum[:])[:10]
		if !used[p.ID] {
			break
		}
		seed = fmt.Sprintf("%s\x00%d", abs, i)
	}
	next := append(append([]*Project{}, r.projects...), p)
	if err := r.commitLocked(next); err != nil {
		return nil, err
	}
	if p.CountPending {
		r.queueCountLocked(*p)
	}
	return cloneProject(p), nil
}

func (r *registry) remove(id string) (bool, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for i, p := range r.projects {
		if p.ID != id {
			continue
		}
		next := append(append([]*Project{}, r.projects[:i]...), r.projects[i+1:]...)
		if err := r.commitLocked(next); err != nil {
			return false, err
		}
		r.cancelCountLocked(id)
		return true, nil
	}
	return false, nil
}

func (r *registry) cancelCountLocked(id string) {
	if cancel := r.scans[id]; cancel != nil {
		cancel()
		delete(r.scans, id)
	}
}

func (r *registry) queueCountLocked(p Project) {
	ctx, cancel := context.WithCancel(context.Background())
	r.scans[p.ID] = cancel
	go func() {
		select {
		case r.scanSlots <- struct{}{}:
			defer func() { <-r.scanSlots }()
		case <-ctx.Done():
			return
		}
		p.DocCount = countDocsContext(ctx, p.Path, docExts)
		if _, err := r.updateCount(&p, true); err != nil {
			log.Printf("项目文档计数写入失败: %v", err)
		}
	}()
}

// A late scan must not overwrite an explicit rescan or a new registration of the same path.
func (r *registry) updateCount(p *Project, background bool) (bool, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for i, current := range r.projects {
		if current.ID != p.ID || !current.AddedAt.Equal(p.AddedAt) {
			continue
		}
		if background && !current.CountPending {
			return false, nil
		}
		if !current.CountPending && current.DocCount == p.DocCount {
			return true, nil
		}
		updated := cloneProject(current)
		updated.DocCount, updated.CountPending = p.DocCount, false
		next := append([]*Project{}, r.projects...)
		next[i] = updated
		if err := r.commitLocked(next); err != nil {
			return false, err
		}
		r.cancelCountLocked(p.ID)
		return true, nil
	}
	return false, nil
}
