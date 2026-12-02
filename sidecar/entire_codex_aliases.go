package main

import (
	"errors"
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
)

func entireWindowsDriveOffset(path string) int {
	offset := 0
	if strings.HasPrefix(path, "\\\\?\\") {
		offset = 4
	}
	if len(path) < offset+3 || path[offset+1] != ':' || (path[offset+2] != '\\' && path[offset+2] != '/') {
		return -1
	}
	letter := path[offset] | 0x20
	if letter < 'a' || letter > 'z' {
		return -1
	}
	return offset
}

func entireWindowsDriveAlias(path string) string {
	offset := entireWindowsDriveOffset(path)
	if offset < 0 {
		return path
	}
	return path[:offset] + string(path[offset]^0x20) + path[offset+1:]
}

func entireWithoutWindowsDrivePrefix(path string) string {
	if offset := entireWindowsDriveOffset(path); offset > 0 {
		return path[offset:]
	}
	return path
}

func sameCodexHookFile(a, b string) bool {
	if !filepath.IsAbs(a) || !filepath.IsAbs(b) {
		return false
	}
	if filepath.Clean(a) == filepath.Clean(b) {
		return true
	}
	if runtime.GOOS != "windows" || !sameEntirePath(entireWithoutWindowsDrivePrefix(a), entireWithoutWindowsDrivePrefix(b)) {
		return false
	}
	// Windows directories can opt into case sensitivity. An alias is safe to
	// use for approval only if the regular project file is physically the same.
	if !regularProjectCodexHook(a) || !regularProjectCodexHook(b) {
		return false
	}
	left, lerr := os.Lstat(a)
	right, rerr := os.Lstat(b)
	return lerr == nil && rerr == nil && os.SameFile(left, right)
}

type codexEntireDefinition struct {
	event, command, hash string
}

func (hook codexListedHook) entireDefinition() codexEntireDefinition {
	return codexEntireDefinition{hook.Event, hook.Command, hook.Hash}
}

func entireCodexDefinitions(hooks []codexListedHook) map[codexEntireDefinition]int {
	counts := make(map[codexEntireDefinition]int)
	for _, hook := range hooks {
		counts[hook.entireDefinition()]++
	}
	return counts
}

var errEntireCodexAliasMismatch = errors.New("Codex 在不同路径下返回的 Entire 钩子不一致，请检查 /hooks 后重试")

func mergeEntireCodexScopes(scopes []codexEntireInventory) (codexEntireInventory, error) {
	first := scopes[0]
	if len(scopes) == 1 {
		return first, nil
	}
	definitions := entireCodexDefinitions(first.hooks)
	byKey := make(map[string]codexListedHook)
	for _, scope := range scopes {
		if scope.source != first.source || !maps.Equal(definitions, entireCodexDefinitions(scope.hooks)) {
			return codexEntireInventory{}, errEntireCodexAliasMismatch
		}
		for _, hook := range scope.hooks {
			if prior, found := byKey[hook.Key]; found {
				if prior.entireDefinition() != hook.entireDefinition() || prior.Trust != hook.Trust {
					return codexEntireInventory{}, errEntireCodexAliasMismatch
				}
			} else {
				byKey[hook.Key] = hook
			}
		}
	}

	result := codexEntireInventory{source: first.source, driveAliases: len(byKey) > len(first.hooks)}
	for _, hook := range byKey {
		if hook.Trust != "trusted" {
			result.pending = append(result.pending, hook)
		}
	}
	sort.Slice(result.pending, func(i, j int) bool { return result.pending[i].Key < result.pending[j].Key })
	return result, nil
}

func listEntireCodexHooks(rpc *modelRPC, root string, paths []string) (codexEntireInventory, error) {
	first, err := listEntireCodexHookScope(rpc, root, paths)
	if err != nil || runtime.GOOS != "windows" {
		return first, err
	}

	// Codex can use separate trust keys for E: and e: even though they read the
	// same file. For linked worktrees, also query the main checkout only when
	// Codex actually uses its hook file for this worktree.
	cwds := []string{entireWindowsDriveAlias(root)}
	sourceRoot := filepath.Dir(filepath.Dir(first.source))
	if !sameEntirePath(entireWithoutWindowsDrivePrefix(root), entireWithoutWindowsDrivePrefix(sourceRoot)) {
		cwds = append(cwds, sourceRoot, entireWindowsDriveAlias(sourceRoot))
	}
	scopes := []codexEntireInventory{first}
	seen := map[string]bool{filepath.Clean(root): true}
	for _, cwd := range cwds {
		cwd = filepath.Clean(cwd)
		if seen[cwd] {
			continue
		}
		seen[cwd] = true
		next, err := listEntireCodexHookScope(rpc, cwd, paths)
		if err != nil {
			return codexEntireInventory{}, err
		}
		scopes = append(scopes, next)
	}
	return mergeEntireCodexScopes(scopes)
}
