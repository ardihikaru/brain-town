package admin_test

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/ardihikaru/brain-town/backend/internal/aicompany"
	"github.com/ardihikaru/brain-town/backend/internal/store"
	"github.com/ardihikaru/brain-town/backend/internal/visibility"
)

func aiBody(id, typ, data string) string {
	return `{"id":"` + id + `","type":"` + typ + `","at":"2026-12-01T08:00:00Z","data":` + data + `}`
}

func TestAIIngest(t *testing.T) {
	e := newEnv(t)
	e.login()
	id, tok := e.integration("ai", "AI Company")
	if !strings.HasPrefix(id, "ai-") {
		t.Fatalf("id %q", id)
	}
	path := "/ingest/ai/" + id
	started := aiBody("ai-tts-k1-s", "ai.request.started", `{"service":"tts","request":"k1","operation":"synthesize"}`)
	if c, _, b := e.do("POST", path, tok, started); c != 202 {
		t.Fatalf("accept %d %s", c, b)
	}
	if c, _, _ := e.do("POST", path, tok, started); c != 409 {
		t.Fatalf("dedupe %d", c)
	}
	if c, _, _ := e.do("POST", path, "bt_live_wrong", started); c != 401 {
		t.Fatalf("wrong token %d", c)
	}
	if c, _, _ := e.do("POST", "/ingest/ai/ai-unknown", tok, started); c != 401 {
		t.Fatalf("unknown integration %d", c)
	}
	_, qaTok := e.integration("qa", "QA x")
	if c, _, _ := e.do("POST", path, qaTok, started); c != 401 {
		t.Fatalf("token of another kind %d", c)
	}
	// An ai token does not open the animora door.
	if c, _, _ := e.do("POST", "/ingest/animora/"+id, tok, started); c != 401 {
		t.Fatalf("ai token on animora %d", c)
	}
	fin := aiBody("ai-tts-k1-f", "ai.request.finished", `{"service":"tts","request":"k1","status":"ok","durationMs":1840.6,"provider":"minimax","model":"speech-02","caller":"app","text":"hi"}`)
	if c, _, b := e.do("POST", path, tok, fin); c != 202 {
		t.Fatalf("finished %d %s", c, b)
	}
	evs := e.st.Events(store.Query{Delivery: "ok"})
	if len(evs) != 2 {
		t.Fatalf("events %d", len(evs))
	}
	for _, ev := range evs {
		if ev.Product != aicompany.Product || ev.Kind != "ai" || ev.Raw["product"] != aicompany.Product {
			t.Fatalf("%+v", ev)
		}
	}
	d := e.st.Events(store.Query{Newest: true, Limit: 1})[0].Raw["data"].(map[string]any)
	if len(d) != 6 || d["durationMs"] != 1841.0 || d["provider"] != "minimax" || d["caller"] != nil || d["text"] != nil {
		t.Fatalf("data %v", d)
	}
	found := false
	for _, p := range e.st.Products() {
		if p.Key == aicompany.Product {
			found = true
			if p.Name != "AI Company" || p.Hall != "AI Company tower" || len(p.Sources) != 1 || p.Sources[0] != "AI" || p.Visibility != store.Public {
				t.Fatalf("product %+v", p)
			}
		}
	}
	if !found {
		t.Fatal("product not registered")
	}
	// Idempotency-Key is honoured: same key with another body id is a duplicate.
	if c, _, _ := e.do("POST", path, tok, aiBody("other", "ai.request.started", `{"service":"ai","request":"z"}`), "Idempotency-Key", "ai-tts-k1-s"); c != 409 {
		t.Fatalf("idempotency key %d", c)
	}
}

func TestAIValidation(t *testing.T) {
	e := newEnv(t)
	e.login()
	id, tok := e.integration("ai", "A")
	path := "/ingest/ai/" + id
	cases := []struct{ name, body, field string }{
		{"missing service", aiBody("v1", "ai.request.started", `{"request":"r"}`), "data.service"},
		{"bad service", aiBody("v2", "ai.request.started", `{"service":"llm","request":"r"}`), "data.service"},
		{"missing request", aiBody("v3", "ai.request.started", `{"service":"ai"}`), "data.request"},
		{"bad request", aiBody("v4", "ai.request.started", `{"service":"ai","request":"a b"}`), "data.request"},
		{"long request", aiBody("v5", "ai.request.finished", `{"service":"ai","request":"`+strings.Repeat("a", 65)+`","status":"ok"}`), "data.request"},
		{"missing status", aiBody("v6", "ai.request.finished", `{"service":"stt","request":"r"}`), "data.status"},
		{"bad status", aiBody("v7", "ai.request.finished", `{"service":"stt","request":"r","status":"fail"}`), "data.status"},
		{"unknown type", aiBody("v8", "ai.request.queued", `{"service":"ai","request":"r"}`), "type"},
		{"bad at", `{"id":"v9","type":"ai.request.started","at":"x","data":{"service":"ai","request":"r"}}`, "at"},
		{"no data", `{"id":"v10","type":"ai.request.started","at":"2026-12-01T08:00:00Z"}`, "data.service"},
		{"long id", aiBody(strings.Repeat("i", 129), "ai.request.started", `{"service":"ai","request":"r"}`), "id"},
	}
	for _, c := range cases {
		code, m, b := e.do("POST", path, tok, c.body)
		if code != 422 || m["field"] != c.field {
			t.Errorf("%s: %d %s, want 422 field %s", c.name, code, b, c.field)
		}
	}
	if n := len(e.st.Events(store.Query{Delivery: "ok"})); n != 0 {
		t.Fatalf("%d events accepted", n)
	}
	// Optional fields invalid: still accepted, silently dropped.
	body := aiBody("ok1", "ai.request.finished", `{"service":"ai","request":"r","status":"rejected","durationMs":-5,"operation":"dance","provider":"Bad Provider","model":"a b"}`)
	if c, _, b := e.do("POST", path, tok, body); c != 202 {
		t.Fatalf("%d %s", c, b)
	}
	d := e.st.Events(store.Query{Delivery: "ok"})[0].Raw["data"].(map[string]any)
	if len(d) != 3 || d["status"] != "rejected" {
		t.Fatalf("data %v", d)
	}
}

func TestAIOrgFromIntegration(t *testing.T) {
	e := newEnv(t)
	e.login()
	c, m, b := e.do("POST", "/api/admin/integrations", "", `{"kind":"ai","name":"A","org":"lab"}`)
	if c != 201 {
		t.Fatalf("%d %s", c, b)
	}
	id, tok := m["integration"].(map[string]any)["id"].(string), m["token"].(string)
	body := `{"id":"o1","type":"ai.request.started","at":"2026-12-01T08:00:00Z","product":"evil","org":"evil","data":{"service":"ai","request":"r"}}`
	if c, _, b := e.do("POST", "/ingest/ai/"+id, tok, body); c != 202 {
		t.Fatalf("%d %s", c, b)
	}
	ev := e.st.Events(store.Query{Delivery: "ok"})[0]
	if ev.Org != "lab" || ev.Raw["org"] != "lab" || ev.Raw["product"] != aicompany.Product {
		t.Fatalf("%+v", ev)
	}
	// The AI Company product must not appear as a GitHub Valley gate or hall.
	town := visibility.Town(e.st, e.st.Orgs(), e.st.Products(), e.st.Integrations(), e.st.LastEventByProduct())
	if b, _ := json.Marshal(town); string(b) != `{"owners":[],"unowned":[]}` {
		t.Fatalf("town leaks ai: %s", b)
	}
}

func TestAIMasking(t *testing.T) {
	for _, hideWhat := range []string{"product", "org"} {
		e := newEnv(t)
		e.login()
		_, m, _ := e.do("POST", "/api/admin/integrations", "", `{"kind":"ai","name":"A","org":"studio"}`)
		id, tok := m["integration"].(map[string]any)["id"].(string), m["token"].(string)
		body := aiBody("m1", "ai.request.finished", `{"service":"tts","request":"r1","status":"ok","durationMs":900,"operation":"synthesize","provider":"minimax","model":"speech-02"}`)
		if c, _, b := e.do("POST", "/ingest/ai/"+id, tok, body); c != 202 {
			t.Fatalf("%d %s", c, b)
		}
		h := store.Hidden
		if hideWhat == "product" {
			e.st.SetProduct(aicompany.Product, &h, nil, nil)
		} else {
			e.st.SetOrg("studio", &h, nil)
		}
		v := visibility.View(e.st, e.st.Events(store.Query{Delivery: "ok"})[0])
		out, _ := json.Marshal(v)
		for _, leak := range []string{"minimax", "speech-02", `"provider"`, `"model"`, "ai-company"} {
			if strings.Contains(string(out), leak) {
				t.Fatalf("hidden %s leaks %q: %s", hideWhat, leak, out)
			}
		}
		d := v["payload"].(map[string]any)["data"].(map[string]any)
		if d["service"] != "tts" || d["request"] != "r1" || d["status"] != "ok" || d["durationMs"] != 900.0 || d["operation"] != "synthesize" {
			t.Fatalf("hidden %s: kept fields lost: %v", hideWhat, d)
		}
		if hideWhat == "org" && strings.Contains(string(out), "studio") {
			t.Fatalf("org name leaks: %s", out)
		}
		if v["source"] != "ai" {
			t.Fatalf("source %v", v["source"])
		}
	}
	// Public: nothing removed.
	e := newEnv(t)
	e.login()
	id, tok := e.integration("ai", "A")
	e.do("POST", "/ingest/ai/"+id, tok, aiBody("p1", "ai.request.started", `{"service":"ai","request":"r","provider":"claude","model":"m1"}`))
	d := visibility.View(e.st, e.st.Events(store.Query{Delivery: "ok"})[0])["payload"].(map[string]any)["data"].(map[string]any)
	if d["provider"] != "claude" || d["model"] != "m1" {
		t.Fatalf("public data %v", d)
	}
}

func TestAIReplayKind(t *testing.T) {
	e := newEnv(t)
	e.login()
	gid, gtok := e.integration("gaos", "GAOS")
	e.do("POST", "/ingest/gaos/"+gid, gtok, gaosEv)
	id, tok := e.integration("ai", "A")
	for _, n := range []string{"a", "b"} {
		if c, _, b := e.do("POST", "/ingest/ai/"+id, tok, aiBody("ai-"+n, "ai.request.started", `{"service":"ai","request":"`+n+`"}`)); c != 202 {
			t.Fatalf("%d %s", c, b)
		}
	}
	frames := readStream(t, e, "/events?replay=50&kind=ai", "", 2)
	if len(frames) != 2 {
		t.Fatalf("kind=ai frames %d: %v", len(frames), frames)
	}
	for _, f := range frames {
		if !strings.Contains(f, `"source":"ai"`) {
			t.Fatalf("frame %s", f)
		}
	}
	if got := readStream(t, e, "/events?replay=50&kind=gaos", "", 1); len(got) != 1 || strings.Contains(got[0], `"source":"ai"`) {
		t.Fatalf("kind=gaos %v", got)
	}
}
