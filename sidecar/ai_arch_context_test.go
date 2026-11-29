package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestArchitectureOptimizeStreamsSourceBeforeWaitingForModel(t *testing.T) {
	root := t.TempDir()
	putArchFixture(t, root, "app/main.cpp", "#include \"../core/gap_filter.hpp\"\nint main() { return 0; }\n")
	putArchFixture(t, root, "core/gap_filter.hpp", "class GapFilter {\n  bool resetAfterGap(double elapsed);\n};\n")
	putArchFixture(t, root, "core/gap_filter.cpp", "#include \"gap_filter.hpp\"\nbool GapFilter::resetAfterGap(double elapsed) {\n  return elapsed > 3.7; // PRIVATE_IMPLEMENTATION_MARKER\n}\n")
	putArchFixture(t, root, "tests/gap_filter_test.cpp", "int main() { return 0; }\n")
	s, mux, id := newTestAPI(t, root)
	prompts := make(chan string, 1)
	allowResult := make(chan struct{})
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			Messages []struct{ Content string }
		}
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil || len(request.Messages) == 0 {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		prompts <- request.Messages[0].Content
		select {
		case <-r.Context().Done():
			return
		case <-allowResult:
		}
		const spec = `{"diagram_type":"architecture","components":[{"id":"gap-filter","type":"backend"}]}`
		_ = json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{"message": map[string]string{"content": spec}}}})
	}))
	defer provider.Close()
	service := httptest.NewServer(mux)
	defer service.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	body, err := json.Marshal(aiArchRequest{
		Action: "optimize", Ref: "HEAD", Prompt: "重点说明 resetAfterGap", Agent: "api", Stream: true,
		AI: aiConfig{BaseURL: provider.URL, APIKey: "test-key", Model: "test-model"},
	})
	if err != nil {
		t.Fatal(err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, service.URL+"/api/projects/"+id+"/ai/arch", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("X-Timber-Token", s.token)
	resp, err := service.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(resp.Header.Get("Content-Type"), "application/x-ndjson") {
		t.Fatalf("unexpected stream response: %s %v", resp.Status, resp.Header)
	}
	var source *archSpec
	var result *aiArchResponse
	scan := bufio.NewScanner(resp.Body)
	for scan.Scan() {
		var event struct {
			Event  string
			Spec   *archSpec
			Result *aiArchResponse
		}
		if err := json.Unmarshal(scan.Bytes(), &event); err != nil {
			t.Fatal(err)
		}
		switch event.Event {
		case "source":
			source = event.Spec
			if source == nil || source.DiagramType != "architecture" || len(source.Components) != 3 || len(source.Connections) != 1 {
				t.Fatalf("source preview missed modules or the include relationship: %+v", source)
			}
			select {
			case prompt := <-prompts:
				for _, fact := range []string{"app/main.cpp", "core/gap_filter.cpp", "GapFilter", "resetAfterGap", `"app" → "core"`} {
					if !strings.Contains(prompt, fact) {
						t.Errorf("C++ evidence missing %q", fact)
					}
				}
				if strings.Contains(prompt, "PRIVATE_IMPLEMENTATION_MARKER") {
					t.Error("compatibility API received source bodies")
				}
			case <-ctx.Done():
				t.Fatal("model call never started after source preview")
			}
			close(allowResult)
		case "result":
			result = event.Result
		}
	}
	if scan.Err() != nil || source == nil || result == nil || !result.Ok {
		t.Fatalf("expected source preview followed by AI result: source=%v result=%v scan=%v", source != nil, result, scan.Err())
	}
}

func TestArchitectureEvidencePrioritizesImplementationAndHonorsBudget(t *testing.T) {
	root := t.TempDir()
	putArchFixture(t, root, "core/aa_test.cpp", "int main() { return 0; }\n")
	putArchFixture(t, root, "core/filter.cpp", "bool GapFilter::resetAfterGap() { return true; }\n")
	putArchFixture(t, root, "core/filter.hpp", "class GapFilter {};\n")
	for i := 0; i < 22; i++ {
		dir := "module-" + strings.Repeat("层", 30) + itoa(i)
		putArchFixture(t, root, dir+"/index.ts", "export function index() {}\n")
	}
	p := &Project{Path: root, Name: "evidence fixtures"}
	a, err := analyzeArchSources(context.Background(), p, archTarget{fromDisk: true})
	if err != nil {
		t.Fatal(err)
	}
	const budget = 3 << 10
	evidence := buildAiArchEvidence(p, a, "重点说明 resetAfterGap", budget)
	if len(evidence) > budget || !strings.Contains(evidence, "core/filter.cpp") || !strings.Contains(evidence, "resetAfterGap") {
		t.Fatalf("bounded evidence lost the focused implementation or exceeded the budget: %d bytes\n%s", len(evidence), evidence)
	}
	if strings.Contains(evidence, "core/aa_test.cpp") {
		t.Fatalf("a test entry displaced implementation evidence: %s", evidence)
	}
}
