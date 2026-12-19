package main

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"os/exec"
	"strings"
	"sync"
	"time"
)

// Only searchable summaries are cached. Numstat and decorations still come from Git for the requested page.
const historyCacheBytes = 32 << 20
const historyCacheEntries = 8
const summaryFormat = "%H%x1f%P%x1f%an%x1f%ae%x1f%s"

type commitSummary struct{ sha, fields string }
type commitIndex struct {
	version string
	rows    []commitSummary
	bytes   int
}

type historyCacheEntry struct {
	index *commitIndex
	used  uint64
}

type historyCache struct {
	mu      sync.Mutex
	entries map[string]historyCacheEntry
	clock   uint64
}

func (c *historyCache) lookup(key string) *commitIndex {
	c.mu.Lock()
	defer c.mu.Unlock()
	entry, ok := c.entries[key]
	if !ok {
		return nil
	}
	c.clock++
	entry.used = c.clock
	c.entries[key] = entry
	return entry.index
}

func (c *historyCache) store(key string, index *commitIndex) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.entries == nil {
		c.entries = make(map[string]historyCacheEntry)
	}
	c.clock++
	c.entries[key] = historyCacheEntry{index: index, used: c.clock}
	for len(c.entries) > 0 {
		size := 0
		oldest := key
		for k, entry := range c.entries {
			size += entry.index.bytes
			if entry.used < c.entries[oldest].used {
				oldest = k
			}
		}
		if size <= historyCacheBytes && len(c.entries) <= historyCacheEntries {
			return
		}
		delete(c.entries, oldest)
	}
}

type historyPage struct {
	query              string
	skip, limit, total int
	matches            []string
}

func (p *historyPage) consider(row commitSummary) {
	if !strings.HasPrefix(row.sha, p.query) && !strings.Contains(row.fields, p.query) {
		return
	}
	if p.total >= p.skip && len(p.matches) < p.limit {
		p.matches = append(p.matches, row.sha)
	}
	p.total++
}

// A linear fast-forward can prepend just the new commits. Merges, rewrites and branch set changes
// use Git's full date order. If the budget is exceeded, keep matching the stream without caching it.
func scanHistory(ctx context.Context, dir string, revisions []string, version string, previous *commitIndex, page *historyPage) (*commitIndex, error) {
	args := append([]string{"log", "--date-order", "--format=" + summaryFormat}, revisions...)
	if previous != nil {
		args = append(args, "^"+previous.version)
	}
	cmd := exec.CommandContext(ctx, "git", append(args, "--")...)
	cmd.Dir = dir
	out, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	index := &commitIndex{version: version, bytes: len(version)}
	next := version
	linear := true
	reader := bufio.NewReader(out)
	for {
		line, readErr := reader.ReadString('\n')
		sha, other, ok := strings.Cut(strings.TrimSuffix(line, "\n"), "\x1f")
		if parents, fields, found := strings.Cut(other, "\x1f"); ok && found {
			if previous != nil {
				linear = linear && sha == next && !strings.Contains(parents, " ")
				next = parents
			}
			row := commitSummary{sha: strings.Clone(sha), fields: strings.ToLower(fields)}
			page.consider(row)
			if index != nil {
				index.bytes += len(line) + 48
				if index.bytes > historyCacheBytes {
					index = nil
				} else {
					index.rows = append(index.rows, row)
				}
			}
		}
		if readErr != nil {
			if readErr != io.EOF {
				_ = out.Close()
				_ = cmd.Wait()
				return nil, readErr
			}
			break
		}
	}
	if err := cmd.Wait(); err != nil {
		return nil, err
	}
	if previous != nil {
		if !linear || next != previous.version {
			return nil, fmt.Errorf("历史顺序已变更")
		}
		for _, row := range previous.rows {
			page.consider(row)
		}
		if index != nil && index.bytes+previous.bytes <= historyCacheBytes {
			index.rows = append(index.rows, previous.rows...)
			index.bytes += previous.bytes
		} else {
			index = nil
		}
	}
	return index, nil
}

func (c *historyCache) search(parent context.Context, dir, ref string, revisions []string, query string, skip, limit int) ([]string, int, error) {
	ctx, cancel := context.WithTimeout(parent, 60*time.Second)
	defer cancel()
	key := dir + "\x00" + ref
	version := revisions[0]
	if ref == "all-branches" {
		tips, err := gitRunContext(ctx, dir, 10*time.Second, append(append([]string{"rev-list", "--no-walk=unsorted"}, revisions...), "--")...)
		if err != nil {
			return nil, 0, err
		}
		version = tips
	}
	// A fetch can deepen a shallow clone without changing its HEAD.
	shallow, err := gitRunContext(ctx, dir, 10*time.Second, "rev-parse", "--is-shallow-repository")
	cacheable := err == nil && strings.TrimSpace(shallow) == "false"
	var previous *commitIndex
	if cacheable {
		previous = c.lookup(key)
	}
	page := historyPage{query: query, skip: skip, limit: limit}
	if previous != nil && previous.version == version {
		for i, row := range previous.rows {
			if i%1024 == 0 && ctx.Err() != nil {
				return nil, 0, ctx.Err()
			}
			page.consider(row)
		}
		return page.matches, page.total, nil
	}
	if ref == "all-branches" {
		previous = nil
	}
	index, err := scanHistory(ctx, dir, revisions, version, previous, &page)
	if err != nil && previous != nil && ctx.Err() == nil {
		page.total, page.matches = 0, nil
		index, err = scanHistory(ctx, dir, revisions, version, nil, &page)
	}
	if err != nil {
		return nil, 0, err
	}
	if cacheable && index != nil {
		c.store(key, index)
	}
	return page.matches, page.total, nil
}
