package gitlab

import (
	"net/url"
	"regexp"
	"strings"

	"github.com/ardihikaru/brain-town/backend/internal/github"
)

// Outcomes of translating one delivery (same words as GitHub's replies).
const (
	accepted = "accepted"
	ignored  = "ignored"
	skipped  = "skipped"
)

const zeroSHA = "0000000000000000000000000000000000000000"

// known lists the GitLab events the town uses. Anything else (including the confidential variants and system
// hooks) is answered "ignored" without parsing.
var known = map[string]bool{
	"Push Hook": true, "Tag Push Hook": true, "Merge Request Hook": true, "Issue Hook": true,
	"Note Hook": true, "Pipeline Hook": true,
}

var botName = regexp.MustCompile(`^(project|group)_\d+_bot`)

var (
	obj = github.Obj
	str = github.Str
)

// isBot reads the acting user's username: user.username, else the flat user_username (push and tag hooks have no
// user object). No GitLab payload has a bot flag; bot users are named project_<id>_bot_<hash> or group_<id>_bot_<hash>.
func isBot(p map[string]any) bool {
	name := str(obj(p, "user"), "username")
	if name == "" {
		name = str(p, "user_username")
	}
	return botName.MatchString(name)
}

// colors lists label colours as "#rrggbb"; GitLab already sends the leading "#".
func colors(p map[string]any) []any {
	out := []any{}
	labels, _ := p["labels"].([]any)
	for _, l := range labels {
		if lm, ok := l.(map[string]any); ok {
			if c := strings.TrimPrefix(str(lm, "color"), "#"); c != "" {
				out = append(out, "#"+c)
			}
		}
	}
	return out
}

func iidTask(m map[string]any, kind string) (string, map[string]any) {
	n := github.ID(m, "iid")
	if n == "" {
		return "", nil
	}
	return n, github.Task(n, str(m, "title"), kind)
}

func one(c github.Contrib) ([]github.Contrib, string) { return []github.Contrib{c}, accepted }

// translate maps one GitLab delivery to town contributions (more than one only for a push that also creates
// a branch, and for a pipeline with its jobs). All contributions of one delivery are grouped, or none.
func translate(event string, p map[string]any) ([]github.Contrib, string) {
	switch event {
	case "Push Hook":
		return push(p)
	case "Tag Push Hook":
		before, after := str(p, "before"), str(p, "after")
		ref := strings.TrimPrefix(str(p, "ref"), "refs/tags/")
		switch {
		case before == zeroSHA && after != zeroSHA:
			return one(refEvent("ref.created", "tag", ref))
		case after == zeroSHA && before != zeroSHA:
			return one(refEvent("ref.deleted", "tag", ref))
		}
	case "Merge Request Hook":
		return mergeRequest(p)
	case "Issue Hook":
		return issue(p)
	case "Note Hook":
		return note(p)
	case "Pipeline Hook":
		return pipeline(p)
	}
	return nil, ignored
}

func refEvent(typ, refType, ref string) github.Contrib {
	return github.Contrib{Type: typ, Grouped: true, Subject: refType, Data: map[string]any{"refType": refType, "count": 1, "ref": ref}}
}

func push(p map[string]any) ([]github.Contrib, string) {
	before, after := str(p, "before"), str(p, "after")
	branch := strings.TrimPrefix(str(p, "ref"), "refs/heads/")
	var out []github.Contrib
	switch {
	case before == zeroSHA && after != zeroSHA:
		out = append(out, refEvent("ref.created", "branch", branch))
	case after == zeroSHA && before != zeroSHA:
		out = append(out, refEvent("ref.deleted", "branch", branch))
	}
	if n, _ := github.Num(p, "total_commits_count"); n > 0 {
		out = append(out, github.Contrib{Type: "repo.pushed", Grouped: true, Subject: branch,
			Data: map[string]any{"commits": n, "branch": branch}})
	}
	if len(out) == 0 {
		return nil, ignored
	}
	return out, accepted
}

func mergeRequest(p map[string]any) ([]github.Contrib, string) {
	a := obj(p, "object_attributes")
	action := str(a, "action")
	if action == "approval" && isBot(p) {
		return nil, skipped
	}
	n, t := iidTask(a, "pr")
	if n == "" {
		return nil, ignored
	}
	pn, _ := github.Num(a, "iid")
	data := map[string]any{"pr": pn}
	if g := identity(p); g != nil {
		data["gitlab"] = g
	}
	if iss, ok := github.ClosesIssue(str(a, "description")); ok {
		data["issue"] = iss
	}
	switch action {
	case "open", "reopen":
		d, has := a["draft"].(bool)
		if !has {
			d = github.Bool(a, "work_in_progress")
		}
		data["draft"] = d
		return one(github.Contrib{Type: "pr.opened", Task: t, Data: data})
	case "merge":
		return one(github.Contrib{Type: "pr.merged", Task: t, Data: data})
	case "close":
		return one(github.Contrib{Type: "pr.closed", Task: t, Data: data})
	case "approval": // one user approves; "approved" means fully approved and would double-count
		d := map[string]any{"pr": pn, "approved": 1, "changes": 0, "commented": 0}
		if g := data["gitlab"]; g != nil {
			d["gitlab"] = g
		}
		return one(github.Contrib{Type: "pr.reviewed", Task: t, Grouped: true, Subject: n, Data: d})
	case "update": // only a draft turning ready counts: it is the moment the merge request opens for review
		if turnedReady(p) {
			data["draft"] = false
			return one(github.Contrib{Type: "pr.opened", Task: t, Data: data})
		}
	}
	return nil, ignored
}

// draftPrefix matches a title that marks a merge request as a draft.
var draftPrefix = regexp.MustCompile(`(?i)^\s*(\[draft\]|\(draft\)|draft:|\[wip\]|wip:)`)

// turnedReady is true when an update takes a merge request out of draft: changes.draft true to false, the legacy
// changes.work_in_progress likewise, or a title that loses its Draft:/WIP: prefix.
func turnedReady(p map[string]any) bool {
	ch := obj(p, "changes")
	for _, k := range []string{"draft", "work_in_progress"} {
		c := obj(ch, k)
		prev, ok1 := c["previous"].(bool)
		cur, ok2 := c["current"].(bool)
		if ok1 && ok2 && prev && !cur {
			return true
		}
	}
	t := obj(ch, "title")
	return draftPrefix.MatchString(str(t, "previous")) && !draftPrefix.MatchString(str(t, "current")) && str(t, "current") != ""
}

// hostOf is the hostname of project.web_url (no scheme, no port), or "".
func hostOf(proj map[string]any) string {
	u, err := url.Parse(str(proj, "web_url"))
	if err != nil {
		return ""
	}
	return strings.ToLower(u.Hostname())
}

// identity is data.gitlab of a merge request contribution: where the project lives, for the GAOS consumer. It is
// nil unless host, path_with_namespace and a numeric project id are all present (GAOS refuses incomplete frames).
func identity(p map[string]any) map[string]any {
	proj := obj(p, "project")
	host, pwn := hostOf(proj), str(proj, "path_with_namespace")
	id, ok := github.Num(proj, "id")
	if host == "" || pwn == "" || !ok {
		return nil
	}
	return map[string]any{"host": host, "pathWithNamespace": pwn, "projectId": id}
}

func issue(p map[string]any) ([]github.Contrib, string) {
	a := obj(p, "object_attributes")
	if v, _ := a["confidential"].(bool); v || str(p, "event_type") == "confidential_issue" {
		return nil, ignored
	}
	n, t := iidTask(a, "issue")
	if n == "" {
		return nil, ignored
	}
	switch str(a, "action") {
	case "open", "reopen":
		return one(github.Contrib{Type: "issue.opened", Task: t, Data: map[string]any{"labels": colors(p)}})
	case "close":
		return one(github.Contrib{Type: "issue.closed", Task: t, Data: map[string]any{"reason": "completed"}})
	case "update":
		if cur, _ := obj(p, "changes", "assignees")["current"].([]any); len(cur) > 0 {
			return one(github.Contrib{Type: "issue.assigned", Task: t, Data: map[string]any{}})
		}
	}
	return nil, ignored
}

func note(p map[string]any) ([]github.Contrib, string) {
	a := obj(p, "object_attributes")
	// GitLab sets the top-level event_type to confidential_note (the header stays Note Hook); internal is the current
	// name for a confidential note. issue.confidential is an extra guard.
	if str(p, "event_type") == "confidential_note" || github.Bool(a, "internal") || github.Bool(obj(p, "issue"), "confidential") {
		return nil, ignored
	}
	if act := str(a, "action"); act != "" && act != "create" {
		return nil, ignored // edited comments are not new activity
	}
	var n, subject string
	var t map[string]any
	switch str(a, "noteable_type") {
	case "Issue":
		n, t = iidTask(obj(p, "issue"), "issue")
	case "MergeRequest":
		n, t = iidTask(obj(p, "merge_request"), "pr")
		subject = "pr:" + n // issue and merge request numbers overlap in GitLab
	default: // Commit, Snippet
		return nil, ignored
	}
	if n == "" {
		return nil, ignored
	}
	if isBot(p) {
		return nil, skipped
	}
	if subject == "" {
		subject = "issue:" + n
	}
	return one(github.Contrib{Type: "issue.commented", Task: t, Grouped: true, Subject: subject, Data: map[string]any{"count": 1}})
}

// runStatus maps a GitLab pipeline status; canceled counts as failed, like GitHub's cancelled.
func runStatus(s string) string {
	switch s {
	case "success":
		return "passed"
	case "failed", "canceled":
		return "failed"
	}
	return ""
}

func jobStatus(s string) string {
	switch s {
	case "success", "skipped":
		return "passed"
	case "failed", "canceled":
		return "failed"
	case "running":
		return "running"
	}
	return "queued"
}

func pipeline(p map[string]any) ([]github.Contrib, string) {
	a := obj(p, "object_attributes")
	st := runStatus(str(a, "status"))
	rid := github.ID(a, "id")
	if st == "" || rid == "" {
		return nil, ignored
	}
	wf := str(a, "name")
	if wf == "" {
		wf = "pipeline"
	}
	run := github.Atoi(rid)
	d := map[string]any{"run": run, "workflow": wf}
	if n, ok := github.Num(obj(p, "merge_request"), "iid"); ok {
		d["pr"] = n
	}
	out := []github.Contrib{{Type: "ci.run", Grouped: true, Subject: rid, Data: d, RunStatus: st}}
	builds, _ := p["builds"].([]any)
	for _, b := range builds {
		bm, _ := b.(map[string]any)
		jid := github.ID(bm, "id")
		if jid == "" {
			continue
		}
		out = append(out, github.Contrib{Type: "ci.run", Grouped: true, Subject: rid,
			Data: map[string]any{"run": run}, JobID: jid, JobStatus: jobStatus(str(bm, "status"))})
	}
	return out, accepted
}
