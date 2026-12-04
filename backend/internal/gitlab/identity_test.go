package gitlab

import (
	"encoding/json"
	"testing"

	"github.com/ardihikaru/brain-town/backend/internal/visibility"
)

func mrEvent(action string, iid int, pr M, extra M) M {
	a := M{"iid": iid, "title": "t", "action": action}
	m := M{"object_attributes": a, "user": M{"username": "alice"}, "project": pr}
	for k, v := range extra {
		m[k] = v
	}
	return m
}

func gl(t *testing.T, d M) M {
	t.Helper()
	g, ok := d["gitlab"].(M)
	if !ok {
		t.Fatalf("no data.gitlab in %v", d)
	}
	return g
}

func TestGitlabObjectOnEveryMergeRequestType(t *testing.T) {
	e := newEnv(t, "Acme")
	pr := project("web", 20)
	e.ok("Merge Request Hook", mrEvent("open", 1, pr, nil))
	e.ok("Merge Request Hook", mrEvent("merge", 2, pr, nil))
	e.ok("Merge Request Hook", mrEvent("close", 3, pr, nil))
	e.ok("Merge Request Hook", mrEvent("approval", 4, pr, nil))
	e.co.FlushAll()
	for _, typ := range []string{"pr.opened", "pr.merged", "pr.closed", "pr.reviewed"} {
		evs := e.events(typ)
		if len(evs) != 1 {
			t.Fatalf("%s: %d events", typ, len(evs))
		}
		g := gl(t, data(evs[0]))
		if g["host"] != "example.com" || g["pathWithNamespace"] != "Acme/web" || g["projectId"] != 15 {
			t.Errorf("%s: %v", typ, g)
		}
	}
	// Pushes and issues carry no identity.
	e.ok("Issue Hook", M{"object_attributes": M{"iid": 1, "action": "open"}, "project": pr})
	if _, has := data(e.one("issue.opened"))["gitlab"]; has {
		t.Error("issue event must not carry data.gitlab")
	}
}

func TestGitlabObjectNeedsEveryField(t *testing.T) {
	e := newEnv(t, "Acme")
	noID := project("a", 20)
	delete(noID, "id")
	noHost := project("b", 20)
	delete(noHost, "web_url")
	for i, pr := range []M{noID, noHost} {
		e.ok("Merge Request Hook", mrEvent("open", i+1, pr, nil))
	}
	for _, ev := range e.events("pr.opened") {
		if _, has := data(ev)["gitlab"]; has {
			t.Errorf("incomplete project must not add data.gitlab: %v", data(ev))
		}
	}
	if n := len(e.events("pr.opened")); n != 2 {
		t.Errorf("events are still accepted: %d", n)
	}
}

func TestInstanceAdoptedThenMismatchRejected(t *testing.T) {
	e := newEnv(t, "Acme")
	pr := project("web", 20)
	e.ok("Merge Request Hook", mrEvent("open", 1, pr, nil))
	if i, _ := e.st.GetIntegration(e.id); i.Instance != "example.com" {
		t.Fatalf("instance %q", i.Instance)
	}
	e.ok("Merge Request Hook", mrEvent("merge", 1, pr, nil)) // same host: fine
	other := project("web", 20)
	other["web_url"] = "https://gitlab.evil.test:8443/Acme/web"
	c, m := e.send("Merge Request Hook", mrEvent("open", 2, other, nil))
	if c != 422 || m["error"] != "delivery is for another GitLab instance" {
		t.Fatalf("want 422 other instance, got %d %v", c, m)
	}
	if len(e.rejected()) != 1 {
		t.Errorf("rejected rows: %d", len(e.rejected()))
	}
}

func TestDraftTurnedReady(t *testing.T) {
	e := newEnv(t, "Acme")
	pr := project("web", 20)
	ch := func(k string, prev, cur any) M { return M{"changes": M{k: M{"previous": prev, "current": cur}}} }
	e.ok("Merge Request Hook", mrEvent("update", 1, pr, ch("draft", true, false)))
	e.ok("Merge Request Hook", mrEvent("update", 2, pr, ch("work_in_progress", true, false)))
	e.ok("Merge Request Hook", mrEvent("update", 3, pr, ch("title", "Draft: add x", "add x")))
	for _, c := range []M{ch("draft", false, true), ch("title", "add x", "add y"), ch("labels", nil, nil), {}} {
		if s := e.status("Merge Request Hook", mrEvent("update", 9, pr, c)); s != "ignored" {
			t.Errorf("%v: %s", c, s)
		}
	}
	evs := e.events("pr.opened")
	if len(evs) != 3 {
		t.Fatalf("pr.opened: %d", len(evs))
	}
	for _, ev := range evs {
		if data(ev)["draft"] != false {
			t.Errorf("draft: %v", data(ev))
		}
		gl(t, data(ev))
	}
}

func TestPublicStreamHasNoGitlabObject(t *testing.T) {
	for _, level := range []int{20, 0} { // public and hidden products alike
		e := newEnv(t, "Acme")
		e.ok("Merge Request Hook", mrEvent("open", 1, project("web", level), nil))
		ev := e.one("pr.opened")
		gl(t, data(ev)) // the stored envelope (what the consumer stream carries) has it
		raw, _ := json.Marshal(visibility.View(e.st, ev))
		var v M
		_ = json.Unmarshal(raw, &v)
		d := v["payload"].(M)["data"].(M)
		if _, has := d["gitlab"]; has {
			t.Errorf("level %d: public view leaks data.gitlab: %v", level, d)
		}
	}
}
