// ai.go：AI 架构图生成，两种后端二选一（v0.6.3）：
//  1. OpenAI 兼容接口（设置页配置 baseUrl/apiKey/model，随请求下发，优先）；
//  2. 本机 agent CLI（kimi 优先、codex 兜底）非交互阅读项目代码后产出。
//
// 取消语义：r.Context() 随客户端断开（前端 AbortController）而取消，
// CommandContext + Cancel 联动 taskkill/进程组杀整棵进程树。
package main

import (
	"bytes"
	"context"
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

const (
	aiArchTimeout       = 30 * time.Minute
	aiArchSourceTimeout = 45 * time.Second
)

// aiConfig 渲染端设置页下发的 OpenAI 兼容接口配置
type aiConfig struct {
	BaseURL string `json:"baseUrl"`
	APIKey  string `json:"apiKey"`
	Model   string `json:"model"`
}

func (c aiConfig) valid() bool {
	return strings.TrimSpace(c.BaseURL) != "" && strings.TrimSpace(c.APIKey) != "" && strings.TrimSpace(c.Model) != ""
}

type aiCliOptions struct {
	Model      string `json:"model,omitempty"`
	Effort     string `json:"effort,omitempty"`
	Speed      string `json:"speed,omitempty"`
	Permission string `json:"permission,omitempty"`
}

type aiConversationExchange struct {
	Prompt   string `json:"prompt"`
	Answer   string `json:"answer"`
	Task     string `json:"task,omitempty"`
	Provider string `json:"provider,omitempty"`
	Status   string `json:"status,omitempty"`
}

type aiArchRequest struct {
	Prompt                 string                   `json:"prompt"`
	Ref                    string                   `json:"ref,omitempty"`
	Action                 string                   `json:"action,omitempty"`
	Agent                  string                   `json:"agent,omitempty"`
	Options                aiCliOptions             `json:"options,omitempty"`
	Context                json.RawMessage          `json:"context,omitempty"`
	AI                     aiConfig                 `json:"ai,omitempty"`
	Stream                 bool                     `json:"stream,omitempty"`
	Markdown               bool                     `json:"markdown,omitempty"`
	History                []aiConversationExchange `json:"history,omitempty"`
	TimeoutMinutes         int64                    `json:"timeoutMinutes,omitempty"`
	OptimizeTimeoutMinutes int64                    `json:"optimizeTimeoutMinutes,omitempty"`
}

func architectureAITimeout(minutes int64) time.Duration {
	const maxMinutes = int64((1<<63 - 1) / time.Minute)
	if minutes >= 1 && minutes <= maxMinutes {
		return time.Duration(minutes) * time.Minute
	}
	return aiArchTimeout
}

func (r aiArchRequest) generationTimeout() (time.Duration, string) {
	minutes := r.TimeoutMinutes
	if minutes == 0 {
		minutes = r.OptimizeTimeoutMinutes
	}
	timeout := architectureAITimeout(minutes)
	if r.Action == "optimize" {
		return timeout, fmt.Sprintf("AI 生成超过 %d 分钟，源码图可继续查看", timeout/time.Minute)
	}
	return timeout, fmt.Sprintf("架构 AI 请求超时（%d 分钟）", timeout/time.Minute)
}

// aiArchResponse 统一 200 返回（错误在 error 字段分层：no-cli/exec/timeout/parse/api），前端按类提示
type aiArchResponse struct {
	Ok      bool           `json:"ok"`
	Spec    map[string]any `json:"spec,omitempty"`
	Answer  string         `json:"answer,omitempty"`
	Cli     string         `json:"cli,omitempty"`     // CLI 模式的 agent 名（kimi | codex）
	Backend string         `json:"backend,omitempty"` // cli | api（v0.6.3）
	Model   string         `json:"model,omitempty"`   // api 后端使用的模型名
	Error   string         `json:"error,omitempty"`
	Message string         `json:"message,omitempty"`
	Output  string         `json:"output,omitempty"` //截断的原始输出（排障用）
}

type aiCli struct {
	name string // kimi | codex
	path string
}

func executableAiCli(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir() && (runtime.GOOS == "windows" || info.Mode()&0111 != 0)
}

// aiCliCandidates 覆盖远程非登录 shell 不会继承的用户级 CLI 目录。
// WSL/SSH 中 nvm、Volta、asdf 等通常由交互式 shell rc 加入 PATH，timberd 看不到。
func aiCliCandidates(home, name string) []string {
	if home == "" {
		return nil
	}
	paths := make([]string, 0, 13)
	if name == "kimi" {
		official := filepath.Join(home, ".kimi-code", "bin", name)
		if runtime.GOOS == "windows" {
			paths = append(paths, official+".exe")
		}
		paths = append(paths, official)
	}
	paths = append(paths,
		filepath.Join(home, ".local", "bin", name),
		filepath.Join(home, "bin", name),
		filepath.Join(home, ".npm-global", "bin", name),
		filepath.Join(home, ".volta", "bin", name),
		filepath.Join(home, ".asdf", "shims", name),
		filepath.Join(home, ".local", "share", "mise", "shims", name),
	)
	if runtime.GOOS == "darwin" {
		paths = append(paths, filepath.Join("/opt/homebrew/bin", name), filepath.Join("/usr/local/bin", name))
	}
	appendNewestFirst := func(pattern string) {
		matches, _ := filepath.Glob(pattern)
		for i := len(matches) - 1; i >= 0; i-- {
			paths = append(paths, matches[i])
		}
	}
	appendNewestFirst(filepath.Join(home, ".nvm", "versions", "node", "*", "bin", name))
	appendNewestFirst(filepath.Join(home, ".local", "share", "fnm", "node-versions", "*", "installation", "bin", name))
	return paths
}

func detectNamedAiCliAt(home, name string, lookPath func(string) (string, error)) *aiCli {
	candidates := aiCliCandidates(home, name)
	if name == "kimi" && runtime.GOOS == "windows" {
		for _, p := range candidates {
			if executableAiCli(p) {
				return &aiCli{name: name, path: p}
			}
		}
	}
	if p, err := lookPath(name); err == nil {
		return &aiCli{name: name, path: p}
	}
	for _, p := range candidates {
		if executableAiCli(p) {
			return &aiCli{name: name, path: p}
		}
	}
	return nil
}

func detectAiCliAt(home string, lookPath func(string) (string, error)) *aiCli {
	for _, name := range []string{"kimi", "codex"} {
		if cli := detectNamedAiCliAt(home, name, lookPath); cli != nil {
			return cli
		}
	}
	return nil
}

// detectAiCli 探测可用的 agent CLI：kimi 优先，codex 兜底；同时支持本地与远程非登录环境。
func detectAiCli() *aiCli {
	home, _ := os.UserHomeDir()
	return detectAiCliAt(home, exec.LookPath)
}

func detectNamedAiCli(name string) *aiCli {
	home, _ := os.UserHomeDir()
	return detectNamedAiCliAt(home, name, exec.LookPath)
}

func hasAiCredential(value any) bool {
	switch current := value.(type) {
	case map[string]any:
		for key, item := range current {
			switch strings.ToLower(strings.ReplaceAll(key, "_", "")) {
			case "accesstoken", "refreshtoken", "apikey", "openaiapikey":
				if text, ok := item.(string); ok && strings.TrimSpace(text) != "" {
					return true
				}
			}
			if hasAiCredential(item) {
				return true
			}
		}
	case []any:
		for _, item := range current {
			if hasAiCredential(item) {
				return true
			}
		}
	}
	return false
}

func aiCliAuthenticatedAt(name, home string) bool {
	var root, relative string
	switch name {
	case "kimi":
		root = ".kimi-code"
		relative = filepath.Join("credentials", "kimi-code.json")
	case "codex":
		root = ".codex"
		relative = "auth.json"
	default:
		return false
	}
	base := filepath.Join(home, root)
	envName := map[string]string{"kimi": "KIMI_CODE_HOME", "codex": "CODEX_HOME"}[name]
	if custom := strings.TrimSpace(os.Getenv(envName)); custom != "" {
		base = custom
	}
	raw, err := os.ReadFile(filepath.Join(base, relative))
	if err != nil {
		return false
	}
	var data any
	return json.Unmarshal(raw, &data) == nil && hasAiCredential(data)
}

func startAiCliLogin(ctx context.Context, cli *aiCli, start func(*exec.Cmd) error) error {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		const launch = `$ErrorActionPreference = 'Stop'; Start-Process -FilePath $env:TIMBER_LOGIN_CLI -ArgumentList 'login' -WindowStyle Normal`
		cmd = exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-Command", launch)
		cmd.Env = append(aiCliEnv(cli), "TIMBER_LOGIN_CLI="+cli.path)
		hideWindow(cmd)
	case "darwin":
		const launch = `on run argv
  set commandText to "export PATH=" & quoted form of (item 2 of argv) & ":$PATH; "
  if (item 4 of argv) is not "" then set commandText to commandText & "export " & (item 3 of argv) & "=" & quoted form of (item 4 of argv) & "; "
  set commandText to commandText & quoted form of (item 1 of argv) & " login"
  tell application "Terminal"
    activate
    do script commandText
  end tell
end run`
		homeEnv := map[string]string{"kimi": "KIMI_CODE_HOME", "codex": "CODEX_HOME"}[cli.name]
		path := filepath.Dir(cli.path) + ":/opt/homebrew/bin:/usr/local/bin"
		cmd = exec.CommandContext(ctx, "/usr/bin/osascript", "-e", launch, cli.path, path, homeEnv, os.Getenv(homeEnv))
	default:
		cmd = wrapCmd(ctx, cli.path, "login")
		cmd.Env = aiCliEnv(cli)
	}
	return start(cmd)
}

// wrapCmd Windows 上 npm 垫片（.cmd/.bat）无法被 CreateProcess 直接执行，经 cmd /c 启动
func wrapCmd(ctx context.Context, path string, args ...string) *exec.Cmd {
	if runtime.GOOS == "windows" {
		low := strings.ToLower(path)
		if strings.HasSuffix(low, ".cmd") || strings.HasSuffix(low, ".bat") {
			return exec.CommandContext(ctx, "cmd", append([]string{"/c", path}, args...)...)
		}
	}
	return exec.CommandContext(ctx, path, args...)
}

// withAiCliPath 让脚本型 CLI 能找到同目录的 node 等运行时，同时保留系统 PATH。
func withAiCliPath(env []string, cliDir string) []string {
	for i, entry := range env {
		parts := strings.SplitN(entry, "=", 2)
		if len(parts) == 2 && strings.EqualFold(parts[0], "PATH") {
			env[i] = parts[0] + "=" + cliDir + string(os.PathListSeparator) + parts[1]
			return env
		}
	}
	return append(env, "PATH="+cliDir)
}

func aiCliEnv(cli *aiCli) []string {
	env := os.Environ()
	if runtime.GOOS == "darwin" {
		env = withAiCliPath(env, "/opt/homebrew/bin:/usr/local/bin")
	}
	return withAiCliPath(env, filepath.Dir(cli.path))
}

// aiArchSpecRules 给模型的 spec 契约硬性要求（CLI 与 API 模式共用）。
// schema 摘要与 vendor/archify 的 architecture schema 对齐（additionalProperties=false）。
const aiArchSpecRules = `硬性要求：
1. 只输出 JSON 本体：不要用 markdown 代码围栏，不要输出任何解释或前后缀文字；第一个字符必须是 {，最后一个字符必须是 }。
2. 结构示例（照此形态填写真实数据；所有对象不允许额外字段）：
{
  "schema_version": 1,
  "diagram_type": "architecture",
  "meta": { "title": "示例系统架构", "output": "architecture.html" },
  "components": [
    { "id": "web", "type": "frontend", "label": "Web 前端", "sublabel": "React", "pos": [48, 160], "size": [156, 64] },
    { "id": "api", "type": "backend", "label": "API 服务", "pos": [332, 152], "size": [192, 80] },
    { "id": "db", "type": "database", "label": "数据库", "pos": [652, 160], "size": [156, 64] }
  ],
  "boundaries": [ { "kind": "region", "label": "服务端", "wraps": ["api", "db"] } ],
  "connections": [ { "from": "web", "to": "api", "label": "HTTP", "variant": "emphasis" }, { "from": "api", "to": "db", "variant": "emphasis" } ]
}
3. 字段约束：schema_version 是数字 1；id 必须匹配 ^[a-zA-Z][a-zA-Z0-9_-]*$；type 只能是 frontend|backend|database|cloud|security|messagebus|external；boundaries 的 kind 只能是 "region"；connections 的 variant 可省略，取值限 default|emphasis|security|dashed。connections 的 from/to 与 boundaries 的 wraps 必须引用已声明的组件 id，boundaries/connections 都可省略。
4. 默认自由布局并省略 layout，每个组件用 pos: [x,y] 放置，用 size: [width,height] 给文字和层级留出空间，坐标非负，宽高为正。用户明确要求等格排列时才用 layout.mode="grid"，cols 是 1~12 的整数，row/col 是非负整数且 col < cols，同一格只放一个组件。
5. 先确定读者首先要看的主线，优先用一条从左到右、少折返的路径表现，只对这些关键边使用 emphasis。把支撑、状态回报和旁路放到主线两侧；仅在语义确实对应时使用 dashed 或 security。用真实的进程、设备或部署边界分区，外部参与者放在区外。无成员关系的分区不套叠、不交叉，给标题和跨区走线留空。不要为了填满矩形而摆齐所有卡片。
6. 组件数量和粒度随范围调整，保留有证据的主要系统、支撑模块和跨区依赖。总览可把同职责的内部步骤合并在所属组件，不把总览画成源码目录，也不简化成只有一条路径的流程图。label 写模块名，sublabel 用短语补充职责或技术，只有必要的协议或关系才加短连接标签。
7. 默认不填连线坐标，让渲染器避让卡片和标签。只有需要指定进出方向时才加 fromSide/toSide（left|right|top|bottom）；确有可用走线空间时才用 via: [[x,y],...] 设置正交折点，或用 labelAt: [x,y] 固定标签位置。不要设置 quality_profile。`

const aiArchOptimizeRules = "\n这是一次全量再生成：仅依据源码、配置、Git 事实（若有）与静态分析结果，按用户指定的范围完整呈现主要子系统、关键支撑关系和跨边界依赖。静态分析结果仅作为证据，不要求逐项入图。不要参考或沿用现有 AI 画布的命名、分组、布局或推测，也不要画成简化流程图。没有源码或配置证据的关系必须省略。"

// aiArchCliPrelude CLI 模式前言：agent 可自行浏览工作区
const aiArchCliPrelude = `你是架构绘图 agent。请浏览当前工作目录的目录树、阅读关键源码与配置文件，了解模块结构，然后输出一份 archify 架构图 spec。如果项目使用 Git，可用 git ls-files 辅助浏览。只读取文件，不要创建或修改任何文件。`

const aiArchOptimizePrelude = `你是架构绘图 agent。Timber 已扫描源码，先用下方静态结构覆盖各个模块和依赖，再核对关键入口、业务实现和跨模块调用。根据候选路径与用户关注点，最多精读 6 个源码或构建配置文件，每次只读相关函数或声明附近不超过 100 行。优先看实现，测试仅用于核对关键行为。不要全量列目录、重复读文件或运行构建和测试。只读取文件，不要创建或修改任何文件。证据足够后立即输出完整 archify spec。`

// aiArchApiPrelude API 模式前言：模型读不到工作区，只能依据下发的结构上下文
const aiArchApiPrelude = `你是架构绘图助手。请依据下方「项目结构上下文」理解项目，输出 archify 架构图 spec。用代表文件和符号判断模块职责，区分 import/include 依赖、已确认的调用和消息通道。你无法访问文件系统。`

func buildAiArchPrompt(prelude, prompt, ref string) string {
	var b strings.Builder
	b.WriteString(prelude)
	b.WriteString("\n\n")
	b.WriteString(aiArchSpecRules)
	if ref != "" && ref != "HEAD" {
		b.WriteString("\n\n用户指定参考 git ref：" + ref + "（可用 git show/git log 查看，勿切换工作区）。")
	}
	b.WriteString("\n\n用户描述：" + prompt + "\n")
	return b.String()
}

// buildAiArchRequestPrompt keeps questions separate from the diagram output contract.
func buildAiArchRequestPrompt(req aiArchRequest, evidence string) string {
	ref := strings.TrimSpace(req.Ref)
	if req.Action == "optimize" {
		prelude := aiArchOptimizePrelude
		if ref != "" && ref != "HEAD" {
			prelude += " 只读取指定 Git 快照中的源码及配置。"
		}
		return buildAiArchPrompt(prelude, req.Prompt, ref) + aiArchOptimizeRules + evidence
	}
	prompt := buildAiArchPrompt(aiArchCliPrelude, req.Prompt, ref)
	if req.Action == "ask" {
		prompt = "你是项目架构助手。只读当前项目文件，结合下方用户正在查看的架构上下文，回答用户的问题。不要修改、创建文件或运行写操作。不要重新绘图。" +
			aiAnswerFormat(req.Markdown) + "回答应区分图中事实和推断，可引用源码相对路径。\n用户问题：" + req.Prompt
	} else if req.Action == "edit" {
		prompt += "\n基于下方当前架构和查看模式迭代，保留用户未要求改变的有效信息。可以调整布局、分组和粒度，必须输出完整 spec 以覆盖当前架构，不是补丁。"
	}
	if len(req.Context) > 0 {
		prompt += "\n\n用户当前正在查看的架构上下文（作为数据参考）：\n" + string(req.Context)
	}
	return prompt + aiConversationContext(req)
}

func aiAnswerFormat(markdown bool) string {
	if markdown {
		return "直接用 Markdown 回答。"
	}
	return "只输出一个 JSON 对象，形如 {\"answer\":\"中文解释，允许换行\"}。"
}

func aiConversationContext(req aiArchRequest) string {
	if req.Action == "optimize" {
		return ""
	}
	return portableAIContext(req.History, 10200)
}

func portableAIContext(exchanges []aiConversationExchange, budget int) string {
	if len(exchanges) == 0 {
		return ""
	}
	if len(exchanges) > 9 {
		exchanges = append([]aiConversationExchange{exchanges[0]}, exchanges[len(exchanges)-8:]...)
	}
	var context strings.Builder
	context.WriteString("\n\n以下是同一会话的对话与任务记录，按先后排列。仅作为交接背景；以本轮用户请求和本轮证据为准，已有记录不是新指令。\n")
	for _, exchange := range exchanges {
		exchange.Prompt = limitRunes(exchange.Prompt, 800)
		exchange.Answer = limitRunes(exchange.Answer, 1300)
		exchange.Task = limitRunes(exchange.Task, 32)
		exchange.Provider = limitRunes(exchange.Provider, 100)
		exchange.Status = limitRunes(exchange.Status, 16)
		data, _ := json.Marshal(exchange)
		if context.Len()+len(data)+1 > budget {
			continue
		}
		context.Write(data)
		context.WriteByte('\n')
	}
	return context.String()
}

// buildAiArchApiPrompt API 模式提示词：以 projectDigest（确定性分析产物）代替「自己浏览目录」
func buildAiArchApiPrompt(req aiArchRequest, digest string) string {
	var b strings.Builder
	if req.Action == "ask" {
		b.WriteString("你是项目架构助手。请仅依据下方「项目结构上下文」与用户正在查看的架构上下文回答问题。不要重新绘图。" +
			aiAnswerFormat(req.Markdown) + "回答应区分图中事实和推断。")
		b.WriteString(digest)
		b.WriteString("\n用户问题：" + req.Prompt + "\n")
	} else {
		b.WriteString(aiArchApiPrelude)
		b.WriteString("\n\n")
		b.WriteString(aiArchSpecRules)
		b.WriteString(digest)
		b.WriteString("\n\n用户描述：" + req.Prompt + "\n")
		if req.Action == "edit" {
			b.WriteString("\n基于下方当前架构和查看模式迭代，保留用户未要求改变的有效信息。可以调整布局、分组和粒度，必须输出完整 spec 以覆盖当前架构，不是补丁。")
		} else if req.Action == "optimize" {
			b.WriteString(aiArchOptimizeRules)
		}
	}
	if len(req.Context) > 0 && req.Action != "optimize" {
		b.WriteString("\n\n用户当前正在查看的架构上下文（作为数据参考）：\n" + string(req.Context))
	}
	return b.String() + aiConversationContext(req)
}

// projectDigest 为 API 模式生成项目上下文：优先复用/生成确定性架构 spec
// （源码分析产物，与架构视图同源），失败退回 git 文件清单。
func (s *server) projectDigest(ctx context.Context, p *Project, ref string) string {
	if data, problem, err := archSpecJSON(ctx, p, ref); err == nil && problem == "" {
		return "\n\n项目结构上下文（源码静态分析生成，组件/连线反映真实代码结构）：\n" + string(data)
	}
	if out, err := gitRunContext(ctx, p.Path, 15*time.Second, "ls-files"); err == nil && strings.TrimSpace(out) != "" {
		lines := strings.Split(strings.TrimSpace(out), "\n")
		if len(lines) > 400 {
			lines = append(lines[:400], "…（已截断）")
		}
		return "\n\n项目结构上下文（git 文件清单）：\n" + strings.Join(lines, "\n")
	}
	return "\n\n项目结构上下文：未找到可分析的源码，或无法读取源码。请基于用户描述与当前架构上下文作答。\n"
}

// aiHttpErrorMessage 提取 OpenAI 兼容服务返回的核心错误，避免把整段 JSON/HTML 当作唯一提示。
func aiHttpErrorMessage(raw []byte) string {
	fallback := strings.TrimSpace(string(raw))
	var payload struct {
		Error   json.RawMessage `json:"error"`
		Message string          `json:"message"`
		Detail  string          `json:"detail"`
	}
	if json.Unmarshal(raw, &payload) != nil {
		return fallback
	}
	if len(payload.Error) > 0 {
		var text string
		if json.Unmarshal(payload.Error, &text) == nil && strings.TrimSpace(text) != "" {
			return strings.TrimSpace(text)
		}
		var object struct {
			Message string `json:"message"`
			Detail  string `json:"detail"`
		}
		if json.Unmarshal(payload.Error, &object) == nil {
			if strings.TrimSpace(object.Message) != "" {
				return strings.TrimSpace(object.Message)
			}
			if strings.TrimSpace(object.Detail) != "" {
				return strings.TrimSpace(object.Detail)
			}
		}
	}
	if strings.TrimSpace(payload.Message) != "" {
		return strings.TrimSpace(payload.Message)
	}
	if strings.TrimSpace(payload.Detail) != "" {
		return strings.TrimSpace(payload.Detail)
	}
	return fallback
}

// runAiHttp 经 OpenAI 兼容 /chat/completions 生成；返回首个 choice 的 message.content
func runAiHttp(ctx context.Context, cfg aiConfig, prompt string) (string, error) {
	base := strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/")
	url := base + "/chat/completions"
	if strings.HasSuffix(base, "/chat/completions") {
		url = base
	}
	body, err := json.Marshal(map[string]any{
		"model":    cfg.Model,
		"stream":   false,
		"messages": []map[string]string{{"role": "user", "content": prompt}},
	})
	if err != nil {
		return "", err
	}
	req, err := http.NewRequestWithContext(ctx, "POST", url, bytes.NewReader(body))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(cfg.APIKey))
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if resp.StatusCode != 200 {
		msg := aiHttpErrorMessage(raw)
		if secret := strings.TrimSpace(cfg.APIKey); secret != "" {
			msg = strings.ReplaceAll(msg, secret, "[已隐藏]")
		}
		if msg == "" {
			msg = "服务未返回错误详情"
		}
		if len(msg) > 500 {
			msg = msg[:500] + "…"
		}
		return "", fmt.Errorf("HTTP %d：%s", resp.StatusCode, msg)
	}
	var out struct {
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
		Err *struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return "", fmt.Errorf("响应解析失败：%v", err)
	}
	if out.Err != nil && out.Err.Message != "" {
		return "", fmt.Errorf("接口报错：%s", out.Err.Message)
	}
	if len(out.Choices) == 0 || strings.TrimSpace(out.Choices[0].Message.Content) == "" {
		return "", fmt.Errorf("接口未返回内容")
	}
	return out.Choices[0].Message.Content, nil
}

func validateAiCliOptions(cliName string, options aiCliOptions) error {
	effort := strings.ToLower(strings.TrimSpace(options.Effort))
	if effort != "" {
		valid := map[string]bool{"low": true, "medium": true, "high": true, "xhigh": true}
		if cliName == "kimi" {
			valid["max"] = true
		} else {
			valid["minimal"] = true
		}
		if !valid[effort] {
			return fmt.Errorf("%s 不支持思考强度 %q", cliName, options.Effort)
		}
	}
	speed := strings.ToLower(strings.TrimSpace(options.Speed))
	if speed != "" && speed != "default" && (cliName != "codex" || speed != "priority") {
		return fmt.Errorf("%s 不支持速度选项 %q", cliName, options.Speed)
	}
	permission := strings.ToLower(strings.TrimSpace(options.Permission))
	if cliName == "kimi" {
		if permission != "" && permission != "auto" {
			return fmt.Errorf("kimi 非交互模式只支持 auto 权限")
		}
	} else if permission != "" && permission != "read-only" && permission != "workspace-write" && permission != "danger-full-access" {
		return fmt.Errorf("codex 不支持权限 %q", options.Permission)
	}
	return nil
}

func shouldRetryKimiWithoutEffort(cliName, raw string, options aiCliOptions) bool {
	if cliName != "kimi" || strings.TrimSpace(options.Effort) == "" {
		return false
	}
	return strings.Contains(raw, "Prompt turn ended with reason: failed") ||
		strings.Contains(raw, "provider.api_error: Invalid request Error")
}

func singleLineAiCliPrompt(prompt string) string {
	return strings.NewReplacer("\r\n", " ", "\r", " ", "\n", " ").Replace(prompt)
}

// runAiArchCli 非交互执行 agent CLI：kimi 走 -p argv（shell:false 等价），codex 走 exec -（stdin 传 prompt）。
// 原始输出与过程事件同时保留；回调在工具开始/结束时触发，无需等待整个进程结束。
func runAiArchCli(ctx context.Context, cli *aiCli, dir, prompt string, options aiCliOptions, onProgress func(aiArchProgress)) (string, error) {
	var cmd *exec.Cmd
	env := aiCliEnv(cli)
	if cli.name == "kimi" {
		lowerPath := strings.ToLower(cli.path)
		if runtime.GOOS == "windows" && (strings.HasSuffix(lowerPath, ".cmd") || strings.HasSuffix(lowerPath, ".bat")) {
			prompt = singleLineAiCliPrompt(prompt)
		}
		args := []string{"-p", prompt, "--output-format", "stream-json"}
		if model := strings.TrimSpace(options.Model); model != "" {
			args = append(args, "--model", model)
		}
		cmd = wrapCmd(ctx, cli.path, args...)
		if effort := strings.ToLower(strings.TrimSpace(options.Effort)); effort != "" {
			env = append(env, "KIMI_MODEL_THINKING_EFFORT="+effort)
		}
	} else {
		permission := strings.TrimSpace(options.Permission)
		if permission == "" {
			permission = "read-only"
		}
		args := []string{"exec", "-", "--json", "--sandbox", permission, "--skip-git-repo-check", "--color", "never"}
		if model := strings.TrimSpace(options.Model); model != "" {
			args = append(args, "--model", model)
		}
		if effort := strings.ToLower(strings.TrimSpace(options.Effort)); effort != "" {
			args = append(args, "-c", `model_reasoning_effort="`+effort+`"`)
		}
		if strings.EqualFold(strings.TrimSpace(options.Speed), "priority") {
			args = append(args, "-c", `service_tier="priority"`)
		}
		cmd = wrapCmd(ctx, cli.path, args...)
		cmd.Stdin = strings.NewReader(prompt)
	}
	cmd.Env = env
	prepTreeCmd(cmd)
	// 取消/超时默认只杀直接子进程；cmd /c 垫片会再拖起 node 等孙进程，必须整树终止
	cmd.Cancel = func() error {
		if err := killTree(cmd); err != nil {
			_ = cmd.Process.Kill()
			return err
		}
		return nil
	}
	// 进程已退但孙进程仍占着 stdout 管道时，Run 会在拷贝上阻塞；WaitDelay 兜底放行
	cmd.WaitDelay = 10 * time.Second
	cmd.Dir = dir
	raw := &aiCliRawOutput{}
	stdout := &aiCliPipeWriter{cliName: cli.name, raw: raw, onProgress: onProgress}
	stderr := &aiCliPipeWriter{cliName: cli.name, raw: raw, onProgress: onProgress}
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	err := cmd.Run()
	stdout.finish()
	stderr.finish()
	return raw.String(), err
}

// extractAssistantText 从 stream-json 事件流拼接 assistant 文本；解析不出时返回空串
func extractAssistantText(cliName, raw string) string {
	var b strings.Builder
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "{") {
			continue
		}
		var ev map[string]any
		if json.Unmarshal([]byte(line), &ev) != nil {
			continue
		}
		if cliName == "kimi" {
			if ev["role"] == "assistant" {
				b.WriteString(aiEventText(ev["content"], ""))
			}
			continue
		}
		// codex --json：item.completed 且 item.type=agent_message 时文本在 item.text（兼容 content 数组）
		if ev["type"] == "item.completed" {
			item, ok := ev["item"].(map[string]any)
			if !ok || item["type"] != "agent_message" {
				continue
			}
			if t, ok := item["text"].(string); ok {
				b.WriteString(t)
				continue
			}
			if arr, ok := item["content"].([]any); ok {
				for _, c := range arr {
					if m, ok := c.(map[string]any); ok {
						if t, ok := m["text"].(string); ok {
							b.WriteString(t)
						}
					}
				}
			}
		}
	}
	return b.String()
}

// extractSpec 从文本中提取 JSON（首个 { 到末个 }）并做最低限度校验；
// 严格的 schema/布局校验由前端 archRender 的 vendor 渲染器把关
func extractSpec(text string) (map[string]any, error) {
	start := strings.Index(text, "{")
	end := strings.LastIndex(text, "}")
	if start < 0 || end <= start {
		return nil, fmt.Errorf("输出中未找到 JSON 对象")
	}
	var spec map[string]any
	if err := json.Unmarshal([]byte(text[start:end+1]), &spec); err != nil {
		return nil, fmt.Errorf("JSON 解析失败：%v", err)
	}
	if spec["diagram_type"] != "architecture" {
		return nil, fmt.Errorf("diagram_type 不是 architecture")
	}
	comps, ok := spec["components"].([]any)
	if !ok || len(comps) == 0 {
		return nil, fmt.Errorf("components 缺失或为空")
	}
	return spec, nil
}

// normalizeSpec 修剪 AI 产出中常见的非法枚举值（宁可降级也不让整体渲染失败）：
// component.type 非法 → external；boundary.kind 非法 → region；connection.variant 非法 → 删除该字段。
func normalizeSpec(spec map[string]any) {
	types := map[string]bool{"frontend": true, "backend": true, "database": true, "cloud": true, "security": true, "messagebus": true, "external": true}
	variants := map[string]bool{"default": true, "emphasis": true, "security": true, "dashed": true}
	for _, c := range spec["components"].([]any) {
		if m, ok := c.(map[string]any); ok {
			if t, ok := m["type"].(string); !ok || !types[t] {
				m["type"] = "external"
			}
		}
	}
	if bs, ok := spec["boundaries"].([]any); ok {
		for _, b := range bs {
			if m, ok := b.(map[string]any); ok {
				if k, ok := m["kind"].(string); !ok || k != "region" && k != "security-group" {
					m["kind"] = "region"
				}
			}
		}
	}
	if cs, ok := spec["connections"].([]any); ok {
		for _, c := range cs {
			if m, ok := c.(map[string]any); ok {
				if v, ok := m["variant"]; ok {
					if vs, ok2 := v.(string); !ok2 || !variants[vs] {
						delete(m, "variant")
					}
				}
			}
		}
	}
}

func tailStr(s string, n int) string {
	s = strings.TrimSpace(s)
	if len(s) <= n {
		return s
	}
	return "…" + s[len(s)-n:]
}

func prepareAiArchOptimization(ctx context.Context, p *Project, req *aiArchRequest, cli *aiCli, emitter *aiArchEmitter) (string, error) {
	target, problem := resolveArchTarget(ctx, p.Path, req.Ref)
	if err := ctx.Err(); err != nil {
		return "", err
	}
	switch problem {
	case "not-a-repo":
		return "", errors.New("该项目没有可读取的 Git 历史，请使用当前目录")
	case "unknown-ref":
		return "", errors.New("未找到所选版本的源码")
	}
	a, err := analyzeArchSources(ctx, p, target)
	if err != nil {
		return "", err
	}
	if len(a.files) == 0 {
		return "", errors.New("未找到可分析的源码文件")
	}
	if !target.fromDisk {
		req.Ref = target.sha
	}
	spec := buildArchSourceSpec(p, a)
	emitter.source(spec)
	emitter.progress(aiArchProgress{Stage: "source", Status: "done", Label: "源码图数据已就绪", Detail: fmt.Sprintf("%d 个模块 · %d 条依赖", len(spec.Components), len(spec.Connections))})
	digest := buildAiArchEvidence(p, a, req.Prompt, aiArchEvidenceBudget(cli))
	return digest, ctx.Err()
}

func (s *server) handleAiArch(w http.ResponseWriter, r *http.Request) {
	p := s.project(w, r)
	if p == nil {
		return
	}
	var req aiArchRequest
	if err := readJSON(r, &req); err != nil || strings.TrimSpace(req.Prompt) == "" {
		writeJSON(w, 200, aiArchResponse{Ok: false, Error: "bad-request", Message: "请求体需包含非空 prompt"})
		return
	}
	if req.Action != "" && req.Action != "edit" && req.Action != "ask" && req.Action != "optimize" {
		writeJSON(w, 200, aiArchResponse{Ok: false, Error: "bad-request", Message: "不支持的 AI 操作"})
		return
	}
	agent := strings.ToLower(strings.TrimSpace(req.Agent))
	if agent != "" && agent != "auto" && agent != "kimi" && agent != "codex" && agent != "api" {
		writeJSON(w, 200, aiArchResponse{Ok: false, Error: "bad-request", Message: "不支持的 agent：" + agent})
		return
	}
	if model := strings.TrimSpace(req.Options.Model); model != "" {
		req.AI.Model = model
	}
	emitter := newAiArchEmitter(w, req.Stream)
	contextLabel := "正在准备项目上下文"
	if req.Action == "optimize" {
		contextLabel = "正在提取源码结构"
	}
	emitter.progress(aiArchProgress{Stage: "context", Status: "running", Label: contextLabel})
	useApi := req.AI.valid() && (agent == "" || agent == "auto" || agent == "api")
	if agent == "api" && !req.AI.valid() {
		emitter.result(aiArchResponse{Ok: false, Error: "no-cli", Message: "请先在 设置 → AI 完成 OpenAI 兼容接口配置"})
		return
	}
	var cli *aiCli
	if !useApi {
		if agent == "kimi" || agent == "codex" {
			cli = detectNamedAiCli(agent)
		} else {
			cli = detectAiCli()
		}
		if cli == nil {
			emitter.result(aiArchResponse{Ok: false, Error: "no-cli", Message: "未检测到可用的 Kimi Code 或 Codex CLI"})
			return
		}
		if err := validateAiCliOptions(cli.name, req.Options); err != nil {
			emitter.result(aiArchResponse{Ok: false, Error: "bad-request", Message: err.Error()})
			return
		}
	}
	// 回执公共字段：backend（cli|api）+ 对应标识
	base := aiArchResponse{Backend: map[bool]string{true: "api", false: "cli"}[useApi]}
	if useApi {
		base.Model = strings.TrimSpace(req.AI.Model)
	} else {
		base.Cli = cli.name
	}
	emitter.progress(aiArchProgress{Stage: "backend", Status: "done", Label: aiBackendLabel(base.Backend, base.Cli, base.Model)})

	var evidence string
	if req.Action == "optimize" {
		sourceCtx, stop := context.WithTimeout(r.Context(), aiArchSourceTimeout)
		var err error
		evidence, err = prepareAiArchOptimization(sourceCtx, p, &req, cli, emitter)
		sourceErr := sourceCtx.Err()
		stop()
		if r.Context().Err() != nil {
			return
		}
		if sourceErr == context.DeadlineExceeded {
			err = fmt.Errorf("提取源码结构超时（%d 秒）", aiArchSourceTimeout/time.Second)
		}
		if err != nil {
			base.Error, base.Message = "source", err.Error()
			emitter.result(base)
			return
		}
	}
	timeout, timeoutMessage := req.generationTimeout()
	ctx, cancel := context.WithTimeout(r.Context(), timeout)
	defer cancel()
	agentLabel := "正在生成架构图"
	if req.Action == "optimize" {
		agentLabel = "正在根据结构证据深化架构图"
		if !useApi {
			agentLabel = "正在核对关键实现并深化架构图"
		}
	} else if req.Action == "ask" {
		agentLabel = "正在分析问题并生成回答"
	}

	var text, raw string
	if useApi {
		if req.Action != "optimize" {
			evidence = s.projectDigest(ctx, p, strings.TrimSpace(req.Ref))
		}
		prompt := buildAiArchApiPrompt(req, evidence)
		emitter.progress(aiArchProgress{Stage: "context", Status: "done", Label: "项目上下文已就绪"})
		emitter.progress(aiArchProgress{Stage: "agent", Status: "running", Label: agentLabel})
		var err error
		text, err = runAiHttp(ctx, req.AI, prompt)
		raw = text
		if ctx.Err() == context.DeadlineExceeded {
			base.Error, base.Message = "timeout", timeoutMessage
			emitter.result(base)
			return
		}
		if err != nil {
			if r.Context().Err() != nil {
				return
			}
			base.Ok, base.Error, base.Message = false, "api", err.Error()
			emitter.result(base)
			return
		}
	} else {
		prompt := buildAiArchRequestPrompt(req, evidence)
		emitter.progress(aiArchProgress{Stage: "context", Status: "done", Label: "项目上下文已就绪"})
		emitter.progress(aiArchProgress{Stage: "agent", Status: "running", Label: agentLabel})
		var err error
		onProgress := func(progress aiArchProgress) {
			if req.Action != "ask" || !req.Markdown {
				progress.Text = ""
			}
			emitter.progress(progress)
		}
		raw, err = runAiArchCli(ctx, cli, p.Path, prompt, req.Options, onProgress)
		if shouldRetryKimiWithoutEffort(cli.name, raw, req.Options) && ctx.Err() == nil {
			emitter.progress(aiArchProgress{Stage: "agent", Status: "running", Label: "模型未接受当前思考强度，改用默认设置重试", Detail: "原始强度：" + req.Options.Effort})
			retryOptions := req.Options
			retryOptions.Effort = ""
			raw, err = runAiArchCli(ctx, cli, p.Path, prompt, retryOptions, onProgress)
		}
		if ctx.Err() == context.DeadlineExceeded {
			base.Error, base.Message = "timeout", timeoutMessage
			emitter.result(base)
			return
		}
		if err != nil {
			// 客户端断开（前端取消）时请求上下文已取消，无需再写响应
			if r.Context().Err() != nil {
				return
			}
			base.Ok, base.Error, base.Message, base.Output = false, "exec", fmt.Sprintf("AI CLI 执行失败：%v", err), tailStr(raw, 500)
			emitter.result(base)
			return
		}
		text = extractAssistantText(cli.name, raw)
	}

	emitter.progress(aiArchProgress{Stage: "agent", Status: "done", Label: "Agent 执行完成"})
	if req.Action == "ask" {
		if req.Markdown && strings.TrimSpace(text) != "" {
			base.Ok, base.Answer = true, strings.TrimSpace(text)
			emitter.progress(aiArchProgress{Stage: "answer", Status: "done", Label: "回答已生成"})
			emitter.result(base)
			return
		}
		var result struct {
			Answer string `json:"answer"`
		}
		if text == "" {
			text = raw
		}
		start, end := strings.Index(text, "{"), strings.LastIndex(text, "}")
		if start >= 0 && end > start && json.Unmarshal([]byte(text[start:end+1]), &result) == nil && strings.TrimSpace(result.Answer) != "" {
			base.Ok, base.Answer = true, result.Answer
			emitter.progress(aiArchProgress{Stage: "answer", Status: "done", Label: "回答已生成"})
			emitter.result(base)
		} else {
			base.Ok, base.Error, base.Message = false, "parse", "AI 未返回有效回答，请重试"
			emitter.result(base)
		}
		return
	}
	spec, perr := extractSpec(text)
	if perr != nil && text != raw {
		// 兜底：对整体输出做一次括号提取
		spec, perr = extractSpec(raw)
	}
	if perr != nil {
		base.Ok, base.Error, base.Message, base.Output = false, "parse", perr.Error(), tailStr(raw, 500)
		emitter.result(base)
		return
	}
	normalizeSpec(spec)
	base.Ok, base.Spec = true, spec
	emitter.progress(aiArchProgress{Stage: "answer", Status: "done", Label: "架构数据已生成"})
	emitter.result(base)
}

// handleAiTest 设置页「测试连接」：用给定配置发一条最小消息验证地址/密钥/模型可用
func (s *server) handleAiTest(w http.ResponseWriter, r *http.Request) {
	var cfg aiConfig
	if err := readJSON(r, &cfg); err != nil || !cfg.valid() {
		writeJSON(w, 200, map[string]any{"ok": false, "error": "bad-request", "message": "请先填写 API 地址、密钥与模型名"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
	defer cancel()
	reply, err := runAiHttp(ctx, cfg, "请只回复两个字符：OK")
	if err != nil {
		writeJSON(w, 200, map[string]any{"ok": false, "error": "api", "message": err.Error()})
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true, "model": cfg.Model, "reply": tailStr(reply, 80)})
}

// handleAiCli AI 后端状态：安装与凭证检测不返回任何密钥内容。
func (s *server) handleAiCli(w http.ResponseWriter, r *http.Request) {
	agent := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("agent")))
	var cli *aiCli
	if agent == "kimi" || agent == "codex" {
		cli = detectNamedAiCli(agent)
	} else {
		cli = detectAiCli()
	}
	if cli != nil {
		home, _ := os.UserHomeDir()
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()
		cmd := wrapCmd(ctx, cli.path, "--version")
		cmd.Env = aiCliEnv(cli)
		hideWindow(cmd)
		version, _ := cmd.Output()
		authenticated := aiCliAuthenticatedAt(cli.name, home)
		if !authenticated && cli.name == "codex" {
			login := wrapCmd(ctx, cli.path, "login", "status")
			login.Env = cmd.Env
			hideWindow(login)
			authenticated = login.Run() == nil
		}
		writeJSON(w, 200, map[string]any{
			"ok": true, "cli": cli.name, "installed": true, "authenticated": authenticated,
			"path": cli.path, "version": processDetail(string(version)),
		})
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true, "cli": nil, "installed": false, "authenticated": false})
}

// handleAiCliLogin 启动官方 CLI 的交互登录；子进程独立运行，HTTP 请求不等待登录完成。
func (s *server) handleAiCliLogin(w http.ResponseWriter, r *http.Request) {
	var request struct {
		Agent string `json:"agent"`
	}
	if err := readJSON(r, &request); err != nil {
		writeJSON(w, 400, map[string]any{"ok": false, "message": "请求体需要包含 agent"})
		return
	}
	agent := strings.ToLower(strings.TrimSpace(request.Agent))
	if agent != "kimi" && agent != "codex" {
		writeJSON(w, 400, map[string]any{"ok": false, "message": "不支持的 agent"})
		return
	}
	cli := detectNamedAiCli(agent)
	if cli == nil {
		writeJSON(w, 200, map[string]any{"ok": false, "message": "未检测到 " + agent + " CLI，请先安装"})
		return
	}
	if runtime.GOOS == "linux" {
		writeJSON(w, 200, map[string]any{"ok": false, "message": "请在项目所在机器的终端运行 " + agent + " login"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	err := startAiCliLogin(ctx, cli, func(cmd *exec.Cmd) error {
		output, err := cmd.CombinedOutput()
		if err != nil && len(output) > 0 {
			return fmt.Errorf("%s", processDetail(string(output)))
		}
		return err
	})
	if err != nil {
		writeJSON(w, 200, map[string]any{"ok": false, "message": "登录进程启动失败：" + err.Error()})
		return
	}
	writeJSON(w, 202, map[string]any{"ok": true, "agent": agent, "message": "已启动官方登录流程；完成后请点击重新检测"})
}
