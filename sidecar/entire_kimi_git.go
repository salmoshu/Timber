package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

func entireGitShellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "'\\''") + "'"
}

// Git for Windows runs hooks in its POSIX shell, which uses ':' rather than
// ';' and converts /c/... PATH entries back for native executables.
func entireGitShellPath(dir string) (string, error) {
	if !filepath.IsAbs(dir) || strings.ContainsAny(dir, "\r\n\x00"+string(os.PathListSeparator)) {
		return "", errors.New("Entire 桥接目录不能加入 Git 钩子的 PATH")
	}
	if runtime.GOOS == "windows" {
		if drive := filepath.VolumeName(dir); len(drive) == 2 && drive[1] == ':' {
			return "/" + strings.ToLower(drive[:1]) + filepath.ToSlash(dir[len(drive):]), nil
		}
		return filepath.ToSlash(dir), nil
	}
	return dir, nil
}

func updateEntireGitHook(data, event, cli, prefix string) (string, bool) {
	const pathEnd = `:"$PATH" `
	const then = "; then "
	if !strings.Contains(data, "\n# Entire CLI hooks") {
		return data, false
	}
	launchers := []string{"entire", entireGitShellQuote(cli)}
	if resolved, err := filepath.EvalSymlinks(cli); err == nil && resolved != cli {
		launchers = append(launchers, entireGitShellQuote(resolved))
	}
	lines := strings.Split(data, "\n")
	if event == "pre-push" {
		for _, line := range lines {
			// A chained hook comment may mention the variable, but that does
			// not make a legacy wrapper a refs-replay hook.
			if strings.HasPrefix(strings.TrimSpace(line), "if ") &&
				(strings.Contains(line, "ENTIRE_PRE_PUSH_STDIN_REFS=") || strings.Contains(line, "if _entire_refs=")) {
				return updateEntirePrePushRefsHook(data, lines, launchers, prefix)
			}
		}
	}
	for i, line := range lines {
		if !strings.HasPrefix(line, "if ") {
			continue
		}
		at := strings.Index(line, then)
		if at < 0 {
			continue
		}
		start := at + len(then)
		invocation := line[start:]
		if strings.HasPrefix(invocation, "PATH='") {
			if end := strings.Index(invocation, pathEnd); end >= 0 {
				invocation = invocation[end+len(pathEnd):]
			}
		}
		for _, launcher := range launchers {
			if strings.HasPrefix(invocation, launcher+" hooks git "+event+" ") {
				lines[i] = line[:start] + prefix + invocation
				return strings.Join(lines, "\n"), true
			}
		}
	}
	return data, false
}

// Entire v0.13.5 and v0.13.6 ship the same pre-push template. Match its stock
// header and complete command line before editing either call. The line saves
// Git's stdin and can refuse a push, so a partial/prefix match is insufficient.
func updateEntirePrePushRefsHook(data string, lines, launchers []string, prefix string) (string, bool) {
	header := [...]string{
		"#!/bin/sh",
		"# Entire CLI hooks",
		"# Pre-push hook: push session logs alongside user's push",
		`# $1 is the remote name (e.g., "origin")`,
	}
	if len(lines) <= len(header) {
		return data, false
	}
	for i, want := range header {
		if strings.TrimSuffix(lines[i], "\r") != want {
			return data, false
		}
	}
	i := len(header)
	line := strings.TrimSuffix(lines[i], "\r")
	for _, launcher := range launchers {
		start := "if " + entirePrePushAvailabilityTest(launcher) + "; then " +
			`if _entire_refs="$(mktemp "${TMPDIR:-/tmp}/entire-pre-push.XXXXXX" 2>/dev/null)"; then ` +
			`if cat > "$_entire_refs"; then ENTIRE_PRE_PUSH_STDIN_REFS=1 `
		invocation, ok := strings.CutPrefix(line, start)
		if !ok {
			continue
		}
		existing, ok := entirePrePushBridgePrefix(invocation)
		if !ok || line != start+entirePrePushRefsTail(launcher, existing) {
			continue
		}
		// Retain the original line ending and the remaining file, including any
		// chained hook. PATH is assigned only for Entire, never for the chain.
		lines[i] = start + entirePrePushRefsTail(launcher, prefix) + lines[i][len(line):]
		return strings.Join(lines, "\n"), true
	}
	return data, false
}

func entirePrePushAvailabilityTest(launcher string) string {
	if launcher == "entire" {
		return "command -v entire >/dev/null 2>&1"
	}
	p := strings.TrimPrefix(launcher, "'")
	if entireWindowsDriveOffset(p) == 0 {
		// Git for Windows requires -f rather than -x for native drive paths.
		return "[ -f " + launcher + " ]"
	}
	return "[ -x " + launcher + " ]"
}

func entirePrePushRefsTail(launcher, prefix string) string {
	const warning = "[entire] could not save git's pre-push ref list (is TMPDIR full?); stopping the push so the hooks after Entire don't run without it"
	call := prefix + launcher + ` hooks git pre-push "$1" < `
	return call + `"$_entire_refs" || { _entire_status=$?; rm -f "$_entire_refs"; exit "$_entire_status"; }; ` +
		`exec < "$_entire_refs"; rm -f "$_entire_refs"; else rm -f "$_entire_refs"; ` +
		`printf '%s\n' ` + entireGitShellQuote(warning) + ` >&2; exit 1; fi; ` +
		"else ENTIRE_PRE_PUSH_STDIN_REFS=0 " + call + "/dev/null || exit $?; fi; fi"
}

// A previously updated hook may refer to another Timber bridge directory.
// Accept only our literal, shell-quoted PATH form, never shell expressions.
func entirePrePushBridgePrefix(invocation string) (string, bool) {
	after, patched := strings.CutPrefix(invocation, "PATH='")
	if !patched {
		return "", true
	}
	const end = `':"$PATH" `
	quoted, _, ok := strings.Cut(after, end)
	if !ok {
		return "", false
	}
	decoded := strings.ReplaceAll(quoted, `'\''`, "'")
	if !strings.HasPrefix(decoded, "/") || strings.ContainsAny(decoded, "\r\n\x00") ||
		entireGitShellQuote(decoded) != "'"+quoted+"'" {
		return "", false
	}
	return "PATH='" + quoted + end, true
}

// Adapt only the command Entire itself generates. Chain hooks (including
// .pre-entire) keep their original environment and bytes. Without this
// command-scoped PATH, a regular git commit cannot discover the external agent
// when the user's shell has never been launched by Timber.
func setEntireKimiGitHookPath(ctx context.Context, root, cli, bin string, install bool) error {
	dir, err := gitRunContext(ctx, root, 5*time.Second, "rev-parse", "--path-format=absolute", "--git-path", "hooks")
	if err != nil {
		return err
	}
	dir = filepath.Clean(strings.TrimSpace(dir))
	info, err := os.Lstat(dir)
	if err != nil || !filepath.IsAbs(dir) || !info.IsDir() {
		return errors.New("无法确认 Git 钩子目录")
	}
	shBin, err := entireGitShellPath(bin)
	if err != nil {
		return err
	}
	prefix := "PATH=" + entireGitShellQuote(shBin) + `:"$PATH" `
	type patch struct {
		path     string
		mode     os.FileMode
		old, new []byte
	}
	var changes []patch
	for _, name := range []string{"prepare-commit-msg", "commit-msg", "post-commit", "post-rewrite", "pre-push"} {
		file := filepath.Join(dir, name)
		data, mode, err := readEntireLocalFile(file, 256<<10)
		if err != nil {
			return err
		}
		next, found := updateEntireGitHook(string(data), name, cli, prefix)
		if !found {
			return fmt.Errorf("无法识别 Entire 生成的 %s 钩子，未改动该钩子", name)
		}
		if next != string(data) {
			if !install {
				return errors.New("Entire 的 Git 钩子尚未加载 Kimi Code 桥接程序")
			}
			changes = append(changes, patch{file, mode, data, []byte(next)})
		}
	}
	for i, change := range changes {
		if err := writeEntirePrivateFile(change.path, change.mode, change.new); err != nil {
			for _, previous := range changes[:i] {
				_ = writeEntirePrivateFile(previous.path, previous.mode, previous.old)
			}
			return err
		}
	}
	return nil
}
