package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"testing"
)

func TestEntireWindowsDriveAlias(t *testing.T) {
	for _, tc := range []struct{ input, want string }{
		{`E:\Projects\Repo`, `e:\Projects\Repo`},
		{`e:/Projects/Repo`, `E:/Projects/Repo`},
		{`\\?\E:\Projects\Repo`, `\\?\e:\Projects\Repo`},
		{`\\server\Share\Repo`, `\\server\Share\Repo`},
		{`E:drive-relative`, `E:drive-relative`},
		{`/work/repo`, `/work/repo`},
	} {
		if got := entireWindowsDriveAlias(tc.input); got != tc.want {
			t.Errorf("entireWindowsDriveAlias(%q) = %q, want %q", tc.input, got, tc.want)
		}
	}
}

func TestEntireCodexCombinesDriveAliasReview(t *testing.T) {
	file := filepath.Join(t.TempDir(), ".codex", "hooks.json")
	a := testCodexEntireHooks(file)
	b := slices.Clone(a)
	for i := range a {
		a[i].Key = "upper:" + a[i].Key
		a[i].Trust = "untrusted"
		b[i].Key = "lower:" + b[i].Key
		b[i].Trust = "untrusted"
	}
	first, err := selectEntireCodexHooks(a, []string{file})
	if err != nil {
		t.Fatal(err)
	}
	second, err := selectEntireCodexHooks(b, []string{file})
	if err != nil {
		t.Fatal(err)
	}
	combined, err := mergeEntireCodexScopes([]codexEntireInventory{first, second, first})
	if err != nil {
		t.Fatal(err)
	}
	if !combined.driveAliases || len(combined.pending) != 6 {
		t.Fatalf("One trust entry per distinct Codex key expected, got %+v", combined)
	}
	s := server{token: "test"}
	review := s.codexEntireReview("repo", "codex", "home", combined)
	if !review.WindowsDriveAliases || len(review.Hooks) != 3 {
		t.Fatalf("The same definition must only appear once in the review, got %+v", review)
	}
	onlyUpper, err := mergeEntireCodexScopes([]codexEntireInventory{first, first})
	if err != nil || onlyUpper.driveAliases || len(onlyUpper.pending) != 3 {
		t.Fatalf("Codex versions that coalesce path variants must not duplicate approvals, got %+v, %v", onlyUpper, err)
	}
	if s.codexEntireReview("repo", "codex", "home", onlyUpper).Receipt == review.Receipt {
		t.Fatal("Every exact alias key must be covered by the approval receipt")
	}
}

func TestEntireCodexRejectsMismatchedDriveAlias(t *testing.T) {
	file := filepath.Join(t.TempDir(), ".codex", "hooks.json")
	hooks := testCodexEntireHooks(file)
	first, err := selectEntireCodexHooks(hooks, []string{file})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name   string
		change func(*codexEntireInventory)
	}{
		{"different file", func(other *codexEntireInventory) { other.source += ".other" }},
		{"different hash", func(other *codexEntireInventory) { other.hooks[0].Hash += "-changed" }},
		{"different command", func(other *codexEntireInventory) { other.hooks[0].Command += " && echo changed" }},
		{"conflicting same key", func(other *codexEntireInventory) { other.hooks[0].Trust = "trusted" }},
		{"missing definition", func(other *codexEntireInventory) { other.hooks = other.hooks[:2] }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			other := first
			other.hooks = slices.Clone(first.hooks)
			tc.change(&other)
			if _, err := mergeEntireCodexScopes([]codexEntireInventory{first, other}); !errors.Is(err, errEntireCodexAliasMismatch) {
				t.Fatalf("Diverging inventories may not be approved, got %v", err)
			}
		})
	}
}

func TestEntireCodexLinkedCheckoutChecksMainDriveAlias(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows drive aliases only")
	}
	main, linked := t.TempDir(), t.TempDir()
	if entireWindowsDriveAlias(main) == main {
		t.Skip("A local Windows drive is required")
	}
	file := filepath.Join(main, ".codex", "hooks.json")
	if err := os.Mkdir(filepath.Dir(file), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	cwds := []string{linked, entireWindowsDriveAlias(linked), main, entireWindowsDriveAlias(main)}
	var replies, requests bytes.Buffer
	for i := range cwds {
		hooks := testCodexEntireHooks(file)
		for j := range hooks {
			hooks[j].Trust = "trusted"
			if i == 3 {
				hooks[j].Key = "alias:" + hooks[j].Key
				hooks[j].Trust = "untrusted"
				hooks[j].SourcePath = entireWindowsDriveAlias(file)
			}
		}
		err := json.NewEncoder(&replies).Encode(map[string]any{
			"id": i + 1, "result": map[string]any{"data": []map[string]any{{"hooks": hooks}}},
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	rpc := modelRPC{lines: bufio.NewScanner(&replies), write: json.NewEncoder(&requests)}
	inventory, err := listEntireCodexHooks(&rpc, linked, []string{file})
	if err != nil {
		t.Fatal(err)
	}
	if len(inventory.pending) != 3 || !inventory.driveAliases {
		t.Fatalf("Should find the missing approvals for the main checkout, got %+v", inventory)
	}
	decoder := json.NewDecoder(&requests)
	for _, want := range cwds {
		var request struct {
			Params struct{ Cwds []string }
		}
		if err := decoder.Decode(&request); err != nil {
			t.Fatal(err)
		}
		if !slices.Equal(request.Params.Cwds, []string{want}) {
			t.Fatalf("Got working directories %q, want %q", request.Params.Cwds, want)
		}
	}
}

func TestEntireActiveSessionCountsReportTheSelectedCheckout(t *testing.T) {
	root, other := t.TempDir(), t.TempDir()
	raw, err := json.Marshal([]map[string]string{
		{"agent": "Codex", "worktree_path": root},
		{"agent": "codex", "worktree_path": other},
		{"agent": "codex"},
		{"agent": "timber-kimi", "worktree_path": root},
		{"agent": "unrelated", "worktree_path": root},
	})
	if err != nil {
		t.Fatal(err)
	}
	codex, kimi := entireActiveSessionCounts(raw, root)
	if codex == nil || kimi == nil || *codex != 1 || *kimi != 1 {
		t.Fatalf("Expected one captured session each, got %v, %v", codex, kimi)
	}
	codex, kimi = entireActiveSessionCounts([]byte("[]"), root)
	if codex == nil || kimi == nil || *codex != 0 || *kimi != 0 {
		t.Fatal("The empty list must be reported as a known zero")
	}
	for _, missing := range []string{"", "null", "0"} {
		if codex, kimi := entireActiveSessionCounts([]byte(missing), root); codex != nil || kimi != nil {
			t.Fatal("Unknown or unsupported capture status must not be reported as zero")
		}
	}
}

func TestEntireActiveSessionCountsRecognizeCheckoutAlias(t *testing.T) {
	root := t.TempDir()
	alias := filepath.Join(t.TempDir(), "checkout")
	if err := os.Symlink(root, alias); err != nil {
		t.Skipf("symbolic directory links unavailable: %v", err)
	}
	for _, pair := range [][2]string{{root, alias}, {alias, root}, {alias, alias}} {
		raw, err := json.Marshal([]map[string]string{{"agent": "Codex", "worktree_path": pair[1]}})
		if err != nil {
			t.Fatal(err)
		}
		codex, _ := entireActiveSessionCounts(raw, pair[0])
		if codex == nil || *codex != 1 {
			t.Errorf("Checkout %q did not match the session path %q", pair[0], pair[1])
		}
	}
}
