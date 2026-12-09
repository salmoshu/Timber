package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"
)

type entireHookCommand struct {
	Event   string `json:"event"`
	Command string `json:"command"`
}

type entireHookReview struct {
	Source              string              `json:"source"`
	Hooks               []entireHookCommand `json:"hooks"`
	Receipt             string              `json:"receipt"`
	WindowsDriveAliases bool                `json:"windowsDriveAliases,omitempty"`
}

func (s *server) entireReviewReceipt(approval any) string {
	body, _ := json.Marshal(approval)
	mac := hmac.New(sha256.New, []byte(s.token))
	_, _ = mac.Write(body)
	return hex.EncodeToString(mac.Sum(nil))
}

type codexListedHook struct {
	Event         string  `json:"eventName"`
	Command       string  `json:"command"`
	HandlerType   string  `json:"handlerType"`
	Source        string  `json:"source"`
	SourcePath    string  `json:"sourcePath"`
	EnvironmentID *string `json:"environmentId"`
	Enabled       bool    `json:"enabled"`
	Managed       bool    `json:"isManaged"`
	Key           string  `json:"key"`
	Hash          string  `json:"currentHash"`
	Trust         string  `json:"trustStatus"`
}

type codexEntireInventory struct {
	source       string
	hooks        []codexListedHook
	pending      []codexListedHook
	driveAliases bool
}

var (
	entireCodexTrustWrites sync.Mutex
	errEntireReviewChanged = errors.New("钩子已变化，请重新查看并确认")
)

var entireCodexVerbs = map[string]string{
	"sessionStart": "session-start", "sessionEnd": "session-end",
	"userPromptSubmit": "user-prompt-submit", "stop": "stop", "postToolUse": "post-tool-use",
	"subagentStart": "subagent-start", "subagentStop": "subagent-stop",
}

func isEntireCodexCommand(event, command string) bool {
	verb := entireCodexVerbs[event]
	if verb == "" {
		return false
	}
	call := "entire hooks codex " + verb
	const shCheck = "if ! command -v entire >/dev/null 2>&1"
	const shVersionCheck = shCheck + " || ! entire --version >/dev/null 2>&1"
	const windowsCheck = "where.exe entire >nul 2>nul & if errorlevel 1 "
	// Entire 0.13.x runs the Windows PATH probe outside the checkout and
	// restores the working directory before invoking the hook.
	const windowsPathCheck = "set NoDefaultCurrentDirectoryInExePath=1& pushd %SystemRoot%& " + windowsCheck
	const windowsShell = `cmd.exe /d /s /c "`
	windowsSilent := windowsCheck + "(ver>nul) else (" + call + ")"
	windowsPathSilent := windowsPathCheck + "(popd& ver>nul) else (popd& " + call + ")"
	// Match whole commands, including the upstream guard. A command with an
	// additional shell clause or a repository-controlled executable isn't ours.
	if command == call || command == windowsSilent ||
		command == windowsShell+windowsSilent+`"` ||
		command == windowsShell+windowsPathSilent+`"` ||
		command == "sh -c '"+shCheck+"; then exit 0; fi; exec "+call+"'" ||
		command == "sh -c '"+shVersionCheck+"; then exit 0; fi; exec "+call+"'" {
		return true
	}
	if event != "sessionStart" {
		return false
	}
	// Entire has used both documentation hosts for this stock message.
	for _, guide := range []string{
		"https://docs.entire.io/cli/installation#installation-methods",
		"https://docs.entire.com/cli/installation#installation-methods",
	} {
		payload := `{"systemMessage":"Entire CLI is enabled but not installed or not on PATH. Installation guide: ` + guide + `"}`
		shWarning := fmt.Sprintf(`; then printf "%%s\n" %q; exit 0; fi; exec %s'`, payload, call)
		failed := `{"systemMessage":"Entire CLI is enabled, but the entire command on PATH failed to run, so this session may not be captured. Check that entire --version works in this shell. Installation guide: ` + guide + `"}`
		shProbedWarning := fmt.Sprintf(`sh -c '%s; then printf "%%s\n" %q; exit 0; fi; if ! entire --version </dev/null >/dev/null 2>&1; then printf "%%s\n" %q; exit 0; fi; exec %s'`,
			shCheck, payload, failed, call)
		windowsPayload := strings.ReplaceAll(payload, `"`, `^"`)
		winWarning := windowsCheck + "(echo " + windowsPayload + ") else (" + call + ")"
		winPathWarning := windowsPathCheck + "(popd& echo " + windowsPayload + ") else (popd& " + call + ")"
		if command == winWarning || command == winPathWarning || command == shProbedWarning ||
			command == "sh -c '"+shCheck+shWarning || command == "sh -c '"+shVersionCheck+shWarning {
			return true
		}
	}
	return false
}

func sameEntirePath(a, b string) bool {
	if !filepath.IsAbs(a) || !filepath.IsAbs(b) {
		return false
	}
	a, b = filepath.Clean(a), filepath.Clean(b)
	if runtime.GOOS == "windows" {
		return strings.EqualFold(a, b)
	}
	return a == b
}

func regularProjectCodexHook(path string) bool {
	dir, err := os.Lstat(filepath.Dir(path))
	if err != nil || !dir.IsDir() {
		return false
	}
	file, err := os.Lstat(path)
	return err == nil && file.Mode().IsRegular()
}

func codexEntireHookPaths(ctx context.Context, root string) []string {
	roots := []string{root}
	if canonical, err := filepath.EvalSymlinks(root); err == nil && !sameEntirePath(canonical, root) {
		roots = append(roots, canonical)
	}
	// Codex may use the primary checkout's project layer in a linked worktree.
	// Verify the relationship with Git rather than trusting a path sent by the UI.
	if common, err := gitRunContext(ctx, root, 5*time.Second, "rev-parse", "--path-format=absolute", "--git-common-dir"); err == nil {
		dir := filepath.Clean(strings.TrimSpace(common))
		if filepath.IsAbs(dir) && filepath.Base(dir) == ".git" && !sameEntirePath(filepath.Dir(dir), root) {
			roots = append(roots, filepath.Dir(dir))
		}
	}
	paths := make([]string, 0, len(roots))
	for _, item := range roots {
		path := filepath.Join(item, ".codex", "hooks.json")
		if regularProjectCodexHook(path) {
			paths = append(paths, path)
		}
	}
	return paths
}

func selectEntireCodexHooks(hooks []codexListedHook, paths []string) (codexEntireInventory, error) {
	byPath := make(map[string][]codexListedHook)
	matchedPaths := make(map[string]string)
	for _, hook := range hooks {
		if hook.Source != "project" || hook.HandlerType != "command" || hook.Managed || hook.EnvironmentID != nil ||
			!isEntireCodexCommand(hook.Event, hook.Command) {
			continue
		}
		path, checked := matchedPaths[hook.SourcePath]
		if !checked {
			for _, candidate := range paths {
				if sameCodexHookFile(hook.SourcePath, candidate) {
					path = candidate
					break
				}
			}
			matchedPaths[hook.SourcePath] = path
		}
		if path != "" {
			byPath[path] = append(byPath[path], hook)
		}
	}
	if len(byPath) != 1 {
		return codexEntireInventory{}, errors.New("Codex 未加载可确认的 Entire 项目钩子。请检查 Codex 中的项目受信状态或运行 /hooks")
	}
	for source, matching := range byPath {
		events, keys := map[string]bool{}, map[string]bool{}
		result := codexEntireInventory{source: source, hooks: matching}
		for _, hook := range matching {
			if keys[hook.Key] || hook.Key == "" || len(hook.Key) > 4096 || hook.Hash == "" || len(hook.Hash) > 256 || !hook.Enabled {
				return codexEntireInventory{}, errors.New("Codex 中的 Entire 钩子已停用或状态无法确认，请在 /hooks 中检查")
			}
			keys[hook.Key], events[hook.Event] = true, true
			switch hook.Trust {
			case "untrusted", "modified":
				result.pending = append(result.pending, hook)
			case "trusted":
			default:
				return codexEntireInventory{}, errors.New("Codex 未返回可识别的钩子审核状态，请在 /hooks 中检查")
			}
		}
		if !events["sessionStart"] || !events["userPromptSubmit"] || !events["stop"] || len(matching) > 64 {
			return codexEntireInventory{}, errors.New("Codex 中的 Entire 钩子不完整，请在 /hooks 中检查")
		}
		sort.Slice(result.pending, func(i, j int) bool { return result.pending[i].Key < result.pending[j].Key })
		return result, nil
	}
	panic("unreachable")
}

func listEntireCodexHookScope(rpc *modelRPC, cwd string, paths []string) (codexEntireInventory, error) {
	var response struct {
		Data []struct {
			Hooks []codexListedHook `json:"hooks"`
		} `json:"data"`
	}
	if err := rpc.request("hooks/list", map[string]any{"cwds": []string{cwd}}, &response); err != nil {
		return codexEntireInventory{}, err
	}
	if len(response.Data) != 1 {
		return codexEntireInventory{}, errors.New("Codex 未返回当前项目的钩子列表")
	}
	return selectEntireCodexHooks(response.Data[0].Hooks, paths)
}

func (s *server) codexEntireReview(root, cliPath, codexHome string, inventory codexEntireInventory) *entireHookReview {
	if len(inventory.pending) == 0 {
		return nil
	}
	receipt := s.entireReviewReceipt(struct {
		Agent, Root, CLI, Home, Source string
		Hooks                          []codexListedHook
	}{"codex", root, cliPath, codexHome, inventory.source, inventory.pending})
	review := &entireHookReview{Source: inventory.source, Receipt: receipt, WindowsDriveAliases: inventory.driveAliases}
	shown := make(map[codexEntireDefinition]bool)
	for _, hook := range inventory.pending {
		definition := hook.entireDefinition()
		if !shown[definition] {
			shown[definition] = true
			review.Hooks = append(review.Hooks, entireHookCommand{Event: hook.Event, Command: hook.Command})
		}
	}
	return review
}

func writeEntireCodexTrust(rpc *modelRPC, inventory codexEntireInventory) error {
	entries := make(map[string]map[string]string, len(inventory.pending))
	for _, hook := range inventory.pending {
		entries[hook.Key] = map[string]string{"trusted_hash": hook.Hash}
	}
	// The same user-level upsert used by Codex's /hooks screen. No change to
	// project trust, approval mode, or the state of unrelated hook keys.
	return rpc.request("config/batchWrite", map[string]any{
		"edits": []map[string]any{{
			"keyPath": "hooks.state", "mergeStrategy": "upsert", "value": entries,
		}},
		"reloadUserConfig": true,
	}, nil)
}

func (s *server) inspectEntireCodex(ctx context.Context, root string, cli *aiCli, receipt string) (*entireHookReview, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	paths := codexEntireHookPaths(ctx, root)
	if len(paths) == 0 {
		return nil, errors.New("未找到当前仓库的 Codex 项目钩子")
	}
	return withAiCLIRPC(ctx, cli, root, []string{"app-server"}, func(rpc *modelRPC) (*entireHookReview, error) {
		home, err := initializeCodexRPC(rpc)
		if err != nil {
			return nil, err
		}
		if !filepath.IsAbs(home) {
			return nil, errors.New("Codex 未返回可核对的用户配置目录")
		}
		inventory, err := listEntireCodexHooks(rpc, root, paths)
		if err != nil {
			return nil, err
		}
		review := s.codexEntireReview(root, cli.path, home, inventory)
		if receipt == "" {
			return review, nil
		}
		if review == nil || !hmac.Equal([]byte(receipt), []byte(review.Receipt)) {
			return nil, errEntireReviewChanged
		}
		if err := writeEntireCodexTrust(rpc, inventory); err != nil {
			return nil, err
		}
		next, err := listEntireCodexHooks(rpc, root, paths)
		if err != nil {
			return nil, err
		}
		return s.codexEntireReview(root, cli.path, home, next), nil
	})
}

func (s *server) applyEntireCodexReview(w http.ResponseWriter, r *http.Request, root, entire string) {
	var input struct {
		Receipt string `json:"receipt"`
	}
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	if readJSON(r, &input) != nil || len(input.Receipt) != 64 {
		writeError(w, 400, "请先查看 Codex 钩子，再确认信任")
		return
	}
	if !entireCodexTrustWrites.TryLock() {
		writeError(w, 409, "正在保存 Codex 钩子信任，请稍后重试")
		return
	}
	defer entireCodexTrustWrites.Unlock()
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 65*time.Second)
	defer cancel()
	status := readEntireSetup(ctx, root, entire)
	cli := detectNamedAiCli("codex")
	if !status.Enabled || !status.hasCodex() || cli == nil {
		writeError(w, 422, "请先为当前项目安装 Entire 的 Codex 钩子")
		return
	}
	review, err := s.inspectEntireCodex(ctx, root, cli, input.Receipt)
	if err != nil {
		if errors.Is(err, errEntireReviewChanged) {
			writeError(w, 409, err.Error())
		} else {
			writeError(w, 422, "未能核验 Codex 钩子信任。请刷新状态，或在 Codex 中运行 /hooks。"+err.Error())
		}
		return
	}
	s.setEntireCodexReview(&status, review)
	s.enrichEntireKimi(ctx, &status, entire)
	writeJSON(w, 200, status)
}
