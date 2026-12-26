package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"
)

// Runs against a real ArcadeDB: ARCADEDB_TEST_URL=http://127.0.0.1:19480 ARCADEDB_TEST_USER=root
// ARCADEDB_TEST_PASSWORD=... go test ./internal/store. Skipped when the URL is not set.
func arcade(t *testing.T) *Arcade {
	url := os.Getenv("ARCADEDB_TEST_URL")
	if url == "" {
		t.Skip("ARCADEDB_TEST_URL not set")
	}
	a := NewArcade(url, fmt.Sprintf("bttest%d", time.Now().UnixNano()%1e9), os.Getenv("ARCADEDB_TEST_USER"), os.Getenv("ARCADEDB_TEST_PASSWORD"))
	t.Cleanup(func() {
		_ = a.do(context.Background(), "POST", "/api/v1/server", map[string]string{"command": "drop database " + a.db}, nil)
	})
	return a
}

func count(t *testing.T, a *Arcade, sql string) int {
	rows, err := a.query(context.Background(), sql, nil)
	if err != nil || len(rows) != 1 {
		t.Fatalf("%s: %v %v", sql, rows, err)
	}
	return int(num(rows[0], "c"))
}

func TestArcadeRoundTrip(t *testing.T) {
	a := arcade(t)
	st, err := New(a)
	if err != nil {
		t.Fatal(err)
	}
	i, tok := st.CreateIntegration("qa", "QA", "")
	_, ok := st.AddAccepted(Accept{Integration: i.ID, Kind: "qa", Key: "k1", ID: "e1", Type: "qa.step", At: time.Now(),
		Product: "sipreport", Org: "sismedika", Raw: map[string]any{"id": "e1", "data": map[string]any{"step": "Sign in"}}})
	if !ok {
		t.Fatal("not accepted")
	}
	st.AddRejected(i.ID, "qa", "qa.step", 422, "bad")
	st.SetOrg("sismedika", ptr(Hidden), nil)
	st.SetProduct("sipreport", nil, nil, ptr("Imago"))
	st.SetSettings(Settings{RetentionDays: 7, Animation: false})
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}

	// graph: 2 events produced by the integration, one about the product, product belongs to the org
	if n := count(t, a, "SELECT count(*) AS c FROM PRODUCED"); n != 2 {
		t.Errorf("PRODUCED edges = %d", n)
	}
	if n := count(t, a, "SELECT count(*) AS c FROM ABOUT"); n != 1 {
		t.Errorf("ABOUT edges = %d", n)
	}
	if n := count(t, a, "SELECT count(*) AS c FROM BELONGS_TO"); n != 1 {
		t.Errorf("BELONGS_TO edges = %d", n)
	}

	// a fresh store (a restart) sees everything
	st2, err := New(a)
	if err != nil {
		t.Fatal(err)
	}
	if got, ok := st2.GetIntegration(i.ID); !ok || got.TokenHint != i.TokenHint || got.LastRejectedAt.IsZero() || got.LastEventAt.IsZero() {
		t.Errorf("integration after restart: %+v", got)
	}
	if _, good := st2.CheckToken(i.ID, tok); !good {
		t.Error("token no longer verifies after restart")
	}
	if o, _ := st2.GetOrg("sismedika"); o.Visibility != Hidden || o.Alias != "Org A" {
		t.Errorf("org: %+v", o)
	}
	if p, _ := st2.GetProduct("sipreport"); p.Hall != "Imago" || len(p.Sources) != 1 || p.Org != "sismedika" {
		t.Errorf("product: %+v", p)
	}
	evs := st2.Events(Query{Limit: 10})
	if len(evs) != 2 || evs[0].Raw["id"] != "e1" || evs[1].Delivery != Reject {
		t.Errorf("events: %+v", evs)
	}
	if s := st2.Settings(); s.RetentionDays != 7 || s.Animation {
		t.Errorf("settings: %+v", s)
	}
	if !st2.Seen(i.ID, "k1") {
		t.Error("dedupe key lost: a retried event would be accepted twice")
	}
	if ev, _ := st2.AddAccepted(Accept{Integration: i.ID, Kind: "qa", Key: "k2", ID: "e2", Type: "qa.step", At: time.Now(), Raw: map[string]any{}}); ev.Seq != 3 {
		t.Errorf("next seq after restart = %d, want 3", ev.Seq)
	}

	// rotate + delete + prune persist too
	tok2, _ := st2.RotateToken(i.ID)
	st2.Prune(time.Now().AddDate(0, 0, 8)) // retention is 7 days, so everything is older than the window
	if err := st2.Flush(); err != nil {
		t.Fatal(err)
	}
	st3, _ := New(a)
	if _, good := st3.CheckToken(i.ID, tok2); !good {
		t.Error("rotated token lost")
	}
	if n := len(st3.Events(Query{Limit: 10})); n != 0 {
		t.Errorf("events after prune = %d", n)
	}
	st3.DeleteIntegration(i.ID)
	st3.Flush()
	if n := count(t, a, "SELECT count(*) AS c FROM Integration"); n != 0 {
		t.Errorf("integration not deleted: %d", n)
	}
}

func TestFlushRetriesAfterFailure(t *testing.T) {
	a := arcade(t)
	st, err := New(a)
	if err != nil {
		t.Fatal(err)
	}
	st.CreateIntegration("gaos", "G", "")
	good := a.base
	a.base = "http://127.0.0.1:1" // unreachable
	if st.Flush() == nil {
		t.Fatal("expected a write error")
	}
	a.base = good
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}
	if n := count(t, a, "SELECT count(*) AS c FROM Integration"); n != 1 {
		t.Errorf("queued change was lost: %d", n)
	}
}

func ptr(s string) *string { return &s }

func TestArcadeKeepsOwnerTypeAndRepos(t *testing.T) {
	a := arcade(t)
	st, err := New(a)
	if err != nil {
		t.Fatal(err)
	}
	i := st.CreateSecretIntegration("github", "alice", "alice", "sealed", "wxyz")
	st.AdoptOwnerType(i.ID, "user")
	st.SetRepoHook(i.ID, "alpha", true, []string{"pull_request", "issues"})
	st.TouchRepo(i.ID, "beta", false, "push", time.Now())
	st.AddRejectedRepo(i.ID, "github", "issues", 422, "bad", "beta") // must not break the flush: no product named beta
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}
	st2, err := New(a)
	if err != nil {
		t.Fatal(err)
	}
	got, _ := st2.GetIntegration(i.ID)
	if got.OwnerType != "user" || len(got.Repos) != 2 || !got.Repos["alpha"].Private ||
		len(got.Repos["alpha"].HookEvents) != 2 || got.Repos["beta"].LastEventAt.IsZero() || got.Repos["beta"].LastRejectedAt.IsZero() {
		t.Errorf("after restart: %+v", got)
	}
	// A record written before these properties existed still loads.
	if err := a.script(context.Background(), "INSERT INTO Integration SET id='old-1', kind='github', name='old', events='[]'", nil); err != nil {
		t.Fatal(err)
	}
	st3, err := New(a)
	if err != nil {
		t.Fatal(err)
	}
	if old, ok := st3.GetIntegration("old-1"); !ok || old.OwnerType != "" || len(old.Repos) != 0 {
		t.Errorf("old record: %+v %v", old, ok)
	}
}

func TestBuildScriptCarriesOwnerTypeAndRepos(t *testing.T) {
	g := Integration{ID: "github-1", Kind: "github", OwnerType: "user", Events: []string{"issues"},
		Repos: map[string]RepoState{"a": {Name: "a", HookEvents: []string{"issues"}}}}
	sql, p := buildScript([]Op{{Kind: OpIntegration, Integration: &g}})
	if !strings.Contains(sql, "ownerType=:p0_ot") || !strings.Contains(sql, "repos=:p0_repos") {
		t.Errorf("script: %s", sql)
	}
	var back map[string]RepoState
	if p["p0_ot"] != "user" || json.Unmarshal([]byte(p["p0_repos"].(string)), &back) != nil || back["a"].HookEvents[0] != "issues" {
		t.Errorf("params: %v", p)
	}
	// A rejected event never gets an ABOUT edge: its product may not exist.
	sql, _ = buildScript([]Op{{Kind: OpEvent, Event: &Event{Seq: 1, Delivery: Reject, Product: "x"}}})
	if strings.Contains(sql, "ABOUT") {
		t.Error("rejected event creates an ABOUT edge")
	}
}

func rows(t *testing.T, a *Arcade, sql string) []map[string]any {
	r, err := a.query(context.Background(), sql, nil)
	if err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
	return r
}

// Old-shape data (Animora events and a GitHub repo "animora" sharing the product key) written through the store,
// then migrated by the next start; checks columns, raw, ABOUT edges and products in the real database.
func TestArcadeMigratesAnimoraProduct(t *testing.T) {
	a := arcade(t)
	st, err := New(a)
	if err != nil {
		t.Fatal(err)
	}
	gi := st.CreateSecretIntegration("github", "alice", "ardihikaru", "sealed", "wxyz")
	ai, _ := st.CreateIntegration("animora", "A", "ardihikaru")
	if _, ok := st.AddAccepted(Accept{Integration: gi.ID, Kind: "github", Key: "g1", ID: "g1", Type: "github.push", At: time.Now(),
		Product: "animora", Org: "ardihikaru", Raw: map[string]any{"id": "g1", "product": "animora"}}); !ok {
		t.Fatal("github event")
	}
	for _, id := range []string{"v1", "v2"} {
		if _, ok := st.AddAccepted(Accept{Integration: ai.ID, Kind: "animora", Key: id, ID: id, Type: "video.published", At: time.Now(),
			Product: "animora", ProductName: "Animora", Vis: Public, Org: "ardihikaru", Raw: map[string]any{"id": id, "product": "animora", "data": map[string]any{"title": "T"}}}); !ok {
			t.Fatal("animora event")
		}
	}
	st.SetProduct("animora", ptr(Hidden), nil, nil) // the owner hid the repo
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}
	if n := count(t, a, "SELECT count(*) AS c FROM ABOUT"); n != 3 {
		t.Fatalf("ABOUT before = %d", n)
	}

	check := func(label string) {
		t.Helper()
		if n := count(t, a, "SELECT count(*) AS c FROM Event WHERE kind='animora' AND product='@animora-video'"); n != 2 {
			t.Errorf("%s: re-keyed events = %d", label, n)
		}
		if n := count(t, a, "SELECT count(*) AS c FROM Event WHERE kind='github' AND product='animora'"); n != 1 {
			t.Errorf("%s: github events = %d", label, n)
		}
		if n := count(t, a, "SELECT count(*) AS c FROM Event WHERE raw LIKE '%\"product\":\"@animora-video\"%'"); n != 2 {
			t.Errorf("%s: raw re-keyed = %d", label, n)
		}
		targets := map[string]int{}
		for _, r := range rows(t, a, "SELECT key FROM (SELECT expand(out('ABOUT')) FROM Event)") {
			targets[str(r, "key")]++
		}
		if targets["@animora-video"] != 2 || targets["animora"] != 1 || len(targets) != 2 {
			t.Errorf("%s: ABOUT targets %v", label, targets)
		}
		ps := rows(t, a, "SELECT key, visibility, sources, hall FROM Product")
		got := map[string]map[string]any{}
		for _, r := range ps {
			got[str(r, "key")] = r
		}
		if len(got) != 2 || str(got["@animora-video"], "visibility") != Public || str(got["@animora-video"], "sources") != `["Animora"]` ||
			str(got["animora"], "visibility") != Hidden || str(got["animora"], "sources") != `["GitHub"]` {
			t.Errorf("%s: products %v", label, ps)
		}
	}

	st2, err := New(a) // migration runs
	if err != nil {
		t.Fatal(err)
	}
	if err := st2.Flush(); err != nil {
		t.Fatal(err)
	}
	check("after migration")

	st3, err := New(a) // nothing left to do
	if err != nil {
		t.Fatal(err)
	}
	st3.mu.Lock()
	n := len(st3.ops)
	st3.mu.Unlock()
	if n != 0 {
		t.Errorf("third start queued %d ops", n)
	}
	st3.Flush()
	check("after third start")
}

// A Seen table past ArcadeDB's 20000-row HTTP truncation must load completely, including keys with the \x00
// separator, and a key written last must still dedupe after the reload.
func TestArcadeLoadsMoreThanTruncationLimitOfSeen(t *testing.T) {
	a := arcade(t)
	st, err := New(a)
	if err != nil {
		t.Fatal(err)
	}
	const total = 20500
	for i := 0; i < total-1; i++ {
		if !st.ClaimDelivery("gh-1", fmt.Sprintf("d%05d", i)) {
			t.Fatalf("claim %d", i)
		}
		if i%500 == 499 {
			if err := st.Flush(); err != nil {
				t.Fatal(err)
			}
		}
	}
	if _, ok := st.AddAccepted(Accept{Integration: "zzz", Kind: "qa", Key: "last", ID: "last", Type: "qa.step", At: time.Now(), Raw: map[string]any{}}); !ok {
		t.Fatal("last key not accepted")
	}
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}
	if n := count(t, a, "SELECT count(*) AS c FROM Seen"); n != total {
		t.Fatalf("Seen rows written = %d, want %d", n, total)
	}
	if n := len(rows(t, a, "SELECT k, at FROM Seen")); n != 20000 {
		t.Logf("unbounded SELECT returned %d rows (expected the 20000 truncation)", n)
	} else {
		t.Logf("unbounded SELECT returned %d of %d rows: the truncation the pagination works around", n, total)
	}
	st2, err := New(a)
	if err != nil {
		t.Fatal(err)
	}
	if n := len(st2.s.Seen); n != total {
		t.Fatalf("Seen after reload = %d, want %d", n, total)
	}
	if !st2.Seen("gh-1", "d00000") || !st2.Seen("gh-1", "d20498") || !st2.Seen("zzz", "last") {
		t.Error("a dedupe key was lost after reload")
	}
	if _, ok := st2.AddAccepted(Accept{Integration: "zzz", Kind: "qa", Key: "last", ID: "last2", Type: "qa.step", At: time.Now(), Raw: map[string]any{}}); ok {
		t.Error("the last-written key was accepted twice after reload")
	}
}

// lostReply applies to the real persister, then reports a timeout: the commit landed, its reply did not.
type lostReply struct {
	*Arcade
	lose bool
}

func (l *lostReply) Apply(ctx context.Context, ops []Op) error {
	if err := l.Arcade.Apply(ctx, ops); err != nil {
		return err
	}
	if l.lose {
		l.lose = false
		return context.DeadlineExceeded
	}
	return nil
}

// Production, 2026-12-22: one lost reply made every later write fail as a duplicate Event[seq].
func TestArcadeRetryAfterALostReplyKeepsOneEvent(t *testing.T) {
	a := arcade(t)
	p := &lostReply{Arcade: a}
	st, err := New(p)
	if err != nil {
		t.Fatal(err)
	}
	i, _ := st.CreateIntegration("qa", "QA", "")
	accept := func(id string) {
		if _, ok := st.AddAccepted(Accept{Integration: i.ID, Kind: "qa", Key: id, ID: id, Type: "qa.step", At: time.Now(),
			Product: "sipreport", Org: "sismedika", Raw: map[string]any{"id": id}}); !ok {
			t.Fatal("not accepted")
		}
	}
	accept("e1")
	p.lose = true
	if st.Flush() == nil {
		t.Fatal("expected the lost reply to be an error")
	}
	accept("e2")
	if err := st.Flush(); err != nil {
		t.Fatalf("the retry was refused: %v", err)
	}
	for _, typ := range []string{"Event", "PRODUCED", "ABOUT"} {
		if n := count(t, a, "SELECT count(*) AS c FROM "+typ); n != 2 {
			t.Errorf("%s = %d, want 2", typ, n)
		}
	}
	if n := count(t, a, "SELECT count(*) AS c FROM Event WHERE eventId = 'e1'"); n != 1 {
		t.Errorf("e1 stored %d times", n)
	}
}

// failOnCall fails one Apply call and records what every call carried.
type failOnCall struct {
	fakePersister
	fail  int
	calls [][]Op
}

func (f *failOnCall) Apply(_ context.Context, ops []Op) error {
	f.calls = append(f.calls, append([]Op(nil), ops...))
	if len(f.calls) == f.fail {
		return context.DeadlineExceeded
	}
	return nil
}

func TestFlushKeepsOnlyTheUnconfirmedChunks(t *testing.T) {
	p := &failOnCall{fail: 2}
	st := &Store{p: p}
	for i := 0; i < 2*applyChunk+50; i++ {
		st.ops = append(st.ops, Op{Kind: OpSeen, Key: fmt.Sprint(i)})
	}
	if st.Flush() == nil {
		t.Fatal("expected a write error")
	}
	if len(st.ops) != applyChunk+50 || st.ops[0].Key != fmt.Sprint(applyChunk) {
		t.Fatalf("kept %d ops from %q; want the %d not confirmed", len(st.ops), st.ops[0].Key, applyChunk+50)
	}
	if err := st.Flush(); err != nil || len(st.ops) != 0 || len(p.calls) != 4 {
		t.Fatalf("second flush: err %v, %d left, %d calls", err, len(st.ops), len(p.calls))
	}
}

func TestBuildScriptSkipsAnEventAlreadyThere(t *testing.T) {
	sql, _ := buildScript([]Op{{Kind: OpEvent, Event: &Event{Seq: 7}}})
	guard, ins := strings.Index(sql, "IF ($e0.size() = 0) {"), strings.Index(sql, "INSERT INTO Event")
	if guard < 0 || ins < guard {
		t.Errorf("the event insert is not safe to retry: %s", sql)
	}
}

// Seen rows with distinct `at`, one per second from base.
func fillSeen(t *testing.T, a *Arcade, base time.Time, n int) {
	for i := 0; i < n; i += applyChunk {
		var ops []Op
		for j := i; j < min(i+applyChunk, n); j++ {
			ops = append(ops, Op{Kind: OpSeen, Key: fmt.Sprintf("k%06d", j), At: base.Add(time.Duration(j) * time.Second)})
		}
		if err := a.Apply(context.Background(), ops); err != nil {
			t.Fatal(err)
		}
	}
}

// pruneBy prunes the first n rows in steps of step, as hourly prunes with a moving cut would. It returns how many
// rows were gone when a prune failed (or n when none did), and that error.
func pruneBy(a *Arcade, base time.Time, n, step int) (int, error) {
	for done := step; done <= n; done += step {
		cut := base.Add(time.Duration(done) * time.Second)
		if err := a.Apply(context.Background(), []Op{{Kind: OpPrune, Cut: cut}}); err != nil {
			return done - step, err
		}
	}
	return n, nil
}

// ArcadeDB 26.7.2 keeps a tombstone for each deleted key of an LSM index and its cursor gives up after about 1024 of
// them in a row, so repeated prunes over Seen[at] ended in "Detected infinite loop". The schema has no such index now
// and drops it from older databases; the prune scans the bucket.
func TestArcadePruneWorksOnceTheTimeIndexesAreDropped(t *testing.T) {
	a := arcade(t)
	ctx := context.Background()
	if err := a.Init(ctx); err != nil {
		t.Fatal(err)
	}
	const total, step = 12000, 400
	base := time.Now().UTC().Add(-48 * time.Hour).Truncate(time.Second)

	// A database from before: both indexes exist.
	if err := a.script(ctx, "CREATE INDEX IF NOT EXISTS ON Seen (at) NOTUNIQUE;\nCREATE INDEX IF NOT EXISTS ON Event (received) NOTUNIQUE;", nil); err != nil {
		t.Fatal(err)
	}
	if n := count(t, a, "SELECT count(*) AS c FROM schema:indexes WHERE name IN ['Seen[at]', 'Event[received]']"); n != 2 {
		t.Fatalf("old indexes found = %d, want 2", n)
	}
	fillSeen(t, a, base, total)
	gone, err := pruneBy(a, base, total, step)
	if err == nil {
		t.Logf("pruning with the old indexes did not fail (%d rows): this ArcadeDB has no such limit", gone)
	} else {
		t.Logf("with the old indexes the prune failed after %d rows: %v", gone, err)
		var ae *arcadeError
		if !errors.As(err, &ae) || Refused(err) {
			t.Errorf("want an answered, not refused, error; got %T %v", err, err)
		}
	}

	// Init drops them, and pruning the rest works.
	if err := a.Init(ctx); err != nil {
		t.Fatal(err)
	}
	if n := count(t, a, "SELECT count(*) AS c FROM schema:indexes WHERE name IN ['Seen[at]', 'Event[received]']"); n != 0 {
		t.Fatalf("indexes left after Init = %d", n)
	}
	if err := a.Init(ctx); err != nil { // idempotent
		t.Fatal(err)
	}
	if _, err := pruneBy(a, base, total, step); err != nil {
		t.Fatalf("prune after Init: %v", err)
	}
	if n := count(t, a, "SELECT count(*) AS c FROM Seen"); n != 0 {
		t.Errorf("Seen rows left = %d", n)
	}
}
