package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os/exec"
	"strings"
	"time"
)

const entirePromptTailCap = 256 << 10

type entireTailWriter struct {
	data      []byte
	limit     int
	truncated bool
}

func (w *entireTailWriter) Write(p []byte) (int, error) {
	w.data = append(w.data, p...)
	if len(w.data) > w.limit {
		excess := len(w.data) - w.limit
		copy(w.data, w.data[excess:])
		w.data = w.data[:w.limit]
		w.truncated = true
	}
	return len(p), nil
}

func readEntireObjectTail(ctx context.Context, dir, object string, limit int) (string, bool, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "git", "show", object)
	cmd.Dir = dir
	hideWindow(cmd)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return "", false, err
	}
	var stderr strings.Builder
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		return "", false, err
	}
	tail := entireTailWriter{limit: limit}
	_, copyErr := io.Copy(&tail, stdout)
	waitErr := cmd.Wait()
	if copyErr != nil {
		return "", false, copyErr
	}
	if waitErr != nil {
		return "", false, fmt.Errorf("读取 Entire 会话失败：%w %s", waitErr, strings.TrimSpace(stderr.String()))
	}
	text := string(tail.data)
	if tail.truncated {
		if newline := strings.IndexByte(text, '\n'); newline >= 0 {
			text = text[newline+1:]
		}
	}
	return text, tail.truncated, nil
}

func entireMessageText(record map[string]any) string {
	content, ok := record["content"]
	if !ok {
		return ""
	}
	if text, ok := content.(string); ok {
		return text
	}
	blocks, ok := content.([]any)
	if !ok {
		return ""
	}
	var text strings.Builder
	for _, item := range blocks {
		block, ok := item.(map[string]any)
		if !ok {
			continue
		}
		kind, _ := block["type"].(string)
		if kind == "" {
			kind = "text"
		}
		value, _ := block["text"].(string)
		if value != "" && (kind == "text" || kind == "input_text" || kind == "output_text") {
			if text.Len() > 0 {
				text.WriteByte('\n')
			}
			text.WriteString(value)
		}
	}
	return text.String()
}

func visibleEntirePrompt(text string) bool {
	text = strings.TrimSpace(text)
	if text == "" {
		return false
	}
	for _, prefix := range []string{
		"<environment_context>", "<user_instructions>", "<system-reminder>", "<permissions instructions>", "<turn_context>",
		"Context handoff", "Provider context handoff", "[Historical",
	} {
		if strings.HasPrefix(text, prefix) {
			return false
		}
	}
	return true
}

func latestEntirePrompt(raw string) string {
	latest := ""
	for _, line := range strings.Split(raw, "\n") {
		var root map[string]any
		if json.Unmarshal([]byte(line), &root) != nil {
			continue
		}
		record := root
		if root["type"] == "response_item" {
			if payload, ok := root["payload"].(map[string]any); ok {
				record = payload
			}
		} else if message, ok := root["message"].(map[string]any); ok {
			record = message
		}
		role, _ := record["role"].(string)
		if role == "" {
			role, _ = root["role"].(string)
		}
		if role == "" {
			role, _ = root["type"].(string)
		}
		if role != "user" {
			continue
		}
		if text := strings.TrimSpace(entireMessageText(record)); visibleEntirePrompt(text) {
			latest = text
		}
	}
	return latest
}

func summarizeEntirePrompt(prompt string) string {
	prompt = strings.TrimSpace(prompt)
	prompt, _, _ = strings.Cut(prompt, "\n")
	if runes := []rune(prompt); len(runes) > 180 {
		return string(runes[:180]) + "…"
	}
	return prompt
}
