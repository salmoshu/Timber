package main

import (
	"path/filepath"
	"strings"
	"testing"
)

// These are the official command shapes produced by Entire 0.13.5 and 0.13.6,
// not strings built by the Timber matcher.
const entire013WinPrompt = `cmd.exe /d /s /c "set NoDefaultCurrentDirectoryInExePath=1& pushd %SystemRoot%& where.exe entire >nul 2>nul & if errorlevel 1 (popd& ver>nul) else (popd& entire hooks codex user-prompt-submit)"`
const entire013WinStop = `cmd.exe /d /s /c "set NoDefaultCurrentDirectoryInExePath=1& pushd %SystemRoot%& where.exe entire >nul 2>nul & if errorlevel 1 (popd& ver>nul) else (popd& entire hooks codex stop)"`
const entire0135WinStart = `set NoDefaultCurrentDirectoryInExePath=1& pushd %SystemRoot%& where.exe entire >nul 2>nul & if errorlevel 1 (popd& echo {^"systemMessage^":^"Entire CLI is enabled but not installed or not on PATH. Installation guide: https://docs.entire.io/cli/installation#installation-methods^"}) else (popd& entire hooks codex session-start)`
const entire0136WinStart = `cmd.exe /d /s /c "set NoDefaultCurrentDirectoryInExePath=1& pushd %SystemRoot%& where.exe entire >nul 2>nul & if errorlevel 1 (popd& ver>nul) else (popd& entire hooks codex session-start)"`
const entire013POSIXStart = `sh -c 'if ! command -v entire >/dev/null 2>&1; then printf "%s\n" "{\"systemMessage\":\"Entire CLI is enabled but not installed or not on PATH. Installation guide: https://docs.entire.io/cli/installation#installation-methods\"}"; exit 0; fi; if ! entire --version </dev/null >/dev/null 2>&1; then printf "%s\n" "{\"systemMessage\":\"Entire CLI is enabled, but the entire command on PATH failed to run, so this session may not be captured. Check that entire --version works in this shell. Installation guide: https://docs.entire.io/cli/installation#installation-methods\"}"; exit 0; fi; exec entire hooks codex session-start'`

func TestEntireCodexAcceptsOfficial013Hooks(t *testing.T) {
	for name, start := range map[string]string{
		"windows-0135": entire0135WinStart,
		"windows-0136": entire0136WinStart,
		"posix":        entire013POSIXStart,
	} {
		t.Run(name, func(t *testing.T) {
			file := filepath.Join(t.TempDir(), ".codex", "hooks.json")
			hooks := testCodexEntireHooks(file)
			hooks[0].Command = start
			hooks[1].Command = entire013WinPrompt
			hooks[2].Command = entire013WinStop
			if name == "posix" {
				hooks[1].Command = `sh -c 'if ! command -v entire >/dev/null 2>&1; then exit 0; fi; exec entire hooks codex user-prompt-submit'`
				hooks[2].Command = `sh -c 'if ! command -v entire >/dev/null 2>&1; then exit 0; fi; exec entire hooks codex stop'`
			}
			inventory, err := selectEntireCodexHooks(hooks, []string{file})
			if err != nil || len(inventory.pending) != 2 {
				t.Fatalf("Official hooks should still go through normal review: %+v, %v", inventory, err)
			}
		})
	}
}

func TestEntireCodexRejectsChanged013Commands(t *testing.T) {
	for _, tc := range []struct{ event, command string }{
		{"stop", entire013WinPrompt},
		{"stop", entire013WinStop + " & echo extra"},
		{"stop", strings.Replace(entire013WinStop, "popd& entire hooks", "popd& echo extra& entire hooks", 1)},
		{"stop", strings.Replace(entire013WinStop, "popd& entire hooks", "popd& .\\entire.exe hooks", 1)},
		{"sessionStart", strings.Replace(entire0135WinStart, "popd& echo", "popd& echo extra& echo", 1)},
		{"sessionStart", strings.Replace(entire013POSIXStart, "exec entire hooks", "echo extra; exec entire hooks", 1)},
	} {
		if isEntireCodexCommand(tc.event, tc.command) {
			t.Errorf("Recognized a changed command: %q", tc.command)
		}
	}
}
