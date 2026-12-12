package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// Only the selected workspace file is supplied by the client. The executable
// and flags are chosen here, never from a command line or a shebang argument.
type scriptInfo struct {
	Interpreter string `json:"interpreter,omitempty"`
	Hash        string `json:"hash,omitempty"`
}

func scriptInterpreter(path string, header []byte) string {
	name := strings.ToLower(filepath.Base(path))
	ext := filepath.Ext(name)
	switch ext {
	case ".cmd", ".bat":
		if runtime.GOOS == "windows" {
			return "cmd"
		}
		return ""
	case ".ps1":
		return "pwsh"
	case ".py", ".pyw":
		return "python"
	case ".js", ".mjs", ".cjs":
		return "node"
	case ".ts", ".cts", ".mts":
		if strings.HasSuffix(name, ".d"+ext) {
			return ""
		}
		return "typescript"
	case ".bash", ".zsh", ".php", ".lua", ".fish":
		return ext[1:]
	case ".rb":
		return "ruby"
	case ".pl":
		return "perl"
	}
	line, _, _ := strings.Cut(string(header), "\n")
	if strings.HasPrefix(line, "#!") {
		fields := strings.Fields(strings.TrimPrefix(line, "#!"))
		if len(fields) > 0 && filepath.Base(fields[0]) == "env" {
			fields = fields[1:]
			if len(fields) > 0 && fields[0] == "-S" {
				fields = fields[1:]
			}
		}
		if len(fields) > 0 {
			switch command := filepath.Base(fields[0]); command {
			case "python", "python3":
				return "python"
			case "node", "sh", "bash", "zsh", "fish", "perl", "ruby", "php", "lua", "pwsh":
				return command
			}
		}
	}
	if ext == ".sh" {
		return "bash"
	}
	return ""
}

func inspectScript(p *Project, path string) (scriptInfo, error) {
	if path == "" || uaWorkspacePath(path) != path || (p.Kind == "file" && path != p.File) {
		return scriptInfo{}, errUAWorkspaceLink
	}
	file, err := uaOpenWorkspaceFile(p.Path, strings.Split(path, "/"))
	if err != nil {
		return scriptInfo{}, err
	}
	defer file.Close()
	header, err := io.ReadAll(io.LimitReader(file, 512))
	if err != nil {
		return scriptInfo{}, err
	}
	interpreter := scriptInterpreter(path, header)
	if interpreter == "" || bytes.IndexByte(header, 0) >= 0 && interpreter != "pwsh" {
		return scriptInfo{}, nil
	}
	hash := sha256.New()
	hash.Write(header)
	n, err := io.Copy(hash, io.LimitReader(file, maxDocBytes+1-int64(len(header))))
	if err != nil {
		return scriptInfo{}, err
	}
	if n+int64(len(header)) > maxDocBytes {
		return scriptInfo{}, fmt.Errorf("脚本超过 8 MB")
	}
	return scriptInfo{Interpreter: interpreter, Hash: fmt.Sprintf("%x", hash.Sum(nil))}, nil
}

func (s *server) handleScriptInfo(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	p := s.project(w, r)
	if p == nil {
		return
	}
	if r.URL.Query().Get("ref") != "" {
		writeJSON(w, 200, scriptInfo{})
		return
	}
	info, err := inspectScript(p, r.URL.Query().Get("path"))
	if err != nil {
		writeError(w, 400, err.Error())
		return
	}
	writeJSON(w, 200, info)
}

// Prefer Git for Windows' native Bash. The Windows system bash launcher
// expects WSL paths and must not receive a path like C:\work\script.sh.
func scriptExecutable(interpreter string) (string, error) {
	names := []string{interpreter}
	switch interpreter {
	case "pwsh":
		if runtime.GOOS == "windows" {
			names = append(names, "powershell")
		}
	case "python":
		names = []string{"python3", "python"}
		if runtime.GOOS == "windows" {
			names = []string{"python", "py", "python3"}
		}
	case "typescript":
		names = []string{"node"}
	case "sh", "bash":
		if runtime.GOOS == "windows" {
			if git, err := exec.LookPath("git.exe"); err == nil {
				names = append([]string{filepath.Join(filepath.Dir(git), "..", "bin", interpreter+".exe")}, names...)
			}
		}
	}
	for _, name := range names {
		path, err := exec.LookPath(name)
		if err != nil || !filepath.IsAbs(path) {
			continue
		}
		if runtime.GOOS == "windows" {
			if !strings.EqualFold(filepath.Ext(path), ".exe") {
				continue
			}
			if interpreter == "bash" && strings.EqualFold(filepath.Dir(path), filepath.Join(os.Getenv("SystemRoot"), "System32")) {
				continue
			}
			if interpreter == "python" && strings.EqualFold(filepath.Base(filepath.Dir(path)), "WindowsApps") {
				continue
			}
		}
		return path, nil
	}
	return "", fmt.Errorf("未找到 %s，请在项目所在环境安装并加入 PATH", strings.Join(names, " 或 "))
}

func scriptCommand(ctx context.Context, root, path, interpreter string) (*exec.Cmd, error) {
	executable, err := scriptExecutable(interpreter)
	if err != nil {
		return nil, err
	}
	file := filepath.Join(root, filepath.FromSlash(path))
	args := []string{file}
	var env []string
	switch interpreter {
	case "cmd":
		// A single expansion of a quoted value keeps spaces, ampersands and
		// percent signs in a batch filename out of the command syntax.
		args = []string{"/d", "/v:off", "/s", "/c", "%TIMBER_BATCH_FILE%"}
		env = []string{"TIMBER_BATCH_FILE=\"" + file + "\""}
	case "pwsh":
		args = []string{"-NoLogo", "-NoProfile", "-NonInteractive", "-File", file}
	case "python":
		args = []string{"-u", file}
		env = []string{"PYTHONIOENCODING=utf-8"}
	case "typescript":
		args = []string{"--experimental-strip-types", file}
	}
	cmd := exec.CommandContext(ctx, executable, args...)
	cmd.Dir = root
	if env != nil {
		cmd.Env = append(cmd.Environ(), env...)
	}
	prepTreeCmd(cmd)
	cmd.Cancel = func() error {
		if err := killTree(cmd); err != nil {
			return cmd.Process.Kill()
		}
		return nil
	}
	cmd.WaitDelay = 3 * time.Second
	return cmd, nil
}

// Keep draining pipes after the limit so noisy scripts can still exit normally.
// JSON encodes []byte as base64, preserving split multibyte characters.
type scriptOutput struct {
	encoder   *json.Encoder
	flush     func()
	remaining int
	truncated bool
}

func (out *scriptOutput) Write(data []byte) (int, error) {
	n := len(data)
	if n > out.remaining {
		data = data[:out.remaining]
		out.truncated = true
	}
	if len(data) > 0 {
		if err := out.encoder.Encode(map[string]any{"event": "output", "data": data}); err != nil {
			return 0, err
		}
		out.remaining -= len(data)
		out.flush()
	}
	return n, nil
}

func (s *server) handleRunScript(w http.ResponseWriter, r *http.Request) {
	// A standalone dev server with a public default token is not a runner.
	if s.token == "" || s.token == "dev-token" {
		writeError(w, 403, "请使用桌面应用或已配置独立访问令牌的 Timber 服务")
		return
	}
	p := s.project(w, r)
	if p == nil {
		return
	}
	var req struct{ Path, Hash, Ref, Revision string }
	r.Body = http.MaxBytesReader(w, r.Body, 16<<10)
	if readJSON(r, &req) != nil || req.Ref != "" || req.Revision != "" || r.URL.Query().Get("ref") != "" {
		writeError(w, 400, "仅可执行当前工作区的脚本")
		return
	}
	info, err := inspectScript(p, req.Path)
	if err != nil || info.Interpreter == "" {
		writeError(w, 400, "脚本不存在、路径无效或类型不支持")
		return
	}
	if req.Hash != info.Hash {
		writeError(w, 409, "脚本已更改，请重新确认后执行")
		return
	}
	cmd, err := scriptCommand(r.Context(), p.Path, req.Path, info.Interpreter)
	if err != nil {
		writeError(w, 400, err.Error())
		return
	}
	w.Header().Set("Content-Type", "application/x-ndjson; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	stream := &scriptOutput{encoder: json.NewEncoder(w), remaining: 2 << 20, flush: func() {
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
	}}
	cmd.Stdout, cmd.Stderr = stream, stream
	err = cmd.Run()
	if r.Context().Err() != nil {
		return
	}
	result := map[string]any{"code": cmd.ProcessState.ExitCode(), "truncated": stream.truncated}
	var exitErr *exec.ExitError
	if err != nil && !errors.As(err, &exitErr) {
		result["error"] = err.Error()
	}
	_ = stream.encoder.Encode(map[string]any{"event": "result", "result": result})
}
