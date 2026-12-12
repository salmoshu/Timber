package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestScriptDetection(t *testing.T) {
	for _, tc := range []struct{ file, firstLine, want string }{
		{"build.SH", "#!/bin/sh\n", "sh"}, {"build.sh", "", "bash"},
		{"tools/sync", "#!/usr/bin/env -S python3 -u\n", "python"},
		{"setup.ps1", "", "pwsh"}, {"setup.PY", "", "python"},
		{"scripts/demo.mjs", "", "node"}, {"build.cts", "", "typescript"},
		{"module.d.ts", "", ""}, {"package.json", "", ""},
		{"unknown", "#!/project/arbitrary\n", ""}, {"pom.xml", "<xml>", ""},
	} {
		if got := scriptInterpreter(tc.file, []byte(tc.firstLine)); got != tc.want {
			t.Errorf("%s: got %q, want %q", tc.file, got, tc.want)
		}
	}
}

func TestScriptRun(t *testing.T) {
	root := t.TempDir()
	s, mux, id := newTestAPI(t, root)
	base := "/api/projects/" + id + "/script"
	test := func(t *testing.T, name, content string) {
		writeResourceFixture(t, root, name)
		if err := os.WriteFile(filepath.Join(root, name), []byte(content), 0644); err != nil {
			t.Fatal(err)
		}
		probe := callAPI(s, mux, "GET", base+"?path="+url.QueryEscape(name), "")
		var info scriptInfo
		if err := json.Unmarshal(probe.Body.Bytes(), &info); err != nil || len(info.Hash) != 64 || info.Interpreter == "" {
			t.Fatalf("probe: %s", probe.Body.String())
		}
		body, _ := json.Marshal(map[string]string{"path": name, "hash": info.Hash})
		run := callAPI(s, mux, "POST", base, string(body))
		if run.Code != 200 {
			t.Fatalf("run: %s", run.Body.String())
		}
		var output []byte
		code := -1
		for _, line := range bytes.Split(bytes.TrimSpace(run.Body.Bytes()), []byte("\n")) {
			var event struct {
				Event  string
				Data   []byte
				Result struct {
					Code  int
					Error string
				}
			}
			if err := json.Unmarshal(line, &event); err != nil {
				t.Fatal(err)
			}
			output = append(output, event.Data...)
			if event.Event == "result" {
				code = event.Result.Code
			}
			if event.Result.Error != "" {
				t.Fatal(event.Result.Error)
			}
		}
		if code != 7 || !bytes.Contains(output, []byte("stdout-ok")) || !bytes.Contains(output, []byte("stderr-ok")) {
			t.Fatalf("got code %d output %q", code, output)
		}
		if _, err := os.Stat(filepath.Join(root, "got-result.txt")); err != nil {
			t.Fatal(err)
		}
		if err := os.Remove(filepath.Join(root, "got-result.txt")); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, name), []byte(content+"\n"), 0644); err != nil {
			t.Fatal(err)
		}
		if status := callAPI(s, mux, "POST", base, string(body)).Code; status != 409 {
			t.Errorf("stale script got %d", status)
		}
	}
	if runtime.GOOS == "windows" {
		t.Run("cmd", func(t *testing.T) {
			test(t, "脚本 & 测试/build (a)! %PATH%.cmd", "@echo off\r\necho stdout-ok\r\necho stderr-ok 1>&2\r\necho ok>got-result.txt\r\nexit /b 7\r\n")
		})
	}
	t.Run("shell", func(t *testing.T) {
		if _, err := scriptExecutable("sh"); err != nil {
			t.Skip(err)
		}
		test(t, "工具 & 数据/demo script.sh", "#!/bin/sh\necho stdout-ok\necho stderr-ok >&2\necho ok >got-result.txt\nexit 7\n")
	})
	t.Run("node", func(t *testing.T) {
		if _, err := scriptExecutable("node"); err != nil {
			t.Skip(err)
		}
		test(t, "工具 & 数据/demo script.cjs", "console.log('stdout-ok'); console.error('stderr-ok'); require('node:fs').writeFileSync('got-result.txt','ok'); process.exitCode=7")
	})
}

func TestScriptRejectsUnsafeTargets(t *testing.T) {
	root := t.TempDir()
	s, mux, id := newTestAPI(t, root)
	base := "/api/projects/" + id + "/script"
	writeResourceFixture(t, root, "example.js")
	writeResourceFixture(t, root, "notes.md")
	writeResourceFixture(t, root, ".git/example.js")
	p := s.registry.get(id)
	for _, path := range []string{"", "../example.js", ".git/example.js", "/example.js", "nested/../example.js", "C:/example.js", "example.js:other"} {
		if _, err := inspectScript(p, path); err == nil {
			t.Errorf("accepted invalid path %q", path)
		}
	}
	if err := os.Symlink(filepath.Join(root, "example.js"), filepath.Join(root, "link.js")); err == nil {
		if _, err := inspectScript(p, "link.js"); err == nil {
			t.Error("accepted script via symlink")
		}
	}
	if info, err := inspectScript(p, "notes.md"); err != nil || info.Interpreter != "" {
		t.Fatalf("plain markdown: %v %v", info, err)
	}
	if code := callAPI(s, mux, "POST", base+"?ref=HEAD", "{}").Code; code != 400 {
		t.Errorf("snapshot accepted: %d", code)
	}
	unauthorized := httptest.NewRecorder()
	mux.ServeHTTP(unauthorized, httptest.NewRequest(http.MethodPost, base, strings.NewReader("{}")))
	if unauthorized.Code != 401 {
		t.Errorf("anonymous run got %d", unauthorized.Code)
	}
	s.token = "dev-token"
	if code := callAPI(s, mux, "POST", base, "{}").Code; code != 403 {
		t.Errorf("public token got %d", code)
	}
	p.Kind, p.File = "file", "notes.md"
	if _, err := inspectScript(p, "example.js"); err == nil {
		t.Error("single-file project accessed another script")
	}
}
