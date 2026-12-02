package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
	"unicode"
)

const modelLimit = 2000

var modelProbeSlots = make(chan struct{}, 4)

type aiModel struct {
	ID      string `json:"id"`
	Label   string `json:"label"`
	Default bool   `json:"default,omitempty"`
}

type aiModelCatalog struct {
	Models []aiModel `json:"models"`
}

func cleanModels(models []aiModel) []aiModel {
	out := make([]aiModel, 0, min(len(models), modelLimit))
	seen := make(map[string]bool)
	for _, model := range models {
		model.ID, model.Label = strings.TrimSpace(model.ID), strings.TrimSpace(model.Label)
		if model.ID == "" || len(model.ID) > 400 || strings.ContainsFunc(model.ID, unicode.IsControl) || seen[model.ID] {
			continue
		}
		if model.Label == "" || len(model.Label) > 400 || strings.ContainsFunc(model.Label, unicode.IsControl) {
			model.Label = model.ID
		}
		seen[model.ID] = true
		out = append(out, model)
		if len(out) == modelLimit {
			break
		}
	}
	return out
}

func compatibleModels(ctx context.Context, cfg aiConfig) ([]aiModel, error) {
	endpoint, err := url.Parse(strings.TrimSpace(cfg.BaseURL))
	if err != nil || endpoint == nil || endpoint.Host == "" || endpoint.User != nil || endpoint.Fragment != "" ||
		(endpoint.Scheme != "https" && endpoint.Scheme != "http") || strings.TrimSpace(cfg.APIKey) == "" {
		return nil, errors.New("请先填写有效的兼容 API 地址和密钥")
	}
	path := strings.TrimRight(endpoint.Path, "/")
	if !strings.HasSuffix(path, "/models") {
		endpoint.Path = strings.TrimSuffix(path, "/chat/completions") + "/models"
	}
	endpoint.RawPath = ""
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint.String(), nil)
	if err != nil {
		return nil, errors.New("模型接口地址无效")
	}
	request.Header.Set("Authorization", "Bearer "+strings.TrimSpace(cfg.APIKey))
	request.Header.Set("Accept", "application/json")
	client := &http.Client{CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }}
	response, err := client.Do(request)
	if err != nil {
		return nil, errors.New("无法连接兼容 API 的模型列表接口")
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("模型列表接口未返回可用结果（HTTP %d）", response.StatusCode)
	}
	var result struct {
		Data []struct {
			ID   string `json:"id"`
			Name string `json:"display_name"`
		} `json:"data"`
	}
	if json.NewDecoder(io.LimitReader(response.Body, 4<<20)).Decode(&result) != nil || result.Data == nil {
		return nil, errors.New("兼容 API 没有返回可识别的模型列表")
	}
	models := make([]aiModel, 0, len(result.Data))
	for _, entry := range result.Data {
		models = append(models, aiModel{ID: entry.ID, Label: entry.Name})
	}
	return models, nil
}

type modelRPC struct {
	lines *bufio.Scanner
	write *json.Encoder
	id    int
}

func (rpc *modelRPC) request(method string, params any, result any) error {
	rpc.id++
	if err := rpc.write.Encode(map[string]any{"jsonrpc": "2.0", "id": rpc.id, "method": method, "params": params}); err != nil {
		return err
	}
	for count := 0; count < 1500 && rpc.lines.Scan(); count++ {
		var message struct {
			ID     json.RawMessage `json:"id"`
			Result json.RawMessage `json:"result"`
			Error  json.RawMessage `json:"error"`
		}
		if json.Unmarshal(rpc.lines.Bytes(), &message) != nil || string(message.ID) != strconv.Itoa(rpc.id) {
			continue
		}
		if len(message.Error) > 0 && string(message.Error) != "null" {
			return fmt.Errorf("CLI 不支持或拒绝了 %s 请求", method)
		}
		if result == nil {
			return nil
		}
		return json.Unmarshal(message.Result, result)
	}
	return fmt.Errorf("CLI 没有返回 %s 响应", method)
}

func initializeCodexRPC(rpc *modelRPC) (string, error) {
	var response struct {
		Home string `json:"codexHome"`
	}
	if err := rpc.request("initialize", map[string]any{
		"clientInfo":   map[string]string{"name": "timber", "title": "Timber", "version": version},
		"capabilities": map[string]bool{"experimentalApi": true},
	}, &response); err != nil {
		return "", err
	}
	return response.Home, rpc.write.Encode(map[string]any{"jsonrpc": "2.0", "method": "initialized"})
}

func codexModelCatalog(rpc *modelRPC) ([]aiModel, error) {
	if _, err := initializeCodexRPC(rpc); err != nil {
		return nil, err
	}
	var models []aiModel
	cursors := map[string]bool{}
	params := map[string]any{"limit": 100, "includeHidden": false}
	for len(cursors) < 20 {
		var page struct {
			Data []struct {
				ID          string `json:"id"`
				Model       string `json:"model"`
				DisplayName string `json:"displayName"`
				Default     bool   `json:"isDefault"`
				Hidden      bool   `json:"hidden"`
			} `json:"data"`
			Cursor string `json:"nextCursor"`
		}
		if err := rpc.request("model/list", params, &page); err != nil {
			if len(models) != 0 {
				return models, nil
			}
			return nil, err
		}
		for _, item := range page.Data {
			if item.Hidden {
				continue
			}
			id := item.Model
			if id == "" {
				id = item.ID
			}
			models = append(models, aiModel{ID: id, Label: item.DisplayName, Default: item.Default})
		}
		if page.Cursor == "" || len(page.Cursor) > 2048 || cursors[page.Cursor] || len(models) >= modelLimit {
			break
		}
		cursors[page.Cursor] = true
		params["cursor"] = page.Cursor
	}
	return models, nil
}

type kimiACPOption struct {
	Value   string          `json:"value"`
	Name    string          `json:"name"`
	Options []kimiACPOption `json:"options"`
}

func kimiModelCatalog(rpc *modelRPC, directory string) ([]aiModel, error) {
	if err := rpc.request("initialize", map[string]any{
		"protocolVersion": 1, "clientCapabilities": map[string]any{},
		"clientInfo": map[string]string{"name": "timber", "title": "Timber", "version": version},
	}, nil); err != nil {
		return nil, err
	}
	var session struct {
		ConfigOptions []struct {
			ID       string          `json:"id"`
			Category string          `json:"category"`
			Current  string          `json:"currentValue"`
			Options  []kimiACPOption `json:"options"`
		} `json:"configOptions"`
		Models struct {
			Current   string `json:"currentModelId"`
			Available []struct {
				ID   string `json:"modelId"`
				Name string `json:"name"`
			} `json:"availableModels"`
		} `json:"models"`
	}
	if err := rpc.request("session/new", map[string]any{"cwd": directory, "mcpServers": []any{}}, &session); err != nil {
		return nil, err
	}
	models := []aiModel{}
	var collect func([]kimiACPOption, string, int)
	collect = func(options []kimiACPOption, current string, depth int) {
		if depth > 8 {
			return
		}
		for _, option := range options {
			if len(models) >= modelLimit {
				return
			}
			if option.Value != "" {
				models = append(models, aiModel{ID: option.Value, Label: option.Name, Default: option.Value == current})
			}
			collect(option.Options, current, depth+1)
		}
	}
	for _, field := range session.ConfigOptions {
		if field.Category == "model" || field.ID == "model" {
			collect(field.Options, field.Current, 0)
		}
	}
	for _, model := range session.Models.Available {
		models = append(models, aiModel{ID: model.ID, Label: model.Name, Default: model.ID == session.Models.Current})
	}
	return models, nil
}

func cliModels(ctx context.Context, cli *aiCli) ([]aiModel, error) {
	dir, err := os.MkdirTemp("", "timber-model-catalog-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	if cli.name == "kimi" {
		return withAiCLIRPC(ctx, cli, dir, []string{"acp"}, func(rpc *modelRPC) ([]aiModel, error) {
			return kimiModelCatalog(rpc, dir)
		})
	}
	return withAiCLIRPC(ctx, cli, dir, []string{"app-server"}, codexModelCatalog)
}

func withAiCLIRPC[T any](ctx context.Context, cli *aiCli, dir string, args []string, use func(*modelRPC) (T, error)) (T, error) {
	var zero T
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	cmd := wrapCmd(ctx, cli.path, args...)
	cmd.Dir, cmd.Env, cmd.Stderr = dir, aiCliEnv(cli), io.Discard
	prepTreeCmd(cmd)
	cmd.Cancel = func() error { return killTree(cmd) }
	cmd.WaitDelay = 2 * time.Second
	input, err := cmd.StdinPipe()
	if err != nil {
		return zero, err
	}
	output, err := cmd.StdoutPipe()
	if err != nil {
		return zero, err
	}
	if err := cmd.Start(); err != nil {
		return zero, err
	}
	defer func() { cancel(); _ = input.Close(); _ = cmd.Wait() }()
	scanner := bufio.NewScanner(output)
	scanner.Buffer(make([]byte, 4096), 2<<20)
	rpc := &modelRPC{lines: scanner, write: json.NewEncoder(input)}
	return use(rpc)
}

func (s *server) handleAiModels(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 16<<10)
	var input struct {
		Agent string   `json:"agent"`
		AI    aiConfig `json:"ai"`
	}
	if readJSON(r, &input) != nil {
		writeError(w, http.StatusBadRequest, "无效的模型列表请求")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	select {
	case modelProbeSlots <- struct{}{}:
		defer func() { <-modelProbeSlots }()
	case <-ctx.Done():
		writeError(w, http.StatusServiceUnavailable, "模型列表暂时繁忙")
		return
	}
	var models []aiModel
	var err error
	switch input.Agent {
	case "api":
		models, err = compatibleModels(ctx, input.AI)
	case "codex", "kimi":
		cli := detectNamedAiCli(input.Agent)
		if cli == nil {
			writeError(w, http.StatusNotFound, "所选环境未安装该 CLI")
			return
		}
		models, err = cliModels(ctx, cli)
		if err != nil {
			err = errors.New("CLI 暂未提供模型列表，可在 AI 设置中添加模型")
		}
	default:
		writeError(w, http.StatusBadRequest, "不支持的模型来源")
		return
	}
	if err != nil {
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, aiModelCatalog{Models: cleanModels(models)})
}
