package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
)

func TestCompatibleModelCatalog(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/redirect/models" {
			http.Redirect(w, r, "/v1/models", http.StatusFound)
			return
		}
		if r.Method != "GET" || r.URL.Path != "/v1/models" || r.Header.Get("Authorization") != "Bearer fixture-key" {
			t.Errorf("unexpected catalog request: %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		fmt.Fprint(w, `{"data":[{"id":"model-a","display_name":"Model A"},{"id":"model-a"},{"id":"model-b"},{"id":""}]}`)
	}))
	defer server.Close()
	for _, path := range []string{"/v1", "/v1/", "/v1/chat/completions", "/v1/models"} {
		models, err := compatibleModels(context.Background(), aiConfig{BaseURL: server.URL + path, APIKey: "fixture-key"})
		want := []aiModel{{ID: "model-a", Label: "Model A"}, {ID: "model-b", Label: "model-b"}}
		if err != nil || !reflect.DeepEqual(cleanModels(models), want) {
			t.Errorf("%s yielded %+v, %v", path, models, err)
		}
	}
	_, err := compatibleModels(context.Background(), aiConfig{BaseURL: server.URL + "/redirect", APIKey: "fixture-key"})
	if err == nil || !strings.Contains(err.Error(), "302") {
		t.Fatalf("the catalog followed a redirect: %v", err)
	}
}

func TestCodexModelCatalogPages(t *testing.T) {
	var sent bytes.Buffer
	rpc := &modelRPC{lines: bufio.NewScanner(strings.NewReader(`
{"id":1,"result":{}}
{"method":"some/notification"}
{"id":2,"result":{"data":[{"id":"a","model":"model-a","displayName":"Model A","isDefault":true},{"id":"ignored","hidden":true}],"nextCursor":"next"}}
{"id":3,"result":{"data":[{"id":"model-b"}],"nextCursor":null}}
`)), write: json.NewEncoder(&sent)}
	models, err := codexModelCatalog(rpc)
	want := []aiModel{{ID: "model-a", Label: "Model A", Default: true}, {ID: "model-b", Label: "model-b"}}
	if err != nil || !reflect.DeepEqual(cleanModels(models), want) || !strings.Contains(sent.String(), `"cursor":"next"`) {
		t.Fatalf("unexpected Codex catalog %+v error=%v messages=%s", models, err, &sent)
	}
}

func TestKimiModelCatalogConfigs(t *testing.T) {
	for _, session := range []string{
		`{"configOptions":[{"id":"selected","category":"model","currentValue":"kimi-fast","options":[{"options":[{"value":"kimi-fast","name":"Kimi Fast"}]}]}]}`,
		`{"models":{"currentModelId":"kimi-fast","availableModels":[{"modelId":"kimi-fast","name":"Kimi Fast"}]}}`,
	} {
		var sent bytes.Buffer
		rpc := &modelRPC{lines: bufio.NewScanner(strings.NewReader("{\"id\":1,\"result\":{}}\n" +
			`{"id":2,"result":` + session + "}\n")), write: json.NewEncoder(&sent)}
		models, err := kimiModelCatalog(rpc, t.TempDir())
		want := []aiModel{{ID: "kimi-fast", Label: "Kimi Fast", Default: true}}
		if err != nil || !reflect.DeepEqual(cleanModels(models), want) {
			t.Fatalf("unexpected Kimi catalog %+v, %v", models, err)
		}
	}
}
