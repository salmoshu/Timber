package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestCreateBlankProject(t *testing.T) {
	parent := t.TempDir()
	r := newRegistry(filepath.Join(t.TempDir(), "projects.json"))
	p, err := r.create(parent, " 开发记录 ")
	if err != nil {
		t.Fatal(err)
	}
	if p.Path != filepath.Join(parent, "开发记录") || p.DocCount != 0 || p.Kind != "" {
		t.Fatalf("unexpected project: %+v", p)
	}
	children, err := os.ReadDir(p.Path)
	if err != nil || len(children) != 0 {
		t.Fatalf("new directory should be empty: %v, %v", children, err)
	}
	for _, name := range []string{"开发记录", "../parent", "foo\\bar", ".", "name."} {
		if _, err := r.create(parent, name); err == nil {
			t.Fatalf("should reject collision or invalid name %q", name)
		}
	}
	if got := newRegistry(r.file).list(); len(got) != 1 || got[0].ID != p.ID {
		t.Fatalf("project not persisted: %+v", got)
	}
}
