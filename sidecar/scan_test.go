package main

import (
	"encoding/json"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"testing"
)

func TestResourceTreeAllFilesAndDocumentFilter(t *testing.T) {
	root := t.TempDir()
	for path, content := range map[string]string{
		"README.md": "# Docs\n", "electron-builder.yml": "name: Timber\n", "package.json": "{}\n",
		"src/main/index.ts": "export {}\n", "LICENSE": "License text\n", "config/runtime.custom": "enabled\n",
		"assets/data.bin": "\x00\xff\x01", ".github/workflows/build.yaml": "name: Build\n",
		".git/config": "hidden git internals\n", "node_modules/hidden.ts": "export {}\n", "release-test/out.json": "{}\n",
	} {
		file := filepath.Join(root, filepath.FromSlash(path))
		if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	s, mux, id := newTestAPI(t, root)
	base := "/api/projects/" + id
	loadTree := func(query string) map[string]string {
		t.Helper()
		response := callAPI(s, mux, "GET", base+"/tree"+query, "")
		var tree DocNode
		if response.Code != 200 || json.Unmarshal(response.Body.Bytes(), &tree) != nil || tree.Truncated {
			t.Fatalf("unexpected tree for %q: %d %s", query, response.Code, response.Body)
		}
		return resourceTreeTestNodes(&tree)
	}
	// all wins over the explicit compatibility selector sent to old remotes.
	all := loadTree("?all=1&exts=.md")
	for _, path := range []string{"README.md", "electron-builder.yml", "package.json", "src/main/index.ts", "LICENSE", "config/runtime.custom", "assets/data.bin", ".github/workflows/build.yaml"} {
		if all[path] != "doc" {
			t.Errorf("all mode omitted %q: %v", path, all)
		}
	}
	for _, path := range []string{".git", "node_modules", "release-test"} {
		if _, found := all[path]; found {
			t.Errorf("all mode exposed excluded directory %q", path)
		}
	}
	for _, query := range []string{"", "?exts=.md"} {
		filtered := loadTree(query)
		if filtered["README.md"] != "doc" || filtered["src/main"] != "dir" {
			t.Errorf("document selector lost README or directory structure: %v", filtered)
		}
		for path, kind := range filtered {
			if kind == "doc" && path != "README.md" {
				t.Errorf("document selector included %q", path)
			}
		}
	}
	for _, path := range []string{"LICENSE", "config/runtime.custom", "src/main/index.ts"} {
		if response := callAPI(s, mux, "GET", base+"/doc?path="+url.QueryEscape(path), ""); response.Code != http.StatusOK {
			t.Errorf("cannot open listed text %q: %d %s", path, response.Code, response.Body)
		}
	}
	if response := callAPI(s, mux, "GET", base+"/doc?path=assets/data.bin", ""); response.Code != http.StatusUnsupportedMediaType {
		t.Errorf("binary file opened as text: %d %s", response.Code, response.Body)
	}
}

func TestResourceTreeBudgetKeepsShallowProjectFiles(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{"a-tmp/deep/nested/first.ts", "a-tmp/deep/nested/second.ts", "src/main/index.ts", "electron-builder.yml", "package.json"} {
		file := filepath.Join(root, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, []byte("text\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	tree, err := scanTreeWithLimit(root, nil, 3)
	if err != nil {
		t.Fatal(err)
	}
	if !tree.Truncated {
		t.Fatal("the tree did not mark omitted files")
	}
	if len(tree.Children) != 4 || tree.Children[0].Name != "a-tmp" || tree.Children[1].Name != "src" || tree.Children[2].Name != "electron-builder.yml" {
		t.Fatalf("the displayed root ordering changed: %#v", tree.Children)
	}
	nodes := resourceTreeTestNodes(tree)
	for _, name := range []string{"electron-builder.yml", "package.json", "src/main/index.ts"} {
		if nodes[name] != "doc" {
			t.Errorf("scan budget starved project file %q: %v", name, nodes)
		}
	}
	for _, name := range []string{"a-tmp/deep/nested/first.ts", "a-tmp/deep/nested/second.ts"} {
		if _, found := nodes[name]; found {
			t.Errorf("deep file %q exceeded scan budget", name)
		}
	}
	complete, err := scanTreeWithLimit(root, nil, 5)
	if err != nil || complete.Truncated {
		t.Fatalf("exactly reaching the cap marked a complete tree as truncated: %#v, %v", complete, err)
	}
}

func resourceTreeTestNodes(root *DocNode) map[string]string {
	nodes := make(map[string]string)
	var visit func(*DocNode)
	visit = func(node *DocNode) {
		nodes[node.Path] = node.Type
		for _, child := range node.Children {
			visit(child)
		}
	}
	visit(root)
	return nodes
}

func TestScanTreeKeepsEmptyDirectories(t *testing.T) {
	root := t.TempDir()
	empty := filepath.Join(root, "empty")
	nested := filepath.Join(empty, "nested")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(root, "node_modules"), 0o755); err != nil {
		t.Fatal(err)
	}

	tree, err := scanTree(root, map[string]bool{".md": true})
	if err != nil {
		t.Fatal(err)
	}
	if len(tree.Children) != 1 || tree.Children[0].Name != "empty" || tree.Children[0].Type != "dir" {
		t.Fatalf("empty directory was not retained: %#v", tree.Children)
	}
	children := tree.Children[0].Children
	if len(children) != 1 || children[0].Name != "nested" || children[0].Path != "empty/nested" {
		t.Fatalf("nested empty directory was not retained: %#v", children)
	}
}

func TestBuildFilesAppearInTreeAndContentSearch(t *testing.T) {
	root := filepath.Join(t.TempDir(), "project.v1")
	if err := os.Mkdir(root, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"CMakeLists.txt", "Makefile", "app.vcxproj", "notes.txt"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte("build_keyword\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	s, mux, id := newTestAPI(t, root)
	selector := url.QueryEscape("=cmakelists.txt,=makefile,.vcxproj")
	treeResponse := callAPI(s, mux, "GET", "/api/projects/"+id+"/tree?exts="+selector, "")
	if treeResponse.Code != 200 {
		t.Fatalf("tree request failed: %d %s", treeResponse.Code, treeResponse.Body)
	}
	var tree DocNode
	if err := json.Unmarshal(treeResponse.Body.Bytes(), &tree); err != nil {
		t.Fatal(err)
	}
	names := map[string]bool{}
	for _, child := range tree.Children {
		names[child.Name] = true
	}
	if len(names) != 3 || !names["CMakeLists.txt"] || !names["Makefile"] || !names["app.vcxproj"] {
		t.Fatalf("unexpected build files in tree: %v", names)
	}
	searchResponse := callAPI(s, mux, "GET", "/api/projects/"+id+"/search?q=build_keyword&exts="+selector, "")
	var search struct {
		Files []SearchFileResult `json:"files"`
	}
	if searchResponse.Code != 200 || json.Unmarshal(searchResponse.Body.Bytes(), &search) != nil {
		t.Fatalf("search request failed: %d %s", searchResponse.Code, searchResponse.Body)
	}
	searchPaths := map[string]bool{}
	for _, file := range search.Files {
		searchPaths[file.Path] = true
	}
	if len(searchPaths) != 3 || !searchPaths["CMakeLists.txt"] || !searchPaths["Makefile"] || !searchPaths["app.vcxproj"] {
		t.Fatalf("unexpected build files in search results: %v", searchPaths)
	}
	docResponse := callAPI(s, mux, "GET", "/api/projects/"+id+"/doc?path=Makefile", "")
	var doc struct {
		Ext string `json:"ext"`
	}
	if docResponse.Code != 200 || json.Unmarshal(docResponse.Body.Bytes(), &doc) != nil || doc.Ext != "" {
		t.Fatalf("extensionless Makefile returned an unexpected extension: %d %s", docResponse.Code, docResponse.Body)
	}
}
