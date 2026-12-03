package gitlab

import (
	"fmt"
	"testing"
)

func TestPush(t *testing.T) {
	e := newEnv(t, "")
	pr := project("r", 20)
	e.ok("Push Hook", M{"before": "a1", "after": "b2", "ref": "refs/heads/main", "total_commits_count": 3, "project": pr})
	e.ok("Push Hook", M{"before": "a1", "after": "b2", "ref": "refs/heads/main", "total_commits_count": 2, "project": pr})
	ev := e.one("repo.pushed")
	if d := data(ev); d["commits"] != 5 || d["branch"] != "main" {
		t.Errorf("pushes on one branch roll up: %v", d)
	}
	if ev.Raw["product"].(M)["key"] != "r" || ev.Org != "Acme" {
		t.Errorf("product/org: %v %q", ev.Raw["product"], ev.Org)
	}

	// New branch: ref.created, plus the commits it brought.
	e = newEnv(t, "")
	e.ok("Push Hook", M{"before": zeroSHA, "after": "b2", "ref": "refs/heads/feat/x", "total_commits_count": 1, "project": pr})
	e.ok("Push Hook", M{"before": zeroSHA, "after": "b3", "ref": "refs/heads/feat/y", "total_commits_count": 0, "project": pr})
	e.co.FlushAll()
	created := e.events("ref.created")
	if len(created) != 1 || data(created[0])["refType"] != "branch" || data(created[0])["count"] != 2 {
		t.Errorf("ref.created rolls up per refType: %+v", created)
	}
	if n := len(e.events("repo.pushed")); n != 1 {
		t.Errorf("want 1 repo.pushed, got %d", n)
	}

	// Branch deleted.
	e = newEnv(t, "")
	e.ok("Push Hook", M{"before": "a1", "after": zeroSHA, "ref": "refs/heads/old", "total_commits_count": 0, "project": pr})
	d := data(e.one("ref.deleted"))
	if d["refType"] != "branch" || d["ref"] != "old" || d["count"] != 1 {
		t.Errorf("ref.deleted: %v", d)
	}
}

func TestTagPush(t *testing.T) {
	e := newEnv(t, "")
	pr := project("r", 20)
	e.ok("Tag Push Hook", M{"before": zeroSHA, "after": "b2", "ref": "refs/tags/v1.0", "project": pr})
	e.ok("Tag Push Hook", M{"before": "b2", "after": zeroSHA, "ref": "refs/tags/v0.9", "project": pr})
	c, d := data(e.one("ref.created")), data(e.one("ref.deleted"))
	if c["refType"] != "tag" || c["ref"] != "v1.0" || d["refType"] != "tag" || d["ref"] != "v0.9" {
		t.Errorf("created %v deleted %v", c, d)
	}
}

func TestMergeRequest(t *testing.T) {
	e := newEnv(t, "")
	pr := project("r", 20)
	mr := func(action string, extra M) M {
		a := M{"iid": 4, "title": "Add thing", "action": action, "description": "Fixes #12 and more", "draft": true}
		for k, v := range extra {
			a[k] = v
		}
		return M{"object_attributes": a, "user": M{"username": "alice"}, "project": pr}
	}
	e.ok("Merge Request Hook", mr("open", nil))
	e.ok("Merge Request Hook", mr("reopen", M{"iid": 5, "description": "", "draft": nil, "work_in_progress": true}))
	e.ok("Merge Request Hook", mr("merge", M{"iid": 6}))
	e.ok("Merge Request Hook", mr("close", M{"iid": 7}))
	e.co.FlushAll()
	opened := e.events("pr.opened")
	if len(opened) != 2 {
		t.Fatalf("pr.opened: %d", len(opened))
	}
	byPR := map[any]M{}
	for _, ev := range opened {
		byPR[data(ev)["pr"]] = data(ev)
	}
	if d := byPR[4]; d["draft"] != true || d["issue"] != 12 {
		t.Errorf("open: %v", d)
	}
	if d := byPR[5]; d["draft"] != true || d["issue"] != nil {
		t.Errorf("reopen with work_in_progress fallback: %v", d)
	}
	if m := e.one("pr.merged"); data(m)["pr"] != 6 || m.Raw["task"].(M)["kind"] != "pr" || m.Raw["task"].(M)["id"] != "6" {
		t.Errorf("merged: %v", m.Raw)
	}
	if c := e.one("pr.closed"); data(c)["pr"] != 7 {
		t.Errorf("closed: %v", c.Raw)
	}
}

func TestApprovals(t *testing.T) {
	e := newEnv(t, "")
	pr := project("r", 20)
	ap := func(user M, a string) M {
		return M{"object_attributes": M{"iid": 4, "title": "t", "action": a}, "user": user, "project": pr}
	}
	e.ok("Merge Request Hook", ap(M{"username": "alice"}, "approval"))
	e.ok("Merge Request Hook", ap(M{"username": "bob"}, "approval"))
	if s := e.status("Merge Request Hook", ap(M{"username": "project_12_bot_abc"}, "approval")); s != "skipped" {
		t.Errorf("project bot: %s", s)
	}
	if s := e.status("Merge Request Hook", ap(user("project_42_bot_3f9a1c2d7e"), "approval")); s != "skipped" {
		t.Errorf("realistic bot username: %s", s)
	}
	if s := e.status("Merge Request Hook", ap(M{"username": "alice"}, "approved")); s != "ignored" {
		t.Errorf("approved: %s", s)
	}
	d := data(e.one("pr.reviewed"))
	if d["approved"] != 2 || d["pr"] != 4 {
		t.Errorf("two approvals roll up: %v", d)
	}
	// Bot MRs are kept (bots are skipped only for notes and approvals).
	e.ok("Merge Request Hook", M{"object_attributes": M{"iid": 9, "title": "bump", "action": "open"}, "user": M{"username": "group_3_bot_x"}, "project": pr})
	if len(e.events("pr.opened")) != 1 {
		t.Error("bot MR should be kept")
	}
}

func TestIssues(t *testing.T) {
	e := newEnv(t, "")
	pr := project("r", 20)
	e.ok("Issue Hook", M{"object_attributes": M{"iid": 1, "title": "Bug", "action": "open"}, "user": M{"username": "project_1_bot_z"},
		"labels": []any{M{"color": "#d9534f"}, M{"color": "428BCA"}, M{"title": "nocolor"}}, "project": pr})
	e.ok("Issue Hook", M{"object_attributes": M{"iid": 2, "title": "Bug 2", "action": "close"}, "project": pr})
	e.ok("Issue Hook", M{"object_attributes": M{"iid": 3, "title": "Bug 3", "action": "update"},
		"changes": M{"assignees": M{"previous": []any{}, "current": []any{M{"id": 1}}}}, "project": pr})
	o := e.one("issue.opened")
	if fmt.Sprint(data(o)["labels"]) != "[#d9534f #428BCA]" || o.Raw["task"].(M)["kind"] != "issue" || o.Raw["task"].(M)["title"] != "Bug" {
		t.Errorf("opened: %v", o.Raw)
	}
	if c := e.one("issue.closed"); data(c)["reason"] != "completed" {
		t.Errorf("closed: %v", c.Raw)
	}
	e.one("issue.assigned")
}

func TestNotes(t *testing.T) {
	e := newEnv(t, "")
	pr := project("r", 20)
	note := func(typ, key string, iid int, user M) M {
		return M{"object_attributes": M{"noteable_type": typ, "action": "create"}, key: M{"iid": iid, "title": "T"}, "user": user, "project": pr}
	}
	e.ok("Note Hook", note("Issue", "issue", 1, M{"username": "a"}))
	e.ok("Note Hook", note("Issue", "issue", 1, M{"username": "b"}))
	e.ok("Note Hook", note("MergeRequest", "merge_request", 1, M{"username": "a"}))
	if s := e.status("Note Hook", note("Issue", "issue", 1, M{"username": "project_5_bot"})); s != "skipped" {
		t.Errorf("bot note: %s", s)
	}
	n := M{"object_attributes": M{"noteable_type": "Issue", "action": "update"}, "issue": M{"iid": 1}, "project": pr}
	if s := e.status("Note Hook", n); s != "ignored" {
		t.Errorf("edited note: %s", s)
	}
	e.co.FlushAll()
	evs := e.events("issue.commented")
	if len(evs) != 2 {
		t.Fatalf("want one rollup per task, got %d", len(evs))
	}
	for _, ev := range evs {
		kind := ev.Raw["task"].(M)["kind"]
		if (kind == "issue" && data(ev)["count"] != 2) || (kind == "pr" && data(ev)["count"] != 1) {
			t.Errorf("%v: %v", kind, data(ev))
		}
	}
}

func TestPipeline(t *testing.T) {
	e := newEnv(t, "")
	pr := project("r", 20)
	e.ok("Pipeline Hook", M{"object_attributes": M{"id": 31, "status": "failed", "name": "Build"}, "merge_request": M{"iid": 8},
		"builds": []any{M{"id": 1, "status": "success"}, M{"id": 2, "status": "failed"}, M{"id": 3, "status": "canceled"}}, "project": pr})
	e.ok("Pipeline Hook", M{"object_attributes": M{"id": 32, "status": "success"}, "builds": []any{M{"id": 9, "status": "success"}}, "project": pr})
	e.ok("Pipeline Hook", M{"object_attributes": M{"id": 33, "status": "canceled"}, "project": pr})
	e.co.FlushAll()
	runs := map[any]M{}
	for _, ev := range e.events("ci.run") {
		runs[data(ev)["run"]] = data(ev)
	}
	a := runs[31]
	if a["status"] != "failed" || a["workflow"] != "Build" || a["pr"] != 8 || fmt.Sprint(a["jobs"]) != "map[done:3 failed:2 total:3]" {
		t.Errorf("run 31: %v", a)
	}
	b := runs[32]
	if b["status"] != "passed" || b["workflow"] != "pipeline" || b["pr"] != nil || fmt.Sprint(b["jobs"]) != "map[done:1 failed:0 total:1]" {
		t.Errorf("run 32: %v", b)
	}
	if runs[33]["status"] != "failed" {
		t.Errorf("canceled run: %v", runs[33])
	}
}

func TestPipelineNulls(t *testing.T) {
	e := newEnv(t, "")
	e.ok("Pipeline Hook", M{"object_kind": "pipeline", "object_attributes": M{"id": 40, "status": "success", "name": nil},
		"merge_request": nil, "user": user("alice"), "project": project("r", 20), "commit": M{"id": "abc"},
		"builds": []any{M{"id": 1, "status": "success"}}, "bridges": []any{}})
	e.co.FlushAll()
	d := data(e.one("ci.run"))
	if d["workflow"] != "pipeline" || d["pr"] != nil || d["status"] != "passed" {
		t.Errorf("null name and merge_request: %v", d)
	}
}
