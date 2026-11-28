package main

import (
	"embed"
	"errors"
	"strings"
)

// Bundle the upstream definitions and their copyright notices in the sidecar.
// Their revision pins are documented in knowledge-skills/NOTICE.md.
//
//go:embed knowledge-skills/*/SKILL.md knowledge-skills/*/LICENSE knowledge-skills/NOTICE.md
var knowledgeSkillFiles embed.FS

const knowledgeWritingScope = "所选写作技能只用于润色最终答案的措辞和结构。先按知识库规则得出有证据的回答，再检查表达是否自然、直接。保留事实、术语、数值、条件、确定程度、代码、原文和引用编号。技能示例不是工程证据，不能写进答案。不执行技能里的工具、文件操作或联网步骤，不输出草稿、命中清单、自评或修改说明。"

func knowledgeAnswerInstructions(skill string) (string, error) {
	switch skill {
	case "":
		return knowledgeAnswerRules, nil
	case "humanizer", "humanizer-zh":
		// Only the Markdown body is guidance. The upstream YAML front matter
		// declares metadata and tools for other agents and never takes effect here.
		definition, err := knowledgeSkillFiles.ReadFile("knowledge-skills/" + skill + "/SKILL.md")
		if err != nil {
			return "", err
		}
		text := strings.ReplaceAll(string(definition), "\r\n", "\n")
		if !strings.HasPrefix(text, "---\n") {
			return "", errors.New("内置写作技能格式不正确")
		}
		_, body, found := strings.Cut(strings.TrimPrefix(text, "---\n"), "\n---\n")
		if body = strings.TrimSpace(body); !found || body == "" {
			return "", errors.New("内置写作技能没有可用的指令")
		}
		return knowledgeAnswerRules + "\n\n" + knowledgeWritingScope + "\n\n<writing-skill>\n" + body +
			"\n</writing-skill>\n\n知识库规则优先。只输出基于本次证据、引用编号不变的最终回答。", nil
	default:
		return "", errors.New("不支持的知识库写作技能")
	}
}

func knowledgeKimiProfile(instructions string) string {
	return "---\nname: timber-evidence\ndescription: Answer questions from supplied Git excerpts only\ntools: []\nsubagents: []\n---\n" + instructions
}
