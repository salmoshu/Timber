package main

import (
	"encoding/json"
	"strings"
	"testing"
	"unicode/utf8"
)

func onlyAiToolActivity(t *testing.T, provider, line string) aiArchProgress {
	t.Helper()
	progress := parseAiCliProgress(provider, line)
	if len(progress) != 1 || progress[0].Stage != "tool" {
		t.Fatalf("expected one %s tool event, got %#v", provider, progress)
	}
	return progress[0]
}

func TestAiToolActivityCodexOutputAndExit(t *testing.T) {
	started := onlyAiToolActivity(t, "codex", `{"type":"item.started","item":{"id":"cmd_1","type":"command_execution","command":"git status","status":"in_progress","exit_code":null}}`)
	if started.ToolKind != "command" || started.ToolName != "command_execution" || started.Detail != "git status" || started.Status != "running" || started.ExitCode != nil {
		t.Fatalf("unexpected command start: %#v", started)
	}
	if bare := parseAiCliProgress("codex", `{"type":"item.updated","item":{"id":"cmd_1","type":"command_execution","command":"git status","status":"in_progress"}}`); len(bare) != 0 {
		t.Fatalf("unexpected duplicate command update: %#v", bare)
	}
	updated := onlyAiToolActivity(t, "codex", `{"type":"item.updated","item":{"id":"cmd_1","type":"command_execution","command":"git status","status":"in_progress","aggregated_output":"  first line\n"}}`)
	if updated.ToolID != started.ToolID || updated.Status != "running" || updated.Detail != started.Detail || updated.Output != "  first line" {
		t.Fatalf("unexpected command update: %#v", updated)
	}
	completed := onlyAiToolActivity(t, "codex", `{"type":"item.completed","item":{"id":"cmd_1","type":"command_execution","command":"git status","status":"completed","exit_code":1,"aggregated_output":"missing repository\n"}}`)
	if completed.ToolID != started.ToolID || completed.Status != "error" || completed.Detail != started.Detail || completed.Output != "missing repository" || completed.ExitCode == nil || *completed.ExitCode != 1 {
		t.Fatalf("unexpected command result: %#v", completed)
	}
	zero := onlyAiToolActivity(t, "codex", `{"type":"item.completed","item":{"id":"cmd_2","type":"command_execution","command":"pwd","status":"completed","exit_code":0}}`)
	startWire, _ := json.Marshal(started)
	zeroWire, _ := json.Marshal(zero)
	if strings.Contains(string(startWire), `"exitCode"`) || !strings.Contains(string(zeroWire), `"exitCode":0`) {
		t.Fatalf("exit code optionality is lost: %s, %s", startWire, zeroWire)
	}
}

func TestAiToolActivityShellKind(t *testing.T) {
	for _, test := range []struct{ command, kind string }{
		{"cat README.md", "read"},
		{`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -Command "Get-Content -LiteralPath README.md"`, "read"},
		{`'C:\Program Files\PowerShell\7\pwsh.exe' -NoProfile -Command 'Get-Content README.md'`, "read"},
		{`/bin/bash -lc 'rg token README.md'`, "search"},
		{"git status", "command"},
		{"cat README.md > copy.md", "command"},
		{"cat README.md; touch another.md", "command"},
		{"cat $(echo src/main.go)", "command"},
		{"find . -name sample -delete", "command"},
	} {
		t.Run(test.command, func(t *testing.T) {
			if got := aiShellActivityKind(test.command); got != test.kind {
				t.Fatalf("want %s, got %s", test.kind, got)
			}
		})
	}
}

func TestAiToolActivityCodexFileChanges(t *testing.T) {
	file := onlyAiToolActivity(t, "codex", `{"type":"item.completed","item":{"id":"patch_1","type":"file_change","status":"failed","changes":[{"path":"main.go","kind":"update","diff":"private"},{"path":"实验.md","kind":"add"},{"path":"old.md","kind":"delete"},{"path":"unknown.md","kind":"unknown"},{"kind":"add"}]}}`)
	if file.ToolKind != "write" || file.Status != "error" || len(file.Files) != 3 || file.Output != "" || file.ExitCode != nil {
		t.Fatalf("unexpected file events: %#v", file)
	}
	for i, expected := range []aiArchToolFile{{Path: "main.go", Kind: "modified"}, {Path: "实验.md", Kind: "added"}, {Path: "old.md", Kind: "deleted"}} {
		if file.Files[i] != expected {
			t.Fatalf("change %d: want %#v, got %#v", i, expected, file.Files[i])
		}
	}
}

func TestAiToolActivityCodexMcpTool(t *testing.T) {
	tool := onlyAiToolActivity(t, "codex", `{"type":"item.completed","item":{"id":"r_1","type":"mcp_tool_call","tool":"read_text_file","status":"completed","arguments":{"path":"notes.md","token":"private-token"},"result":{"content":[{"type":"text","text":"hello"},{"type":"image","data":"binary"}],"structured_content":{"secret":"hidden"}}}}`)
	if tool.ToolKind != "read" || tool.ToolName != "read_text_file" || tool.Detail != "notes.md" || tool.Output != "hello" || len(tool.Files) != 0 {
		t.Fatalf("unexpected MCP activity: %#v", tool)
	}
}

func TestAiToolActivityKeepsUnicodeOutputTail(t *testing.T) {
	line := `{"type":"item.updated","item":{"id":"tool_1","type":"command_execution","aggregated_output":"before` + strings.Repeat("测", aiToolOutputLimit) + `末"}}`
	tool := onlyAiToolActivity(t, "codex", line)
	if tool.ToolKind != "" || !tool.OutputTruncated || !utf8.ValidString(tool.Output) || utf8.RuneCountInString(tool.Output) != aiToolOutputLimit || !strings.HasSuffix(tool.Output, "末") || strings.Contains(tool.Output, "before") {
		t.Fatalf("unexpected bounded output of %d runes", utf8.RuneCountInString(tool.Output))
	}
}

func TestAiToolActivityKimiTypedBlocksAndErrors(t *testing.T) {
	tool := onlyAiToolActivity(t, "kimi", `{"role":"assistant","content":[{"type":"think","think":"hidden"}],"tool_calls":[{"id":"read_1","function":{"name":"ReadFile","arguments":{"path":"README.md","line_offset":2}}}]}`)
	if tool.ToolID != "read_1" || tool.ToolKind != "read" || tool.ToolName != "ReadFile" || tool.Detail != "README.md" || tool.Output != "" {
		t.Fatalf("unexpected typed Kimi invocation: %#v", tool)
	}
	done := onlyAiToolActivity(t, "kimi", `{"role":"tool","tool_call_id":"read_1","content":[{"type":"text","text":"<system>ERROR: File not found</system>"},{"type":"text","text":"README.md"},{"type":"think","think":"hidden"},{"type":"image","data":"binary"}],"display":[{"type":"diff","path":"README.md"}]}`)
	if done.ToolID != tool.ToolID || done.Status != "error" || done.Output != "ERROR: File not found\nREADME.md" || done.Detail != "" || done.ExitCode != nil || len(done.Files) != 0 {
		t.Fatalf("unexpected typed Kimi result: %#v", done)
	}
	ordinary := onlyAiToolActivity(t, "kimi", `{"role":"tool","tool_call_id":"read_1","content":"ERROR: appears in file text"}`)
	if ordinary.Status != "done" {
		t.Fatalf("tool content should not set failure status: %#v", ordinary)
	}
}

func TestExtractKimiAssistantTextFromTypedBlocks(t *testing.T) {
	const raw = `{"role":"assistant","content":[{"type":"text","text":"Hello "},{"type":"think","think":"hidden"},{"type":"text","text":"world"}]}
{"role":"tool","content":[{"type":"text","text":"tool response"}]}`
	if got := extractAssistantText("kimi", raw); got != "Hello world" {
		t.Fatalf("unexpected final answer: %q", got)
	}
}
