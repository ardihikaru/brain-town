package github

import "time"

// Exports for sibling webhook receivers (internal/gitlab): the same rollup coalescer, the same stored
// envelope and the same payload accessors, so GitLab events look exactly like GitHub's to the town.

type (
	// Base identifies where a delivery came from.
	Base = base
	// Contrib is what one delivery adds to the town.
	Contrib = contrib
)

// Envelope builds the stored event body.
func Envelope(id, typ, org, repo string, hidden bool, at time.Time, task, data map[string]any) map[string]any {
	return envelope(id, typ, org, repo, hidden, at, task, data)
}

func Obj(m map[string]any, path ...string) map[string]any { return obj(m, path...) }
func Str(m map[string]any, k string) string               { return str(m, k) }
func Num(m map[string]any, k string) (int, bool)          { return num(m, k) }
func Bool(m map[string]any, k string) bool                { return boolean(m, k) }
func ID(m map[string]any, k string) string                { return id(m, k) }
func Atoi(s string) int                                   { return atoi(s) }

// Task builds the task object of an envelope.
func Task(n, title, kind string) map[string]any { return task(n, title, kind) }

// ClosesIssue returns the issue number named by the first "Closes/Fixes/Resolves #n" in text.
func ClosesIssue(text string) (int, bool) {
	if m := closes.FindStringSubmatch(text); m != nil {
		return atoi(m[1]), true
	}
	return 0, false
}
