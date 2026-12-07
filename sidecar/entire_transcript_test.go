package main

import (
	"strings"
	"testing"
)

func TestLatestEntirePromptUsesLatestRealUserInput(t *testing.T) {
	raw := strings.Join([]string{
		`{"type":"user","content":[{"text":"Context handoff (full_thread_summary):\ninternal thread data"}]}`,
		`{"type":"user","content":[{"text":"[Historical user; user_message]\nold imported prompt"}]}`,
		`{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"早期提问"}]}}`,
		`{"type":"assistant","content":[{"text":"中间回答"}]}`,
		`{"type":"user","content":[{"type":"text","text":"后续提问\n第二行"}]}`,
	}, "\n")
	if got := latestEntirePrompt(raw); got != "后续提问\n第二行" {
		t.Fatalf("unexpected latest prompt: %q", got)
	}
}

func TestLatestEntirePromptSupportsKimiAndFallsBackWhenEmpty(t *testing.T) {
	raw := `{"type":"user","message":{"role":"user","content":[{"type":"text","text":"Kimi 后续输入"}]}}`
	if got := latestEntirePrompt(raw); got != "Kimi 后续输入" {
		t.Fatalf("unexpected Kimi prompt: %q", got)
	}
	for _, raw := range []string{"", `{"type":"assistant","content":[{"text":"answer"}]}`, `{"type":"user","content":[{"text":"<environment_context>private</environment_context>"}]}`} {
		if got := latestEntirePrompt(raw); got != "" {
			t.Fatalf("internal content should not replace prompt.txt fallback: %q", got)
		}
	}
}

func TestSummarizeEntirePrompt(t *testing.T) {
	if got := summarizeEntirePrompt("第一行\n第二行"); got != "第一行" {
		t.Fatalf("unexpected summary: %q", got)
	}
	if got := summarizeEntirePrompt(strings.Repeat("界", 200)); len([]rune(got)) != 181 || !strings.HasSuffix(got, "…") {
		t.Fatalf("long prompt was not bounded: %d runes", len([]rune(got)))
	}
}
