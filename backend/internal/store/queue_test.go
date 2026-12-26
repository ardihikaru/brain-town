package store

import (
	"context"
	"fmt"
	"io"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ardihikaru/brain-town/backend/internal/consumer"
)

// memP is a Persister that records what was applied and can be told how to fail.
type memP struct {
	down    bool
	refuse  string // the key it refuses
	applied []string
}

func (m *memP) Init(context.Context) error             { return nil }
func (m *memP) Load(context.Context) (Snapshot, error) { return Snapshot{}, nil }
func (m *memP) Apply(_ context.Context, ops []Op) error {
	if m.down {
		return context.DeadlineExceeded
	}
	for _, o := range ops {
		if m.refuse != "" && o.Key == m.refuse { // the chunk is one transaction: nothing of it lands
			return &arcadeError{status: 500, Exception: "com.arcadedb.exception.ValidationException"}
		}
	}
	for _, o := range ops {
		m.applied = append(m.applied, o.Key)
	}
	return nil
}

func seen(n int) []Op {
	var ops []Op
	for i := 0; i < n; i++ {
		ops = append(ops, Op{Kind: OpSeen, Key: fmt.Sprint(i)})
	}
	return ops
}

func TestARefusedChangeDoesNotBlockTheOthers(t *testing.T) {
	p, dir := &memP{refuse: "120"}, t.TempDir()
	st := &Store{p: p, dir: dir, ops: seen(250)}
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}
	if h := st.Health(time.Now()); len(p.applied) != 249 || h.Rejected != 1 || h.Pending != 0 || !h.OK {
		t.Fatalf("applied %d, health %+v; want 249 applied and 1 rejected", len(p.applied), h)
	}
	b, _ := os.ReadFile(filepath.Join(dir, rejectedFile))
	if strings.Count(string(b), "\n") != 1 || !strings.Contains(string(b), `"key":"120"`) {
		t.Errorf("rejected file: %s", b)
	}
}

func TestOnlyAnAnswerAboutTheChangeItselfIsARefusal(t *testing.T) {
	for exc, want := range map[string]bool{
		"com.arcadedb.exception.DuplicatedKeyException":          true,
		"com.arcadedb.exception.ValidationException":             true,
		"com.arcadedb.exception.TransactionException":            false, // expired
		"com.arcadedb.exception.DatabaseOperationException":      false, // database not available
		"com.arcadedb.server.security.ServerSecurityException":   false, // wrong password
		"com.arcadedb.exception.ConcurrentModificationException": false,
		"": false,
	} {
		if got := Refused(fmt.Errorf("wrapped: %w", &arcadeError{status: 500, Exception: exc})); got != want {
			t.Errorf("Refused(%q) = %v", exc, got)
		}
	}
	if Refused(context.DeadlineExceeded) {
		t.Error("a timeout is not a refusal")
	}
}

func TestHealthTurnsRedWhenWritesKeepFailingAndGreenAfter(t *testing.T) {
	p := &memP{down: true}
	st := &Store{p: p, ops: seen(3)}
	_ = st.Flush()
	now := time.Now()
	if h := st.Health(now.Add(time.Minute)); !h.OK || h.Pending != 3 {
		t.Errorf("after one minute: %+v", h)
	}
	if h := st.Health(now.Add(3 * time.Minute)); h.OK || h.Behind < 170 {
		t.Errorf("after three minutes: %+v", h)
	}
	p.down = false
	_ = st.Flush()
	if h := st.Health(now.Add(time.Hour)); !h.OK || h.Pending != 0 || h.Behind != 0 {
		t.Errorf("after recovery: %+v", h)
	}
}

func TestTickWaitsOutTheBackoff(t *testing.T) {
	p := &memP{down: true}
	st := &Store{p: p, ops: seen(1)}
	for i := 0; i < 10; i++ {
		_ = st.Flush()
	}
	if st.backoff != maxBackoff {
		t.Errorf("backoff = %s", st.backoff)
	}
	p.down = false
	st.dir = t.TempDir()
	st.tick(time.Now())
	if len(p.applied) != 0 {
		t.Error("retried inside the backoff")
	}
	if _, err := os.Stat(filepath.Join(st.dir, spoolFile)); err != nil {
		t.Error("what arrived during the backoff is not on disk")
	}
	st.tick(time.Now().Add(maxBackoff + time.Second))
	if len(p.applied) != 1 {
		t.Error("not retried after the backoff")
	}
}

func TestAKilledProcessLeavesItsQueueToTheNext(t *testing.T) {
	dir, p := t.TempDir(), &memP{down: true}
	st, err := Open(p, dir)
	if err != nil {
		t.Fatal(err)
	}
	st.ops = seen(150)
	_ = st.Flush() // fails; then the process is killed: no close()
	if fi, err := os.Stat(filepath.Join(dir, spoolFile)); err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("spool: %v %v", fi, err)
	}
	if _, err := Open(p, dir); err == nil {
		t.Fatal("started without the saved queue while the database is down")
	}
	p.down = false
	st2, err := Open(p, dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(p.applied) != 150 || p.applied[149] != "149" || st2.Health(time.Now()).Pending != 0 {
		t.Errorf("replayed %d", len(p.applied))
	}
	if _, err := os.Stat(filepath.Join(dir, spoolFile)); !os.IsNotExist(err) {
		t.Error("the replayed queue is still on disk")
	}
}

// close must save before it tries: the container is killed before a timed-out write returns.
func TestCloseSavesTheQueueBeforeWriting(t *testing.T) {
	dir := t.TempDir()
	st := &Store{dir: dir, ops: seen(2)}
	saved := false
	st.p = applyFunc(func([]Op) error {
		_, err := os.Stat(filepath.Join(dir, spoolFile))
		saved = err == nil
		return nil
	})
	st.close()
	if !saved {
		t.Error("the queue was not on disk when the last write began")
	}
	if _, err := os.Stat(filepath.Join(dir, spoolFile)); !os.IsNotExist(err) {
		t.Error("the queue is still on disk after it was written")
	}
}

type applyFunc func([]Op) error

func (applyFunc) Init(context.Context) error                { return nil }
func (applyFunc) Load(context.Context) (Snapshot, error)    { return Snapshot{}, nil }
func (f applyFunc) Apply(_ context.Context, ops []Op) error { return f(ops) }

func TestAnUnreadableQueueIsKeptAsideNotFatal(t *testing.T) {
	dir := t.TempDir()
	_ = os.WriteFile(filepath.Join(dir, spoolFile), []byte("cut off"), 0o600)
	if _, err := Open(&memP{}, dir); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, spoolFile+".bad")); err != nil {
		t.Error(err)
	}
}

// Every op must produce the same statements after a trip to disk: the JSON tags hide credentials from the admin API,
// and a queue that lost them would erase them from the database.
func TestTheQueueOnDiskLosesNothing(t *testing.T) {
	at := time.Date(2026, 12, 22, 3, 4, 5, 6, time.UTC)
	ops := []Op{
		{Kind: OpIntegration, Integration: &Integration{ID: "g", Kind: "github", Name: "G", TokenHash: "th", TokenHint: "hint", SecretEnc: "sealed", Events: []string{"push"}, OwnerType: "user", CreatedAt: at,
			Repos: map[string]RepoState{"r": {Name: "r", Private: true, HookEvents: []string{"push"}, LastEventAt: at}}}},
		{Kind: OpConsumer, Consumer: &consumer.Consumer{ID: "c", Name: "C", TokenHash: "consumer-hash", TokenHint: "h", CreatedAt: at, Scope: consumer.Scope{Owners: []string{"o"}, Repos: []string{"r"}}}},
		{Kind: OpOrg, Org: &Org{Key: "o", Visibility: Hidden, Alias: "A"}},
		{Kind: OpProduct, Product: &Product{Key: "p", Org: "o", Name: "P", Hall: "h"}},
		{Kind: OpEvent, Event: &Event{Seq: 9, ID: "e", Integration: "g", At: at, Received: at, Delivery: OK, Product: "p",
			Raw: map[string]any{"null": nil, "n": 1.5, "l": []any{"x", nil, map[string]any{"y": true}}}}},
		{Kind: OpEvent, Event: &Event{Seq: 10, Delivery: Reject, Status: 422}},
		{Kind: OpEventUpdate, Event: &Event{Seq: 9, Product: "q", Raw: map[string]any{"a": "b"}}},
		{Kind: OpSettings, Settings: &Settings{}},
		{Kind: OpSettings, Settings: &Settings{RetentionDays: 7, Animation: true, Timezone: "Asia/Jakarta"}},
		{Kind: OpSeen, Key: "g\x00d", At: at}, {Kind: OpPrune, Cut: at},
		{Kind: OpRekeyEvents, EventKind: "animora", From: "a", To: "b"},
		{Kind: OpProductDel, Key: "x"}, {Kind: OpIntegrationDel, Key: "y"}, {Kind: OpConsumerDel, Key: "z"},
	}
	kinds := map[OpKind]bool{}
	for _, o := range ops {
		kinds[o.Kind] = true
	}
	if len(kinds) != int(OpConsumerDel) {
		t.Fatalf("%d op kinds covered of %d", len(kinds), OpConsumerDel)
	}
	b, err := encodeSpool(ops)
	if err != nil {
		t.Fatal(err)
	}
	back, err := decodeSpool(b)
	if err != nil {
		t.Fatal(err)
	}
	for i := range ops {
		s1, p1 := buildScript(ops[i : i+1])
		s2, p2 := buildScript(back[i : i+1])
		if s1 != s2 || !reflect.DeepEqual(p1, p2) {
			t.Errorf("op %d changed on disk:\n%v\n%v", i, p1, p2)
		}
	}
}

// Against a real ArcadeDB, behind a proxy that cuts the line before the request arrives, or after the commit.
func TestArcadeOutagesLoseAndDuplicateNothing(t *testing.T) {
	a := arcade(t)
	real, dir := a.base, t.TempDir()
	var mode, before, after atomic.Int64 // mode 1 cuts every request
	var mu sync.Mutex
	rnd := rand.New(rand.NewSource(1)) // a fixed sequence, but no fixed rhythm: a retry must not meet the same cut forever
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cut := func() { panic(http.ErrAbortHandler) }
		write := strings.Contains(r.URL.Path, "/command/")
		mu.Lock()
		k := rnd.Intn(4)
		mu.Unlock()
		if mode.Load() == 1 || write && k == 1 {
			before.Add(1)
			cut() // never reached the database
		}
		body, _ := io.ReadAll(r.Body)
		req, _ := http.NewRequest(r.Method, real+r.URL.Path, strings.NewReader(string(body)))
		req.Header = r.Header.Clone()
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			cut()
		}
		defer resp.Body.Close()
		if write && k == 3 {
			after.Add(1)
			cut() // committed, the answer lost
		}
		w.WriteHeader(resp.StatusCode)
		_, _ = io.Copy(w, resp.Body)
	}))
	defer proxy.Close()
	if err := a.Init(context.Background()); err != nil {
		t.Fatal(err)
	}
	a.base = proxy.URL
	open := func() *Store {
		var err error
		for i := 0; i < 200; i++ {
			var st *Store
			if st, err = Open(a, dir); err == nil {
				return st
			}
		}
		t.Fatalf("the store never opened: %v", err)
		return nil
	}
	st := open()
	in, _ := st.CreateIntegration("qa", "QA", "")
	const total = 600
	for i := 0; i < total; i++ {
		id := fmt.Sprintf("e%d", i)
		if _, ok := st.AddAccepted(Accept{Integration: in.ID, Kind: "qa", Key: id, ID: id, Type: "qa.step", At: time.Now(), Product: "p", Org: "o"}); !ok {
			t.Fatal("not accepted")
		}
		if i%60 == 59 {
			_ = st.Flush()
		}
		if i == 330 { // killed in the middle of an outage, then started again
			mode.Store(1)
			_ = st.Flush()
			mode.Store(0)
			st = open()
		}
	}
	for i := 0; i < 200 && st.Flush() != nil; i++ {
	}
	if h := st.Health(time.Now()); h.Pending != 0 || h.Rejected != 0 {
		t.Fatalf("health %+v", h)
	}
	if before.Load() < 3 || after.Load() < 3 {
		t.Fatalf("only %d cuts before and %d after a commit; the test proves nothing", before.Load(), after.Load())
	}
	a.base = real
	if c := count(t, a, "SELECT count(*) AS c FROM Event"); c != total {
		t.Errorf("%d events, want %d", c, total)
	}
	if c := count(t, a, "SELECT max(seq) AS c FROM Event"); c != total {
		t.Errorf("last seq %d, want %d", c, total)
	}
	for _, e := range []string{"PRODUCED", "ABOUT"} {
		if c := count(t, a, "SELECT count(*) AS c FROM "+e); c != total {
			t.Errorf("%d %s edges, want %d", c, e, total)
		}
	}
	// A real refusal is recognised as one.
	err := a.script(context.Background(), "BEGIN; INSERT INTO Event SET seq=1; COMMIT;", nil)
	if !Refused(err) {
		t.Errorf("a duplicate was not a refusal: %v", err)
	}
}

// prunePersister fails any chunk that holds a prune, with err, and records what else lands.
type prunePersister struct {
	memP
	err   error
	tries int // times a prune was sent
}

func (p *prunePersister) Apply(ctx context.Context, ops []Op) error {
	for _, o := range ops {
		if o.Kind == OpPrune {
			p.tries++
			return p.err
		}
	}
	return p.memP.Apply(ctx, ops)
}

func TestAPruneTheDatabaseAnswersWithAnErrorIsSkipped(t *testing.T) {
	loop := &arcadeError{status: 500, Exception: "java.lang.IllegalStateException", Detail: "Detected infinite loop while iterating index"}
	ops := append(append(seen(150), Op{Kind: OpPrune, Key: "prune"}), seen(60)...) // the prune sits inside the second chunk
	p := &prunePersister{err: loop}
	st := &Store{p: p, dir: t.TempDir(), ops: ops}
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}
	if h := st.Health(time.Now()); h.Pending != 0 || h.Rejected != 0 || !h.OK {
		t.Fatalf("health %+v; a skipped prune is not a rejected change", h)
	}
	if len(p.applied) != 210 || p.applied[149] != "149" || p.applied[150] != "0" {
		t.Errorf("applied %d changes, order kept: %v", len(p.applied), len(p.applied) == 210)
	}
	if err := st.Flush(); err != nil || p.tries != 2 { // one in the chunk, one alone; nothing is retried
		t.Errorf("err %v, prune sent %d times", err, p.tries)
	}
}

func TestAPruneThatCannotBeSentStaysQueued(t *testing.T) {
	ops := append(append(seen(3), Op{Kind: OpPrune, Key: "prune"}), seen(2)...)
	p := &prunePersister{err: context.DeadlineExceeded}
	st := &Store{p: p, ops: ops}
	if err := st.Flush(); err == nil {
		t.Fatal("a network failure must be reported")
	}
	if h := st.Health(time.Now()); h.Pending != 6 || h.Rejected != 0 {
		t.Fatalf("health %+v; want the whole chunk kept", h)
	}
	if len(st.ops) != 6 || st.ops[3].Kind != OpPrune {
		t.Errorf("queue %v", st.ops)
	}
}

func TestAnErrorOnAnotherChangeStillBlocksTheQueue(t *testing.T) {
	// Not a prune and not a refusal: kept, as before.
	st := &Store{p: &failAll{err: &arcadeError{status: 500, Exception: "com.arcadedb.exception.TransactionException"}}, ops: seen(3)}
	if err := st.Flush(); err == nil || len(st.ops) != 3 {
		t.Fatalf("err %v, queue %d", err, len(st.ops))
	}
}

type failAll struct {
	memP
	err error
}

func (f *failAll) Apply(context.Context, []Op) error { return f.err }
