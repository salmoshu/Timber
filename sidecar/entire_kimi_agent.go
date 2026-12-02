package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	kimiHookPayloadCap = 1 << 20
	kimiTranscriptCap  = 16 << 20
	kimiMessageCap     = 64 << 10
)

var kimiEntireSessionID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,160}$`)

// The installed agent is a copy of the sidecar, so the adapter is available
// for every platform Timber already ships, without Node or another download.
func isEntireKimiAgentExecutable(name string) bool {
	base := filepath.Base(name)
	if runtime.GOOS == "windows" {
		base = strings.TrimSuffix(strings.ToLower(base), ".exe")
	}
	return base == "entire-agent-"+entireKimiAgent
}

func entireKimiSessionDir(state, root string) string {
	return filepath.Join(state, "sessions", entireKimiRepoKey(root))
}

func entireKimiSessionFile(dir, id string) (string, error) {
	if !kimiEntireSessionID.MatchString(id) {
		return "", errors.New("invalid Kimi Code session ID")
	}
	return filepath.Join(dir, id+".jsonl"), nil
}

type entireKimiHookPayload struct {
	Event          string          `json:"hook_event_name"`
	ID             string          `json:"session_id"`
	Cwd            string          `json:"cwd"`
	Prompt         json.RawMessage `json:"prompt"`
	Model          json.RawMessage `json:"model"`
	Response       string          `json:"response_text"`
	TurnID         json.RawMessage `json:"turn_id"`
	Step           int             `json:"step"`
	TranscriptPath string          `json:"transcript_path"`
	RecordedStop   bool            `json:"timber_recorded_stop"`
}

func readKimiBounded(in io.Reader, limit int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(in, limit+1))
	if err == nil && int64(len(data)) > limit {
		err = errors.New("Kimi Code hook data exceeds size limit")
	}
	return data, err
}

func matchEntireKimiHook(event string) (string, int) {
	for _, item := range kimiEntireHookNames {
		if event == item.event {
			return item.verb, item.kind
		}
	}
	return "", 0
}

func readEntireKimiPayload(in io.Reader) ([]byte, entireKimiHookPayload, error) {
	data, err := readKimiBounded(in, kimiHookPayloadCap)
	var payload entireKimiHookPayload
	if err != nil {
		return nil, payload, err
	}
	if json.Unmarshal(data, &payload) != nil || !kimiEntireSessionID.MatchString(payload.ID) {
		return nil, payload, errors.New("invalid Kimi Code hook payload")
	}
	return data, payload, nil
}

func entireKimiCwdMatches(cwd, root string) bool {
	path, err := canonicalEntirePath(cwd)
	if err != nil {
		return false
	}
	rel, err := filepath.Rel(root, path)
	return err == nil && filepath.IsLocal(rel)
}

// A user-level Kimi hook runs in every project. Check the working directory
// and its private, explicit Timber opt-in before reading any event content.
func captureEntireKimi(ctx context.Context, in io.Reader) error {
	cwd, err := os.Getwd()
	if err != nil {
		return nil
	}
	dir, err := entireRepoRoot(ctx, cwd)
	if err != nil {
		return nil
	}
	root, err := canonicalEntirePath(dir)
	if err != nil {
		return nil
	}
	path, err := getEntireKimiPaths()
	if err != nil {
		return nil
	}
	grant, enabled := readEntireKimiGrant(path.stateDir(), root)
	if !enabled || !sameEntirePath(path.home, grant.KimiHome) {
		return nil
	}
	if common, err := entireGitCommonDir(ctx, root); err != nil || !sameEntirePath(common, grant.Common) {
		return nil
	}
	raw, payload, err := readEntireKimiPayload(in)
	if err != nil {
		return err
	}
	verb, _ := matchEntireKimiHook(payload.Event)
	if verb == "" || !entireKimiCwdMatches(payload.Cwd, root) {
		return nil
	}
	if verb == "stop" {
		raw = prepareEntireKimiStop(raw, path.stateDir(), grant, payload)
	}
	cmd := exec.CommandContext(ctx, grant.Entire, "hooks", entireKimiAgent, verb)
	cmd.Dir, cmd.Stdin, cmd.Stdout, cmd.Stderr = root, bytes.NewReader(raw), io.Discard, io.Discard
	cmd.Env = withAiCliPath(cmd.Environ(), filepath.Dir(path.bridge))
	hideWindow(cmd)
	return cmd.Run()
}

func entireKimiLocalCaptureEnabled(root string) bool {
	dir := filepath.Join(root, ".entire")
	if info, err := os.Lstat(dir); err != nil || !info.IsDir() {
		return false
	}
	for _, name := range []string{"settings.local.json", "settings.json"} {
		data, _, err := readEntireLocalFile(filepath.Join(dir, name), 1<<20)
		if err != nil {
			return false
		}
		if data == nil {
			continue
		}
		var settings struct {
			Enabled *bool `json:"enabled"`
		}
		if json.Unmarshal(data, &settings) != nil {
			return false
		}
		if settings.Enabled != nil {
			return *settings.Enabled
		}
	}
	return false
}

// Kimi's print mode can exit and terminate the hook's process group before
// Entire processes the Stop event. Save the reply first, but only for a
// session whose prompt Entire has already started tracking in this repository.
func prepareEntireKimiStop(raw []byte, state string, grant entireKimiGrant, payload entireKimiHookPayload) []byte {
	file, err := entireKimiSessionFile(entireKimiSessionDir(state, grant.Root), payload.ID)
	if err != nil || !entireKimiLocalCaptureEnabled(grant.Root) {
		return raw
	}
	if info, err := os.Lstat(file); err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
		return raw
	}
	answer := entireKimiReply(grant.KimiHome, payload)
	if answer == "" || appendEntireKimiTranscript(file, "assistant", answer) != nil {
		return raw
	}
	var event map[string]json.RawMessage
	if json.Unmarshal(raw, &event) != nil {
		return raw
	}
	event["response_text"], _ = json.Marshal(answer)
	event["timber_recorded_stop"] = json.RawMessage("true")
	out, _ := json.Marshal(event)
	return out
}

func entireKimiText(value json.RawMessage) string {
	var text string
	if json.Unmarshal(value, &text) == nil {
		return text
	}
	var parts []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if json.Unmarshal(value, &parts) != nil {
		return ""
	}
	var out strings.Builder
	for _, part := range parts {
		if part.Type == "text" && part.Text != "" {
			if out.Len() > 0 {
				out.WriteByte('\n')
			}
			out.WriteString(part.Text)
		}
	}
	return out.String()
}

func limitKimiText(text string) string {
	if len(text) <= kimiMessageCap {
		return text
	}
	cut := kimiMessageCap
	for cut > 0 && !utf8.RuneStart(text[cut]) {
		cut--
	}
	return text[:cut]
}

func appendEntireKimiTranscript(file, role, text string) error {
	if err := os.MkdirAll(filepath.Dir(file), 0o700); err != nil {
		return err
	}
	if info, err := os.Lstat(file); err == nil && !info.Mode().IsRegular() {
		return errors.New("invalid Kimi Code transcript target")
	}
	f, err := os.OpenFile(file, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	if role == "" || text == "" {
		return nil
	}
	// Entire's generic JSONL compactor reads text blocks from message.content.
	// Keep prompts and replies as text blocks without copying Kimi's private
	// reasoning, raw tool results or attachments into the checkpoint.
	message, err := json.Marshal(map[string]any{
		"type": role, "timestamp": time.Now().UTC().Format(time.RFC3339Nano),
		"message": map[string]any{
			"role": role, "content": []map[string]string{{"type": "text", "text": text}},
		},
	})
	if err != nil {
		return err
	}
	info, err := f.Stat()
	if err != nil {
		return err
	}
	if info.Size()+int64(len(message))+1 > kimiTranscriptCap {
		return nil
	}
	_, err = f.Write(append(message, '\n'))
	return err
}

func entireKimiTurnID(value json.RawMessage) string {
	var text string
	if json.Unmarshal(value, &text) == nil {
		return text
	}
	var number json.Number
	if json.Unmarshal(value, &number) == nil {
		return number.String()
	}
	return ""
}

func entireKimiReply(home string, payload entireKimiHookPayload) string {
	if payload.Response != "" {
		return limitKimiText(payload.Response)
	}
	return entireKimiWireAnswer(home, payload)
}

// Some Kimi Code 2.x builds send Stop's turn/step but omit response_text.
// Recover just the final step's visible text from the main agent's wire log.
func entireKimiWireAnswer(home string, payload entireKimiHookPayload) string {
	turnID := entireKimiTurnID(payload.TurnID)
	if turnID == "" || payload.Step < 1 {
		return ""
	}
	sessions, err := canonicalEntirePath(filepath.Join(home, "sessions"))
	if err != nil {
		return ""
	}
	verified := func(path string) (string, bool) {
		real, err := canonicalEntirePath(path)
		if err != nil {
			return "", false
		}
		rel, err := filepath.Rel(sessions, real)
		if err != nil || !filepath.IsLocal(rel) {
			return "", false
		}
		parts := strings.Split(filepath.ToSlash(rel), "/")
		if len(parts) != 5 || parts[1] != payload.ID || parts[2] != "agents" || parts[3] != "main" || parts[4] != "wire.jsonl" {
			return "", false
		}
		info, err := os.Stat(real)
		return real, err == nil && info.Mode().IsRegular()
	}
	wire, found := verified(payload.TranscriptPath)
	if !found {
		dir, err := os.Open(sessions)
		if err != nil {
			return ""
		}
		defer dir.Close()
		// Test just one fixed path per workspace, without walking sessions.
		entries, _ := dir.ReadDir(2048)
		for _, item := range entries {
			if !item.IsDir() {
				continue
			}
			if path, ok := verified(filepath.Join(sessions, item.Name(), payload.ID, "agents", "main", "wire.jsonl")); ok {
				if wire != "" {
					return "" // Don't guess between duplicate session IDs.
				}
				wire = path
			}
		}
	}
	if wire == "" {
		return ""
	}
	file, err := os.Open(wire)
	if err != nil {
		return ""
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return ""
	}
	offset := max(0, info.Size()-kimiTranscriptCap)
	if _, err := file.Seek(offset, io.SeekStart); err != nil {
		return ""
	}
	scanner := bufio.NewScanner(io.LimitReader(file, kimiTranscriptCap))
	scanner.Buffer(make([]byte, 16<<10), 2<<20)
	if offset > 0 {
		scanner.Scan() // The tail may begin in the middle of a JSON record.
	}
	var reply strings.Builder
	for scanner.Scan() {
		line := scanner.Bytes()
		if !bytes.Contains(line, []byte(`"content.part"`)) {
			continue
		}
		var row struct {
			Type    string `json:"type"`
			AgentID string `json:"agentId"`
			Event   struct {
				Type   string          `json:"type"`
				TurnID json.RawMessage `json:"turnId"`
				Step   int             `json:"step"`
				Part   struct {
					Type string `json:"type"`
					Text string `json:"text"`
				} `json:"part"`
			} `json:"event"`
		}
		if json.Unmarshal(line, &row) != nil || row.Type != "context.append_loop_event" || row.AgentID != "main" ||
			row.Event.Type != "content.part" || entireKimiTurnID(row.Event.TurnID) != turnID || row.Event.Step != payload.Step ||
			row.Event.Part.Type != "text" || row.Event.Part.Text == "" {
			continue
		}
		if reply.Len() > 0 {
			reply.WriteByte('\n')
		}
		reply.WriteString(limitKimiText(row.Event.Part.Text))
		if reply.Len() >= kimiMessageCap {
			break
		}
	}
	return limitKimiText(reply.String())
}

func parseEntireKimiHook(root, state, expectedVerb string, in io.Reader) (any, error) {
	grant, enabled := readEntireKimiGrant(state, root)
	if !enabled || expectedVerb == "timber-probe" {
		return nil, nil
	}
	_, payload, err := readEntireKimiPayload(in)
	if err != nil {
		return nil, err
	}
	verb, event := matchEntireKimiHook(payload.Event)
	if event == 0 || verb != expectedVerb || !entireKimiCwdMatches(payload.Cwd, root) {
		return nil, nil
	}
	file, err := entireKimiSessionFile(entireKimiSessionDir(state, root), payload.ID)
	if err != nil {
		return nil, err
	}
	prompt := limitKimiText(entireKimiText(payload.Prompt))
	answer := ""
	role, content := "", ""
	switch payload.Event {
	case "UserPromptSubmit":
		role, content = "user", prompt
	case "Stop":
		answer = entireKimiReply(grant.KimiHome, payload)
		if !payload.RecordedStop {
			role, content = "assistant", answer
		}
	}
	if err := appendEntireKimiTranscript(file, role, content); err != nil {
		return nil, err
	}
	return map[string]any{
		"type": event, "session_id": payload.ID, "session_ref": file,
		"prompt": prompt, "response_message": answer, "model": limitKimiText(entireKimiText(payload.Model)),
	}, nil
}

type entireKimiProtocolSession struct {
	ID         string `json:"session_id"`
	Agent      string `json:"agent_name"`
	Root       string `json:"repo_path"`
	Ref        string `json:"session_ref"`
	StartTime  string `json:"start_time"`
	NativeData []byte `json:"native_data"`
}

func entireKimiConfigured(path entireKimiPaths, root string) bool {
	if grant, enabled := readEntireKimiGrant(path.stateDir(), root); !enabled || !sameEntirePath(path.home, grant.KimiHome) {
		return false
	}
	raw, _, err := readEntireLocalFile(path.config, kimiConfigCap)
	if err != nil {
		return false
	}
	updated, err := planEntireKimiHooks(raw, path.command)
	return err == nil && updated == nil
}

func runEntireKimiAgent(args []string, in io.Reader, out io.Writer) error {
	if len(args) == 0 {
		return errors.New("expected Entire agent command")
	}
	option := func(key string) string {
		for i := 1; i+1 < len(args); i++ {
			if args[i] == key {
				return args[i+1]
			}
		}
		return ""
	}
	encode := json.NewEncoder(out).Encode
	switch args[0] {
	case "capture":
		ctx, cancel := context.WithTimeout(context.Background(), 21*time.Second)
		defer cancel()
		return captureEntireKimi(ctx, in)
	case "info":
		names := []string{"timber-probe"}
		for _, entry := range kimiEntireHookNames {
			names = append(names, entry.verb)
		}
		return encode(map[string]any{
			"protocol_version": 1, "name": entireKimiAgent, "type": "Kimi Code",
			"description": "Timber integration for Kimi Code sessions",
			"hook_names":  names, "capabilities": map[string]bool{"hooks": true},
		})
	case "detect":
		return encode(map[string]bool{"present": detectNamedAiCli("kimi") != nil})
	case "chunk-transcript":
		size, err := strconv.Atoi(option("--max-size"))
		if err != nil || size < 1 {
			return errors.New("invalid Entire chunk size")
		}
		data, err := readKimiBounded(in, kimiTranscriptCap)
		if err != nil {
			return err
		}
		chunks := make([][]byte, 0)
		for len(data) > 0 {
			n := min(size, len(data))
			chunks = append(chunks, data[:n])
			data = data[n:]
		}
		return encode(map[string]any{"chunks": chunks})
	case "reassemble-transcript":
		data, err := readKimiBounded(in, kimiTranscriptCap*2)
		if err != nil {
			return err
		}
		var input struct{ Chunks [][]byte }
		if err := json.Unmarshal(data, &input); err != nil {
			return err
		}
		_, err = out.Write(bytes.Join(input.Chunks, nil))
		return err
	case "format-resume-command":
		id := option("--session-id")
		if !kimiEntireSessionID.MatchString(id) {
			return errors.New("invalid Kimi Code session ID")
		}
		return encode(map[string]string{"command": "kimi --session " + id})
	case "get-session-id":
		var input entireKimiProtocolSession
		data, err := readKimiBounded(in, kimiHookPayloadCap)
		if err != nil {
			return err
		}
		if json.Unmarshal(data, &input) != nil || !kimiEntireSessionID.MatchString(input.ID) {
			return errors.New("invalid Kimi Code session ID")
		}
		return encode(map[string]string{"session_id": input.ID})
	}
	root, err := canonicalEntirePath(os.Getenv("ENTIRE_REPO_ROOT"))
	if err != nil {
		if args[0] == "are-hooks-installed" {
			return encode(map[string]bool{"installed": false})
		}
		return err
	}
	path, err := getEntireKimiPaths()
	if err != nil {
		return err
	}
	dir := entireKimiSessionDir(path.stateDir(), root)
	switch args[0] {
	case "are-hooks-installed":
		return encode(map[string]bool{"installed": entireKimiConfigured(path, root)})
	case "install-hooks":
		if !entireKimiConfigured(path, root) {
			return errors.New("enable Kimi Code for this repository in Timber")
		}
		return encode(map[string]int{"hooks_installed": 0})
	case "uninstall-hooks":
		// The shared notification stays installed but becomes inert here. Other
		// repositories and the user's Kimi Code hooks are not changed.
		err := os.Remove(entireKimiGrantPath(path.stateDir(), root))
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	case "parse-hook":
		event, err := parseEntireKimiHook(root, path.stateDir(), option("--hook"), in)
		if err != nil {
			return err
		}
		return encode(event)
	case "get-session-dir":
		return encode(map[string]string{"session_dir": dir})
	case "resolve-session-file":
		if requested := option("--session-dir"); requested != "" && !sameEntirePath(requested, dir) {
			return errors.New("unexpected Kimi Code transcript directory")
		}
		file, err := entireKimiSessionFile(dir, option("--session-id"))
		if err != nil {
			return err
		}
		return encode(map[string]string{"session_file": file})
	case "read-transcript":
		ref := option("--session-ref")
		id := strings.TrimSuffix(filepath.Base(ref), ".jsonl")
		file, err := entireKimiSessionFile(dir, id)
		if err != nil || !sameEntirePath(ref, file) {
			return errors.New("unexpected Kimi Code transcript path")
		}
		raw, _, err := readEntireLocalFile(file, kimiTranscriptCap)
		if err != nil {
			return err
		}
		if raw == nil {
			return os.ErrNotExist
		}
		_, err = out.Write(raw)
		return err
	case "read-session", "write-session":
		var session entireKimiProtocolSession
		data, err := readKimiBounded(in, kimiTranscriptCap*2)
		if err != nil {
			return err
		}
		if err := json.Unmarshal(data, &session); err != nil {
			return err
		}
		file, err := entireKimiSessionFile(dir, session.ID)
		if err != nil {
			return err
		}
		if args[0] == "write-session" {
			if len(session.NativeData) > kimiTranscriptCap {
				return errors.New("Kimi Code transcript exceeds size limit")
			}
			return writeEntirePrivateFile(file, 0o600, session.NativeData)
		}
		raw, _, err := readEntireLocalFile(file, kimiTranscriptCap)
		if err != nil {
			return err
		}
		if raw == nil {
			return os.ErrNotExist
		}
		return encode(entireKimiProtocolSession{session.ID, entireKimiAgent, root, file,
			time.Now().UTC().Format(time.RFC3339), raw})
	default:
		return fmt.Errorf("unsupported Entire agent command %q", args[0])
	}
}
