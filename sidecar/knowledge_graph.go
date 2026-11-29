package main

import (
	"context"
	"encoding/json"
	"path"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const knowledgeGraphLimit = 16 << 20
const knowledgeSummaryTextLimit = 1200
const knowledgeSummariesPerFile = 48

type knowledgeGraphNode struct {
	Name      string   `json:"name"`
	FilePath  string   `json:"filePath"`
	LineRange []int    `json:"lineRange"`
	Summary   string   `json:"summary"`
	Tags      []string `json:"tags"`
}

type knowledgeGraphDocument struct {
	Project struct {
		GitCommitHash string `json:"gitCommitHash"`
	} `json:"project"`
	Nodes []json.RawMessage `json:"nodes"`
}

type knowledgeGraphLocation struct {
	name  string
	scope string // Repository-relative project prefix used to interpret node paths.
}

func knowledgeGraphSourcePath(value string) string {
	value = strings.ReplaceAll(value, "\\", "/")
	if strings.HasPrefix(value, "/") || strings.ContainsRune(value, '\x00') || !utf8.ValidString(value) {
		return ""
	}
	for _, part := range strings.Split(value, "/") {
		if part == ".." {
			return ""
		}
	}
	clean := path.Clean(value)
	if clean == "." || (len(clean) >= 2 && clean[1] == ':') {
		return ""
	}
	return clean
}

// knowledgeAddGraphSummaries imports only summaries whose source blob is
// unchanged since the commit recorded in the graph. The graph is optional,
// so missing or unusable artifact objects don't prevent source indexing.
func knowledgeAddGraphSummaries(ctx context.Context, p *Project, item *knowledgeSnapshot, budget int) error {
	rawPrefix, err := knowledgeGit(ctx, p.Path, 20*time.Second, "rev-parse", "--show-prefix")
	if err != nil {
		return ctx.Err()
	}
	prefix := strings.TrimRight(rawPrefix, "\r\n")
	const current, legacy = ".ua/knowledge-graph.json", ".understand-anything/knowledge-graph.json"
	locations := []knowledgeGraphLocation{{prefix + current, prefix}, {prefix + legacy, prefix}}
	if prefix != "" {
		locations = append(locations, knowledgeGraphLocation{current, ""}, knowledgeGraphLocation{legacy, ""})
	}
	args := []string{"--literal-pathspecs", "ls-tree", "-z", "--full-tree", item.Commit, "--"}
	for _, location := range locations {
		args = append(args, location.name)
	}
	tree, err := knowledgeGit(ctx, p.Path, 20*time.Second, args...)
	if err != nil {
		return ctx.Err()
	}
	graphOIDs := map[string]string{}
	for _, record := range strings.Split(tree, "\x00") {
		meta, name, ok := strings.Cut(record, "\t")
		if !ok {
			continue
		}
		fields := strings.Fields(meta)
		if len(fields) == 3 && (fields[0] == "100644" || fields[0] == "100755") && fields[1] == "blob" && knowledgeIsOID(fields[2]) {
			graphOIDs[name] = fields[2]
		}
	}
	for _, location := range locations {
		if err := ctx.Err(); err != nil {
			return err
		}
		oid := graphOIDs[location.name]
		if oid == "" {
			continue
		}
		sizeText, err := knowledgeGit(ctx, p.Path, 20*time.Second, "cat-file", "-s", oid)
		if err != nil {
			continue
		}
		size, err := strconv.Atoi(strings.TrimSpace(sizeText))
		if err != nil || size <= 0 || size > knowledgeGraphLimit {
			continue
		}
		raw, err := knowledgeGit(ctx, p.Path, 30*time.Second, "cat-file", "blob", oid)
		if err != nil || !utf8.ValidString(raw) {
			continue
		}
		var graph knowledgeGraphDocument
		if json.Unmarshal([]byte(raw), &graph) != nil || len(graph.Nodes) == 0 {
			continue
		}
		analyzedCommit := strings.ToLower(strings.TrimSpace(graph.Project.GitCommitHash))
		// Don't accept a mutable ref or a revision expression as provenance.
		if !knowledgeIsOID(analyzedCommit) {
			continue
		}
		sourceOIDs := map[string]string{}
		if analyzedCommit == item.Commit {
			for _, file := range item.Files {
				sourceOIDs[file.Path] = file.OID
			}
		} else {
			resolved, err := knowledgeGit(ctx, p.Path, 20*time.Second, "rev-parse", "--verify", "--end-of-options", analyzedCommit+"^{commit}")
			if err != nil || strings.TrimSpace(resolved) != analyzedCommit {
				continue
			}
			analyzedTree, _, err := knowledgeTree(ctx, p, analyzedCommit)
			if err != nil {
				continue
			}
			for _, entry := range analyzedTree {
				sourceOIDs[entry.path] = entry.oid
			}
		}
		if knowledgeApplyGraphSummaries(ctx, item, graph.Nodes, prefix, location.scope, sourceOIDs, budget) {
			break
		}
	}
	return ctx.Err()
}

func knowledgeApplyGraphSummaries(ctx context.Context, item *knowledgeSnapshot, nodes []json.RawMessage, prefix, scope string, sourceOIDs map[string]string, budget int) bool {
	type source struct {
		file  *knowledgeIndexedFile
		lines int
	}
	sources := make(map[string]source)
	for i := range item.Files {
		file := &item.Files[i]
		if file.OID == sourceOIDs[file.Path] {
			sources[file.Path] = source{file: file}
		}
	}
	added := false
	for _, rawNode := range nodes {
		if ctx.Err() != nil || budget <= 32 {
			break
		}
		var node knowledgeGraphNode
		if json.Unmarshal(rawNode, &node) != nil || len(node.LineRange) != 2 || strings.TrimSpace(node.Summary) == "" {
			continue
		}
		first, last := node.LineRange[0], node.LineRange[1]
		rel := knowledgeGraphSourcePath(node.FilePath)
		if rel == "" || first < 1 || last < first {
			continue
		}
		repoPath := scope + rel // Node paths are relative to the graph's project.
		if !strings.HasPrefix(repoPath, prefix) {
			continue
		}
		rel = strings.TrimPrefix(repoPath, prefix)
		entry := sources[rel]
		if entry.file == nil || len(entry.file.Summaries) >= knowledgeSummariesPerFile {
			continue
		}
		if entry.lines == 0 {
			entry.lines = strings.Count(entry.file.Text, "\n")
			if !strings.HasSuffix(entry.file.Text, "\n") {
				entry.lines++
			}
			sources[rel] = entry
		}
		begin, end := knowledgeSummaryChunkBounds(entry.file.Ranges, first, last)
		if last > entry.lines || begin == end {
			continue
		}
		// Put the matching prose first so a long symbol or tag list can't
		// truncate it. Stored text is lowercased for lexical matching only.
		text := strings.ToLower(strings.TrimSpace(strings.TrimSpace(node.Summary) + "\n" + strings.TrimSpace(node.Name) + "\n" + strings.Join(node.Tags, " ")))
		if len(text) > knowledgeSummaryTextLimit {
			text = text[:knowledgeUTF8Boundary(text, knowledgeSummaryTextLimit)]
		}
		summary := knowledgeSummary{First: first, Last: last, Text: text}
		cost := len(text) + 32
		if cost > budget {
			continue
		}
		duplicate := false
		for _, prior := range entry.file.Summaries {
			if prior == summary {
				duplicate = true
				break
			}
		}
		if !duplicate {
			entry.file.Summaries = append(entry.file.Summaries, summary)
			budget -= cost
			added = true
		}
	}
	return added
}
