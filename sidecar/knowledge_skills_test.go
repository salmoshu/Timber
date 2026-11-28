package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestKnowledgeWritingSkillsAreEmbeddedAndScoped(t *testing.T) {
	for _, item := range []struct{ id, title string }{
		{"humanizer-zh", "# Humanizer-zh"},
		{"humanizer", "# Humanizer: remove AI writing patterns"},
	} {
		t.Run(item.id, func(t *testing.T) {
			instructions, err := knowledgeAnswerInstructions(item.id)
			if err != nil {
				t.Fatal(err)
			}
			for _, snippet := range []string{item.title, knowledgeAnswerRules, knowledgeWritingScope, "引用编号不变"} {
				if !strings.Contains(instructions, snippet) {
					t.Errorf("missing %q from the writing instructions", snippet)
				}
			}
			if strings.Contains(instructions, "allowed-tools:") || strings.Contains(instructions, "\nmetadata:\n") {
				t.Error("upstream agent metadata leaked into the interpretation of a writing skill")
			}
			license, err := knowledgeSkillFiles.ReadFile("knowledge-skills/" + item.id + "/LICENSE")
			if err != nil || !strings.Contains(string(license), "MIT License") {
				t.Fatalf("Bundled MIT license missing: %v", err)
			}
			input := knowledgeAnswerInput{Question: "定位阶段在哪里？"}
			for i := 0; i < 12; i++ {
				input.Evidence = append(input.Evidence, knowledgeAnswerEvidence{ProjectName: "RTK", Path: "src/epoch.cpp",
					Commit: strings.Repeat("a", 40), FirstLine: 4, LastLine: 5, Text: strings.Repeat("phasevalidationxyz ", 200)})
			}
			for _, provider := range []string{"api", "codex", "kimi"} {
				plain, plainCount := knowledgeAnswerPrompt(input, provider, knowledgeAnswerRules)
				prompt, styledCount := knowledgeAnswerPrompt(input, provider, instructions)
				if plainCount == 0 || styledCount != plainCount {
					t.Errorf("%s changed evidence count from %d to %d", provider, plainCount, styledCount)
				}
				if provider == "kimi" {
					if prompt != plain {
						t.Error("Kimi's argv must not contain the skill definition")
					}
					profile := knowledgeKimiProfile(instructions)
					if !strings.Contains(profile, "\ntools: []\nsubagents: []\n") || !strings.Contains(profile, item.title) {
						t.Error("Kimi's tool-free agent profile is missing the selected skill")
					}
				} else if !strings.HasPrefix(prompt, instructions) ||
					strings.TrimPrefix(prompt, instructions) != strings.TrimPrefix(plain, knowledgeAnswerRules) {
					t.Errorf("%s altered the query or citations when adding style guidance", provider)
				}
			}
		})
	}
}

func TestKnowledgeAnswerUsesOnlyTheRequestedWritingSkill(t *testing.T) {
	requests := make(chan string, 4)
	mock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Messages []struct {
				Content string `json:"content"`
			} `json:"messages"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || len(body.Messages) != 1 {
			http.Error(w, "invalid model request", 400)
			return
		}
		requests <- body.Messages[0].Content
		writeJSON(w, 200, map[string]any{"choices": []any{map[string]any{
			"message": map[string]string{"content": "历元对齐在该文件中实现 [1]。"},
		}}})
	}))
	defer mock.Close()
	s, mux, _ := newTestAPI(t, t.TempDir())
	input := knowledgeAnswerInput{
		Question: "历元对齐在哪？", Agent: "api",
		AI: aiConfig{BaseURL: mock.URL, APIKey: "local-test", Model: "fixture"},
		Evidence: []knowledgeAnswerEvidence{{ProjectName: "GNSS", Path: "align.go", Commit: strings.Repeat("0", 40),
			FirstLine: 3, LastLine: 3, Text: "func AlignEpoch() {}"}},
	}
	route := "/api/knowledge/answer"
	input.Skill = "../unrecognized-skill"
	knowledgeTestAPI[map[string]string](t, s, mux, "POST", route, input, 400)
	select {
	case <-requests:
		t.Fatal("unrecognized skill triggered a model call")
	default:
	}
	for _, test := range []struct{ skill, title string }{
		{"", ""},
		{"humanizer-zh", "# Humanizer-zh"},
		{"humanizer", "# Humanizer: remove AI writing patterns"},
	} {
		input.Skill = test.skill
		result := knowledgeTestAPI[struct {
			Answer string `json:"answer"`
			Skill  string `json:"skill"`
			Count  int    `json:"citationCount"`
		}](t, s, mux, "POST", route, input, 200)
		if result.Skill != test.skill || result.Count != 1 || !strings.Contains(result.Answer, "[1]") {
			t.Fatalf("incorrect skill or citation metadata: %+v", result)
		}
		prompt := <-requests
		if !strings.Contains(prompt, "func AlignEpoch() {}") {
			t.Fatal("preserved evidence is not present in model prompt")
		}
		if test.title == "" {
			if strings.Contains(prompt, "<writing-skill>") {
				t.Fatal("the writing skill is active by default")
			}
		} else if !strings.Contains(prompt, test.title) {
			t.Errorf("the model prompt is missing %q", test.title)
		}
	}
}
