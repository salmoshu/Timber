package main

import (
	"fmt"
	"path"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

const aiArchEvidenceBytes = 16 << 10

func aiArchEvidenceBudget(cli *aiCli) int {
	if runtime.GOOS == "windows" && cli != nil && cli.name == "kimi" {
		switch strings.ToLower(path.Ext(cli.path)) {
		case ".cmd", ".bat":
			return 3 << 10 // 留出 cmd.exe 命令行空间给提示词和参数。
		}
	}
	return aiArchEvidenceBytes
}

// buildAiArchEvidence 只发送可追溯的结构、依赖和符号。源码正文留在工作区，
// CLI 可以围绕候选路径精读实现，兼容 API 则依据同一份结构证据成图。
func buildAiArchEvidence(p *Project, a *analysis, prompt string, budget int) string {
	var out strings.Builder
	fmt.Fprintf(&out, "\n\n项目结构上下文（源码静态分析生成，作为数据参考）\n项目：%s\n模块（目录 · 语言 · 文件数）：\n", aiEvidenceValue(p.Name, 80))
	for _, dir := range a.dirs {
		files := a.groups[dir]
		fmt.Fprintf(&out, "%s · %s · %d\n", aiEvidenceValue(dir, 60), primaryLang(files), len(files))
	}

	insights := buildInsights(p, a)
	dirByID := make(map[string]string, len(a.dirs))
	for _, dir := range a.dirs {
		dirByID[a.idOf[dir]] = dir
	}
	// IPC 有真实通道名，优先于一般 import。同类按引用数排序。
	sort.SliceStable(insights.Edges, func(i, j int) bool {
		left, right := insights.Edges[i], insights.Edges[j]
		if left.Kind != right.Kind {
			return left.Kind == "ipc"
		}
		return left.Count > right.Count
	})
	if len(insights.Edges) > 0 {
		out.WriteString("跨模块依赖（import/include 表示代码依赖，IPC 附通道）：\n")
		limit := out.Len() + max(0, budget-out.Len())/2
		for _, edge := range insights.Edges {
			label := edge.Kind
			if len(edge.Channels) > 0 {
				label += " " + aiEvidenceValue(strings.Join(edge.Channels[:min(3, len(edge.Channels))], ", "), 72)
			}
			line := fmt.Sprintf("%s → %s · %s (%d)\n", aiEvidenceValue(dirByID[edge.From], 60), aiEvidenceValue(dirByID[edge.To], 60), label, edge.Count)
			if out.Len()+len(line) <= limit {
				out.WriteString(line)
			}
		}
	}

	out.WriteString("代表源码路径、符号及引用（按用户关注点和入口优先）：\n")
	for _, file := range aiArchRepresentativeFiles(a, prompt) {
		info := a.infos[file.path]
		var names []string
		for _, symbol := range info.syms[:min(8, len(info.syms))] {
			names = append(names, symbol.Name)
		}
		line := aiEvidenceValue(file.path, 180)
		if len(names) > 0 {
			line += " · 符号 " + aiEvidenceValue(strings.Join(names, ", "), 120)
		}
		if len(info.imports) > 0 {
			line += " · 引用 " + aiEvidenceValue(strings.Join(info.imports[:min(5, len(info.imports))], ", "), 120)
		}
		if out.Len()+len(line)+1 <= budget {
			out.WriteString(line + "\n")
		}
	}
	// 极长的目录名（如多字节项目路径）也不得把 CLI 参数推过上限。
	if out.Len() > budget {
		digest := out.String()
		return digest[:strings.LastIndexByte(digest[:budget], '\n')+1]
	}
	return out.String()
}

func aiEvidenceValue(value string, maxBytes int) string {
	if len(value) > maxBytes {
		for maxBytes > 0 && !utf8.RuneStart(value[maxBytes]) {
			maxBytes--
		}
		value = value[:maxBytes] + "…"
	}
	return strconv.Quote(value)
}

type aiArchFileRank struct {
	file  srcFile
	score int
}

func aiArchRepresentativeFiles(a *analysis, prompt string) []srcFile {
	terms := make(map[string]bool)
	for _, term := range strings.FieldsFunc(strings.ToLower(prompt), func(r rune) bool {
		return unicode.Is(unicode.Han, r) || !unicode.IsLetter(r) && !unicode.IsNumber(r) && !strings.ContainsRune("._-/", r)
	}) {
		if len(term) >= 3 {
			terms[strings.TrimSuffix(term, ".")] = true
		}
	}
	var ranked []aiArchFileRank
	for _, dir := range a.dirs {
		var samples []aiArchFileRank
		for _, file := range a.groups[dir] {
			samples = append(samples, aiArchFileRank{file, aiArchFileScore(file.path, a.infos[file.path], terms)})
		}
		sort.Slice(samples, func(i, j int) bool {
			if samples[i].score != samples[j].score {
				return samples[i].score > samples[j].score
			}
			return samples[i].file.path < samples[j].file.path
		})
		for i, sample := range samples[:min(2, len(samples))] {
			// 样本预算紧时先覆盖每个模块，再补充模块内部细节。
			sample.score -= i * 40
			ranked = append(ranked, sample)
		}
	}
	sort.SliceStable(ranked, func(i, j int) bool { return ranked[i].score > ranked[j].score })
	files := make([]srcFile, 0, len(ranked))
	for _, sample := range ranked {
		files = append(files, sample.file)
	}
	return files
}

func aiArchFileScore(rel string, info *fileInfo, terms map[string]bool) int {
	lower := strings.ToLower(rel)
	base := path.Base(lower)
	ext := path.Ext(base)
	stem := strings.TrimSuffix(base, ext)
	score := min(8, len(info.syms)) + min(5, len(info.imports))
	switch stem {
	case "main", "index", "app", "server", "program", "routes", "__main__", "manage":
		score += 20
	}
	if ext == ".h" || ext == ".hpp" {
		score += 5
	}
	if strings.HasPrefix(stem, "test_") || strings.HasSuffix(stem, "_test") || strings.HasSuffix(stem, ".test") || strings.HasSuffix(stem, ".spec") ||
		strings.Contains("/"+lower, "/tests/") || strings.Contains("/"+lower, "/test/") || strings.Contains("/"+lower, "/testdata/") || strings.Contains("/"+lower, "/fixtures/") {
		score -= 50
	}
	if terms[lower] || terms[base] || terms[stem] {
		return score + 100
	}
	for _, symbol := range info.syms {
		if terms[strings.ToLower(symbol.Name)] {
			return score + 100
		}
	}
	return score
}
