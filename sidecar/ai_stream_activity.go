package main

import (
	"encoding/json"
	"strings"
	"unicode/utf8"
)

type aiArchToolFile struct {
	Path string `json:"path"`
	Kind string `json:"kind"`
}

const aiToolOutputLimit = 4000

func (p *aiArchProgress) setToolOutput(output string, truncated bool) {
	output = strings.Trim(output, "\r\n")
	start := len(output)
	for count := 0; start > 0 && count < aiToolOutputLimit; count++ {
		_, size := utf8.DecodeLastRuneInString(output[:start])
		start -= size
	}
	p.Output = output[start:]
	p.OutputTruncated = truncated || start > 0
}

// Only display documented text blocks. Thinking, tool display metadata and binary
// content have no place in the activity panel.
func aiEventText(content any, separator string) string {
	if plain, ok := content.(string); ok {
		return plain
	}
	blocks, _ := content.([]any)
	var visible []string
	for _, raw := range blocks {
		block, _ := raw.(map[string]any)
		if block["type"] == "text" {
			if value, ok := block["text"].(string); ok {
				visible = append(visible, value)
			}
		}
	}
	return strings.Join(visible, separator)
}

func aiToolKind(name string) string {
	// MCP-style names, such as mcp__filesystem__read_file, retain the provider
	// prefix for display but can be classified by their final component.
	if last := strings.LastIndex(name, "__"); last >= 0 {
		name = name[last+2:]
	}
	name = strings.NewReplacer("_", "", "-", "").Replace(strings.ToLower(name))
	switch name {
	case "bash", "shell", "commandexecution", "exec", "execcommand", "runcommand":
		return "command"
	case "read", "readfile", "readtextfile", "readmediafile", "readmultiplefiles", "getcontent":
		return "read"
	case "write", "writefile", "edit", "editfile", "strreplacefile", "applypatch", "filechange", "replaceinfile":
		return "write"
	case "glob", "list", "ls", "grep", "ripgrep", "search", "websearch", "searchfiles", "findfiles", "listdirectory":
		return "search"
	default:
		return "tool"
	}
}

func aiToolArguments(raw any, kind string) string {
	args, ok := raw.(map[string]any)
	if !ok {
		if encoded, ok := raw.(string); ok {
			_ = json.Unmarshal([]byte(encoded), &args)
		}
	}
	var keys []string
	switch kind {
	case "command":
		keys = []string{"command", "cmd"}
	case "read", "write":
		keys = []string{"path", "file_path", "filePath", "filename"}
	case "search":
		keys = []string{"pattern", "query", "path", "url"}
	default:
		keys = []string{"path", "file_path", "url"}
	}
	return codexItemText(args, keys...)
}

// Classify only unambiguous direct reads and searches. Compound shell programs
// (which can perform many unrelated operations) remain command executions.
func aiShellActivityKind(command string) string {
	command = strings.TrimSpace(command)
	if command != "" {
		var program, arguments string
		if command[0] == '"' || command[0] == '\'' {
			if end := strings.IndexByte(command[1:], command[0]); end >= 0 {
				program, arguments = command[1:end+1], command[end+2:]
			}
		} else if end := strings.IndexAny(command, " \t"); end >= 0 {
			program, arguments = command[:end], command[end+1:]
		}
		shell := strings.ToLower(program)
		if last := strings.LastIndexAny(shell, `/\`); last >= 0 {
			shell = shell[last+1:]
		}
		shell = strings.TrimSuffix(shell, ".exe")
		if shell == "powershell" || shell == "pwsh" || shell == "bash" || shell == "sh" || shell == "zsh" {
			args := strings.TrimSpace(arguments)
			for end := strings.IndexAny(args, " \t"); end >= 0; end = strings.IndexAny(args, " \t") {
				flag, rest := strings.ToLower(args[:end]), args[end+1:]
				if flag == "-command" || flag == "-c" || flag == "-lc" {
					command = strings.TrimSpace(rest)
					if len(command) >= 2 && (command[0] == '"' || command[0] == '\'') && command[0] == command[len(command)-1] {
						command = command[1 : len(command)-1]
					}
					break
				}
				if !strings.HasPrefix(flag, "-") {
					break
				}
				args = strings.TrimSpace(rest)
			}
		}
	}
	if strings.ContainsAny(command, ";|&><`\r\n") || strings.Contains(command, "$(") {
		return "command"
	}
	fields := strings.Fields(command)
	if len(fields) == 0 {
		return "command"
	}
	switch strings.ToLower(fields[0]) {
	case "cat", "head", "tail", "get-content", "gc", "bat", "nl":
		return "read"
	case "rg", "grep", "findstr", "select-string", "ls", "dir", "get-childitem", "gci":
		return "search"
	default:
		return "command"
	}
}

func aiActivityLabel(kind, name string) string {
	switch kind {
	case "command":
		return "执行命令"
	case "read":
		return "读取项目文件"
	case "write":
		return "修改项目文件"
	case "search":
		switch strings.ToLower(name) {
		case "glob", "list", "ls":
			return "查找项目文件"
		case "web_search":
			return "搜索网页"
		default:
			return "搜索项目代码"
		}
	default:
		if name == "" {
			return "调用工具"
		}
		return "调用工具 " + name
	}
}

func aiToolExitCode(data map[string]any) *int {
	value, ok := data["exit_code"].(float64)
	if !ok || value < -2147483648 || value > 2147483647 || value != float64(int(value)) {
		return nil
	}
	code := int(value)
	return &code
}

func aiToolStatus(data map[string]any, defaultStatus string) string {
	switch data["status"] {
	case "failed", "declined", "error":
		return "error"
	case "completed", "success":
		return "done"
	default:
		return defaultStatus
	}
}

func aiCodexFileChanges(raw any) []aiArchToolFile {
	changes, _ := raw.([]any)
	var files []aiArchToolFile
	for _, rawChange := range changes {
		change, _ := rawChange.(map[string]any)
		path := codexItemText(change, "path")
		if path == "" {
			continue
		}
		var kind string
		switch change["kind"] {
		case "add":
			kind = "added"
		case "update":
			kind = "modified"
		case "delete":
			kind = "deleted"
		default:
			continue
		}
		files = append(files, aiArchToolFile{Path: path, Kind: kind})
	}
	return files
}

func aiCodexToolProgress(eventType, itemType, id, status string, item map[string]any) []aiArchProgress {
	p := aiArchProgress{Stage: "tool", Status: aiToolStatus(item, status), ToolID: id, ToolName: itemType, ToolKind: aiToolKind(itemType)}
	truncated, _ := item["output_truncated"].(bool)
	switch itemType {
	case "command_execution":
		command := codexItemText(item, "command")
		p.Detail = processDetail(command)
		if command != "" {
			p.ToolKind = aiShellActivityKind(command)
		} else if eventType != "item.started" {
			p.ToolKind = "" // A partial update must not overwrite the invocation's subtype.
		}
		p.setToolOutput(codexItemText(item, "aggregated_output", "output"), truncated)
		if p.ExitCode = aiToolExitCode(item); p.ExitCode != nil && *p.ExitCode != 0 {
			p.Status = "error"
		}
	case "file_change":
		p.Files = aiCodexFileChanges(item["changes"])
	case "mcp_tool_call":
		if name := codexItemText(item, "tool"); name != "" {
			p.ToolName = name
			p.ToolKind = aiToolKind(name)
		}
		p.Detail = processDetail(aiToolArguments(item["arguments"], p.ToolKind))
		result, _ := item["result"].(map[string]any)
		toolError, _ := item["error"].(map[string]any)
		if message := codexItemText(toolError, "message"); message != "" {
			p.Status = "error"
			p.setToolOutput(message, truncated)
		} else {
			p.setToolOutput(aiEventText(result["content"], "\n"), truncated)
		}
	case "web_search":
		p.Detail = processDetail(codexItemText(item, "query"))
	}
	if eventType == "item.updated" && p.Status == "running" && p.Output == "" && !p.OutputTruncated && p.ExitCode == nil && len(p.Files) == 0 && (itemType != "web_search" || p.Detail == "") {
		return nil
	}
	p.Label = aiActivityLabel(p.ToolKind, p.ToolName)
	if itemType == "command_execution" && p.ToolKind == "" {
		p.Label = "执行命令"
	}
	return []aiArchProgress{p}
}

func aiKimiToolProgress(event map[string]any) aiArchProgress {
	p := aiArchProgress{Stage: "tool", Status: aiToolStatus(event, "done"), ToolID: codexItemText(event, "tool_call_id")}
	content := aiEventText(event["content"], "\n")
	isError, _ := event["is_error"].(bool)
	// Kimi print mode serializes errors in a leading <system>ERROR: …
	// </system> block. Only the provider's outer marker, not tool stdout
	// containing the word ERROR, affects the completion state.
	if strings.HasPrefix(content, "<system>") {
		if marker, rest, ok := strings.Cut(strings.TrimPrefix(content, "<system>"), "</system>"); ok {
			isError = isError || strings.HasPrefix(strings.TrimSpace(marker), "ERROR:")
			content = strings.TrimSpace(marker) + rest
		}
	}
	p.ExitCode = aiToolExitCode(event)
	if isError || (p.ExitCode != nil && *p.ExitCode != 0) {
		p.Status = "error"
	}
	p.Label = "工具执行完成"
	if p.Status == "error" {
		p.Label = "工具执行失败"
	}
	truncated, _ := event["output_truncated"].(bool)
	p.setToolOutput(content, truncated)
	return p
}
