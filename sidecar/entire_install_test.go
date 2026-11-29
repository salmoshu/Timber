package main

import (
	"archive/zip"
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func TestUnpackEntireOnlyInstallsKnownFiles(t *testing.T) {
	var contents bytes.Buffer
	archive := zip.NewWriter(&contents)
	for name, value := range map[string]string{
		"release/entire.exe":            "verified cli",
		"release/NOTICE":                "license",
		"release/git-remote-entire.exe": "verified helper",
		"release/docs/extra.txt":        "not installed",
	} {
		item, err := archive.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := item.Write([]byte(value)); err != nil {
			t.Fatal(err)
		}
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	dir := filepath.Join(root, "tools")
	if err := unpackEntire(contents.Bytes(), true, "entire.exe", dir); err != nil {
		t.Fatal(err)
	}
	for name, value := range map[string]string{"entire.exe": "verified cli", "NOTICE": "license", "git-remote-entire.exe": "verified helper"} {
		got, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil || string(got) != value {
			t.Fatalf("missing installed file %s: %v", name, err)
		}
	}
	if _, err := os.Stat(filepath.Join(root, "extra.txt")); !os.IsNotExist(err) {
		t.Fatalf("archive escaped the tool directory: %v", err)
	}
}
