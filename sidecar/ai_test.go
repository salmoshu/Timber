package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestArchitectureDrawingDefaultsToFreeComposition(t *testing.T) {
	for _, action := range []string{"generate", "edit", "optimize"} {
		req := aiArchRequest{Action: action, Prompt: "绘制主线和部署分区"}
		for _, prompt := range []string{buildAiArchRequestPrompt(req, ""), buildAiArchApiPrompt(req, "")} {
			for _, instruction := range []string{"默认自由布局并省略 layout", "从左到右、少折返", "无成员关系的分区不套叠、不交叉", "默认不填连线坐标"} {
				if !strings.Contains(prompt, instruction) {
					t.Errorf("%s prompt missing %q", action, instruction)
				}
			}
		}
	}
	_, rest, _ := strings.Cut(aiArchSpecRules, "\n{\n")
	example, _, _ := strings.Cut(rest, "\n}\n")
	var spec struct {
		Layout     json.RawMessage `json:"layout"`
		Components []struct {
			Pos  []int `json:"pos"`
			Size []int `json:"size"`
		} `json:"components"`
	}
	if err := json.Unmarshal([]byte("{\n"+example+"\n}"), &spec); err != nil || len(spec.Layout) > 0 || len(spec.Components) == 0 {
		t.Fatalf("drawing example isn't a free-placement spec: %+v, %v", spec, err)
	}
	for _, component := range spec.Components {
		if len(component.Pos) != 2 || len(component.Size) != 2 {
			t.Fatalf("drawing example needs placement and dimensions: %+v", component)
		}
	}
}

func TestArchitectureQuestionUsesCurrentContextWithoutDrawingContract(t *testing.T) {
	context := json.RawMessage(`{"mode":"delta","ref":"HEAD","baseRef":"v0.6.0","spec":{"components":[{"id":"current_api"}]}}`)
	prompt := buildAiArchRequestPrompt(aiArchRequest{Action: "ask", Prompt: "为什么 API 依赖存储？", Context: context}, "")
	for _, text := range []string{"为什么 API 依赖存储？", `"answer"`, string(context), "只读"} {
		if !strings.Contains(prompt, text) {
			t.Errorf("question prompt missing %q", text)
		}
	}
	if strings.Contains(prompt, "schema_version") {
		t.Fatal("question inherited drawing-only output contract")
	}
}

func TestArchitectureEditPreservesCurrentSpecAndReference(t *testing.T) {
	context := json.RawMessage(`{"mode":"current","spec":{"components":[{"id":"user_group"}]}}`)
	prompt := buildAiArchRequestPrompt(aiArchRequest{Action: "edit", Prompt: "保留模块，调整分组", Ref: "release", Context: context}, "")
	for _, text := range []string{"保留模块，调整分组", "release", string(context), "完整 spec", "不要创建或修改任何文件"} {
		if !strings.Contains(prompt, text) {
			t.Errorf("edit prompt missing %q", text)
		}
	}
}

func TestCodexQuestionStreamExtractsOnlyFinalAnswer(t *testing.T) {
	raw := "{\"type\":\"item.completed\",\"item\":{\"type\":\"command_execution\",\"aggregated_output\":\"internal output\"}}\n" +
		"{\"type\":\"item.completed\",\"item\":{\"type\":\"agent_message\",\"text\":\"{\\\"answer\\\":\\\"API 通过接口访问存储\\\"}\"}}\n"
	got := extractAssistantText("codex", raw)
	if got != `{"answer":"API 通过接口访问存储"}` {
		t.Fatalf("unexpected answer: %q", got)
	}
}

func TestInvalidArchitectureCannotReplaceCurrentDiagram(t *testing.T) {
	for _, input := range []string{`{"answer":"说明"}`, `{"diagram_type":"architecture","components":[]}`, `not json`} {
		if _, err := extractSpec(input); err == nil {
			t.Errorf("accepted invalid replacement: %s", input)
		}
	}
}

func TestAiHttpErrorMessageExtractsProviderDetail(t *testing.T) {
	cases := []struct {
		name string
		raw  string
		want string
	}{
		{name: "error object", raw: `{"error":{"message":"API key 已过期","type":"auth_error"}}`, want: "API key 已过期"},
		{name: "error string", raw: `{"error":"模型不存在"}`, want: "模型不存在"},
		{name: "top-level message", raw: `{"message":"请求频率过高"}`, want: "请求频率过高"},
		{name: "plain response", raw: `<html>Bad Gateway</html>`, want: `<html>Bad Gateway</html>`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := aiHttpErrorMessage([]byte(tc.raw)); got != tc.want {
				t.Fatalf("unexpected message: got %q, want %q", got, tc.want)
			}
		})
	}
}

func TestRunAiHttpReportsStatusAndRedactsKey(t *testing.T) {
	const secret = "test-secret-key"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":{"message":"密钥 ` + secret + ` 已失效"}}`))
	}))
	defer server.Close()
	_, err := runAiHttp(context.Background(), aiConfig{BaseURL: server.URL, APIKey: secret, Model: "test-model"}, "test")
	if err == nil {
		t.Fatal("expected HTTP error")
	}
	message := err.Error()
	if !strings.Contains(message, "HTTP 401") || !strings.Contains(message, "密钥 [已隐藏] 已失效") {
		t.Fatalf("missing actionable detail: %q", message)
	}
	if strings.Contains(message, secret) {
		t.Fatalf("API key leaked in error: %q", message)
	}
}

func TestDetectAiCliFindsUserLevelInstallations(t *testing.T) {
	cases := []struct {
		name     string
		cliName  string
		relative []string
	}{
		{name: "Kimi official directory", cliName: "kimi", relative: []string{".kimi-code", "bin", "kimi"}},
		{name: "Codex user bin", cliName: "codex", relative: []string{".local", "bin", "codex"}},
		{name: "Codex under nvm", cliName: "codex", relative: []string{".nvm", "versions", "node", "v24.18.1", "bin", "codex"}},
		{name: "Kimi under mise", cliName: "kimi", relative: []string{".local", "share", "mise", "shims", "kimi"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			home := t.TempDir()
			path := filepath.Join(append([]string{home}, tc.relative...)...)
			if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, []byte("#!/bin/sh\nexit 0\n"), 0755); err != nil {
				t.Fatal(err)
			}
			notInPath := func(string) (string, error) { return "", os.ErrNotExist }
			cli := detectAiCliAt(home, notInPath)
			if cli == nil || cli.name != tc.cliName || cli.path != path {
				t.Fatalf("detection failed: got %#v, want %s at %s", cli, tc.cliName, path)
			}
		})
	}
}

func TestWithAiCliPathPrependsRuntimeDirectory(t *testing.T) {
	dir := filepath.Join("home", "user", ".local", "bin")
	env := withAiCliPath([]string{"HOME=/home/user", "Path=/usr/bin"}, dir)
	wantPath := "Path=" + dir + string(os.PathListSeparator) + "/usr/bin"
	if env[1] != wantPath || env[0] != "HOME=/home/user" {
		t.Fatalf("unexpected environment: %#v", env)
	}
	env = withAiCliPath([]string{"HOME=/home/user"}, dir)
	if len(env) != 2 || env[1] != "PATH="+dir {
		t.Fatalf("missing PATH fallback: %#v", env)
	}
}

func TestArchitectureOptimizeRequiresSourceFacts(t *testing.T) {
	context := json.RawMessage(`{"mode":"current","spec":{"components":[{"id":"old_ai_layout"}]}}`)
	req := aiArchRequest{Action: "optimize", Prompt: "完全基于源码重新生成", Context: context}
	evidence := "\n\n项目结构上下文：源码静态分析"
	cli := buildAiArchRequestPrompt(req, evidence)
	if !strings.Contains(cli, "最多精读 6 个") || strings.Contains(cli, aiArchCliPrelude) {
		t.Fatal("CLI optimization still starts with unrestricted file exploration")
	}
	for _, prompt := range []string{cli, buildAiArchApiPrompt(req, evidence)} {
		for _, text := range []string{"全量再生成", "源码、配置、Git 事实", "不要参考或沿用现有 AI 画布", "没有源码或配置证据", "跨边界依赖", "不要画成简化流程图", "按用户指定的范围", "不要求逐项入图"} {
			if !strings.Contains(prompt, text) {
				t.Errorf("optimize prompt missing %q", text)
			}
		}
		if !strings.Contains(prompt, evidence) || strings.Contains(prompt, "old_ai_layout") {
			t.Errorf("optimization must use fresh evidence without the previous diagram")
		}
	}
}

func TestValidateAiCliOptions(t *testing.T) {
	cases := []struct {
		name    string
		cli     string
		options aiCliOptions
		valid   bool
	}{
		{name: "kimi defaults", cli: "kimi", options: aiCliOptions{}, valid: true},
		{name: "kimi effort", cli: "kimi", options: aiCliOptions{Effort: "max"}, valid: true},
		{name: "kimi noninteractive permission", cli: "kimi", options: aiCliOptions{Permission: "auto"}, valid: true},
		{name: "kimi workspace permission unsupported", cli: "kimi", options: aiCliOptions{Permission: "workspace-write"}, valid: false},
		{name: "kimi service tier unsupported", cli: "kimi", options: aiCliOptions{Speed: "priority"}, valid: false},
		{name: "codex effort", cli: "codex", options: aiCliOptions{Effort: "minimal"}, valid: true},
		{name: "codex effort invalid", cli: "codex", options: aiCliOptions{Effort: "max"}, valid: false},
		{name: "codex workspace and priority", cli: "codex", options: aiCliOptions{Permission: "workspace-write", Speed: "priority"}, valid: true},
		{name: "codex permission invalid", cli: "codex", options: aiCliOptions{Permission: "auto"}, valid: false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if err := validateAiCliOptions(tc.cli, tc.options); (err == nil) != tc.valid {
				t.Fatalf("unexpected validation result: %v", err)
			}
		})
	}
}

func TestDetectNamedAiCliAtSelectsRequestedAgent(t *testing.T) {
	cli := detectNamedAiCliAt(t.TempDir(), "codex", func(name string) (string, error) {
		if name == "codex" {
			return "/usr/local/bin/codex", nil
		}
		return "", os.ErrNotExist
	})
	if cli == nil || cli.name != "codex" || cli.path != "/usr/local/bin/codex" {
		t.Fatalf("unexpected CLI: %#v", cli)
	}
}

func TestDetectNamedAiCliAtPrefersNativeKimiOnWindows(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows command shim regression")
	}
	home := t.TempDir()
	native := filepath.Join(home, ".kimi-code", "bin", "kimi.exe")
	if err := os.MkdirAll(filepath.Dir(native), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(native, []byte("native"), 0755); err != nil {
		t.Fatal(err)
	}
	cli := detectNamedAiCliAt(home, "kimi", func(string) (string, error) {
		return `C:\tools\kimi.cmd`, nil
	})
	if cli == nil || cli.path != native {
		t.Fatalf("command shim selected instead of native Kimi: %#v", cli)
	}
}

func TestSingleLineAiCliPromptPreservesLaterContract(t *testing.T) {
	prompt := "第一段\r\n\r\n第二段\n{\"diagram_type\":\"architecture\"}"
	got := singleLineAiCliPrompt(prompt)
	if strings.ContainsAny(got, "\r\n") || !strings.Contains(got, "第二段") || !strings.Contains(got, `"diagram_type":"architecture"`) {
		t.Fatalf("prompt contract was not preserved: %q", got)
	}
}

func TestAiCliAuthenticatedAtChecksCredentialsWithoutReturningSecrets(t *testing.T) {
	for _, name := range []string{"kimi", "codex"} {
		t.Run(name, func(t *testing.T) {
			home := t.TempDir()
			t.Setenv(map[string]string{"kimi": "KIMI_CODE_HOME", "codex": "CODEX_HOME"}[name], "")
			if aiCliAuthenticatedAt(name, home) {
				t.Fatal("missing credentials reported as authenticated")
			}
			root := map[string]string{"kimi": ".kimi-code", "codex": ".codex"}[name]
			relative := map[string]string{"kimi": filepath.Join("credentials", "kimi-code.json"), "codex": "auth.json"}[name]
			credentialPath := filepath.Join(home, root, relative)
			if err := os.MkdirAll(filepath.Dir(credentialPath), 0755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(credentialPath, []byte(`{"tokens":{"access_token":"test-token"}}`), 0600); err != nil {
				t.Fatal(err)
			}
			if !aiCliAuthenticatedAt(name, home) {
				t.Fatal("nested access token was not detected")
			}
			if err := os.WriteFile(credentialPath, []byte(`{"tokens":{}}`), 0600); err != nil {
				t.Fatal(err)
			}
			if aiCliAuthenticatedAt(name, home) {
				t.Fatal("empty credentials reported as authenticated")
			}
		})
	}
}

func TestStartAiCliLoginUsesOfficialLoginCommand(t *testing.T) {
	for _, name := range []string{"kimi", "codex"} {
		var args []string
		err := startAiCliLogin(context.Background(), &aiCli{name: name, path: "/usr/bin/" + name}, func(cmd *exec.Cmd) error {
			args = append([]string(nil), cmd.Args...)
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(strings.Join(args, " "), "login") {
			t.Fatalf("unexpected login arguments for %s: %#v", name, args)
		}
	}
}

func TestShouldRetryKimiWithoutEffort(t *testing.T) {
	cases := []struct {
		name    string
		cli     string
		raw     string
		options aiCliOptions
		want    bool
	}{
		{name: "kimi rejected medium", cli: "kimi", raw: "Prompt turn ended with reason: failed", options: aiCliOptions{Effort: "medium"}, want: true},
		{name: "kimi rejected xhigh", cli: "kimi", raw: "provider.api_error: Invalid request Error", options: aiCliOptions{Effort: "xhigh"}, want: true},
		{name: "kimi default needs no retry", cli: "kimi", raw: "Prompt turn ended with reason: failed", want: false},
		{name: "codex does not share retry", cli: "codex", raw: "Prompt turn ended with reason: failed", options: aiCliOptions{Effort: "medium"}, want: false},
		{name: "other errors stay failed", cli: "kimi", raw: "network unavailable", options: aiCliOptions{Effort: "medium"}, want: false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := shouldRetryKimiWithoutEffort(tc.cli, tc.raw, tc.options); got != tc.want {
				t.Fatalf("unexpected retry decision: got %v, want %v", got, tc.want)
			}
		})
	}
}

func TestNormalizeSpecDropsUnsupportedConnectionVariants(t *testing.T) {
	spec := map[string]any{
		"components": []any{map[string]any{"id": "api", "type": "backend"}},
		"connections": []any{
			map[string]any{"from": "api", "to": "api", "variant": "default"},
			map[string]any{"from": "api", "to": "api", "variant": "return"},
			map[string]any{"from": "api", "to": "api", "variant": "invalid"},
		},
	}
	normalizeSpec(spec)
	connections := spec["connections"].([]any)
	if got := connections[0].(map[string]any)["variant"]; got != "default" {
		t.Fatalf("valid variant changed: %v", got)
	}
	for _, connection := range connections[1:] {
		if _, exists := connection.(map[string]any)["variant"]; exists {
			t.Fatalf("unsupported variant was preserved: %+v", connection)
		}
	}
	if strings.Contains(aiArchSpecRules, "dashed|return") {
		t.Fatal("prompt advertises a variant rejected by the architecture schema")
	}
}
