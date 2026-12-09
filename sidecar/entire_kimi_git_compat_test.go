package main

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
)

// Stock Entire 0.13.5/0.13.6 pre-push shape from strategy/hooks.go, with
// placeholders only for the selected CLI command and its availability check.
func entirePrePushFixture(launcher, guard string) string {
	const banner = `#!/bin/sh
# Entire CLI hooks
# Pre-push hook: push session logs alongside user's push
# $1 is the remote name (e.g., "origin")
`
	const line = `if @CHECK@; then if _entire_refs="$(mktemp "${TMPDIR:-/tmp}/entire-pre-push.XXXXXX" 2>/dev/null)"; then if cat > "$_entire_refs"; then ENTIRE_PRE_PUSH_STDIN_REFS=1 @CLI@ hooks git pre-push "$1" < "$_entire_refs" || { _entire_status=$?; rm -f "$_entire_refs"; exit "$_entire_status"; }; exec < "$_entire_refs"; rm -f "$_entire_refs"; else rm -f "$_entire_refs"; printf '%s\n' '[entire] could not save git'\''s pre-push ref list (is TMPDIR full?); stopping the push so the hooks after Entire don'\''t run without it' >&2; exit 1; fi; else ENTIRE_PRE_PUSH_STDIN_REFS=0 @CLI@ hooks git pre-push "$1" < /dev/null || exit $?; fi; fi`
	return banner + strings.NewReplacer("@CHECK@", guard, "@CLI@", launcher).Replace(line) + "\n"
}

func TestEntireKimiUpdatesStockPrePushRefs(t *testing.T) {
	const pathSuffix = `:"$PATH" `
	prefix := "PATH=" + entireGitShellQuote("/timber/bridge's current bin") + pathSuffix
	nextPrefix := "PATH=" + entireGitShellQuote("/timber/relocated bin") + pathSuffix
	const chain = `_entire_status=$?
if [ "$_entire_status" -ne 0 ]; then exit "$_entire_status"; fi
existing_hook="$(dirname "$0")/pre-push.pre-entire"
if [ -x "$existing_hook" ]; then "$existing_hook" "$@"; fi
`
	for _, tc := range []struct{ name, cli, launcher, guard string }{
		{"bare CLI", "/unused/entire", "entire", "command -v entire >/dev/null 2>&1"},
		{"POSIX absolute", "/Applications/Team's tools/entire", `'/Applications/Team'\''s tools/entire'`, `[ -x '/Applications/Team'\''s tools/entire' ]`},
		{"Windows absolute", `E:\Tools & Co\entire.exe`, `'E:\Tools & Co\entire.exe'`, `[ -f 'E:\Tools & Co\entire.exe' ]`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			hook := strings.ReplaceAll(entirePrePushFixture(tc.launcher, tc.guard)+chain, "\n", "\r\n")
			makeExpected := func(add string) string {
				return strings.NewReplacer(
					"ENTIRE_PRE_PUSH_STDIN_REFS=1 "+tc.launcher, "ENTIRE_PRE_PUSH_STDIN_REFS=1 "+add+tc.launcher,
					"ENTIRE_PRE_PUSH_STDIN_REFS=0 "+tc.launcher, "ENTIRE_PRE_PUSH_STDIN_REFS=0 "+add+tc.launcher,
				).Replace(hook)
			}
			updated, ok := updateEntireGitHook(hook, "pre-push", tc.cli, prefix)
			if !ok || updated != makeExpected(prefix) {
				t.Fatalf("not an exact two-call change:\n%s", updated)
			}
			if same, ok := updateEntireGitHook(updated, "pre-push", tc.cli, prefix); !ok || same != updated {
				t.Fatal("reapplying the same path was not idempotent")
			}
			if relocated, ok := updateEntireGitHook(updated, "pre-push", tc.cli, nextPrefix); !ok || relocated != makeExpected(nextPrefix) {
				t.Fatal("a relocated bridge path was not updated in both calls")
			}
		})
	}
}

func TestEntireKimiPrePushRejectsForeignAndPartialWrappers(t *testing.T) {
	stock := entirePrePushFixture("entire", "command -v entire >/dev/null 2>&1")
	replace := func(old, replacement string) string { return strings.Replace(stock, old, replacement, 1) }
	const prefix = `PATH='/timber/bridge':"$PATH" `
	for _, tc := range []struct{ name, script string }{
		{"different launcher", entirePrePushFixture("'/repo/entire'", "[ -x '/repo/entire' ]")},
		{"modified stdin", replace(`< "$_entire_refs" ||`, "< /dev/null ||")},
		{"modified refusal", replace(`exit "$_entire_status"`, "true")},
		{"foreign header", replace("# Entire CLI hooks\n", "# foreign hooks\n")},
		{"single updated branch", replace("REFS=1 entire", "REFS=1 "+prefix+"entire")},
		{"multiple assignments", replace("REFS=1 entire", `REFS=1 PATH='/foreign':"$PATH" OTHER=yes entire`)},
		{"relative bridge", strings.NewReplacer("REFS=1 entire", `REFS=1 PATH='repo/bin':"$PATH" entire`,
			"REFS=0 entire", `REFS=0 PATH='repo/bin':"$PATH" entire`).Replace(stock)},
		{"extra command in stock line", replace("|| exit $?; fi; fi", "|| exit $?; fi; fi; echo foreign")},
		{"modern unsafe with legacy decoy", replace("REFS=0 entire", "REFS=0 ./entire") + `if command -v entire; then entire hooks git pre-push "$1"; fi` + "\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got, ok := updateEntireGitHook(tc.script, "pre-push", "/official/entire", prefix); ok || got != tc.script {
				t.Fatalf("rewrote a foreign or partial hook: %s", got)
			}
		})
	}
}

func TestEntireKimiPrePushKeepsLegacyHook(t *testing.T) {
	const old = "#!/bin/sh\n# Entire CLI hooks\n" +
		`if command -v entire >/dev/null 2>&1; then entire hooks git pre-push "$1" 2>/dev/null || true; else :; fi` + "\n" +
		"# custom chain notes: ENTIRE_PRE_PUSH_STDIN_REFS=1\n./pre-push.pre-entire \"$@\"\n"
	const prefix = `PATH='/timber/bridge':"$PATH" `
	want := strings.Replace(old, "then entire", "then "+prefix+"entire", 1)
	if got, ok := updateEntireGitHook(old, "pre-push", "/official/entire", prefix); !ok || got != want {
		t.Fatalf("legacy pre-push failed: %s", got)
	}
}

func entireKimiTestShell(t *testing.T) string {
	t.Helper()
	if shell, err := exec.LookPath("sh"); err == nil {
		return shell
	}
	if runtime.GOOS == "windows" {
		if git, err := exec.LookPath("git"); err == nil {
			shell := filepath.Join(filepath.Dir(filepath.Dir(git)), "bin", "sh.exe")
			if info, err := os.Stat(shell); err == nil && info.Mode().IsRegular() {
				return shell
			}
		}
	}
	t.Skip("POSIX shell or Git for Windows shell not installed")
	return ""
}

func TestEntireKimiPrePushPreservesShellSemantics(t *testing.T) {
	sh := entireKimiTestShell(t)
	for _, tc := range []struct {
		name, result string
		failTemp     bool
		exitCode     int
	}{
		{name: "normal push", result: "1"},
		{name: "Entire refuses the push", result: "1", exitCode: 23},
		{name: "temporary file unavailable", result: "0", failTemp: true},
		{name: "Entire refuses after mktemp failure", result: "0", failTemp: true, exitCode: 23},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fixture := t.TempDir()
			write := func(name, content string, mode os.FileMode) {
				t.Helper()
				if err := os.WriteFile(filepath.Join(fixture, name), []byte(content), mode); err != nil {
					t.Fatal(err)
				}
			}
			shellPath := func(dir string) string {
				t.Helper()
				p, err := entireGitShellPath(dir)
				if err != nil {
					t.Fatal(err)
				}
				return p
			}
			cliDir := shellPath(fixture)
			bridge := cliDir + "/timber bridge"
			prefix := "PATH=" + entireGitShellQuote(bridge) + `:"$PATH" `
			write("entire", `#!/bin/sh
printf '%s\n' "$ENTIRE_PRE_PUSH_STDIN_REFS" "${PATH%%:*}" "$4" > ./entire-env
cat > ./entire-refs
exit "$FIXTURE_ENTIRE_EXIT"
`, 0o755)
			write("pre-push.pre-entire", `#!/bin/sh
printf '%s\n' "${PATH%%:*}" "$1" > ./chain-env
cat > ./chain-refs
`, 0o755)
			stock := entirePrePushFixture("entire", "command -v entire >/dev/null 2>&1") +
				"./pre-push.pre-entire \"$@\"\n"
			updated, ok := updateEntireGitHook(stock, "pre-push", filepath.Join(fixture, "entire"), prefix)
			if !ok {
				t.Fatal("did not recognize official test hook")
			}
			write("pre-push", updated, 0o755)
			tmp := cliDir
			if tc.failTemp {
				tmp += "/missing directory"
			}
			cmd := exec.Command(sh, "-c", `PATH="$1:$PATH"; export PATH; shift; . ./pre-push`, "timber-test", cliDir, "origin")
			cmd.Dir = fixture
			cmd.Env = append(os.Environ(), "TMPDIR="+tmp, "FIXTURE_ENTIRE_EXIT="+strconv.Itoa(tc.exitCode))
			const refs = "refs/heads/main aaaa refs/heads/main bbbb\n"
			cmd.Stdin = strings.NewReader(refs)
			out, err := cmd.CombinedOutput()
			if cmd.ProcessState.ExitCode() != tc.exitCode {
				t.Fatalf("unexpected hook exit: %v\n%s", err, out)
			}
			read := func(name string) string {
				t.Helper()
				b, err := os.ReadFile(filepath.Join(fixture, name))
				if err != nil {
					t.Fatal(err)
				}
				return strings.ReplaceAll(string(b), "\r\n", "\n")
			}
			if got := read("entire-env"); got != tc.result+"\n"+bridge+"\norigin\n" {
				t.Fatalf("Entire got the wrong environment or remote: %q", got)
			}
			want := refs
			if tc.failTemp {
				want = ""
			}
			if got := read("entire-refs"); got != want {
				t.Fatalf("Entire received incorrect stdin: %q", got)
			}
			if tc.exitCode == 0 {
				if got := read("chain-env"); got != cliDir+"\norigin\n" {
					t.Fatalf("Neither the bridge PATH nor a changed remote should leak to the chained hook: %q", got)
				}
				if got := read("chain-refs"); got != refs {
					t.Fatalf("Git stdin was not replayed for the chained hook: %q", got)
				}
			} else if _, err := os.Stat(filepath.Join(fixture, "chain-env")); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("a chained hook ran after Entire refused the push: %v", err)
			}
		})
	}
}
