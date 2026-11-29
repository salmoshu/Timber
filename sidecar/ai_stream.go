package main

// AI 过程事件：NDJSON 传输与 Kimi/Codex 流式输出解析。
// 只暴露可操作的阶段和工具摘要，不转发隐藏推理或完整会话记录。

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"
)

type aiArchProgress struct {
	Event           string           `json:"event"`
	Stage           string           `json:"stage"`
	Status          string           `json:"status,omitempty"`
	Label           string           `json:"label"`
	Detail          string           `json:"detail,omitempty"`
	ToolID          string           `json:"toolId,omitempty"`
	Text            string           `json:"text,omitempty"`
	Usage           *aiArchUsage     `json:"usage,omitempty"`
	ToolKind        string           `json:"toolKind,omitempty"`
	ToolName        string           `json:"toolName,omitempty"`
	Output          string           `json:"output,omitempty"`
	OutputTruncated bool             `json:"outputTruncated,omitempty"`
	ExitCode        *int             `json:"exitCode,omitempty"`
	Files           []aiArchToolFile `json:"files,omitempty"`
}

type aiArchUsage struct {
	InputTokens  int64 `json:"inputTokens"`
	OutputTokens int64 `json:"outputTokens"`
}

type aiArchEmitter struct {
	w      http.ResponseWriter
	enc    *json.Encoder
	stream bool
	mu     sync.Mutex
}

func newAiArchEmitter(w http.ResponseWriter, stream bool) *aiArchEmitter {
	e := &aiArchEmitter{w: w, stream: stream}
	if stream {
		w.Header().Set("Content-Type", "application/x-ndjson; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		e.enc = json.NewEncoder(w)
	}
	return e
}

func (e *aiArchEmitter) flush() {
	if flusher, ok := e.w.(http.Flusher); ok {
		flusher.Flush()
	}
}

func (e *aiArchEmitter) progress(p aiArchProgress) {
	if !e.stream {
		return
	}
	p.Event = "progress"
	e.write(p)
}

func (e *aiArchEmitter) source(spec *archSpec) {
	if e.stream {
		e.write(map[string]any{"event": "source", "spec": spec})
	}
}

func (e *aiArchEmitter) write(value any) {
	e.mu.Lock()
	defer e.mu.Unlock()
	_ = e.enc.Encode(value)
	e.flush()
}

func (e *aiArchEmitter) result(v aiArchResponse) {
	if !e.stream {
		writeJSON(e.w, 200, v)
		return
	}
	e.write(map[string]any{"event": "result", "result": v})
}

func processDetail(text string) string {
	return limitRunes(strings.TrimSpace(text), 500)
}

func limitRunes(text string, limit int) string {
	count := 0
	for offset := range text {
		if count == limit {
			return text[:offset] + "…"
		}
		count++
	}
	return text
}

func codexItemText(item map[string]any, keys ...string) string {
	for _, key := range keys {
		if value, ok := item[key].(string); ok && strings.TrimSpace(value) != "" {
			return value
		}
	}
	return ""
}

func parseAiCliProgress(cliName, line string) []aiArchProgress {
	line = strings.TrimSpace(line)
	if !strings.HasPrefix(line, "{") {
		return nil
	}
	var event map[string]any
	if json.Unmarshal([]byte(line), &event) != nil {
		return nil
	}
	if cliName == "kimi" {
		switch event["role"] {
		case "assistant":
			progress := make([]aiArchProgress, 0, 2)
			if content := aiEventText(event["content"], ""); strings.TrimSpace(content) != "" {
				progress = append(progress, aiArchProgress{Stage: "answer", Status: "running", Label: "正在整理回答", Detail: processDetail(content), Text: content})
			}
			if calls, ok := event["tool_calls"].([]any); ok {
				for _, rawCall := range calls {
					call, ok := rawCall.(map[string]any)
					if !ok {
						continue
					}
					function, _ := call["function"].(map[string]any)
					name, _ := function["name"].(string)
					if name == "" {
						continue
					}
					kind := aiToolKind(name)
					arguments := aiToolArguments(function["arguments"], kind)
					if kind == "command" {
						kind = aiShellActivityKind(arguments)
					}
					id, _ := call["id"].(string)
					progress = append(progress, aiArchProgress{Stage: "tool", Status: "running", Label: aiActivityLabel(kind, name), Detail: processDetail(arguments), ToolID: id, ToolKind: kind, ToolName: name})
				}
			}
			return progress
		case "tool":
			return []aiArchProgress{aiKimiToolProgress(event)}
		}
		return nil
	}

	eventType, _ := event["type"].(string)
	switch eventType {
	case "turn.started":
		return []aiArchProgress{{Stage: "agent", Status: "running", Label: "Codex 已开始执行"}}
	case "turn.completed":
		progress := aiArchProgress{Stage: "agent", Status: "done", Label: "Codex 执行完成"}
		if usage, ok := event["usage"].(map[string]any); ok {
			input, inputOK := usage["input_tokens"].(float64)
			output, outputOK := usage["output_tokens"].(float64)
			if inputOK && outputOK {
				progress.Usage = &aiArchUsage{InputTokens: int64(input), OutputTokens: int64(output)}
			}
		}
		return []aiArchProgress{progress}
	case "error":
		message, _ := event["message"].(string)
		return []aiArchProgress{{Stage: "agent", Status: "error", Label: "Codex 执行失败", Detail: processDetail(message)}}
	case "item.started", "item.updated", "item.completed":
		item, ok := event["item"].(map[string]any)
		if !ok {
			return nil
		}
		itemType, _ := item["type"].(string)
		id, _ := item["id"].(string)
		status := "running"
		if eventType == "item.completed" {
			status = "done"
		}
		switch itemType {
		case "agent_message":
			if status == "done" {
				text := codexItemText(item, "text")
				return []aiArchProgress{{Stage: "answer", Status: "running", Label: "正在整理回答", Detail: processDetail(text), Text: text}}
			}
		case "reasoning":
			if eventType == "item.updated" {
				return nil
			}
			label := "正在分析项目结构"
			if status == "done" {
				label = "项目结构分析完成"
			}
			return []aiArchProgress{{Stage: "analysis", Status: status, Label: label}}
		default:
			if itemType != "" {
				return aiCodexToolProgress(eventType, itemType, id, status, item)
			}
		}
	}
	return nil
}

type aiCliRawOutput struct {
	mu  sync.Mutex
	raw strings.Builder
}

func (o *aiCliRawOutput) append(p []byte) {
	o.mu.Lock()
	defer o.mu.Unlock()
	_, _ = o.raw.Write(p)
}

func (o *aiCliRawOutput) String() string {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.raw.String()
}

// aiCliPipeWriter 按行解析过程事件，同时完整保留原始输出供最终答案与错误诊断使用。
type aiCliPipeWriter struct {
	cliName    string
	raw        *aiCliRawOutput
	pending    strings.Builder
	onProgress func(aiArchProgress)
}

func (w *aiCliPipeWriter) emit(line string) {
	if w.onProgress == nil {
		return
	}
	for _, progress := range parseAiCliProgress(w.cliName, line) {
		w.onProgress(progress)
	}
}

func (w *aiCliPipeWriter) Write(p []byte) (int, error) {
	w.raw.append(p)
	_, _ = w.pending.Write(p)
	for {
		current := w.pending.String()
		index := strings.IndexByte(current, '\n')
		if index < 0 {
			break
		}
		line := current[:index]
		rest := current[index+1:]
		w.pending.Reset()
		_, _ = w.pending.WriteString(rest)
		w.emit(line)
	}
	return len(p), nil
}

func (w *aiCliPipeWriter) finish() {
	line := strings.TrimSpace(w.pending.String())
	w.pending.Reset()
	if line != "" {
		w.emit(line)
	}
}

func aiBackendLabel(backend, cli, model string) string {
	if backend == "api" {
		return fmt.Sprintf("使用 API 模型 %s", model)
	}
	if cli == "codex" {
		return "使用 Codex CLI"
	}
	return "使用 Kimi CLI"
}
