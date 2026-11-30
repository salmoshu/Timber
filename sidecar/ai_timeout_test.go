package main

import (
	"encoding/json"
	"fmt"
	"testing"
	"time"
)

func TestAiArchGenerationTimeout(t *testing.T) {
	for _, tc := range []struct {
		name string
		body string
		want time.Duration
	}{
		{name: "older clients default to thirty minutes", body: `{"action":"optimize"}`, want: 30 * time.Minute},
		{name: "custom longer deadline", body: `{"action":"optimize","optimizeTimeoutMinutes":47}`, want: 47 * time.Minute},
		{name: "custom shorter deadline", body: `{"action":"optimize","optimizeTimeoutMinutes":1}`, want: time.Minute},
		{name: "invalid value falls back", body: `{"action":"optimize","optimizeTimeoutMinutes":-1}`, want: 30 * time.Minute},
		{name: "duration overflow falls back", body: `{"action":"optimize","optimizeTimeoutMinutes":9223372036854775807}`, want: 30 * time.Minute},
		{name: "question defaults to thirty", body: `{"action":"ask"}`, want: 30 * time.Minute},
		{name: "edit shares setting", body: `{"action":"edit","timeoutMinutes":47}`, want: 47 * time.Minute},
		{name: "question shares setting", body: `{"action":"ask","timeoutMinutes":1}`, want: time.Minute},
		{name: "common setting wins over old transport field", body: `{"action":"optimize","timeoutMinutes":23,"optimizeTimeoutMinutes":47}`, want: 23 * time.Minute},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var req aiArchRequest
			if err := json.Unmarshal([]byte(tc.body), &req); err != nil {
				t.Fatal(err)
			}
			got, message := req.generationTimeout()
			if got != tc.want {
				t.Errorf("timeout = %s, want %s", got, tc.want)
			}
			if req.Action == "optimize" {
				want := fmt.Sprintf("AI 生成超过 %d 分钟，源码图可继续查看", tc.want/time.Minute)
				if message != want {
					t.Errorf("timeout message = %q, want %q", message, want)
				}
			}
		})
	}
}
