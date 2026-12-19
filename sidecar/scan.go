package main

import (
	"context"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// Project 一个已导入的文档项目（本地目录）。
type Project struct {
	ID           string    `json:"id"`
	Name         string    `json:"name"`
	Path         string    `json:"path"`
	AddedAt      time.Time `json:"addedAt"`
	DocCount     int       `json:"docCount"`
	CountPending bool      `json:"docCountPending,omitempty"`
	Kind         string    `json:"kind,omitempty"`
	File         string    `json:"file,omitempty"`
}

// DocNode 文档树节点（目录或文档）。
type DocNode struct {
	Name     string     `json:"name"`
	Path     string     `json:"path"` // 相对项目根（/ 分隔）
	Type     string     `json:"type"` // dir | doc
	Ext      string     `json:"ext,omitempty"`
	Size     int64      `json:"size,omitempty"`
	Children []*DocNode `json:"children,omitempty"`
	// Truncated 仅根节点携带：文件数达上限被截断时为 true（v0.6.9 修复
	// 「过滤后内容反而更多」——此前 5000 上限静默截断，源码树不完整而文档树完整）
	Truncated bool `json:"truncated,omitempty"`
}

var docExts = map[string]bool{
	".md": true, ".markdown": true, ".mdown": true, ".mkd": true,
	".html": true, ".htm": true,
	".txt": true, ".docx": true,
}

var skipDirs = map[string]bool{
	".git": true, "node_modules": true, "dist": true, "out": true,
	"build": true, "release": true, ".venv": true, "venv": true,
	"__pycache__": true, ".next": true, "target": true,
	".idea": true, ".vscode": true, ".toolchain": true,
	// 生成物/工具缓存目录（量级大且无阅读价值；coverage 为 istanbul/nyc/jest
	// 覆盖率报告标准目录，单目录可达上万文件并挤占扫描上限，v0.6.9）
	"coverage": true, ".nyc_output": true, ".cache": true,
	".pytest_cache": true, ".turbo": true, ".gradle": true, ".sass-cache": true,
}

// skipName 目录是否跳过：具名黑名单 + electron-builder 临时输出目录（release-v*）
func skipName(name string) bool {
	return skipDirs[name] || strings.HasPrefix(name, "release-")
}

// parseExts 接收扩展名和使用 = 前缀的完整文件名。空值保留默认文档类型。
func parseExts(raw string) map[string]bool {
	if raw == "" {
		return docExts
	}
	m := map[string]bool{}
	for _, e := range strings.Split(raw, ",") {
		e = strings.ToLower(strings.TrimSpace(e))
		if e == "" || e == "=" {
			continue
		}
		if !strings.HasPrefix(e, ".") && !strings.HasPrefix(e, "=") {
			e = "." + e
		}
		m[e] = true
	}
	if len(m) == 0 {
		return docExts
	}
	return m
}

func matchesFileType(name string, exts map[string]bool) bool {
	lower := strings.ToLower(name)
	return exts[filepath.Ext(lower)] || exts["="+lower]
}

func countDocs(root string) int {
	return countDocsContext(context.Background(), root, docExts)
}

func countDocsContext(ctx context.Context, root string, exts map[string]bool) int {
	n := 0
	_ = filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if ctx.Err() != nil {
			return filepath.SkipAll
		}
		if err != nil {
			return nil
		}
		if d.IsDir() {
			if skipName(d.Name()) {
				return filepath.SkipDir
			}
		} else if matchesFileType(d.Name(), exts) {
			n++
		}
		return nil
	})
	return n
}

// scanTree keeps directories before files in the result. A nil selector
// lists all regular files, while a non-nil selector is the document filter.
// Spend the scan budget breadth-first so a generated or nested checkout
// cannot hide the repository's root files by being scanned first.
func scanTree(root string, exts map[string]bool) (*DocNode, error) {
	return scanTreeWithLimit(root, exts, 20000)
}

func scanTreeWithLimit(root string, exts map[string]bool, maxFiles int) (*DocNode, error) {
	rootNode := &DocNode{Name: filepath.Base(root), Type: "dir"}
	type pendingDirectory struct {
		path string
		node *DocNode
	}
	queue := []pendingDirectory{{root, rootNode}}
	count := 0
	for i := 0; i < len(queue); i++ {
		current := queue[i]
		entries, err := os.ReadDir(current.path)
		if err != nil {
			if i == 0 {
				return nil, err
			}
			continue
		}
		sort.SliceStable(entries, func(i, j int) bool {
			a, b := entries[i], entries[j]
			if a.IsDir() != b.IsDir() {
				return a.IsDir()
			}
			return strings.ToLower(a.Name()) < strings.ToLower(b.Name())
		})
		for _, e := range entries {
			name := e.Name()
			childRel := name
			if current.node.Path != "" {
				childRel = current.node.Path + "/" + name
			}
			if e.IsDir() {
				if skipName(name) {
					continue
				}
				// 保留空目录（以及暂时没有匹配文件的目录），让新建文件夹后立即可见、可继续操作。
				node := &DocNode{Name: name, Path: childRel, Type: "dir"}
				current.node.Children = append(current.node.Children, node)
				queue = append(queue, pendingDirectory{filepath.Join(current.path, name), node})
				continue
			}
			if exts != nil && !matchesFileType(name, exts) {
				continue
			}
			if exts == nil && !e.Type().IsRegular() {
				// Do not discover symlinks, devices or pipes as text files.
				continue
			}
			if count >= maxFiles {
				rootNode.Truncated = true
				return rootNode, nil
			}
			info, _ := e.Info()
			var size int64
			if info != nil {
				size = info.Size()
			}
			count++
			current.node.Children = append(current.node.Children, &DocNode{
				Name: name, Path: childRel, Type: "doc", Ext: strings.ToLower(filepath.Ext(name)), Size: size,
			})
		}
	}
	return rootNode, nil
}

// resolveDoc 安全地把相对路径解析为项目内绝对路径（拒绝越界）。
func resolveDoc(projectPath, rel string) (string, error) {
	if rel == "" || strings.Contains(rel, "..") {
		return "", fmt.Errorf("非法文档路径: %q", rel)
	}
	abs := filepath.Join(projectPath, filepath.FromSlash(rel))
	cleanRoot := filepath.Clean(projectPath) + string(filepath.Separator)
	if !strings.HasPrefix(filepath.Clean(abs)+string(filepath.Separator), cleanRoot) &&
		filepath.Clean(abs) != filepath.Clean(projectPath) {
		return "", fmt.Errorf("路径越界: %q", rel)
	}
	return abs, nil
}
