package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"
)

type entireSetupStatus struct {
	Repo                bool              `json:"repo"`
	Root                string            `json:"root"`
	CLI                 bool              `json:"cli"`
	Version             string            `json:"version"`
	Configured          bool              `json:"configured"`
	Enabled             bool              `json:"enabled"`
	Agents              []string          `json:"agents"`
	CodexAvailable      bool              `json:"codexAvailable"`
	PushDisabled        bool              `json:"pushDisabled"`
	Checkpoints         int               `json:"checkpoints"`
	CodexActiveSessions *int              `json:"codexActiveSessions,omitempty"`
	CodexHookWarning    string            `json:"codexHookWarning,omitempty"`
	CodexNeedsApproval  bool              `json:"codexNeedsApproval,omitempty"`
	CodexState          string            `json:"codexState,omitempty"`
	CodexReview         *entireHookReview `json:"codexReview,omitempty"`
	KimiAvailable       bool              `json:"kimiAvailable"`
	KimiState           string            `json:"kimiState,omitempty"`
	KimiHookWarning     string            `json:"kimiHookWarning,omitempty"`
	KimiReview          *entireHookReview `json:"kimiReview,omitempty"`
	KimiActiveSessions  *int              `json:"kimiActiveSessions,omitempty"`
	ProbeError          string            `json:"probeError,omitempty"`
}

var entireSetups sync.Map // keyed by the Git common directory shared by linked worktrees

func (status entireSetupStatus) hasCodex() bool {
	return status.hasAgent("codex")
}

func (status entireSetupStatus) hasKimi() bool {
	return status.hasAgent("Kimi Code") || status.hasAgent(entireKimiAgent)
}

func (status entireSetupStatus) hasAgent(name string) bool {
	return slices.ContainsFunc(status.Agents, func(agent string) bool { return strings.EqualFold(agent, name) })
}

func runEntire(parent context.Context, cwd, cli string, timeout time.Duration, args ...string) (string, error) {
	return runEntireProcess(parent, cwd, cli, "", nil, timeout, args...)
}

func runEntireProcess(parent context.Context, cwd, cli, bin string, stdin io.Reader, timeout time.Duration, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, cli, args...)
	cmd.Dir = cwd
	cmd.Stdin = stdin
	if bin != "" {
		cmd.Env = withAiCliPath(cmd.Environ(), bin)
	}
	hideWindow(cmd)
	var stdout, stderr strings.Builder
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		for _, output := range []string{stderr.String(), stdout.String()} {
			if message := strings.TrimSpace(output); message != "" {
				return "", fmt.Errorf("%s", message)
			}
		}
		return "", err
	}
	return stdout.String(), nil
}

func entireRepoRoot(ctx context.Context, dir string) (string, error) {
	root, err := gitRunContext(ctx, dir, 10*time.Second, "rev-parse", "--show-toplevel")
	return strings.TrimSpace(root), err
}

func entireGitCommonDir(ctx context.Context, root string) (string, error) {
	dir, err := gitRunContext(ctx, root, 5*time.Second, "rev-parse", "--path-format=absolute", "--git-common-dir")
	if err != nil {
		return "", err
	}
	return canonicalEntirePath(strings.TrimSpace(dir))
}

func canonicalEntirePath(path string) (string, error) {
	if !filepath.IsAbs(path) {
		return "", errors.New("无法确认 Git 路径")
	}
	return filepath.EvalSymlinks(path)
}

func entirePathKey(path string) string {
	path = filepath.Clean(path)
	if runtime.GOOS == "windows" {
		return strings.ToLower(path)
	}
	return path
}

func entireActiveSessionCounts(raw json.RawMessage, root string) (codex, kimi *int) {
	var sessions []struct {
		Agent    string `json:"agent"`
		Worktree string `json:"worktree_path"`
	}
	if err := json.Unmarshal(raw, &sessions); err != nil || sessions == nil {
		return nil, nil // Older CLI versions may not include the session list.
	}
	// Entire stores session state in the shared Git directory, so only count
	// sessions for the checkout shown in this dialog. Resolve aliases on both
	// sides: macOS can report the same checkout with /var or /private/var.
	canonicalRoot, _ := canonicalEntirePath(root)
	root = entireWithoutWindowsDrivePrefix(root)
	canonicalRoot = entireWithoutWindowsDrivePrefix(canonicalRoot)
	matches := map[string]bool{}
	sameWorktree := func(worktree string) bool {
		path := entireWithoutWindowsDrivePrefix(worktree)
		if sameEntirePath(root, path) || sameEntirePath(canonicalRoot, path) {
			return true
		}
		if match, found := matches[worktree]; found {
			return match
		}
		resolved, err := canonicalEntirePath(worktree)
		match := err == nil && sameEntirePath(canonicalRoot, entireWithoutWindowsDrivePrefix(resolved))
		matches[worktree] = match
		return match
	}
	var codexCount, kimiCount int
	for _, session := range sessions {
		switch {
		case strings.EqualFold(session.Agent, "codex"):
			if sameWorktree(session.Worktree) {
				codexCount++
			}
		case strings.EqualFold(session.Agent, entireKimiAgent), strings.EqualFold(session.Agent, "Kimi Code"):
			if sameWorktree(session.Worktree) {
				kimiCount++
			}
		}
	}
	return &codexCount, &kimiCount
}

func readEntireSetup(ctx context.Context, root, cli string) entireSetupStatus {
	status := entireSetupStatus{Repo: true, Root: root, CLI: cli != "", Agents: []string{}}
	locations, err := listEntireLocations(ctx, root)
	if err == nil {
		status.Checkpoints = len(locations)
	}
	if !status.CLI {
		return status
	}
	version, err := runEntire(ctx, root, cli, 5*time.Second, "--version")
	if err != nil {
		status.ProbeError = err.Error()
		return status
	}
	firstLine, _, _ := strings.Cut(version, "\n")
	status.Version = strings.TrimSpace(strings.TrimPrefix(firstLine, "Entire CLI "))
	status.CodexAvailable = detectNamedAiCli("codex") != nil
	data, err := runEntire(ctx, root, cli, 20*time.Second, "status", "--json")
	if err != nil {
		status.ProbeError = err.Error()
		return status
	}
	var report struct {
		Enabled        bool            `json:"enabled"`
		Agents         []string        `json:"agents"`
		PushDisabled   bool            `json:"checkpoint_push_disabled"`
		Error          string          `json:"error"`
		ActiveSessions json.RawMessage `json:"active_sessions"`
		CodexHooks     *struct {
			Error            string   `json:"error"`
			MissingApprovals []string `json:"missing_approvals"`
		} `json:"codex_hooks"`
	}
	if err := json.Unmarshal([]byte(data), &report); err != nil {
		status.ProbeError = "Entire CLI 返回了无法读取的状态，请检查 CLI 版本"
		return status
	}
	status.Enabled = report.Enabled
	status.PushDisabled = report.PushDisabled
	status.Agents = append(status.Agents, report.Agents...)
	status.Configured = report.Error != "not set up"
	if status.Enabled {
		status.CodexActiveSessions, status.KimiActiveSessions = entireActiveSessionCounts(report.ActiveSessions, root)
	}
	if report.Error != "" && report.Error != "not set up" && report.Error != "disabled" {
		status.ProbeError = report.Error
	}
	if report.CodexHooks != nil {
		status.CodexHookWarning = report.CodexHooks.Error
		status.CodexNeedsApproval = len(report.CodexHooks.MissingApprovals) > 0
	}
	return status
}

func (s *server) handleEntireStatus(w http.ResponseWriter, r *http.Request) {
	p := s.project(w, r)
	if p == nil {
		return
	}
	root, err := entireRepoRoot(r.Context(), p.Path)
	if err != nil {
		writeJSON(w, 200, entireSetupStatus{Root: p.Path, Agents: []string{}})
		return
	}
	cli, _ := s.entireCLI()
	writeJSON(w, 200, s.entireSetup(r.Context(), root, cli))
}

func (s *server) entireSetup(ctx context.Context, root, entire string) entireSetupStatus {
	status := readEntireSetup(ctx, root, entire)
	s.enrichEntireCodex(ctx, &status)
	s.enrichEntireKimi(ctx, &status, entire)
	return status
}

func (s *server) setEntireCodexReview(status *entireSetupStatus, review *entireHookReview) {
	status.CodexReview = review
	status.CodexNeedsApproval = review != nil
	if review != nil {
		status.CodexState = "review"
		status.CodexHookWarning = ""
		return
	}
	status.CodexState = "ready"
	status.CodexHookWarning = ""
	if _, err := exec.LookPath("entire"); err != nil {
		status.CodexState = "path-needed"
		status.CodexHookWarning = "钩子已信任。请让启动 Codex 的环境能通过 PATH 找到 Entire CLI。"
	}
}

func (s *server) enrichEntireCodex(ctx context.Context, status *entireSetupStatus) {
	if !status.Enabled || !status.hasCodex() {
		return
	}
	cli := detectNamedAiCli("codex")
	if cli == nil {
		status.CodexState = "unavailable"
		return
	}
	review, err := s.inspectEntireCodex(ctx, status.Root, cli, "")
	if err != nil {
		status.CodexState = "unavailable"
		status.CodexHookWarning = err.Error()
		return
	}
	s.setEntireCodexReview(status, review)
}

// entireSetupTarget resolves the registered project on this sidecar and locks
// its Git common directory so linked worktrees cannot race hook changes.
func (s *server) entireSetupTarget(w http.ResponseWriter, r *http.Request) (string, string, func()) {
	p := s.project(w, r)
	if p == nil {
		return "", "", nil
	}
	root, err := entireRepoRoot(r.Context(), p.Path)
	if err != nil {
		writeError(w, 400, "当前项目不是 Git 仓库")
		return "", "", nil
	}
	cli, err := s.entireCLI()
	if err != nil {
		writeError(w, 422, "项目所在环境未找到 Entire CLI")
		return "", "", nil
	}
	common, err := entireGitCommonDir(r.Context(), root)
	if err != nil {
		writeError(w, 500, err.Error())
		return "", "", nil
	}
	lockKey := entirePathKey(common)
	if _, running := entireSetups.LoadOrStore(lockKey, true); running {
		writeError(w, 409, "此仓库正在配置 Entire")
		return "", "", nil
	}
	return root, cli, func() { entireSetups.Delete(lockKey) }
}

func (s *server) handleEntireCodexApprove(w http.ResponseWriter, r *http.Request) {
	root, cli, release := s.entireSetupTarget(w, r)
	if release == nil {
		return
	}
	defer release()
	s.applyEntireCodexReview(w, r, root, cli)
}

func (s *server) handleEntireEnable(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Agent   string `json:"agent"`
		Receipt string `json:"receipt"`
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 4096))
	if err != nil || (len(bytes.TrimSpace(body)) != 0 && json.Unmarshal(body, &input) != nil) {
		writeError(w, 400, "无效的 Entire 配置请求")
		return
	}
	if input.Agent == "" {
		input.Agent = "codex" // Existing clients sent no body.
	}
	if input.Agent != "codex" && input.Agent != "kimi" {
		writeError(w, 400, "不支持的 Entire Agent")
		return
	}
	root, cli, release := s.entireSetupTarget(w, r)
	if release == nil {
		return
	}
	defer release()
	// Finish installing the hooks even if the user closes the dialog or changes projects.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 100*time.Second)
	defer cancel()
	status := readEntireSetup(ctx, root, cli)
	if status.ProbeError != "" {
		writeError(w, 422, status.ProbeError)
		return
	}
	if input.Agent == "kimi" {
		if err := s.enableEntireKimi(ctx, status, cli, input.Receipt); err != nil {
			code := http.StatusUnprocessableEntity
			if errors.Is(err, errEntireReviewChanged) {
				code = http.StatusConflict
			}
			writeError(w, code, err.Error())
			return
		}
		writeJSON(w, 200, s.entireSetup(ctx, root, cli))
		return
	}
	if status.Enabled && status.hasCodex() {
		s.enrichEntireCodex(ctx, &status)
		s.enrichEntireKimi(ctx, &status, cli)
		writeJSON(w, 200, status)
		return
	}
	if !status.CodexAvailable {
		writeError(w, 422, "项目所在环境未找到 Codex CLI")
		return
	}
	if err := enableEntireAgent(ctx, status, cli, "codex", ""); err != nil {
		writeError(w, 500, "Entire 配置失败："+err.Error())
		return
	}
	// Re-enabling Entire can rewrite its launcher scripts. Retain the adapter
	// path for an already configured Kimi integration on this repository.
	if path, err := getEntireKimiPaths(); err == nil {
		if canonical, err := canonicalEntirePath(root); err == nil && entireKimiConfigured(path, canonical) {
			_ = setEntireKimiGitHookPath(ctx, canonical, cli, filepath.Dir(path.bridge), true)
		}
	}
	status = s.entireSetup(ctx, root, cli)
	if status.ProbeError != "" {
		writeError(w, 500, status.ProbeError)
		return
	}
	if !status.Enabled || !status.hasCodex() {
		writeError(w, 500, "Entire 尚未检测到已启用的 Codex 钩子")
		return
	}
	writeJSON(w, 200, status)
}

func enableEntireAgent(ctx context.Context, status entireSetupStatus, cli, name, agentBin string) error {
	args := []string{"agent", "add", name}
	// Older Entire releases only do named plugin discovery for enable --agent.
	if !status.Enabled || agentBin != "" {
		args = []string{"enable", "--agent", name, "--local", "--no-init-repo", "--absolute-git-hook-path"}
		if !status.Enabled {
			args = append(args, "--skip-push-sessions")
		}
		if !status.Configured {
			args = append(args, "--checkpoint-backend", "refs")
		}
	}
	_, err := runEntireProcess(ctx, status.Root, cli, agentBin, nil, 30*time.Second, args...)
	return err
}
