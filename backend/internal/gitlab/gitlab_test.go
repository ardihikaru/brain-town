package gitlab

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ardihikaru/brain-town/backend/internal/github"
	"github.com/ardihikaru/brain-town/backend/internal/hub"
	"github.com/ardihikaru/brain-town/backend/internal/ingest"
	"github.com/ardihikaru/brain-town/backend/internal/secret"
	"github.com/ardihikaru/brain-town/backend/internal/store"
	"github.com/ardihikaru/brain-town/backend/internal/visibility"
)

type M = map[string]any

type clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *clock) Now() time.Time { c.mu.Lock(); defer c.mu.Unlock(); return c.t }

type env struct {
	t      *testing.T
	st     *store.Store
	co     *github.Coalescer
	srv    *httptest.Server
	id     string
	secret string
	n      int
}

func newEnv(t *testing.T, org string) *env { return newEnvRate(t, org, 0, 0) }

func newEnvRate(t *testing.T, org string, rate, burst float64) *env {
	t.Helper()
	key := make([]byte, 32)
	_, _ = rand.Read(key)
	st, _ := store.New(nil)
	h := hub.New()
	clk := &clock{t: time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)}
	co := github.NewKindCoalescer("gitlab", "gl-roll-", st, h, 15*time.Second, 1000, clk.Now)
	plain := fmt.Sprintf("whsec_%d", time.Now().UnixNano())
	enc, err := secret.Seal(key, plain)
	if err != nil {
		t.Fatal(err)
	}
	i := st.CreateSecretIntegration("gitlab", "GitLab", org, enc, "abcd")
	mux := http.NewServeMux()
	mux.Handle("POST /ingest/gitlab/{id}", New(st, h, key, rate, burst, co))
	mux.Handle("POST /ingest/{kind}/{id}", ingest.New(st, h, 0, 0))
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return &env{t: t, st: st, co: co, srv: srv, id: i.ID, secret: plain}
}

type opt func(*http.Request)

func hdr(k, v string) opt { return func(r *http.Request) { r.Header.Set(k, v) } }

// send posts a delivery with a good token and a fresh Idempotency-Key unless an option changes them.
func (e *env) send(event string, payload any, opts ...opt) (int, map[string]string) {
	e.t.Helper()
	e.n++
	return e.post(e.id, event, payload, append([]opt{hdr("Idempotency-Key", fmt.Sprintf("idem-%d", e.n))}, opts...)...)
}

func (e *env) post(id, event string, payload any, opts ...opt) (int, map[string]string) {
	e.t.Helper()
	body, ok := payload.([]byte)
	if !ok {
		body, _ = json.Marshal(payload)
	}
	req, _ := http.NewRequest("POST", e.srv.URL+"/ingest/gitlab/"+id, bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Gitlab-Event", event)
	req.Header.Set("X-Gitlab-Token", e.secret)
	for _, o := range opts {
		o(req)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	var m map[string]string
	_ = json.Unmarshal(b, &m)
	return resp.StatusCode, m
}

func (e *env) ok(event string, payload any) {
	e.t.Helper()
	if c, m := e.send(event, payload); c != 202 || m["status"] != "accepted" {
		e.t.Fatalf("%s: want 202 accepted, got %d %v", event, c, m)
	}
}

func (e *env) status(event string, payload any) string {
	e.t.Helper()
	c, m := e.send(event, payload)
	if c != 202 {
		e.t.Fatalf("%s: want 202, got %d %v", event, c, m)
	}
	return m["status"]
}

func (e *env) events(typ string) []store.Event {
	var out []store.Event
	for _, ev := range e.st.Events(store.Query{Limit: 500, Delivery: store.OK}) {
		if typ == "" || ev.Type == typ {
			out = append(out, ev)
		}
	}
	return out
}

func (e *env) rejected() []store.Event {
	return e.st.Events(store.Query{Limit: 500, Delivery: store.Reject})
}

func (e *env) one(typ string) store.Event {
	e.t.Helper()
	e.co.FlushAll()
	evs := e.events(typ)
	if len(evs) != 1 {
		e.t.Fatalf("want 1 %s event, got %d", typ, len(evs))
	}
	return evs[0]
}

func data(ev store.Event) M { return ev.Raw["data"].(M) }

// projectAt shapes the project object like the GitLab docs: no "path" key.
func projectAt(pwn string, level int) M {
	name := pwn[strings.LastIndex(pwn, "/")+1:]
	return M{"id": 15, "name": name, "description": "", "web_url": "http://example.com/" + pwn, "avatar_url": nil,
		"git_ssh_url": "git@example.com:" + pwn + ".git", "git_http_url": "http://example.com/" + pwn + ".git",
		"namespace": "Acme", "visibility_level": level, "path_with_namespace": pwn, "default_branch": "main",
		"ci_config_path": nil, "homepage": "http://example.com/" + pwn, "url": "git@example.com:" + pwn + ".git",
		"ssh_url": "git@example.com:" + pwn + ".git", "http_url": "http://example.com/" + pwn + ".git"}
}

func project(name string, level int) M { return projectAt("Acme/"+name, level) }

// user shapes the user object like the GitLab docs.
func user(name string) M {
	return M{"id": 1, "name": name, "username": name, "avatar_url": "http://example.com/a.png", "email": name + "@example.com"}
}

func TestToken(t *testing.T) {
	e := newEnv(t, "")
	p := M{"object_attributes": M{"iid": 1, "title": "t", "action": "open"}, "project": project("r", 20)}
	cases := []struct {
		name string
		opts []opt
		want int
	}{
		{"good", nil, 202},
		{"wrong", []opt{hdr("X-Gitlab-Token", "whsec_other")}, 401},
		{"missing", []opt{hdr("X-Gitlab-Token", "")}, 401},
		{"prefix only", []opt{hdr("X-Gitlab-Token", e.secret[:6])}, 401},
	}
	for _, c := range cases {
		if got, _ := e.send("Issue Hook", p, c.opts...); got != c.want {
			t.Errorf("%s: want %d got %d", c.name, c.want, got)
		}
	}
	if n := len(e.rejected()); n != 3 {
		t.Errorf("want 3 rejected log entries, got %d", n)
	}
	if got, _ := e.st.Lookup(e.id); got.LastRejectedAt.IsZero() {
		t.Error("LastRejectedAt not set")
	}
	// Unknown integration and a github-kind id: 401, nothing logged.
	before := len(e.rejected())
	gh := e.st.CreateSecretIntegration("github", "g", "", "x", "abcd")
	for _, id := range []string{"nope", gh.ID} {
		if c, m := e.post(id, "Issue Hook", p); c != 401 || m["error"] != "token missing or wrong" {
			t.Errorf("id %q: %d %v", id, c, m)
		}
	}
	if len(e.rejected()) != before {
		t.Error("401 for an unknown integration must not be logged")
	}
}

func TestHeaderValidation(t *testing.T) {
	e := newEnv(t, "")
	p := M{"object_attributes": M{"iid": 1, "title": "t", "action": "open"}, "project": project("r", 20)}
	if c, m := e.send("Issue Hook", p, hdr("Content-Type", "text/plain")); c != 415 {
		t.Errorf("content type: %d %v", c, m)
	}
	if c, m := e.send("Issue Hook", p, hdr("Content-Type", "application/x-www-form-urlencoded")); c != 415 {
		t.Errorf("form: %d %v", c, m)
	}
	if c, m := e.send("", p); c != 422 || m["field"] != "X-Gitlab-Event" {
		t.Errorf("missing event: %d %v", c, m)
	}
	if c, m := e.post(e.id, "Issue Hook", p); c != 422 || m["field"] != "Idempotency-Key" {
		t.Errorf("missing delivery id: %d %v", c, m)
	}
	// The webhook UUID identifies the hook, not the delivery: it is never a delivery id.
	if c, m := e.post(e.id, "Issue Hook", p, hdr("X-Gitlab-Webhook-UUID", "hook-1")); c != 422 || m["field"] != "Idempotency-Key" {
		t.Errorf("webhook uuid alone: %d %v", c, m)
	}
	if c, m := e.send("Issue Hook", p, hdr("Idempotency-Key", strings.Repeat("a", 129))); c != 422 {
		t.Errorf("long id: %d %v", c, m)
	}
	// Event UUID is the fallback when there is no Idempotency-Key.
	if c, _ := e.post(e.id, "Issue Hook", p, hdr("X-Gitlab-Event-UUID", "ev-1"), hdr("X-Gitlab-Webhook-UUID", "hook-1")); c != 202 {
		t.Errorf("event uuid fallback: %d", c)
	}
	if c, _ := e.post(e.id, "Issue Hook", p, hdr("X-Gitlab-Event-UUID", "ev-1")); c != 409 {
		t.Errorf("event uuid repeat: %d", c)
	}
	// Two deliveries of one hook (same Webhook-UUID) both land.
	for _, k := range []string{"a", "b"} {
		p2 := M{"object_attributes": M{"iid": 7, "title": "t", "action": "open"}, "project": project("r", 20)}
		if c, _ := e.post(e.id, "Issue Hook", p2, hdr("Idempotency-Key", k), hdr("X-Gitlab-Webhook-UUID", "hook-1")); c != 202 {
			t.Errorf("delivery %s: %d", k, c)
		}
	}
	if c, m := e.send("Issue Hook", []byte("[1,2]")); c != 422 || m["field"] != "body" {
		t.Errorf("not an object: %d %v", c, m)
	}
	if c, m := e.send("Issue Hook", []byte("nope")); c != 422 || m["field"] != "body" {
		t.Errorf("not json: %d %v", c, m)
	}
	if c, _ := e.send("Issue Hook", bytes.Repeat([]byte("x"), 3<<20)); c != 413 {
		t.Errorf("big body: %d", c)
	}
}

func TestRateLimit(t *testing.T) {
	e := newEnvRate(t, "", 0.001, 1)
	p := M{"object_attributes": M{"iid": 1, "title": "t", "action": "open"}, "project": project("r", 20)}
	if c, _ := e.send("Issue Hook", p); c != 202 {
		t.Fatalf("first: %d", c)
	}
	if c, _ := e.send("Issue Hook", p); c != 429 {
		t.Errorf("second: %d", c)
	}
}

func TestDedupe(t *testing.T) {
	e := newEnv(t, "")
	issue := M{"object_attributes": M{"iid": 1, "title": "t", "action": "open"}, "project": project("r", 20)}
	if c, _ := e.send("Issue Hook", issue, hdr("Idempotency-Key", "same")); c != 202 {
		t.Fatalf("first: %d", c)
	}
	if c, m := e.send("Issue Hook", issue, hdr("Idempotency-Key", "same")); c != 409 || m["field"] != "Idempotency-Key" {
		t.Errorf("single repeat: %d %v", c, m)
	}
	note := M{"object_attributes": M{"noteable_type": "Issue"}, "issue": M{"iid": 1, "title": "t"}, "project": project("r", 20)}
	if c, _ := e.send("Note Hook", note, hdr("Idempotency-Key", "g1")); c != 202 {
		t.Fatalf("grouped first: %d", c)
	}
	if c, _ := e.send("Note Hook", note, hdr("Idempotency-Key", "g1")); c != 409 {
		t.Errorf("grouped repeat: %d", c)
	}
	if len(e.events("issue.opened")) != 1 {
		t.Error("repeat stored twice")
	}
}

func TestIgnored(t *testing.T) {
	e := newEnv(t, "")
	pr := project("r", 20)
	for _, ev := range []string{"Confidential Issue Hook", "Confidential Note Hook", "System Hook", "Release Hook", "Wiki Page Hook", "Job Hook"} {
		if s := e.status(ev, M{"project": pr}); s != "ignored" {
			t.Errorf("%s: %s", ev, s)
		}
	}
	if s := e.status("Push Hook", M{"before": "a", "after": "b", "ref": "refs/heads/m", "total_commits_count": 0, "project": pr}); s != "ignored" {
		t.Errorf("empty push: %s", s)
	}
	mr := func(a string) M { return M{"object_attributes": M{"iid": 1, "action": a}, "project": pr} }
	for _, a := range []string{"approved", "unapproval", "unapproved", "update"} {
		if s := e.status("Merge Request Hook", mr(a)); s != "ignored" {
			t.Errorf("MR %s: %s", a, s)
		}
	}
	if s := e.status("Issue Hook", M{"object_attributes": M{"iid": 1, "action": "update"}, "changes": M{"title": M{}}, "project": pr}); s != "ignored" {
		t.Errorf("issue update: %s", s)
	}
	if s := e.status("Issue Hook", M{"object_attributes": M{"iid": 1, "action": "update"}, "changes": M{"assignees": M{"current": []any{}}}, "project": pr}); s != "ignored" {
		t.Errorf("issue unassign: %s", s)
	}
	if s := e.status("Note Hook", M{"object_attributes": M{"noteable_type": "Commit"}, "project": pr}); s != "ignored" {
		t.Errorf("commit note: %s", s)
	}
	if s := e.status("Note Hook", M{"object_attributes": M{"noteable_type": "Snippet"}, "project": pr}); s != "ignored" {
		t.Errorf("snippet note: %s", s)
	}
	for _, st := range []string{"running", "pending", "created", "skipped", "manual"} {
		if s := e.status("Pipeline Hook", M{"object_attributes": M{"id": 1, "status": st}, "project": pr}); s != "ignored" {
			t.Errorf("pipeline %s: %s", st, s)
		}
	}
	if s := e.status("Tag Push Hook", M{"before": "a", "after": "b", "ref": "refs/tags/v1", "project": pr}); s != "ignored" {
		t.Errorf("tag move: %s", s)
	}
	e.co.FlushAll()
	if n := len(e.events("")); n != 0 {
		t.Errorf("ignored events stored: %d", n)
	}
}

func TestConfidentialNeverStored(t *testing.T) {
	e := newEnv(t, "")
	pr := project("r", 20)
	if s := e.status("Issue Hook", M{"object_attributes": M{"iid": 1, "title": "Secret", "action": "open", "confidential": true}, "project": pr}); s != "ignored" {
		t.Errorf("confidential issue: %s", s)
	}
	for name, p := range map[string]M{
		"event type":   {"event_type": "confidential_note", "object_attributes": M{"noteable_type": "Issue"}, "issue": M{"iid": 1}, "project": pr},
		"internal":     {"object_attributes": M{"noteable_type": "Issue", "internal": true}, "issue": M{"iid": 1}, "project": pr},
		"issue is too": {"object_attributes": M{"noteable_type": "Issue"}, "issue": M{"iid": 1, "confidential": true}, "project": pr},
	} {
		if s := e.status("Note Hook", p); s != "ignored" {
			t.Errorf("confidential note (%s): %s", name, s)
		}
	}
	if s := e.status("Issue Hook", M{"event_type": "confidential_issue", "object_attributes": M{"iid": 2, "title": "Secret", "action": "open"}, "project": pr}); s != "ignored" {
		t.Errorf("confidential_issue event type: %s", s)
	}
	e.co.FlushAll()
	if n := len(e.events("")); n != 0 {
		t.Errorf("confidential content stored: %d", n)
	}
}

func TestOrg(t *testing.T) {
	e := newEnv(t, "acme")
	p := func(ns string) M {
		return M{"object_attributes": M{"iid": 1, "title": "t", "action": "open"},
			"project": projectAt(ns+"/r", 20)}
	}
	if c, m := e.send("Issue Hook", p("other")); c != 422 || m["field"] != "organization" {
		t.Errorf("mismatch: %d %v", c, m)
	}
	if len(e.rejected()) != 1 {
		t.Errorf("rejection not recorded")
	}
	if c, _ := e.send("Issue Hook", p("ACME")); c != 202 {
		t.Errorf("case-insensitive match: %d", c)
	}
	if ev := e.events("issue.opened"); len(ev) != 1 || ev[0].Org != "acme" {
		t.Errorf("org should be the integration's: %+v", ev)
	}

	// Org unset: adopted from the first path segment (case kept), subgroup paths use the top group.
	e2 := newEnv(t, "")
	e2.ok("Issue Hook", M{"object_attributes": M{"iid": 1, "title": "t", "action": "open"},
		"project": projectAt("Group/sub/r", 20)})
	if got, _ := e2.st.Lookup(e2.id); got.Org != "Group" {
		t.Errorf("adopted org %q", got.Org)
	}
	if got, _ := e2.st.Lookup(e2.id); got.OwnerType != "" {
		t.Errorf("owner type must stay as the admin set it: %q", got.OwnerType)
	}
}

func TestMissingProject(t *testing.T) {
	e := newEnv(t, "")
	if c, m := e.send("Issue Hook", M{"object_attributes": M{"iid": 1, "title": "t", "action": "open"}}); c != 422 || m["field"] != "project" {
		t.Errorf("%d %v", c, m)
	}
}

func TestHiddenLevels(t *testing.T) {
	for name, proj := range map[string]M{
		"private":  project("secret-hall", 0),
		"internal": project("secret-hall", 10),
		"missing":  func() M { p := project("secret-hall", 0); delete(p, "visibility_level"); return p }(),
	} {
		t.Run(name, func(t *testing.T) {
			e := newEnv(t, "")
			e.ok("Issue Hook", M{"object_attributes": M{"iid": 1, "title": "Customer breach", "action": "open"},
				"labels": []any{M{"color": "#ff0000", "title": "internal-only"}}, "project": proj})
			e.ok("Push Hook", M{"before": zeroSHA, "after": "abc", "ref": "refs/heads/launch-codes", "total_commits_count": 2, "project": proj})
			e.ok("Pipeline Hook", M{"object_attributes": M{"id": 1, "status": "success", "name": "Deploy prod"},
				"builds": []any{M{"id": 1, "status": "success"}}, "project": proj})
			e.co.FlushAll()
			p, ok := e.st.GetProduct("secret-hall")
			if !ok || p.Visibility != store.Hidden || p.Alias == "secret-hall" {
				t.Fatalf("should be a hidden product: %+v", p)
			}
			if p.Org != "Acme" || len(p.Sources) != 1 || p.Sources[0] != "GitLab" {
				t.Errorf("product org/sources: %+v", p)
			}
			evs := e.events("")
			if len(evs) != 4 {
				t.Fatalf("want 4 events, got %d", len(evs))
			}
			for _, ev := range evs {
				if ev.Kind != "gitlab" {
					t.Errorf("kind %q", ev.Kind)
				}
				pub := fmt.Sprint(visibility.View(e.st, ev))
				for _, leak := range []string{"secret-hall", "Customer breach", "launch-codes", "Deploy prod"} {
					if strings.Contains(pub, leak) {
						t.Errorf("%s leaks %q: %s", ev.Type, leak, pub)
					}
				}
				if !strings.Contains(pub, p.Alias) {
					t.Errorf("%s should show alias %q: %s", ev.Type, p.Alias, pub)
				}
			}
			if got, _ := e.st.Lookup(e.id); !got.Repos["secret-hall"].Private {
				t.Error("repo state should be private")
			}
		})
	}
	// Public (20) stays public and unmasked.
	e := newEnv(t, "")
	e.ok("Issue Hook", M{"object_attributes": M{"iid": 5, "title": "Fine to show", "action": "open"}, "project": project("open-hall", 20)})
	if pub := fmt.Sprint(visibility.View(e.st, e.events("issue.opened")[0])); !strings.Contains(pub, "Fine to show") || !strings.Contains(pub, "open-hall") {
		t.Errorf("public event masked: %s", pub)
	}
}

func TestEventsRecordedAndRepoSeen(t *testing.T) {
	e := newEnv(t, "")
	e.ok("Issue Hook", M{"object_attributes": M{"iid": 1, "title": "t", "action": "open"}, "project": project("r", 20)})
	e.status("Wiki Page Hook", M{})
	got, _ := e.st.Lookup(e.id)
	if len(got.Events) != 2 {
		t.Errorf("events %v", got.Events)
	}
	if rs := got.Repos["r"]; rs.LastEventAt.IsZero() || len(rs.HookEvents) != 1 || rs.HookEvents[0] != "Issue Hook" {
		t.Errorf("repo state %+v", rs)
	}
	if _, ok := e.st.GetProduct("r"); !ok {
		t.Error("product not registered on first sight")
	}
}

func TestGitlabIdsAndRoutesStayApart(t *testing.T) {
	e := newEnv(t, "")
	e.ok("Issue Hook", M{"object_attributes": M{"iid": 1, "title": "t", "action": "open"}, "project": project("r", 20)})
	e.ok("Note Hook", M{"object_attributes": M{"noteable_type": "Issue"}, "issue": M{"iid": 1, "title": "t"}, "project": project("r", 20)})
	if ev := e.events("issue.opened")[0]; !strings.HasPrefix(ev.ID, "gl-idem-") {
		t.Errorf("single id %q", ev.ID)
	}
	if ev := e.one("issue.commented"); !strings.HasPrefix(ev.ID, "gl-roll-") {
		t.Errorf("rollup id %q", ev.ID)
	}
}

// documentedPush is the "Push events" sample from the GitLab webhook docs, verbatim. It is also what the
// "Test > Push events" button sends.
const documentedPush = `{"object_kind":"push","event_name":"push","before":"95790bf891e76fee5e1747ab589903a6a1f80f22","after":"da1560886d4f094c3e6c9ef40349f7d38b5d27d7","ref":"refs/heads/master","ref_protected":true,"checkout_sha":"da1560886d4f094c3e6c9ef40349f7d38b5d27d7","message":"Hello World","user_id":4,"user_name":"John Smith","user_username":"jsmith","user_email":"john@example.com","user_avatar":"https://s.gravatar.com/avatar/d4c74594d841139328695756648b6bd6?s=8://s.gravatar.com/avatar/d4c74594d841139328695756648b6bd6?s=80","project_id":15,"project":{"id":15,"name":"Diaspora","description":"","web_url":"http://example.com/mike/diaspora","avatar_url":null,"git_ssh_url":"git@example.com:mike/diaspora.git","git_http_url":"http://example.com/mike/diaspora.git","namespace":"Mike","visibility_level":0,"path_with_namespace":"mike/diaspora","default_branch":"master","ci_config_path":null,"homepage":"http://example.com/mike/diaspora","url":"git@example.com:mike/diaspora.git","ssh_url":"git@example.com:mike/diaspora.git","http_url":"http://example.com/mike/diaspora.git"},"commits":[{"id":"b6568db1bc1dcd7f8b4d5a946b0b91f9dacd7327","message":"Update Catalan translation to e38cb41.\n\nSee https://gitlab.com/gitlab-org/gitlab for more information","title":"Update Catalan translation to e38cb41.","timestamp":"2011-12-12T14:27:31+02:00","url":"http://example.com/mike/diaspora/commit/b6568db1bc1dcd7f8b4d5a946b0b91f9dacd7327","author":{"name":"Jordi Mallach","email":"jordi@softcatala.org"},"added":["CHANGELOG"],"modified":["app/controller/application.rb"],"removed":[]},{"id":"da1560886d4f094c3e6c9ef40349f7d38b5d27d7","message":"fixed readme","title":"fixed readme","timestamp":"2012-01-03T23:36:29+02:00","url":"http://example.com/mike/diaspora/commit/da1560886d4f094c3e6c9ef40349f7d38b5d27d7","author":{"name":"GitLab dev user","email":"gitlabdev@dv6700.(none)"},"added":["CHANGELOG"],"modified":["app/controller/application.rb"],"removed":[]}],"total_commits_count":4,"push_options":{},"repository":{"name":"Diaspora","url":"git@example.com:mike/diaspora.git","description":"","homepage":"http://example.com/mike/diaspora","git_http_url":"http://example.com/mike/diaspora.git","git_ssh_url":"git@example.com:mike/diaspora.git","visibility_level":0}}`

func TestDocumentedPushSample(t *testing.T) {
	e := newEnv(t, "")
	if c, m := e.send("Push Hook", []byte(documentedPush)); c != 202 || m["status"] != "accepted" {
		t.Fatalf("documented push: %d %v", c, m)
	}
	ev := e.one("repo.pushed")
	if d := data(ev); d["commits"] != 4 || d["branch"] != "master" {
		t.Errorf("push data: %v", d)
	}
	if p, ok := e.st.GetProduct("diaspora"); ev.Org != "mike" || ev.Product != "diaspora" || !ok || p.Visibility != store.Hidden {
		t.Errorf("org/repo/hidden: %q %q %+v", ev.Org, ev.Product, p)
	}
	if got, _ := e.st.Lookup(e.id); got.Org != "mike" {
		t.Errorf("adopted org %q", got.Org)
	}

	same := newEnv(t, "mike")
	if c, m := same.send("Push Hook", []byte(documentedPush)); c != 202 {
		t.Errorf("integration org mike: %d %v", c, m)
	}
	other := newEnv(t, "other")
	if c, m := other.send("Push Hook", []byte(documentedPush)); c != 422 || m["field"] != "organization" {
		t.Errorf("integration org other: %d %v", c, m)
	}
}

func TestRepoDerivation(t *testing.T) {
	push := func(pr M) M {
		return M{"before": zeroSHA, "after": "abc", "ref": "refs/heads/main", "total_commits_count": 1, "user_username": "jsmith", "project": pr}
	}
	t.Run("nested subgroups", func(t *testing.T) {
		e := newEnv(t, "")
		e.ok("Push Hook", push(projectAt("satumedis/team/sub/satu-pharma", 20)))
		ev := e.one("repo.pushed")
		if ev.Org != "satumedis" || ev.Product != "satu-pharma" {
			t.Errorf("org/repo: %q %q", ev.Org, ev.Product)
		}
	})
	t.Run("one subgroup", func(t *testing.T) {
		e := newEnv(t, "")
		e.ok("Push Hook", push(projectAt("satumedis/team/satu-pharma", 20)))
		ev := e.one("repo.pushed")
		if ev.Org != "satumedis" || ev.Product != "satu-pharma" {
			t.Errorf("org/repo: %q %q", ev.Org, ev.Product)
		}
	})
	t.Run("path wins when present", func(t *testing.T) {
		e := newEnv(t, "")
		pr := projectAt("acme/last-seg", 20)
		pr["path"] = "preferred"
		e.ok("Push Hook", push(pr))
		if ev := e.one("repo.pushed"); ev.Product != "preferred" || ev.Org != "acme" {
			t.Errorf("org/repo: %q %q", ev.Org, ev.Product)
		}
	})
	t.Run("nothing to derive from", func(t *testing.T) {
		e := newEnv(t, "")
		pr := projectAt("acme/r", 20)
		delete(pr, "path_with_namespace")
		c, m := e.send("Push Hook", push(pr))
		if c != 422 || m["field"] != "project" || m["error"] != "project.path_with_namespace is required" {
			t.Errorf("%d %v", c, m)
		}
		if rj := e.rejected(); len(rj) != 1 || !strings.Contains(fmt.Sprint(rj[0]), "project.path_with_namespace is required") {
			t.Errorf("reject not recorded with the reason: %+v", rj)
		}
	})
}

func TestRealisticNoteAndBotShapes(t *testing.T) {
	e := newEnv(t, "")
	pr := project("r", 20)
	note := func(extra M, attrs M, u M) M {
		a := M{"id": 1, "note": "hi", "noteable_type": "Issue", "action": "create", "internal": false}
		for k, v := range attrs {
			a[k] = v
		}
		p := M{"object_kind": "note", "event_type": "note", "user": u, "project_id": 15, "project": pr, "repository": M{"name": "r"},
			"object_attributes": a, "issue": M{"iid": 3, "title": "T", "confidential": false}}
		for k, v := range extra {
			p[k] = v
		}
		return p
	}
	if s := e.status("Note Hook", note(M{"event_type": "confidential_note"}, nil, user("alice"))); s != "ignored" {
		t.Errorf("confidential note under Note Hook: %s", s)
	}
	if s := e.status("Note Hook", note(nil, M{"internal": true}, user("alice"))); s != "ignored" {
		t.Errorf("internal note: %s", s)
	}
	if s := e.status("Note Hook", note(nil, nil, user("project_42_bot_3f9a1c2d7e"))); s != "skipped" {
		t.Errorf("bot note by username: %s", s)
	}
	if s := e.status("Note Hook", note(nil, nil, user("alice"))); s != "accepted" {
		t.Errorf("normal note: %s", s)
	}
	// Push and tag hooks have no user object: only user_username.
	if !isBot(M{"user_username": "group_7_bot_ab12"}) || isBot(M{"user_username": "jsmith"}) || isBot(M{"user": M{"bot": true, "username": "x"}}) {
		t.Error("isBot by flat username")
	}
	e.co.FlushAll()
	if n := len(e.events("issue.commented")); n != 1 {
		t.Errorf("want only the normal note stored, got %d", n)
	}
}
