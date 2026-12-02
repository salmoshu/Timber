package main

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/pelletier/go-toml/v2"
	"github.com/pelletier/go-toml/v2/unstable"
)

const entireKimiAgent = "timber-kimi"
const kimiHookTimeout = 25
const kimiConfigCap = 4 << 20

// Use Entire's managed plugin bin, without modifying the user's system PATH.
// Older Entire versions only prepend it for standalone commands, so the
// relevant hook invocations explicitly receive this directory too.
func entireKimiBridgePath() (string, error) {
	parent := os.Getenv("ENTIRE_PLUGIN_DIR")
	if parent == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		if runtime.GOOS == "windows" {
			base := os.Getenv("LOCALAPPDATA")
			if base == "" {
				base = filepath.Join(home, "AppData", "Local")
			}
			parent = filepath.Join(base, "entire", "plugins")
		} else {
			base := os.Getenv("XDG_DATA_HOME")
			if base == "" {
				base = filepath.Join(home, ".local", "share")
			}
			parent = filepath.Join(base, "entire", "plugins")
		}
	}
	if !filepath.IsAbs(parent) {
		return "", errors.New("Entire 的插件目录不是绝对路径")
	}
	name := "entire-agent-" + entireKimiAgent
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	return filepath.Join(parent, "bin", name), nil
}

func entireKimiHome() (string, error) {
	home := os.Getenv("KIMI_CODE_HOME")
	if home == "" {
		user, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		home = filepath.Join(user, ".kimi-code")
	}
	if !filepath.IsAbs(home) {
		return "", errors.New("KIMI_CODE_HOME 不是绝对路径")
	}
	return filepath.Clean(home), nil
}

type entireKimiPaths struct{ home, config, bridge, command string }

func getEntireKimiPaths() (entireKimiPaths, error) {
	home, err := entireKimiHome()
	if err != nil {
		return entireKimiPaths{}, err
	}
	bridge, err := entireKimiBridgePath()
	if isEntireKimiAgentExecutable(os.Args[0]) {
		bridge, err = os.Executable()
	}
	if err != nil {
		return entireKimiPaths{}, err
	}
	if strings.ContainsAny(bridge, "\r\n\x00") {
		return entireKimiPaths{}, errors.New("Entire 插件路径不能用于 Kimi Code 钩子")
	}
	quoted := "'" + strings.ReplaceAll(bridge, "'", "'\"'\"'") + "'"
	if runtime.GOOS == "windows" {
		if strings.ContainsAny(bridge, "\"%!") {
			return entireKimiPaths{}, errors.New("Entire 插件路径中包含 Windows 钩子无法安全引用的字符")
		}
		quoted = `"` + bridge + `"`
	}
	return entireKimiPaths{home, filepath.Join(home, "config.toml"), bridge, quoted + " capture"}, nil
}

var kimiEntireHookNames = []struct {
	event, verb string
	kind        int // Entire EventType values from Agent Integration Protocol v1.
}{
	{"SessionStart", "session-start", 1},
	{"UserPromptSubmit", "user-prompt-submit", 2},
	{"Stop", "stop", 3},
	{"SessionEnd", "session-end", 5},
}

func (p entireKimiPaths) hookReview() *entireHookReview {
	review := &entireHookReview{Source: p.config}
	for _, hook := range kimiEntireHookNames {
		review.Hooks = append(review.Hooks, entireHookCommand{Event: hook.event, Command: p.command})
	}
	return review
}

func readEntireLocalFile(path string, max int64) ([]byte, os.FileMode, error) {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, 0o600, nil
	}
	if err != nil {
		return nil, 0, err
	}
	if !info.Mode().IsRegular() || info.Size() > max {
		return nil, 0, fmt.Errorf("无法读取配置文件 %s", path)
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, 0, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, max+1))
	if err == nil && int64(len(data)) > max {
		err = errors.New("配置文件超出大小上限")
	}
	return data, info.Mode().Perm(), err
}

// Keep the original bytes (including comments, providers and existing hooks).
// Both TOML styles used for hooks are supported, including an inline hooks=[].
func planEntireKimiHooks(old []byte, command string) ([]byte, error) {
	type configDocument struct {
		Hooks []struct {
			Event   string `toml:"event"`
			Matcher string `toml:"matcher"`
			Command string `toml:"command"`
		} `toml:"hooks"`
	}
	var document configDocument
	if err := toml.Unmarshal(old, &document); err != nil {
		return nil, errors.New("Kimi Code 的 config.toml 无法解析，未改动原配置")
	}
	present := make(map[string]bool)
	for _, rule := range document.Hooks {
		if rule.Command == command && rule.Matcher == "" {
			present[rule.Event] = true
		}
	}

	var missing []string
	for _, hook := range kimiEntireHookNames {
		if !present[hook.event] {
			missing = append(missing, hook.event)
		}
	}
	if len(missing) == 0 {
		return nil, nil
	}
	// Both strings are valid UTF-8 paths/event names without control characters.
	// JSON quoting escapes backslashes and quotes without corrupting TOML.
	var serialized strings.Builder
	encoder := json.NewEncoder(&serialized)
	encoder.SetEscapeHTML(false)
	_ = encoder.Encode(command)
	commandTOML := strings.TrimSuffix(serialized.String(), "\n")
	eol := "\n"
	if bytes.Contains(old, []byte("\r\n")) {
		eol = "\r\n"
	}
	var next []byte
	var addition strings.Builder
	if offset, inline := entireKimiInlineHooks(old); inline {
		for _, event := range missing {
			fmt.Fprintf(&addition, "%s  { event = %q, command = %s, timeout = %d },", eol, event, commandTOML, kimiHookTimeout)
		}
		next = append(next, old[:offset]...)
		next = append(next, (addition.String() + eol)...)
		next = append(next, old[offset:]...)
	} else {
		for _, event := range missing {
			fmt.Fprintf(&addition, "\n[[hooks]] # Timber Entire\nevent = %q\ncommand = %s\ntimeout = %d\n", event, commandTOML, kimiHookTimeout)
		}
		next = append(next, old...)
		next = append(next, eol+strings.ReplaceAll(addition.String(), "\n", eol)...)
	}
	var verified configDocument
	if len(next) > kimiConfigCap || toml.Unmarshal(next, &verified) != nil || len(verified.Hooks) != len(document.Hooks)+len(missing) {
		return nil, errors.New("无法在保留原有设置的情况下追加 Kimi Code 钩子")
	}
	return next, nil
}

func entireKimiInlineHooks(data []byte) (int, bool) {
	var parser unstable.Parser
	parser.Reset(data)
	for parser.NextExpression() {
		expr := parser.Expression()
		if expr.Kind == unstable.Table || expr.Kind == unstable.ArrayTable {
			break // A regular assignment after a table isn't a top-level key.
		}
		if expr.Kind != unstable.KeyValue || expr.Value().Kind != unstable.Array {
			continue
		}
		keys := expr.Key()
		if !keys.Next() || string(keys.Node().Data) != "hooks" || !keys.IsLast() {
			continue
		}
		raw := keys.Node().Raw
		end := int(raw.Offset + raw.Length)
		if start := bytes.IndexByte(data[end:], '['); start >= 0 {
			return end + start + 1, true
		}
	}
	return 0, false
}

func writeEntirePrivateFile(path string, mode os.FileMode, data []byte) error {
	return knowledgeAtomicFile(path, func(out io.Writer) error {
		if err := out.(*os.File).Chmod(mode); err != nil {
			return err
		}
		_, err := out.Write(data)
		return err
	})
}

func entireBridgeHash(path string) (string, error) {
	file, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer file.Close()
	h := sha256.New()
	if _, err := io.Copy(h, file); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func installEntireKimiBridge(path string) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	hash, err := entireBridgeHash(exe)
	if err != nil {
		return err
	}
	stamp := filepath.Join(filepath.Dir(filepath.Dir(path)), "data", entireKimiAgent, "adapter.sha256")
	if info, err := os.Lstat(path); err == nil {
		if !info.Mode().IsRegular() {
			return errors.New("Entire 插件目录已有同名项，未覆盖")
		}
		oldHash, hashErr := entireBridgeHash(path)
		if hashErr != nil {
			return hashErr
		}
		if hash == oldHash {
			return nil
		}
		marker, _, err := readEntireLocalFile(stamp, 128)
		if err != nil || strings.TrimSpace(string(marker)) != oldHash {
			return errors.New("Entire 插件目录已有同名程序，未覆盖")
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := knowledgeAtomicFile(path, func(out io.Writer) error {
		source, err := os.Open(exe)
		if err != nil {
			return err
		}
		defer source.Close()
		if err := out.(*os.File).Chmod(0o700); err != nil {
			return err
		}
		_, err = io.Copy(out, source)
		return err
	}); err != nil {
		return err
	}
	return writeEntirePrivateFile(stamp, 0o600, []byte(hash+"\n"))
}

func (p entireKimiPaths) stateDir() string {
	return filepath.Join(filepath.Dir(filepath.Dir(p.bridge)), "data", entireKimiAgent)
}

type entireKimiGrant struct {
	Root, Common, Entire, KimiHome string
}

func entireKimiRepoKey(root string) string {
	return fmt.Sprintf("%x", sha256.Sum256([]byte(entirePathKey(root))))
}

func entireKimiGrantPath(state, root string) string {
	return filepath.Join(state, "projects", entireKimiRepoKey(root)+".json")
}

func readEntireKimiGrant(state, root string) (entireKimiGrant, bool) {
	data, _, err := readEntireLocalFile(entireKimiGrantPath(state, root), 16<<10)
	var grant entireKimiGrant
	if err != nil || json.Unmarshal(data, &grant) != nil || !sameEntirePath(grant.Root, root) ||
		!filepath.IsAbs(grant.Common) || !filepath.IsAbs(grant.Entire) || !filepath.IsAbs(grant.KimiHome) {
		return entireKimiGrant{}, false
	}
	info, err := os.Stat(grant.Entire)
	return grant, err == nil && info.Mode().IsRegular()
}

var kimiVersionRE = regexp.MustCompile(`(?m)^\s*(?:Kimi Code\s+)?v?([0-9]+)\.[0-9]+\.[0-9]+(?:[^\r\n]*)?$`)

func checkEntireKimiCli(ctx context.Context, root string, cli *aiCli) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	cmd := wrapCmd(ctx, cli.path, "--version")
	cmd.Dir, cmd.Env = root, aiCliEnv(cli)
	hideWindow(cmd)
	out, err := cmd.Output()
	if err != nil {
		return errors.New("无法检查项目所在环境的 Kimi Code CLI")
	}
	match := kimiVersionRE.FindSubmatch(out)
	if len(match) != 2 {
		return errors.New("无法识别 Kimi Code CLI 版本")
	}
	major, _ := strconv.Atoi(string(match[1]))
	if major < 2 {
		return errors.New("Kimi Code 会话采集需要支持生命周期钩子的 2.x CLI")
	}
	return nil
}

func (s *server) kimiEntireReview(root string, cli *aiCli, path entireKimiPaths) *entireHookReview {
	review := path.hookReview()
	review.Receipt = s.entireReviewReceipt(struct {
		Agent, Root, Kimi, Bridge, Source string
		Hooks                             []entireHookCommand
	}{"kimi", root, cli.path, path.bridge, review.Source, review.Hooks})
	return review
}

func (s *server) enrichEntireKimi(ctx context.Context, status *entireSetupStatus, entire string) {
	kimi := detectNamedAiCli("kimi")
	status.KimiAvailable = kimi != nil
	if kimi == nil || entire == "" || status.ProbeError != "" {
		return
	}
	path, err := getEntireKimiPaths()
	if err != nil {
		status.KimiHookWarning = err.Error()
		return
	}
	root, err := canonicalEntirePath(status.Root)
	if err != nil {
		status.KimiHookWarning = err.Error()
		return
	}
	if status.Enabled && entireKimiConfigured(path, root) {
		if verifyEntireKimi(ctx, root, entire, path) == nil {
			status.KimiState = "ready"
			if !status.hasKimi() {
				status.Agents = append(status.Agents, "Kimi Code")
			}
			return
		}
		status.KimiHookWarning = "尚未核验 Kimi Code 的采集环境，可重新确认并修复接入。"
	}
	if err := checkEntireKimiCli(ctx, root, kimi); err != nil {
		status.KimiHookWarning = err.Error()
		return
	}
	status.KimiState = "review"
	status.KimiReview = s.kimiEntireReview(root, kimi, path)
}

var entireKimiConfigWrites sync.Mutex

func (s *server) enableEntireKimi(ctx context.Context, status entireSetupStatus, cli, receipt string) error {
	kimi := detectNamedAiCli("kimi")
	if kimi == nil {
		return errors.New("项目所在环境未找到 Kimi Code CLI")
	}
	root, err := canonicalEntirePath(status.Root)
	if err != nil {
		return err
	}
	path, err := getEntireKimiPaths()
	if err != nil {
		return err
	}
	if receipt == "" || !hmac.Equal([]byte(receipt), []byte(s.kimiEntireReview(root, kimi, path).Receipt)) {
		return errEntireReviewChanged
	}
	if !entireKimiConfigWrites.TryLock() {
		return errors.New("正在配置 Kimi Code 钩子，请稍后重试")
	}
	defer entireKimiConfigWrites.Unlock()
	if err := checkEntireKimiCli(ctx, root, kimi); err != nil {
		return err
	}
	common, err := entireGitCommonDir(ctx, root)
	if err != nil {
		return err
	}
	for _, p := range []string{path.config, path.bridge, path.stateDir()} {
		for _, scope := range []string{root, common} {
			if rel, err := filepath.Rel(scope, p); err == nil && filepath.IsLocal(rel) {
				return errors.New("Kimi Code 钩子和桥接程序必须放在仓库之外")
			}
		}
	}
	config, mode, err := readEntireLocalFile(path.config, kimiConfigCap)
	if err != nil {
		return err
	}
	updated, err := planEntireKimiHooks(config, path.command)
	if err != nil {
		return err
	}
	if err := installEntireKimiBridge(path.bridge); err != nil {
		return fmt.Errorf("无法安装 Kimi Code 桥接程序。%w", err)
	}
	if updated != nil {
		fresh, _, err := readEntireLocalFile(path.config, kimiConfigCap)
		if err != nil || !bytes.Equal(fresh, config) {
			return errors.New("Kimi Code 设置刚刚被修改，请重试")
		}
		if err := writeEntirePrivateFile(path.config, mode, updated); err != nil {
			return fmt.Errorf("无法保存 Kimi Code 钩子。%w", err)
		}
	}
	grantPath := entireKimiGrantPath(path.stateDir(), root)
	old, oldMode, err := readEntireLocalFile(grantPath, 16<<10)
	if err != nil {
		return err
	}
	grant, _ := json.Marshal(entireKimiGrant{Root: root, Common: common, Entire: cli, KimiHome: path.home})
	if err := writeEntirePrivateFile(grantPath, 0o600, grant); err != nil {
		return err
	}
	rollback := func() {
		if old == nil {
			_ = os.Remove(grantPath)
		} else {
			_ = writeEntirePrivateFile(grantPath, oldMode, old)
		}
	}
	if err := enableEntireAgent(ctx, status, cli, entireKimiAgent, filepath.Dir(path.bridge)); err != nil {
		rollback()
		return fmt.Errorf("Entire 未能接入 Kimi Code。%w", err)
	}
	if err := setEntireKimiGitHookPath(ctx, root, cli, filepath.Dir(path.bridge), true); err != nil {
		rollback()
		return fmt.Errorf("未能为 Entire 的 Git 钩子接入 Kimi Code。%w", err)
	}
	if !readEntireSetup(ctx, root, cli).Enabled {
		rollback()
		return errors.New("当前仓库的 Entire 尚未启用，未开启 Kimi Code 采集")
	}
	if err := verifyEntireKimi(ctx, root, cli, path); err != nil {
		rollback()
		return fmt.Errorf("Entire 尚未确认 Kimi Code 钩子。%w", err)
	}
	return nil
}

func verifyEntireKimi(ctx context.Context, root, cli string, path entireKimiPaths) error {
	grant, ok := readEntireKimiGrant(path.stateDir(), root)
	if !ok {
		return errors.New("未找到已确认的 Kimi Code 项目配置")
	}
	if common, err := entireGitCommonDir(ctx, root); err != nil || !sameEntirePath(common, grant.Common) {
		return errors.New("Git 仓库位置已变化，请重新确认 Kimi Code 采集")
	}
	bin := filepath.Dir(path.bridge)
	if err := setEntireKimiGitHookPath(ctx, root, cli, bin, false); err != nil {
		return err
	}
	_, err := runEntireProcess(ctx, root, cli, bin, strings.NewReader("{}"), 8*time.Second, "hooks", entireKimiAgent, "timber-probe")
	return err
}
