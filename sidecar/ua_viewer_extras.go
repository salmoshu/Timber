package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"path"
	"sort"
	"strings"
	"time"
)

const (
	uaDomainFile         = "domain-graph.json"
	uaLessonsFile        = "code-lessons.json"
	uaLessonsLimit       = 4 << 20
	uaLessonSourceBudget = 8 << 20
	uaLessonSourceFiles  = 32
)

var uaArtifactFolders = [...]string{".ua/", ".understand-anything/"}

type uaCodeLessons struct {
	Version     int                     `json:"version"`
	GeneratedAt string                  `json:"generatedAt"`
	Files       map[string]uaFileLesson `json:"files"`
}

type uaFileLesson struct {
	Overview string            `json:"overview"`
	Sections []uaLessonSection `json:"sections"`
}

type uaLessonSection struct {
	Title       string `json:"title"`
	Explanation string `json:"explanation"`
	LineRange   []int  `json:"lineRange"`
	TourOrder   *int   `json:"tourOrder,omitempty"`
}

func uaReadDomainGraph(raw string) (map[string]json.RawMessage, string) {
	domain, analysis, err := uaSanitizeGraphPaths(strings.TrimPrefix(raw, "\uFEFF"), uaWorkspacePath)
	if err != nil {
		return nil, ""
	}
	return domain, analysis
}

func uaValidLineRange(lines []int) bool {
	return len(lines) == 2 && lines[0] > 0 && lines[1] >= lines[0]
}

func uaGraphFilePaths(graphs ...map[string]json.RawMessage) map[string]bool {
	files := make(map[string]bool)
	for _, graph := range graphs {
		var nodes []struct {
			FilePath string `json:"filePath"`
		}
		if json.Unmarshal(graph["nodes"], &nodes) == nil {
			for _, node := range nodes {
				if node.FilePath != "" {
					files[node.FilePath] = true
				}
			}
		}
	}
	return files
}

func uaStripDomainAnchors(domain map[string]json.RawMessage, canJump func(string) bool, keepLines bool) {
	var nodes []map[string]json.RawMessage
	if json.Unmarshal(domain["nodes"], &nodes) != nil {
		return
	}
	for _, node := range nodes {
		var file string
		_ = json.Unmarshal(node["filePath"], &file)
		jump := file != "" && canJump != nil && canJump(file)
		if !jump {
			delete(node, "filePath")
		}
		var lines []int
		if !jump || !keepLines || json.Unmarshal(node["lineRange"], &lines) != nil || !uaValidLineRange(lines) {
			delete(node, "lineRange")
		}
	}
	domain["nodes"], _ = json.Marshal(nodes)
}

func uaGitDomainFiles(ctx context.Context, p *Project, commit, prefix string, domain map[string]json.RawMessage) map[string]bool {
	wanted := uaGraphFilePaths(domain)
	paths := make([]string, 0, len(wanted))
	for file := range wanted {
		paths = append(paths, file)
	}
	sort.Strings(paths)
	available := make(map[string]bool, len(paths))
	for len(paths) != 0 && ctx.Err() == nil {
		n, bytes := 0, 0
		// Keep argv comfortably below Windows' process command-line limit.
		for n < len(paths) && n < 128 {
			bytes += len(prefix) + len(paths[n]) + 3
			if n != 0 && bytes > 8<<10 {
				break
			}
			n++
		}
		objects, err := uaTreeObjects(ctx, p, commit, prefix, paths[:n]...)
		if err != nil {
			break
		}
		for file, obj := range objects {
			if obj.kind == "blob" && (obj.mode == "100644" || obj.mode == "100755") {
				available[file] = true
			}
		}
		paths = paths[n:]
	}
	return available
}

// Upstream lessons can survive a partial re-analysis, so neither their
// timestamp nor the enclosing graph commit proves that line ranges still
// describe this file. A producer may attest to the exact bytes by providing
// sourceSha256 per file. Without a matching digest, keep all prose as
// overview-only content rather than inventing clickable line ranges.
func uaReadCodeLessons(ctx context.Context, raw string, files map[string]bool, readSource func(string, int) (string, error)) *uaCodeLessons {
	var payload struct {
		Version     int                        `json:"version"`
		GeneratedAt string                     `json:"generatedAt"`
		Files       map[string]json.RawMessage `json:"files"`
	}
	if json.Unmarshal([]byte(strings.TrimPrefix(raw, "\uFEFF")), &payload) != nil || payload.Version != 1 || len(payload.Files) == 0 {
		return nil
	}
	byPath := make(map[string]json.RawMessage)
	for file, entry := range payload.Files {
		if clean := uaWorkspacePath(file); clean != "" && files[clean] {
			// If multiple spellings canonicalize to this source file, an exact
			// key wins. Otherwise refuse to guess which lesson is intended.
			if prior, exists := byPath[clean]; !exists || file == clean {
				byPath[clean] = entry
			} else if _, exact := payload.Files[clean]; !exact && prior != nil {
				byPath[clean] = nil
			}
		}
	}
	paths := make([]string, 0, len(byPath))
	for file := range byPath {
		paths = append(paths, file)
	}
	sort.Strings(paths)
	lessons := &uaCodeLessons{Version: 1, GeneratedAt: payload.GeneratedAt, Files: make(map[string]uaFileLesson)}
	remaining, reads := uaLessonSourceBudget, 0
	for _, file := range paths {
		var entry struct {
			Overview     string          `json:"overview"`
			Sections     json.RawMessage `json:"sections"`
			SourceSHA256 json.RawMessage `json:"sourceSha256"`
		}
		if json.Unmarshal(byPath[file], &entry) != nil {
			continue
		}
		var sections []json.RawMessage
		_ = json.Unmarshal(entry.Sections, &sections)
		var digestText string
		_ = json.Unmarshal(entry.SourceSHA256, &digestText)
		lines := 0
		if readSource != nil && len(sections) > 0 && remaining > 0 &&
			reads < uaLessonSourceFiles && ctx.Err() == nil && len(digestText) == sha256.Size*2 {
			if digest, err := hex.DecodeString(digestText); err == nil {
				reads++
				if content, err := readSource(file, min(uaSourceLimit, remaining)); err == nil {
					remaining -= len(content)
					sum := sha256.Sum256([]byte(content))
					if bytes.Equal(sum[:], digest) {
						lines = makeUAViewerSource(file, content).LineCount
					}
				}
			}
		}
		lesson := uaFileLesson{Sections: []uaLessonSection{}}
		var overview strings.Builder
		overview.WriteString(entry.Overview)
		for _, rawSection := range sections {
			// Decode prose separately from anchors so invalid anchor fields
			// don't discard useful explanations.
			var section struct {
				Title       string          `json:"title"`
				Explanation string          `json:"explanation"`
				LineRange   json.RawMessage `json:"lineRange"`
				TourOrder   json.RawMessage `json:"tourOrder"`
			}
			if json.Unmarshal(rawSection, &section) != nil || strings.TrimSpace(section.Title) == "" {
				continue
			}
			var bounds []int
			if lines > 0 && json.Unmarshal(section.LineRange, &bounds) == nil &&
				uaValidLineRange(bounds) && bounds[1] <= lines {
				var order *int
				_ = json.Unmarshal(section.TourOrder, &order)
				lesson.Sections = append(lesson.Sections, uaLessonSection{Title: section.Title, Explanation: section.Explanation, LineRange: bounds, TourOrder: order})
			} else {
				title := strings.Join(strings.Fields(section.Title), " ")
				overview.WriteString("\n\n#### " + title + "\n\n" + section.Explanation)
			}
		}
		lesson.Overview = overview.String()
		if strings.TrimSpace(lesson.Overview) != "" || len(lesson.Sections) != 0 {
			lessons.Files[file] = lesson
		}
	}
	if len(lessons.Files) == 0 {
		return nil
	}
	return lessons
}

func uaAttachGitViewerExtras(ctx context.Context, p *Project, item *uaViewerGraph, prefix string, domain map[string]json.RawMessage, domainAnalysis string, lessonObject uaTreeObject) {
	// Optional files must never tie up loading the main graph.
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	if domain != nil {
		var canJump func(string) bool
		if item.SourceAvailable && domainAnalysis == item.AnalysisCommit {
			files := uaGitDomainFiles(ctx, p, item.AnalysisCommit, prefix, domain)
			canJump = func(file string) bool { return files[file] }
		}
		uaStripDomainAnchors(domain, canJump, true)
		item.DomainGraph = domain
		if item.Graph == nil {
			item.Graph = domain
		}
	}
	raw, err := uaReadBlob(ctx, p, lessonObject, uaLessonsLimit)
	if err == nil {
		var readSource func(string, int) (string, error)
		if item.SourceAvailable {
			readSource = func(file string, maxBytes int) (string, error) {
				objects, err := uaTreeObjects(ctx, p, item.AnalysisCommit, prefix, file)
				if err != nil {
					return "", err
				}
				return uaReadBlob(ctx, p, objects[file], maxBytes)
			}
		}
		item.CodeLessons = uaReadCodeLessons(ctx, raw, uaGraphFilePaths(item.Graph, item.DomainGraph), readSource)
	}
}

func uaAttachWorkspaceViewerExtras(ctx context.Context, p *Project, item *uaViewerGraph) {
	dir := path.Dir(item.GraphPath)
	domain := item.DomainGraph
	if domain == nil {
		if raw, err := uaReadWorkspaceFile(p.Path, dir+"/"+uaDomainFile, knowledgeGraphLimit); err == nil {
			domain, _ = uaReadDomainGraph(raw)
		}
	}
	if domain != nil {
		// The working file may have been changed since the graph analysis.
		// Allow opening it via the regular scoped source API, without a
		// potentially stale line highlight from the domain graph.
		uaStripDomainAnchors(domain, func(string) bool { return true }, false)
		item.DomainGraph = domain
		if item.Graph == nil {
			item.Graph = domain
		}
	}
	if raw, err := uaReadWorkspaceFile(p.Path, dir+"/"+uaLessonsFile, uaLessonsLimit); err == nil {
		// The code displayed later comes from the live worktree. Even a
		// digest matching right now cannot make that future content immutable.
		item.CodeLessons = uaReadCodeLessons(ctx, raw, uaGraphFilePaths(item.Graph, item.DomainGraph), nil)
	}
}

func uaAttachCachedWorkspaceLessons(ctx context.Context, p *Project, item *uaViewerGraph) {
	// A native preview has no external artifact directory. Supplement it
	// with prose from the first usable lessons file only, and only for paths
	// the cached graph already represents.
	files := uaGraphFilePaths(item.Graph)
	for _, folder := range uaArtifactFolders {
		if raw, err := uaReadWorkspaceFile(p.Path, folder+uaLessonsFile, uaLessonsLimit); err == nil {
			if lessons := uaReadCodeLessons(ctx, raw, files, nil); lessons != nil {
				item.CodeLessons = lessons
				return
			}
		}
	}
}
