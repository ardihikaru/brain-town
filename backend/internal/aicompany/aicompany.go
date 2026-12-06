// Package aicompany holds the receiver-side contract of the AI Company integration (docs/integrations/ai-company.md).
// The three senders (ai-manager, stt-manager, tts-manager) share one integration; Build stores the allowlisted shape.
package aicompany

import (
	"math"
	"strings"
	"time"
)

// Product is the product key, and Name its display name, of every accepted AI Company event.
// The key starts with "@", which a GitHub repository name can never contain.
const (
	Product = "@ai-company"
	Name    = "AI Company"
)

// Types are the accepted event types.
var Types = map[string]bool{"ai.request.started": true, "ai.request.finished": true}

// MaxDurationMs is the largest accepted durationMs (24 hours).
const MaxDurationMs = 86400000

var services = map[string]bool{"ai": true, "stt": true, "tts": true}
var statuses = map[string]bool{"ok": true, "error": true, "rejected": true}
var operations = map[string]bool{"chat": true, "vision": true, "transcribe": true, "stream": true, "synthesize": true, "voice": true}

// Err is a validation failure: the field name (data.<name>) and a message.
type Err struct{ Field, Msg string }

func (e Err) Error() string { return e.Field + ": " + e.Msg }

func str(d map[string]any, k string) string { s, _ := d[k].(string); return strings.TrimSpace(s) }

// valid reports whether s is 1..max bytes, every byte accepted by ok.
func valid(s string, max int, ok func(b byte) bool) bool {
	if s == "" || len(s) > max {
		return false
	}
	for i := 0; i < len(s); i++ {
		if !ok(s[i]) {
			return false
		}
	}
	return true
}

func alnum(b byte) bool { return b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= '0' && b <= '9' }

// Clean validates the data of one event and returns only the allowlisted keys. service, request and (finished
// only) status are required and give a 422; the optional fields are dropped silently when invalid. Everything
// else (prompts, text, callers, errors) is dropped.
func Clean(typ string, in map[string]any) (map[string]any, error) {
	out := map[string]any{}
	svc := str(in, "service")
	if !services[svc] {
		return nil, Err{"data.service", "data.service must be ai, stt or tts"}
	}
	out["service"] = svc
	req := str(in, "request")
	if !valid(req, 64, func(b byte) bool { return alnum(b) || b == '_' || b == '-' }) {
		return nil, Err{"data.request", "data.request is required: 1 to 64 characters of A-Z a-z 0-9 _ -"}
	}
	out["request"] = req
	if typ == "ai.request.finished" {
		st := str(in, "status")
		if !statuses[st] {
			return nil, Err{"data.status", "data.status must be ok, error or rejected"}
		}
		out["status"] = st
		if d, ok := in["durationMs"].(float64); ok && !math.IsNaN(d) && d >= 0 && d <= MaxDurationMs {
			out["durationMs"] = math.Round(d)
		}
	}
	if op := str(in, "operation"); operations[op] {
		out["operation"] = op
	}
	if p := str(in, "provider"); valid(p, 32, func(b byte) bool {
		return b >= 'a' && b <= 'z' || b >= '0' && b <= '9' || b == '.' || b == '_' || b == '-'
	}) {
		out["provider"] = p
	}
	if m := str(in, "model"); valid(m, 64, func(b byte) bool {
		return alnum(b) || b == '.' || b == '_' || b == ':' || b == '/' || b == '-'
	}) {
		out["model"] = m
	}
	return out, nil
}

// Build returns the stored raw event: only id, type, at, product, org (when set) and the cleaned data.
func Build(id, typ string, at time.Time, org string, data map[string]any) map[string]any {
	raw := map[string]any{"id": id, "type": typ, "at": at.UTC().Format(time.RFC3339), "product": Product, "data": data}
	if org != "" {
		raw["org"] = org
	}
	return raw
}
