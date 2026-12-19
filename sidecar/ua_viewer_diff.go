package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"sort"
	"strings"
	"time"
)

const (
	uaDiffGitLimit    = 2 << 20
	uaDiffOutputLimit = 512 << 10
	uaDiffListLimit   = 8192
	uaDiffNodeLimit   = 100000
	uaDiffEdgeLimit   = 250000
	uaDiffNodeIDLimit = 1024
)

type uaDiffOverlay struct {
	Version         string   `json:"version"`
	BaseBranch      string   `json:"baseBranch"`
	GeneratedAt     string   `json:"generatedAt"`
	ChangedFiles    []string `json:"changedFiles"`
	ChangedNodeIDs  []string `json:"changedNodeIds"`
	AffectedNodeIDs []string `json:"affectedNodeIds"`
}

type uaDiffGitBuffer struct{ data bytes.Buffer }

var errUADiffGitLimit = errors.New("Git change list exceeds the UA overlay budget")

func (b *uaDiffGitBuffer) Write(p []byte) (int, error) {
	if len(p) > uaDiffGitLimit-b.data.Len() {
		return 0, errUADiffGitLimit
	}
	return b.data.Write(p)
}

func uaDiffGitOutput(ctx context.Context, p *Project, args ...string) ([]byte, error) {
	cmd := knowledgeGitCommand(ctx, p.Path, append([]string{"--no-replace-objects", "-c", "core.fsmonitor=false"}, args...)...)
	var out uaDiffGitBuffer
	cmd.Stdout = &out
	if err := cmd.Run(); err != nil {
		return nil, err
	}
	return out.data.Bytes(), nil
}

// The viewer's source paths are relative to the selected project, even when
// that project is a subdirectory of a Git working tree.
func uaDiffSourcePath(value string) string {
	clean := uaPath(value)
	for _, part := range strings.Split(clean, "/") {
		if strings.EqualFold(part, ".ua") || strings.EqualFold(part, ".understand-anything") {
			return ""
		}
	}
	return clean
}

func uaDiffChangedPaths(raw []byte, prefix string, status bool) map[string]struct{} {
	files := make(map[string]struct{})
	add := func(name []byte) {
		file, scoped := strings.CutPrefix(string(name), prefix)
		// Git already emits canonical slash-separated paths. Do not turn a
		// literal backslash in a Git filename into a different source path.
		if scoped && file != "" && uaDiffSourcePath(file) == file {
			files[file] = struct{}{}
		}
	}
	for len(raw) > 0 {
		var entry []byte
		var ok bool
		entry, raw, ok = bytes.Cut(raw, []byte{0})
		if !ok || len(entry) == 0 {
			return nil
		}
		if status {
			if len(entry) < 4 || entry[2] != ' ' {
				return nil
			}
			// Porcelain v1 -z emits renamed or copied records with the
			// destination first, followed by the source in a separate field.
			rename := entry[0] == 'R' || entry[1] == 'R'
			if rename || entry[0] == 'C' || entry[1] == 'C' {
				var before []byte
				before, raw, ok = bytes.Cut(raw, []byte{0})
				if !ok || len(before) == 0 {
					return nil
				}
				if rename {
					add(before)
				}
			}
			entry = entry[3:]
		}
		add(entry)
		if len(files) > uaDiffListLimit {
			return nil
		}
	}
	return files
}

func uaDiffDependency(edgeType string) bool {
	switch edgeType {
	case "imports", "import", "exports", "export", "calls", "invokes", "invoke",
		"inherits", "extends", "implements", "references", "depends_on", "uses", "requires",
		"subscribes", "publishes", "middleware", "reads_from", "writes_to", "transforms", "validates",
		"tested_by", "configures", "deploys", "serves", "provisions", "triggers", "migrates":
		return true
	}
	return false
}

// Decode only the graph fields used for impact analysis and reject an overly
// large projection without allocating a second copy of the full graph.
func uaDiffVisit[T any](raw json.RawMessage, limit int, visit func(T) bool) bool {
	d := json.NewDecoder(bytes.NewReader(raw))
	if open, err := d.Token(); err != nil || open != json.Delim('[') {
		return false
	}
	for i := 0; d.More(); i++ {
		var item T
		if i >= limit || d.Decode(&item) != nil || !visit(item) {
			return false
		}
	}
	closeArray, err := d.Token()
	return err == nil && closeArray == json.Delim(']')
}

func uaDiffValues(set map[string]struct{}) []string {
	values := make([]string, 0, len(set))
	for value := range set {
		values = append(values, value)
	}
	sort.Strings(values)
	return values
}

func uaBuildDiffOverlay(ctx context.Context, p *Project, snapshot uaViewerGraph, workspace bool) *uaDiffOverlay {
	if p == nil || p.Kind == "file" {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	prefix, err := uaScopePrefix(ctx, p)
	if err != nil {
		return nil
	}
	base := "HEAD"
	var raw []byte
	if workspace {
		raw, err = uaDiffGitOutput(ctx, p, "status", "--porcelain=v1", "-z", "--untracked-files=all",
			"--renames", "--no-ahead-behind", "--ignore-submodules=dirty", "--", ".")
	} else {
		if !knowledgeIsOID(snapshot.ArtifactCommit) {
			return nil
		}
		base = uaResolveCommit(ctx, p, snapshot.ArtifactCommit+"^1")
		if base == "" {
			return nil
		}
		// A rename counts as both the removal and addition. Disabling rename
		// detection also avoids loading blobs to compare their content.
		raw, err = uaDiffGitOutput(ctx, p, "-c", "diff.relative=false", "diff", "--name-only", "-z", "--no-renames",
			"--no-ext-diff", "--ignore-submodules=dirty", base, snapshot.ArtifactCommit, "--", ".")
	}
	if err != nil {
		return nil
	}
	files := uaDiffChangedPaths(raw, prefix, workspace)
	if len(files) == 0 {
		return nil
	}

	type node struct {
		ID       string `json:"id"`
		FilePath string `json:"filePath"`
	}
	nodes := make(map[string]struct{})
	changed := make(map[string]struct{})
	affected := make(map[string]struct{})
	if !uaDiffVisit(snapshot.Graph["nodes"], uaDiffNodeLimit, func(n node) bool {
		file := uaDiffSourcePath(n.FilePath)
		if n.ID == "" || len(n.ID) > uaDiffNodeIDLimit || (n.FilePath != "" && file == "") {
			return true
		}
		nodes[n.ID] = struct{}{}
		if _, ok := files[file]; ok {
			changed[n.ID] = struct{}{}
		}
		return len(changed) <= uaDiffListLimit
	}) {
		return nil
	}

	type edge struct {
		Source string `json:"source"`
		Target string `json:"target"`
		Type   string `json:"type"`
	}
	if len(changed) > 0 && !uaDiffVisit(snapshot.Graph["edges"], uaDiffEdgeLimit, func(e edge) bool {
		if !uaDiffDependency(e.Type) {
			return true
		}
		_, sourceChanged := changed[e.Source]
		_, targetChanged := changed[e.Target]
		if sourceChanged == targetChanged {
			return true
		}
		other := e.Target
		if targetChanged {
			other = e.Source
		}
		if _, ok := nodes[other]; ok {
			affected[other] = struct{}{}
		}
		return len(affected) <= uaDiffListLimit
	}) {
		return nil
	}

	budget := uaDiffOutputLimit
	for _, list := range []map[string]struct{}{files, changed, affected} {
		for value := range list {
			budget -= len(value)
			if budget < 0 {
				return nil
			}
		}
	}
	return &uaDiffOverlay{
		Version: "1.0.0", BaseBranch: base, GeneratedAt: time.Now().UTC().Format(time.RFC3339),
		ChangedFiles: uaDiffValues(files), ChangedNodeIDs: uaDiffValues(changed), AffectedNodeIDs: uaDiffValues(affected),
	}
}
