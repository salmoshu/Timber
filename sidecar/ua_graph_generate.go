package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	uaQuickMaxVisits  = 24000
	uaQuickMaxFiles   = 480
	uaQuickMaxFile    = 512 << 10
	uaQuickMaxBytes   = 32 << 20
	uaQuickMaxSymbols = 720
	uaQuickMaxEdges   = 3000
	uaQuickMaxPath    = 512
)

var errUAWorkspaceNoSource = errors.New("工作区没有可分析的源码文件")

type uaQuickGraph struct {
	Version string         `json:"version"`
	Kind    string         `json:"kind"`
	Project uaQuickProject `json:"project"`
	Nodes   []uaQuickNode  `json:"nodes"`
	Edges   []uaQuickEdge  `json:"edges"`
	Layers  []uaQuickLayer `json:"layers"`
	Tour    []uaQuickStep  `json:"tour"`
}

type uaQuickProject struct {
	Name                    string   `json:"name"`
	Languages               []string `json:"languages"`
	Frameworks              []string `json:"frameworks"`
	Description             string   `json:"description"`
	AnalyzedAt              string   `json:"analyzedAt"`
	GitCommitHash           string   `json:"gitCommitHash"`
	TimberSourceFingerprint string   `json:"timberSourceFingerprint,omitempty"`
}

type uaQuickNode struct {
	ID         string   `json:"id"`
	Type       string   `json:"type"`
	Name       string   `json:"name"`
	FilePath   string   `json:"filePath,omitempty"`
	LineRange  []int    `json:"lineRange,omitempty"`
	Summary    string   `json:"summary"`
	Tags       []string `json:"tags"`
	Complexity string   `json:"complexity"`
}

type uaQuickEdge struct {
	Source    string  `json:"source"`
	Target    string  `json:"target"`
	Type      string  `json:"type"`
	Direction string  `json:"direction"`
	Weight    float64 `json:"weight"`
}

type uaQuickLayer struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Description string   `json:"description"`
	NodeIDs     []string `json:"nodeIds"`
}

type uaQuickStep struct {
	Order       int      `json:"order"`
	Title       string   `json:"title"`
	Description string   `json:"description"`
	NodeIDs     []string `json:"nodeIds"`
}

type uaQuickSymbol struct {
	name, kind string
	first, end int
}

type uaQuickFileInfo struct {
	imports []string
	symbols []uaQuickSymbol
	lines   int
}

// Build a viewer-compatible snapshot without claiming it came from the
// upstream analyzer or from a particular Git commit.
func uaBuildWorkspaceGraph(ctx context.Context, p *Project) ([]byte, error) {
	files, partial, err := uaQuickReadSources(ctx, p.Path)
	if err != nil {
		return nil, err
	}
	if len(files) == 0 {
		return nil, errUAWorkspaceNoSource
	}
	name := strings.TrimSpace(p.Name)
	if name == "" {
		name = filepath.Base(p.Path)
	}
	description := fmt.Sprintf("Timber 本地静态分析了工作区中的 %d 个源码文件。图谱展示可识别的文件、声明和仓内引用。", len(files))
	if partial {
		description += "已略过部分文件（如扫描限额内未收录的大文件或目录），结果不是完整依赖图。"
	}
	goModule := uaQuickGoModule(p.Path)
	g := uaQuickGraph{
		Version: "1.0.0", Kind: "codebase",
		Project: uaQuickProject{
			Name: name, Languages: []string{}, Frameworks: []string{}, Description: description,
			AnalyzedAt: time.Now().UTC().Format(time.RFC3339Nano), TimberSourceFingerprint: uaWorkspaceFingerprint(files, goModule),
		},
		Nodes: []uaQuickNode{}, Edges: []uaQuickEdge{}, Layers: []uaQuickLayer{}, Tour: []uaQuickStep{},
	}
	groups := groupDirs(files)
	dirs := make([]string, 0, len(groups))
	for dir := range groups {
		dirs = append(dirs, dir)
	}
	sortCompDirs(dirs)
	layerIndex := make(map[string]int, len(dirs))
	for _, dir := range dirs {
		label := dir
		if label == "." {
			label = "项目根目录"
		}
		id := "module:" + dir
		summary := fmt.Sprintf("包含 %d 个已分析的源码文件。", len(groups[dir]))
		layerIndex[dir] = len(g.Layers)
		g.Layers = append(g.Layers, uaQuickLayer{ID: "layer:" + dir, Name: label, Description: summary, NodeIDs: []string{id}})
		g.Nodes = append(g.Nodes, uaQuickNode{ID: id, Type: "module", Name: label, Summary: summary, Tags: []string{"目录"}, Complexity: "simple"})
	}

	index := newUAQuickImportIndex(files, groups, goModule)
	uniqueLangs := map[string]bool{}
	degrees := map[string]int{}
	symbolCount := 0
	for _, file := range files {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		info := uaQuickAnalyzeFile(file)
		ext := strings.ToLower(path.Ext(file.path))
		language := uaQuickLanguage(ext)
		uniqueLangs[language] = true
		id := "file:" + file.path
		dir := fileCompDir(groups, path.Dir(file.path))
		layer := &g.Layers[layerIndex[dir]]
		complexity := "simple"
		if info.lines >= 300 {
			complexity = "moderate"
		}
		if info.lines >= 1000 {
			complexity = "complex"
		}
		g.Nodes = append(g.Nodes, uaQuickNode{
			ID: id, Type: "file", Name: path.Base(file.path), FilePath: file.path, Tags: []string{language},
			Summary: fmt.Sprintf("%s 源码，约 %d 行。", language, info.lines), Complexity: complexity,
		})
		layer.NodeIDs = append(layer.NodeIDs, id)
		g.Edges = append(g.Edges, uaQuickEdge{Source: "module:" + dir, Target: id, Type: "contains", Direction: "forward", Weight: 1})
		seenSymbols := map[string]bool{}
		for _, sym := range info.symbols {
			if symbolCount >= uaQuickMaxSymbols || len(seenSymbols) >= 8 {
				break
			}
			symID := fmt.Sprintf("%s:%s:%d:%s", sym.kind, file.path, sym.first, sym.name)
			if seenSymbols[symID] {
				continue
			}
			seenSymbols[symID] = true
			symbolCount++
			tag := "类型"
			if sym.kind == "function" {
				tag = "函数"
			}
			g.Nodes = append(g.Nodes, uaQuickNode{
				ID: symID, Type: sym.kind, Name: sym.name, FilePath: file.path, LineRange: []int{sym.first, sym.end},
				Summary: fmt.Sprintf("在 %s 第 %d 行识别到的%s声明。", file.path, sym.first, tag), Tags: []string{language, tag},
				Complexity: "simple",
			})
			layer.NodeIDs = append(layer.NodeIDs, symID)
			g.Edges = append(g.Edges, uaQuickEdge{Source: id, Target: symID, Type: "contains", Direction: "forward", Weight: 1})
		}
		seenImports := map[string]bool{}
		for _, imp := range info.imports {
			target := index.resolve(file.path, ext, imp)
			if target == "" || target == id || seenImports[target] || len(seenImports) == 8 || len(g.Edges) >= uaQuickMaxEdges-uaQuickMaxFiles-uaQuickMaxSymbols {
				continue
			}
			seenImports[target] = true
			degrees[id]++
			degrees[target]++
			g.Edges = append(g.Edges, uaQuickEdge{Source: id, Target: target, Type: "imports", Direction: "forward", Weight: 1})
		}
	}
	for language := range uniqueLangs {
		g.Project.Languages = append(g.Project.Languages, language)
	}
	sort.Strings(g.Project.Languages)
	uaQuickAddTour(&g, dirs, groups, degrees)
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	data, err := json.Marshal(g)
	if err == nil && len(data) > knowledgeGraphLimit {
		return nil, errors.New("生成的工作区图谱过大")
	}
	return data, err
}

func uaQuickReadSources(ctx context.Context, root string) ([]srcFile, bool, error) {
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	// The registered root can itself be a local alias. Descendant links are
	// never used for content reads, which use descriptor-relative opens.
	canonical, err := filepath.EvalSymlinks(root)
	if err != nil {
		return nil, false, err
	}
	var candidates []string
	visits := 0
	partial := false
	err = filepath.WalkDir(canonical, func(abs string, entry fs.DirEntry, entryErr error) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		visits++
		if visits > uaQuickMaxVisits {
			partial = true
			return filepath.SkipAll
		}
		if entryErr != nil {
			if abs == canonical {
				return entryErr
			}
			partial = true
			return nil
		}
		leaf := strings.ToLower(entry.Name())
		if entry.IsDir() {
			if abs != canonical && uaQuickSkippedDir(leaf) {
				return filepath.SkipDir
			}
			return nil
		}
		ext := strings.ToLower(filepath.Ext(leaf))
		if !entry.Type().IsRegular() || !uaQuickSourceExt(ext) || strings.HasPrefix(leaf, ".") || !knowledgeEligible(leaf) {
			return nil
		}
		rel, err := filepath.Rel(canonical, abs)
		rel = filepath.ToSlash(rel)
		if err == nil && len(rel) <= uaQuickMaxPath && uaWorkspacePath(rel) == rel {
			candidates = append(candidates, rel)
		}
		return nil
	})
	if err != nil {
		return nil, partial, err
	}
	sort.SliceStable(candidates, func(i, j int) bool {
		a, b := uaQuickFilePriority(candidates[i]), uaQuickFilePriority(candidates[j])
		if a != b {
			return a < b
		}
		return candidates[i] < candidates[j]
	})
	files := make([]srcFile, 0, min(uaQuickMaxFiles, len(candidates)))
	total := 0
	for _, rel := range candidates {
		if err := ctx.Err(); err != nil {
			return nil, partial, err
		}
		if len(files) >= uaQuickMaxFiles || total >= uaQuickMaxBytes {
			partial = true
			break
		}
		text, err := uaReadWorkspaceFile(root, rel, min(uaQuickMaxFile, uaQuickMaxBytes-total))
		if err != nil {
			partial = true
			continue
		}
		files = append(files, srcFile{path: rel, content: []byte(text)})
		total += len(text)
	}
	return files, partial, ctx.Err()
}

func uaQuickSkippedDir(leaf string) bool {
	if strings.HasPrefix(leaf, ".") || archSkipDirs[leaf] || skipName(leaf) {
		return true
	}
	switch leaf {
	case "third_party", "third-party", "3rdparty", "deps", "bower_components", "__pycache__", "obj", "site-packages":
		return true
	}
	return false
}

func uaQuickFilePriority(file string) int {
	for _, part := range strings.Split(strings.ToLower(path.Dir(file)), "/") {
		switch part {
		case "test", "tests", "fixtures", "examples", "samples", "benchmarks":
			return 2
		}
	}
	switch strings.ToLower(topDir(path.Dir(file))) {
	case "src", "include", "lib", "app", "internal", "cmd", "pkg", "core":
		return 0
	}
	return 1
}

func uaQuickSourceExt(ext string) bool {
	switch ext {
	case ".cxx", ".hh", ".hxx", ".inl", ".ipp", ".cu", ".cuh":
		return true
	default:
		return sourceExts[ext]
	}
}

func uaQuickLanguage(ext string) string {
	if l := langByExt[ext]; l != "" {
		return l
	}
	if uaQuickCFamily(ext) {
		return "C/C++"
	}
	return strings.TrimPrefix(ext, ".")
}

func uaQuickCFamily(ext string) bool {
	switch ext {
	case ".c", ".cc", ".cpp", ".cxx", ".h", ".hh", ".hpp", ".hxx", ".ipp", ".inl", ".cu", ".cuh":
		return true
	}
	return false
}

func uaQuickJSFamily(ext string) bool {
	switch ext {
	case ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte":
		return true
	}
	return false
}

var (
	uaQuickInclude = regexp.MustCompile("(?m)^[\\t ]*#[\\t ]*include[\\t ]*[<\"]([^>\"\\n]+)[>\"]")
	// Require a body opener, not just a call, a bare macro, or a prototype.
	// This is intentionally a declaration approximation for C-family code.
	uaQuickCFunction = regexp.MustCompile("(?m)^[\\t ]*(?:[A-Za-z_][\\w:*&<>]*[\\t ]+)+[*&\\t ]*(?:\\w+::)*([A-Za-z_]\\w*)[\\t ]*\\([^;{}]*\\)[\\t \\r\\n]*(?:(?:const|noexcept)[\\t \\r\\n]*)*\\{")
)

func uaQuickAnalyzeFile(f srcFile) uaQuickFileInfo {
	lines := bytes.Count(f.content, []byte{'\n'})
	if len(f.content) > 0 && f.content[len(f.content)-1] != '\n' {
		lines++
	}
	info := uaQuickFileInfo{lines: lines}
	ext := strings.ToLower(path.Ext(f.path))
	if ext == ".go" {
		fset := token.NewFileSet()
		file, _ := parser.ParseFile(fset, f.path, f.content, parser.SkipObjectResolution)
		if file != nil {
			for _, spec := range file.Imports[:min(64, len(file.Imports))] {
				if imp, err := strconv.Unquote(spec.Path.Value); err == nil {
					info.imports = append(info.imports, imp)
				}
			}
			add := func(name, kind string, first, end token.Pos) {
				start := fset.PositionFor(first, false).Line
				last := fset.PositionFor(end, false).Line
				if start > 0 {
					info.symbols = append(info.symbols, uaQuickSymbol{name: name, kind: kind, first: start, end: max(start, last)})
				}
			}
			for _, decl := range file.Decls {
				switch value := decl.(type) {
				case *ast.FuncDecl:
					if value.Name != nil {
						add(value.Name.Name, "function", value.Pos(), value.End())
					}
				case *ast.GenDecl:
					if value.Tok == token.TYPE {
						for _, spec := range value.Specs {
							if item, ok := spec.(*ast.TypeSpec); ok {
								add(item.Name.Name, "class", item.Pos(), item.End())
							}
						}
					}
				}
				if len(info.symbols) >= 8 {
					break
				}
			}
			return info
		}
	}
	text := string(f.content)
	if uaQuickCFamily(ext) || uaQuickJSFamily(ext) {
		text = uaQuickMaskComments(text)
	}
	rules := symRulesByExt[ext]
	switch {
	case uaQuickCFamily(ext):
		for _, match := range uaQuickInclude.FindAllStringSubmatch(text, 64) {
			info.imports = append(info.imports, match[1])
		}
		rules = []symRule{{uaQuickCFunction, "func"}, symRulesByExt[".c"][1]}
	case uaQuickJSFamily(ext):
		for _, match := range reJSImport.FindAllStringSubmatch(text, 64) {
			info.imports = append(info.imports, match[1])
		}
	default:
		imports := extractImports(f)
		info.imports = imports[:min(64, len(imports))]
	}
	for _, rule := range rules {
		kind := "class"
		switch rule.kind {
		case "func":
			kind = "function"
		case "const":
			continue // Variable definitions add noise to the quick graph.
		}
		for _, match := range rule.re.FindAllStringSubmatchIndex(text, 16) {
			name := text[match[2]:match[3]]
			if kind == "function" && uaQuickCFamily(ext) {
				switch name {
				case "if", "for", "while", "switch", "catch":
					continue
				}
			}
			line := strings.Count(text[:match[2]], "\n") + 1
			info.symbols = append(info.symbols, uaQuickSymbol{name: name, kind: kind, first: line, end: line})
		}
	}
	sort.SliceStable(info.symbols, func(i, j int) bool { return info.symbols[i].first < info.symbols[j].first })
	return info
}

// Avoid turning commented-out directives into dependencies. Keep quotes and
// line offsets so import strings and source anchors remain available.
func uaQuickMaskComments(text string) string {
	if !strings.Contains(text, "/") {
		return text
	}
	buf := []byte(text)
	const backtick = 96
	for i := 0; i < len(buf); {
		switch buf[i] {
		case '\'', '"', backtick:
			quote := buf[i]
			i++
			for i < len(buf) {
				ch := buf[i]
				i++
				if ch == '\\' && i < len(buf) {
					i++
				} else if ch == quote || ch == '\n' && quote != backtick {
					break
				}
			}
		case '/':
			if i+1 >= len(buf) {
				i++
				continue
			}
			switch buf[i+1] {
			case '/':
				for i < len(buf) && buf[i] != '\n' && buf[i] != '\r' {
					buf[i] = ' '
					i++
				}
			case '*':
				buf[i], buf[i+1] = ' ', ' '
				i += 2
				for i < len(buf) {
					if buf[i] == '*' && i+1 < len(buf) && buf[i+1] == '/' {
						buf[i], buf[i+1] = ' ', ' '
						i += 2
						break
					}
					if buf[i] != '\n' && buf[i] != '\r' {
						buf[i] = ' '
					}
					i++
				}
			default:
				i++
			}
		default:
			i++
		}
	}
	return string(buf)
}

func uaQuickGoModule(root string) string {
	text, err := uaReadWorkspaceFile(root, "go.mod", 64<<10)
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(text, "\n") {
		fields := strings.Fields(line)
		if len(fields) >= 2 && fields[0] == "module" {
			if value, err := strconv.Unquote(fields[1]); err == nil {
				return value
			}
			return fields[1]
		}
	}
	return ""
}

type uaQuickImportIndex struct {
	files       map[string]bool
	headerNames map[string]string // Empty value means the name is ambiguous.
	goDirs      map[string]string // Package directory -> displayed module ID
	goModule    string
}

func newUAQuickImportIndex(files []srcFile, groups map[string][]srcFile, goModule string) uaQuickImportIndex {
	idx := uaQuickImportIndex{
		files: map[string]bool{}, headerNames: map[string]string{}, goDirs: map[string]string{}, goModule: goModule,
	}
	for _, file := range files {
		idx.files[file.path] = true
		ext := strings.ToLower(path.Ext(file.path))
		switch ext {
		case ".go":
			dir := path.Dir(file.path)
			idx.goDirs[dir] = "module:" + fileCompDir(groups, dir)
		case ".h", ".hh", ".hpp", ".hxx", ".cuh", ".inl", ".ipp":
			for suffix := file.path; suffix != ""; {
				if _, seen := idx.headerNames[suffix]; seen {
					idx.headerNames[suffix] = ""
				} else {
					idx.headerNames[suffix] = file.path
				}
				_, suffix, _ = strings.Cut(suffix, "/")
			}
		}
	}
	return idx
}

func (idx uaQuickImportIndex) resolve(source, ext, target string) string {
	target = strings.TrimSpace(target)
	if target == "" || len(target) > uaQuickMaxPath || strings.HasPrefix(target, "/") {
		return ""
	}
	toFile := func(file string) string {
		if idx.files[file] {
			return "file:" + file
		}
		return ""
	}
	switch {
	case ext == ".go":
		if idx.goModule != "" {
			if target == idx.goModule {
				return idx.goDirs["."]
			}
			if dir, ok := strings.CutPrefix(target, idx.goModule+"/"); ok {
				return idx.goDirs[dir]
			}
		}
	case uaQuickCFamily(ext):
		target = strings.ReplaceAll(target, "\\", "/")
		if id := toFile(path.Join(path.Dir(source), target)); id != "" {
			return id
		}
		if id := toFile(path.Clean(target)); id != "" {
			return id
		}
		if file := idx.headerNames[target]; file != "" {
			return "file:" + file
		}
	case uaQuickJSFamily(ext):
		if !strings.HasPrefix(target, "./") && !strings.HasPrefix(target, "../") {
			return "" // Package imports and tsconfig aliases aren't file paths.
		}
		rel := path.Join(path.Dir(source), target)
		if id := toFile(rel); id != "" {
			return id
		}
		for _, option := range []string{".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte"} {
			if id := toFile(rel + option); id != "" {
				return id
			}
			if id := toFile(path.Join(rel, "index"+option)); id != "" {
				return id
			}
		}
		if ext == ".ts" || ext == ".tsx" {
			switch path.Ext(rel) {
			case ".js", ".jsx":
				stem := strings.TrimSuffix(rel, path.Ext(rel))
				if id := toFile(stem + ".ts"); id != "" {
					return id
				}
				return toFile(stem + ".tsx")
			}
		}
	case ext == ".py":
		if strings.HasPrefix(target, ".") {
			count := len(target) - len(strings.TrimLeft(target, "."))
			rel := path.Dir(source)
			for i := 1; i < count; i++ {
				rel = path.Dir(rel)
			}
			rel = path.Join(rel, strings.ReplaceAll(target[count:], ".", "/"))
			if id := toFile(rel + ".py"); id != "" {
				return id
			}
			return toFile(path.Join(rel, "__init__.py"))
		}
	}
	return ""
}

func uaQuickAddTour(g *uaQuickGraph, dirs []string, groups map[string][]srcFile, degrees map[string]int) {
	for _, dir := range dirs {
		if len(g.Tour) == 6 {
			break
		}
		files := append([]srcFile(nil), groups[dir]...)
		sort.Slice(files, func(i, j int) bool {
			di, dj := degrees["file:"+files[i].path], degrees["file:"+files[j].path]
			if di != dj {
				return di > dj
			}
			return files[i].path < files[j].path
		})
		ids := make([]string, 0, 3)
		var labels []string
		for _, file := range files[:min(3, len(files))] {
			ids = append(ids, "file:"+file.path)
			labels = append(labels, path.Base(file.path))
		}
		if len(ids) == 0 {
			continue
		}
		name := dir
		if dir == "." {
			name = "项目根目录"
		}
		g.Tour = append(g.Tour, uaQuickStep{
			Order: len(g.Tour) + 1, Title: "浏览 " + name, NodeIDs: ids,
			Description: "可从 " + strings.Join(labels, "、") + " 开始查看已识别的声明与引用。",
		})
	}
}
