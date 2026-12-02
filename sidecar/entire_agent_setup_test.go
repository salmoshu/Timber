package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
)

func testCodexEntireHooks(source string) []codexListedHook {
	return []codexListedHook{
		{Event: "sessionStart", Command: "entire hooks codex session-start", HandlerType: "command", Source: "project", SourcePath: source, Enabled: true, Key: "start", Hash: "current-start", Trust: "untrusted"},
		{Event: "userPromptSubmit", Command: "entire hooks codex user-prompt-submit", HandlerType: "command", Source: "project", SourcePath: source, Enabled: true, Key: "prompt", Hash: "current-prompt", Trust: "trusted"},
		{Event: "stop", Command: "entire hooks codex stop", HandlerType: "command", Source: "project", SourcePath: source, Enabled: true, Key: "end", Hash: "current-stop", Trust: "modified"},
	}
}

func TestEntireCodexOnlyTrustsReviewedProjectHooks(t *testing.T) {
	root := t.TempDir()
	file := filepath.Join(root, ".codex", "hooks.json")
	hooks := testCodexEntireHooks(file)
	for i, changed := range []codexListedHook{
		{Source: "user", Command: "entire hooks codex stop", SourcePath: file},
		{Source: "project", Command: "entire hooks codex stop", SourcePath: filepath.Join(t.TempDir(), ".codex", "hooks.json")},
		{Source: "project", Command: "entire hooks codex stop && echo unrelated", SourcePath: file},
		{Source: "project", Command: `sh -c 'echo extra; exec entire hooks codex stop'`, SourcePath: file},
		{Source: "project", Command: "entire hooks codex stop", SourcePath: file, Managed: true},
	} {
		changed.Event, changed.HandlerType, changed.Key, changed.Hash, changed.Trust = "stop", "command", string(rune('a'+i)), "another", "untrusted"
		changed.Enabled = true
		hooks = append(hooks, changed)
	}
	inventory, err := selectEntireCodexHooks(hooks, []string{file})
	if err != nil {
		t.Fatal(err)
	}
	if len(inventory.pending) != 2 || inventory.pending[0].Key != "end" || inventory.pending[1].Key != "start" {
		t.Fatalf("Unexpected candidates: %+v", inventory.pending)
	}
	var request bytes.Buffer
	rpc := modelRPC{
		lines: bufio.NewScanner(strings.NewReader("{\"id\":1,\"result\":{}}\n")),
		write: json.NewEncoder(&request),
	}
	if err := writeEntireCodexTrust(&rpc, inventory); err != nil {
		t.Fatal(err)
	}
	var sent struct {
		Method string
		Params struct {
			ReloadUserConfig bool
			Edits            []struct {
				KeyPath, MergeStrategy string
				Value                  map[string]map[string]string
			}
		}
	}
	if err := json.Unmarshal(request.Bytes(), &sent); err != nil {
		t.Fatal(err)
	}
	if sent.Method != "config/batchWrite" || !sent.Params.ReloadUserConfig || len(sent.Params.Edits) != 1 {
		t.Fatalf("Unexpected config request: %s", request.Bytes())
	}
	edit := sent.Params.Edits[0]
	if edit.KeyPath != "hooks.state" || edit.MergeStrategy != "upsert" || len(edit.Value) != 2 ||
		edit.Value["end"]["trusted_hash"] != "current-stop" || edit.Value["start"]["trusted_hash"] != "current-start" {
		t.Fatalf("Unexpected config edit: %+v", edit)
	}
	s := server{token: "test"}
	receipt := s.codexEntireReview(root, "codex", "test-home", inventory).Receipt
	inventory.pending[0].Hash = "changed"
	if s.codexEntireReview(root, "codex", "test-home", inventory).Receipt == receipt {
		t.Fatal("A changed hook must be reviewed again")
	}
}

func TestEntireCodexCannotVerifyMissingOrDisabledHooks(t *testing.T) {
	file := filepath.Join(t.TempDir(), ".codex", "hooks.json")
	hooks := testCodexEntireHooks(file)
	if _, err := selectEntireCodexHooks(hooks[:2], []string{file}); err == nil {
		t.Fatal("missing a core event must not report readiness")
	}
	hooks[1].Enabled = false
	if _, err := selectEntireCodexHooks(hooks, []string{file}); err == nil {
		t.Fatal("disabled hooks must not report readiness")
	}
}

func TestEntireKimiTOMLPreservesOriginalRules(t *testing.T) {
	command := `"C:\Program Files\Timber & Co\entire-agent-timber-kimi.exe" capture`
	for name, input := range map[string]string{
		"empty":           "",
		"tables":          "# comments stay\r\n[[hooks]]\r\nevent = 'Stop'\r\ncommand = 'echo unchanged'\r\n[providers.my_backend]\r\napi_key_env = 'TEST_KEY'\r\n",
		"inline-empty":    "'hooks' = [ # keep\n]\n[other]\nvalue = true\n",
		"inline-existing": "hooks = [ { event = 'Stop', command = 'echo unchanged' }, # old rule\n]\n",
	} {
		t.Run(name, func(t *testing.T) {
			updated, err := planEntireKimiHooks([]byte(input), command)
			if err != nil || len(updated) == 0 {
				t.Fatalf("failed to build hooks: %v", err)
			}
			if name == "tables" && !bytes.HasPrefix(updated, []byte(input)) {
				t.Fatalf("existing text changed: %s", updated)
			}
			if strings.Contains(input, "echo unchanged") && !bytes.Contains(updated, []byte("command = 'echo unchanged'")) {
				t.Fatalf("existing rule lost: %s", updated)
			}
			if next, err := planEntireKimiHooks(updated, command); err != nil || next != nil {
				t.Fatalf("not idempotent: %v %s", err, next)
			}
		})
	}
	if _, err := planEntireKimiHooks([]byte("bad = ["), command); err == nil {
		t.Fatal("malformed user config should not be rewritten")
	}
}

func TestEntireKimiKeepsGitChainEnvironment(t *testing.T) {
	cli := filepath.Join(t.TempDir(), entireBinary())
	bin := filepath.Join(t.TempDir(), "plugin path")
	shBin, err := entireGitShellPath(bin)
	if err != nil {
		t.Fatal(err)
	}
	prefix := "PATH=" + entireGitShellQuote(shBin) + `:"$PATH" `
	withExisting := "#!/bin/sh\n# Entire CLI hooks\nif [ -x " + entireGitShellQuote(cli) + " ]; then " +
		entireGitShellQuote(cli) + " hooks git post-commit 2>/dev/null || true; else :; fi\n./post-commit.pre-entire\n"
	updated, ok := updateEntireGitHook(withExisting, "post-commit", cli, prefix)
	if !ok || !strings.Contains(updated, "then "+prefix+entireGitShellQuote(cli)+" hooks git post-commit ") ||
		!strings.HasSuffix(updated, "\n./post-commit.pre-entire\n") {
		t.Fatalf("Unexpected hook edit: %s", updated)
	}
	if again, ok := updateEntireGitHook(updated, "post-commit", cli, prefix); !ok || again != updated {
		t.Fatalf("Path injection is not idempotent: %s", again)
	}
	custom := "#!/bin/sh\nif true; then entire hooks git post-commit ; fi\n"
	if next, ok := updateEntireGitHook(custom, "post-commit", cli, prefix); ok || next != custom {
		t.Fatalf("Unmanaged hook was changed: %s", next)
	}
}

func TestEntireKimiWireFallbackMatchesTurnAndOnlyText(t *testing.T) {
	home := t.TempDir()
	id := "session_fixture"
	wire := filepath.Join(home, "sessions", "workspace", id, "agents", "main", "wire.jsonl")
	raw := strings.Join([]string{
		`{"type":"context.append_loop_event","agentId":"main","event":{"type":"content.part","turnId":"0","step":1,"part":{"type":"text","text":"an earlier turn"}}}`,
		`{"type":"context.append_loop_event","agentId":"main","event":{"type":"content.part","turnId":"1","step":1,"part":{"type":"text","text":"an earlier step"}}}`,
		`{"type":"context.append_loop_event","agentId":"main","event":{"type":"content.part","turnId":"1","step":2,"part":{"type":"thinking","text":"not a visible reply"}}}`,
		`{"type":"context.append_loop_event","agentId":"main","event":{"type":"content.part","turnId":"1","step":2,"part":{"type":"text","text":"the visible reply"}}}`,
	}, "\n")
	if err := writeEntirePrivateFile(wire, 0o600, []byte(raw)); err != nil {
		t.Fatal(err)
	}
	payload := entireKimiHookPayload{ID: id, TurnID: json.RawMessage("1"), Step: 2}
	if got := entireKimiWireAnswer(home, payload); got != "the visible reply" {
		t.Fatalf("Unexpected extracted response %q", got)
	}
	other := filepath.Join(home, "sessions", "other-workspace", id, "agents", "main", "wire.jsonl")
	if err := writeEntirePrivateFile(other, 0o600, []byte(raw)); err != nil {
		t.Fatal(err)
	}
	if got := entireKimiWireAnswer(home, payload); got != "" {
		t.Fatalf("Ambiguous session ancestry yielded %q", got)
	}
}
