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
