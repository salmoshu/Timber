package main

import (
	"context"
	"errors"
	"math"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"unicode"
)

type knowledgeHit struct {
	Path      string  `json:"path"`
	Commit    string  `json:"commit"`
	FirstLine int     `json:"firstLine"`
	LastLine  int     `json:"lastLine"`
	Text      string  `json:"text"`
	Score     float64 `json:"score"`
}

type knowledgeFilePage struct {
	Path       string `json:"path"`
	Commit     string `json:"commit"`
	FirstLine  int    `json:"firstLine"`
	LastLine   int    `json:"lastLine"`
	TotalLines int    `json:"totalLines"`
	Text       string `json:"text"`
	Truncated  bool   `json:"truncated"`
}

type knowledgeWeightedTerm struct {
	text   string
	weight float64
}

var knowledgeStopTerms = map[string]bool{
	"the": true, "and": true, "how": true, "what": true, "which": true, "from": true, "this": true,
	"does": true, "where": true, "why": true, "about": true, "with": true, "is": true, "to": true,
	"of": true, "in": true, "on": true, "a": true, "an": true, "it": true, "for": true, "that": true,
	"如何": true, "怎么": true, "什么": true, "哪里": true, "哪些": true, "项目": true, "这个": true,
	"怎样": true, "请问": true, "一下": true, "可以": true, "是否": true, "里面": true, "什么样": true,
}

func knowledgeTerms(query string) []string {
	words := strings.FieldsFunc(query, func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsDigit(r) })
	terms := []string{}
	seen := map[string]bool{}
	add := func(value string) {
		value = strings.ToLower(value)
		if !seen[value] && !knowledgeStopTerms[value] && len([]rune(value)) >= 2 {
			seen[value] = true
			terms = append(terms, value)
		}
	}
	for _, word := range words {
		runes := []rune(word)
		for i := 0; i < len(runes); {
			j := i + 1
			han := unicode.Is(unicode.Han, runes[i])
			for j < len(runes) && unicode.Is(unicode.Han, runes[j]) == han {
				j++
			}
			if han {
				for width := 3; width >= 2; width-- {
					for k := i; k+width <= j; k++ {
						add(string(runes[k : k+width]))
					}
				}
			} else {
				add(string(runes[i:j]))
				start := i
				for n := i + 1; n < j; n++ {
					if unicode.IsUpper(runes[n]) && (unicode.IsLower(runes[n-1]) ||
						(n+1 < j && unicode.IsLower(runes[n+1]) && unicode.IsUpper(runes[n-1]))) {
						add(string(runes[start:n]))
						start = n
					}
				}
				add(string(runes[start:j]))
			}
			i = j
		}
	}
	return terms[:min(48, len(terms))]
}

func knowledgeSearch(ctx context.Context, item *knowledgeSnapshot, query string, limit int) ([]knowledgeHit, error) {
	terms := knowledgeTerms(query)
	hits := []knowledgeHit{}
	if len(terms) == 0 {
		return hits, nil
	}

	// Weights are based on how many indexed files contain the term. This keeps
	// frequently repeated words from overwhelming rare symbols and identifiers.
	frequency := make([]int, len(terms))
	for _, file := range item.Files {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		name, content := strings.ToLower(file.Path), strings.ToLower(file.Text)
		for i, term := range terms {
			if strings.Contains(content, term) || strings.Contains(name, term) || knowledgeSummaryContains(file.Summaries, term) {
				frequency[i]++
			}
		}
	}
	active := []knowledgeWeightedTerm{}
	for i, df := range frequency {
		if df > 0 {
			weight := math.Log1p((float64(len(item.Files)-df) + .5) / (float64(df) + .5))
			active = append(active, knowledgeWeightedTerm{terms[i], max(.35, weight)})
		}
	}
	if len(active) == 0 {
		return hits, nil
	}
	for _, file := range item.Files {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		name := strings.ToLower(file.Path)
		fileWeight := 0.0
		for _, term := range active {
			if strings.Contains(name, term.text) {
				fileWeight += term.weight * 1.5
			}
		}
		summaryScores := knowledgeSummaryScores(file, active)
		for chunkIndex, chunk := range file.Ranges {
			if chunk.Start < 0 || chunk.End < chunk.Start || chunk.End > len(file.Text) {
				continue
			}
			text := file.Text[chunk.Start:chunk.End]
			lower := strings.ToLower(text)
			score := fileWeight
			matched := 0
			for _, term := range active {
				if occurrences := strings.Count(lower, term.text); occurrences > 0 {
					score += term.weight * (1 + .15*math.Log(float64(min(8, occurrences))))
					matched++
				}
			}
			// A generated summary can match a natural-language query even when
			// the source chunk contains none of the query's words. Its score is
			// assigned only to the source ranges covered by that summary, so the
			// returned hit still opens real code at the pinned commit.
			score += summaryScores[chunkIndex]
			if score > 0 {
				hits = append(hits, knowledgeHit{Path: file.Path, Commit: item.Commit, FirstLine: chunk.First, LastLine: chunk.Last,
					Text: text, Score: score * (1 + .12*float64(matched))})
			}
		}
	}
	sort.SliceStable(hits, func(i, j int) bool { return hits[i].Score > hits[j].Score })
	selected := []knowledgeHit{}
	for _, hit := range hits {
		sameFile := 0
		duplicate := false
		for _, prior := range selected {
			if prior.Path != hit.Path {
				continue
			}
			sameFile++
			intersection := min(prior.LastLine, hit.LastLine) - max(prior.FirstLine, hit.FirstLine) + 1
			if intersection > 0 && intersection*2 >= min(prior.LastLine-prior.FirstLine+1, hit.LastLine-hit.FirstLine+1) {
				duplicate = true
			}
		}
		if !duplicate && sameFile < 2 {
			selected = append(selected, hit)
		}
		if len(selected) == limit {
			break
		}
	}
	return selected, nil
}

// knowledgeSummaryContains reports whether any generated summary contains the
// term. Summary text is normalized at import time.
func knowledgeSummaryContains(summaries []knowledgeSummary, term string) bool {
	for _, summary := range summaries {
		if strings.Contains(summary.Text, term) {
			return true
		}
	}
	return false
}

// Source chunks have non-decreasing line starts and ends. Only consider chunks
// that overlap the node's actual line range.
func knowledgeSummaryChunkBounds(ranges []knowledgeRange, first, last int) (int, int) {
	begin := sort.Search(len(ranges), func(i int) bool { return ranges[i].Last >= first })
	end := sort.Search(len(ranges), func(i int) bool { return ranges[i].First > last })
	return begin, max(begin, end)
}

// Split each summary's score across the source chunks it overlaps. For each
// chunk use its strongest summary so overlapping nodes don't stack their scores.
func knowledgeSummaryScores(file knowledgeIndexedFile, active []knowledgeWeightedTerm) map[int]float64 {
	var scores map[int]float64
	for _, summary := range file.Summaries {
		first, last := summary.First, summary.Last
		if first < 1 || last < first {
			continue
		}
		base := 0.0
		matched := 0
		for _, term := range active {
			if n := strings.Count(summary.Text, term.text); n > 0 {
				base += term.weight * (1 + .15*math.Log(float64(min(8, n))))
				matched++
			}
		}
		if matched == 0 {
			continue
		}
		begin, end := knowledgeSummaryChunkBounds(file.Ranges, first, last)
		if begin == end {
			continue
		}
		base *= .75 * (1 + .12*float64(min(4, matched)))
		totalOverlap := 0
		for _, chunk := range file.Ranges[begin:end] {
			totalOverlap += min(chunk.Last, last) - max(chunk.First, first) + 1
		}
		if scores == nil {
			scores = make(map[int]float64)
		}
		for i := begin; i < end; i++ {
			chunk := file.Ranges[i]
			overlap := min(chunk.Last, last) - max(chunk.First, first) + 1
			scores[i] = max(scores[i], base*float64(overlap)/float64(max(last-first+1, totalOverlap)))
		}
	}
	return scores
}

func knowledgeReadFile(item *knowledgeSnapshot, path string, start int) (knowledgeFilePage, error) {
	for _, file := range item.Files {
		if file.Path != path {
			continue
		}
		starts := knowledgeLineStarts(file.Text)
		if start < 1 || start > len(starts) {
			return knowledgeFilePage{}, errors.New("行号不在文件范围内")
		}
		last := min(start+119, len(starts))
		end := len(file.Text)
		if last < len(starts) {
			end = starts[last]
		}
		begin := starts[start-1]
		for last > start && end-begin > 48<<10 {
			last--
			end = starts[last]
		}
		truncated := end-begin > 48<<10
		if truncated {
			end = knowledgeUTF8Boundary(file.Text, begin+(48<<10))
		}
		return knowledgeFilePage{Path: path, Commit: item.Commit, FirstLine: start, LastLine: last,
			TotalLines: len(starts), Text: file.Text[begin:end], Truncated: truncated}, nil
	}
	return knowledgeFilePage{}, errors.New("该文件不在指定提交的索引中")
}

func (s *server) handleKnowledgeSearch(w http.ResponseWriter, r *http.Request) {
	p := s.project(w, r)
	if p == nil {
		return
	}
	query := r.URL.Query()
	q := strings.TrimSpace(query.Get("q"))
	if q == "" || len([]rune(q)) > 2000 {
		writeError(w, 400, "请输入有效的检索问题")
		return
	}
	item, err := s.knowledge.loadSnapshot(p.ID, query.Get("commit"))
	if err != nil {
		writeError(w, 404, "此提交的知识索引不可用，请更新或重建索引")
		return
	}
	limit := 10
	if requested, err := strconv.Atoi(query.Get("limit")); err == nil && requested > 0 {
		limit = min(requested, limit)
	}
	hits, err := knowledgeSearch(r.Context(), item, q, limit)
	if err == nil {
		writeJSON(w, 200, hits)
	}
}

func (s *server) handleKnowledgeFile(w http.ResponseWriter, r *http.Request) {
	p := s.project(w, r)
	if p == nil {
		return
	}
	query := r.URL.Query()
	item, err := s.knowledge.loadSnapshot(p.ID, query.Get("commit"))
	if err != nil {
		writeError(w, 404, "此提交的知识索引不可用")
		return
	}
	line, err := strconv.Atoi(query.Get("line"))
	if err != nil {
		writeError(w, 400, "无效的行号")
		return
	}
	page, err := knowledgeReadFile(item, query.Get("path"), line)
	if err != nil {
		writeError(w, 404, err.Error())
		return
	}
	writeJSON(w, 200, page)
}
