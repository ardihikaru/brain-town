package aicompany

import (
	"reflect"
	"strings"
	"testing"
)

func TestCleanRequired(t *testing.T) {
	ok := map[string]any{"service": "tts", "request": "k3j9x2", "status": "ok"}
	with := func(k string, v any) map[string]any {
		m := map[string]any{}
		for a, b := range ok {
			m[a] = b
		}
		if v == nil {
			delete(m, k)
		} else {
			m[k] = v
		}
		return m
	}
	cases := []struct {
		name, typ string
		in        map[string]any
		field     string
	}{
		{"missing service", "ai.request.started", with("service", nil), "data.service"},
		{"bad service", "ai.request.started", with("service", "llm"), "data.service"},
		{"service wrong type", "ai.request.started", with("service", 3), "data.service"},
		{"missing request", "ai.request.started", with("request", nil), "data.request"},
		{"request with space", "ai.request.started", with("request", "a b"), "data.request"},
		{"request slash", "ai.request.started", with("request", "a/b"), "data.request"},
		{"request 65", "ai.request.started", with("request", strings.Repeat("a", 65)), "data.request"},
		{"request blank", "ai.request.started", with("request", "  "), "data.request"},
		{"service checked first", "ai.request.started", map[string]any{"service": "x", "request": "!"}, "data.service"},
		{"missing status", "ai.request.finished", with("status", nil), "data.status"},
		{"bad status", "ai.request.finished", with("status", "success"), "data.status"},
		{"status on started is fine", "", nil, ""},
	}
	for _, c := range cases {
		if c.field == "" {
			continue
		}
		_, err := Clean(c.typ, c.in)
		e, isErr := err.(Err)
		if !isErr || e.Field != c.field {
			t.Errorf("%s: %v, want field %s", c.name, err, c.field)
		}
	}
	// request: 64 chars and the full charset are fine; service/request are trimmed.
	out, err := Clean("ai.request.started", map[string]any{"service": " ai ", "request": strings.Repeat("A", 63) + "_"})
	if err != nil || out["service"] != "ai" || len(out["request"].(string)) != 64 {
		t.Fatalf("%v %v", out, err)
	}
	// status is not kept or required on started.
	out, err = Clean("ai.request.started", with("status", "bogus"))
	if err != nil || out["status"] != nil {
		t.Fatalf("started kept status: %v %v", out, err)
	}
	for _, s := range []string{"ok", "error", "rejected"} {
		if out, err := Clean("ai.request.finished", with("status", s)); err != nil || out["status"] != s {
			t.Fatalf("status %s: %v %v", s, out, err)
		}
	}
}

func TestCleanDuration(t *testing.T) {
	base := func(d any) map[string]any {
		return map[string]any{"service": "ai", "request": "r", "status": "ok", "durationMs": d}
	}
	for _, c := range []struct {
		in   any
		want any
	}{
		{0.0, 0.0}, {1840.4, 1840.0}, {1840.5, 1841.0}, {86400000.0, 86400000.0},
		{-1.0, nil}, {86400000.4, nil}, {86400001.0, nil}, {"12", nil}, {nil, nil}, {true, nil},
	} {
		out, err := Clean("ai.request.finished", base(c.in))
		if err != nil || out["durationMs"] != c.want {
			t.Errorf("durationMs %v: got %v (%v), want %v", c.in, out["durationMs"], err, c.want)
		}
	}
	// durationMs is not kept on started.
	out, _ := Clean("ai.request.started", map[string]any{"service": "ai", "request": "r", "durationMs": 5.0})
	if out["durationMs"] != nil {
		t.Fatalf("started kept durationMs: %v", out)
	}
}

func TestCleanOptional(t *testing.T) {
	get := func(k string, v any) any {
		out, err := Clean("ai.request.started", map[string]any{"service": "ai", "request": "r", k: v})
		if err != nil {
			t.Fatalf("%s=%v: optional field gave %v", k, v, err)
		}
		return out[k]
	}
	for _, v := range []string{"chat", "vision", "transcribe", "stream", "synthesize", "voice"} {
		if get("operation", v) != v {
			t.Errorf("operation %s dropped", v)
		}
	}
	for _, v := range []any{"Chat", "embed", "", 1} {
		if get("operation", v) != nil {
			t.Errorf("operation %v kept", v)
		}
	}
	for _, v := range []string{"claude", "minimax", "azure-1", "a.b_c", strings.Repeat("a", 32)} {
		if get("provider", v) != v {
			t.Errorf("provider %s dropped", v)
		}
	}
	for _, v := range []any{"Claude", "a b", "a:b", strings.Repeat("a", 33), "", 2} {
		if get("provider", v) != nil {
			t.Errorf("provider %v kept", v)
		}
	}
	for _, v := range []string{"claude-sonnet-5-5", "gpt-4o:latest", "org/Model_1.5", strings.Repeat("M", 64)} {
		if get("model", v) != v {
			t.Errorf("model %s dropped", v)
		}
	}
	for _, v := range []any{"a b", "m\nx", "é", strings.Repeat("a", 65), "", 2} {
		if get("model", v) != nil {
			t.Errorf("model %v kept", v)
		}
	}
}

func TestCleanDropsUnknownKeys(t *testing.T) {
	out, err := Clean("ai.request.finished", map[string]any{
		"service": "ai", "request": "r", "status": "error", "durationMs": 10.0,
		"prompt": "p", "messages": []any{}, "text": "t", "transcript": "x", "caller": "app", "user": "u",
		"ip": "1.2.3.4", "apiKey": "k", "error": "boom", "voice": "v1", "extra": 1,
	})
	want := map[string]any{"service": "ai", "request": "r", "status": "error", "durationMs": 10.0}
	if err != nil || !reflect.DeepEqual(out, want) {
		t.Fatalf("%v %v", out, err)
	}
}

func TestBuild(t *testing.T) {
	if !Types["ai.request.started"] || !Types["ai.request.finished"] || len(Types) != 2 {
		t.Fatalf("types %v", Types)
	}
}
