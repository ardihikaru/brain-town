// Package gitlab implements POST /ingest/gitlab/{integration-id}: GitLab project webhooks authenticated with the
// Secret token. The GitLab payload is never stored; only the small town envelope (docs/integrations/gitlab.md).
// It reuses the GitHub rollup coalescer and envelope so the town needs no new renderers.
package gitlab

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"strings"
	"time"

	"github.com/ardihikaru/brain-town/backend/internal/github"
	"github.com/ardihikaru/brain-town/backend/internal/hub"
	"github.com/ardihikaru/brain-town/backend/internal/ratelimit"
	"github.com/ardihikaru/brain-town/backend/internal/secret"
	"github.com/ardihikaru/brain-town/backend/internal/store"
)

const (
	maxBody      = 2 << 20
	maxReaders   = 4               // concurrent body reads: at most 8 MB of bodies in memory
	defaultQueue = 2 * time.Second // how long a request waits for a read slot before 503
)

type Handler struct {
	St  *store.Store
	Hub *hub.Hub
	Key []byte // BRAIN_TOWN_SECRET_KEY
	Co  *github.Coalescer

	lim  *ratelimit.Limiter
	now  func() time.Time
	sem  chan struct{}
	wait time.Duration
}

// New makes the handler; co must be a coalescer made for kind "gitlab" (github.NewKindCoalescer).
func New(st *store.Store, h *hub.Hub, key []byte, rate, burst float64, co *github.Coalescer) *Handler {
	return &Handler{St: st, Hub: h, Key: key, Co: co, lim: ratelimit.New(rate, burst), now: co.Now,
		sem: make(chan struct{}, maxReaders), wait: defaultQueue}
}

func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// Cheap checks first: nothing is read from an unauthenticated sender for an unknown integration.
	iid := r.PathValue("id")
	integ, ok := h.St.Lookup(iid)
	if !ok || integ.Kind != "gitlab" {
		reply(w, 401, "token missing or wrong", "") // do not reveal whether the id exists
		return
	}
	if r.ContentLength > maxBody {
		reply(w, 413, "body over 2 MB", "")
		return
	}
	t := time.NewTimer(h.wait)
	defer t.Stop()
	select {
	case h.sem <- struct{}{}:
		defer func() { <-h.sem }()
	case <-t.C:
		w.Header().Set("Retry-After", "1")
		reply(w, 503, "busy: too many deliveries in flight, retry shortly", "")
		return
	case <-r.Context().Done():
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBody))
	if err != nil {
		var mb *http.MaxBytesError
		if errors.As(err, &mb) {
			reply(w, 413, "body over 2 MB", "")
		} else {
			reply(w, 400, "could not read the body", "")
		}
		return
	}
	event := r.Header.Get("X-Gitlab-Event")
	plain, err := secret.Open(h.Key, integ.SecretEnc)
	if err != nil || integ.SecretEnc == "" {
		reply(w, 503, "the webhook secret cannot be decrypted: BRAIN_TOWN_SECRET_KEY is not configured or has changed", "")
		return
	}
	got := r.Header.Get("X-Gitlab-Token")
	if got == "" || subtle.ConstantTimeCompare([]byte(got), []byte(plain)) != 1 {
		h.reject(iid, event, 401, "token missing or wrong")
		reply(w, 401, "token missing or wrong", "")
		return
	}
	if mt, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type")); mt != "application/json" {
		h.reject(iid, event, 415, "Content-Type must be application/json")
		reply(w, 415, "Content-Type must be application/json", "")
		return
	}
	if event == "" {
		h.reject(iid, event, 422, "X-Gitlab-Event is required")
		reply(w, 422, "X-Gitlab-Event is required", "X-Gitlab-Event")
		return
	}
	// The delivery id is Idempotency-Key (stable across retries), else X-Gitlab-Event-UUID. Never
	// X-Gitlab-Webhook-UUID: it identifies the hook, is the same for every delivery and would 409 all but the first.
	delivery := r.Header.Get("Idempotency-Key")
	if delivery == "" {
		delivery = r.Header.Get("X-Gitlab-Event-UUID")
	}
	if delivery == "" || len(delivery) > 128 {
		h.reject(iid, event, 422, "Idempotency-Key is required (max 128 characters)")
		reply(w, 422, "Idempotency-Key is required (max 128 characters)", "Idempotency-Key")
		return
	}
	if !h.lim.Allow(iid) {
		w.Header().Set("Retry-After", "1")
		reply(w, 429, "slow down", "")
		return
	}
	h.St.AddEvent(iid, event) // a valid token proves the event is delivered, so it is subscribed
	if !known[event] {
		reply(w, 202, ignored, "")
		return
	}
	var p map[string]any
	if json.Unmarshal(body, &p) != nil || p == nil {
		h.reject(iid, event, 422, "body is not a JSON object")
		reply(w, 422, "body is not a JSON object", "body")
		return
	}

	// Org is the first segment of project.path_with_namespace (the group, or the user). Real GitLab payloads carry no
	// project.path, so the repo is the last segment of path_with_namespace (subgroups included); project.path is
	// used only when a sender does include it.
	proj := github.Obj(p, "project")
	pwn := github.Str(proj, "path_with_namespace")
	org, _, _ := strings.Cut(pwn, "/")
	repo := github.Str(proj, "path")
	if repo == "" {
		repo = pwn[strings.LastIndex(pwn, "/")+1:]
	}
	if integ.Org != "" && org != "" && !strings.EqualFold(integ.Org, org) {
		h.rejectRepo(iid, event, 422, "delivery is for another organisation", repo)
		reply(w, 422, "this delivery is for another group than the integration's", "organization")
		return
	}
	if integ.Org != "" {
		org = integ.Org
	}
	// The integration is bound to the GitLab host of its first accepted delivery.
	host := hostOf(proj)
	if integ.Instance != "" && host != "" && integ.Instance != host {
		h.rejectRepo(iid, event, 422, "delivery is for another GitLab instance", repo)
		reply(w, 422, "delivery is for another GitLab instance", "project")
		return
	}

	at := h.now().UTC()
	hidden := isHidden(proj)
	cts, outcome := translate(event, p)
	if repo != "" {
		if _, seen := integ.Repos[repo]; !seen {
			h.St.RegisterProduct(org, repo, "gitlab", hidden) // so an alias can be set before the first real event
		}
		h.St.TouchRepo(iid, repo, hidden, event, at)
	}
	if outcome != accepted {
		reply(w, 202, outcome, "")
		return
	}
	if repo == "" {
		h.reject(iid, event, 422, "project.path_with_namespace is required")
		reply(w, 422, "project.path_with_namespace is required", "project")
		return
	}
	if cts[0].Grouped {
		if !h.St.ClaimDelivery(iid, delivery) {
			reply(w, 409, "delivery already accepted", "Idempotency-Key")
			return
		}
		h.St.AdoptOrg(iid, org)
		h.St.AdoptInstance(iid, host)
		for _, ct := range cts {
			d := delivery
			if ct.Type != cts[0].Type { // one delivery, two rollups: keep their ids and dedupe keys apart
				d += "-" + ct.Type
			}
			h.Co.Add(github.Base{Integration: iid, Org: org, Repo: repo, Hidden: hidden, Delivery: d, At: at}, ct)
		}
		reply(w, 202, accepted, "")
		return
	}
	ct := cts[0]
	id := "gl-" + delivery
	vis := ""
	if hidden {
		vis = store.Hidden
	}
	ev, fresh := h.St.AddAccepted(store.Accept{Integration: iid, Kind: "gitlab", Key: delivery, ID: id, Type: ct.Type, At: at,
		Product: repo, ProductName: repo, Vis: vis, Org: org,
		Raw: github.Envelope(id, ct.Type, org, repo, hidden, at, ct.Task, ct.Data)})
	if !fresh {
		reply(w, 409, "delivery already accepted", "Idempotency-Key")
		return
	}
	h.St.AdoptOrg(iid, org)
	h.St.AdoptInstance(iid, host)
	h.Hub.Publish(ev)
	reply(w, 202, accepted, "")
}

// isHidden is true unless the project is public: visibility_level 20. 0 (private), 10 (internal) and a missing
// level are hidden, the safe default.
func isHidden(proj map[string]any) bool {
	lvl, ok := github.Num(proj, "visibility_level")
	return !ok || lvl < 20
}

func (h *Handler) reject(id, typ string, status int, reason string) {
	h.rejectRepo(id, typ, status, reason, "")
}

// rejectRepo records a rejection; repo (when known) is counted per repo and never reaches public output.
func (h *Handler) rejectRepo(id, typ string, status int, reason, repo string) {
	h.Hub.Publish(h.St.AddRejectedRepo(id, "gitlab", typ, status, reason, repo))
}

func reply(w http.ResponseWriter, status int, msg, field string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	out := map[string]string{"status": msg}
	if status >= 400 {
		out = map[string]string{"error": msg}
		if field != "" {
			out["field"] = field
		}
	}
	_ = json.NewEncoder(w).Encode(out)
}
