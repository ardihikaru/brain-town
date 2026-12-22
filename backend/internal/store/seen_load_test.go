package store

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"sync"
	"testing"
	"time"
)

// fakeArcade serves the query endpoint from in-memory tables and, like the real server, truncates an
// unbounded result at cap rows (20000 in production).
type fakeArcade struct {
	mu     sync.Mutex
	cap    int
	tables map[string][]map[string]any
	// failKeyRange makes a `WHERE k > :last` read answer 500 NullPointerException, as the broken Seen[k] index did.
	failKeyRange bool
	// failTypes makes any read of the named type answer 500.
	failTypes map[string]bool
}

var selRe = regexp.MustCompile(`^SELECT (?:k, at )?FROM (\w+)(?: WHERE (\w+) > :last)?(?: ORDER BY (\w+)( DESC)?)?(?: LIMIT (\d+))?(?: SKIP (\d+))?$`)

func (f *fakeArcade) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Command string
		Params  map[string]any
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	m := selRe.FindStringSubmatch(body.Command)
	if m == nil {
		http.Error(w, `{"error":"unsupported"}`, 400)
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.failTypes[m[1]] {
		http.Error(w, `{"error":"boom `+m[1]+`"}`, 500)
		return
	}
	if f.failKeyRange && m[2] == "k" {
		http.Error(w, `{"error":"Error on transaction commit","exception":"java.lang.NullPointerException"}`, 500)
		return
	}
	rows := append([]map[string]any(nil), f.tables[m[1]]...)
	if m[6] != "" {
		skip, _ := strconv.Atoi(m[6])
		if skip > len(rows) {
			skip = len(rows)
		}
		rows = rows[skip:]
	}
	if m[2] != "" {
		last, _ := body.Params["last"].(string)
		kept := rows[:0]
		for _, x := range rows {
			if x[m[2]].(string) > last {
				kept = append(kept, x)
			}
		}
		rows = kept
	}
	if m[3] != "" {
		sort.Slice(rows, func(i, j int) bool {
			a, b := fmt.Sprint(rows[i][m[3]]), fmt.Sprint(rows[j][m[3]])
			if m[4] != "" {
				return a > b
			}
			return a < b
		})
	}
	limit := f.cap
	if m[5] != "" {
		if n, _ := strconv.Atoi(m[5]); n < limit {
			limit = n
		}
	}
	if len(rows) > limit {
		rows = rows[:limit]
	}
	_ = json.NewEncoder(w).Encode(map[string]any{"result": rows})
}

// fakePersister loads through a real *Arcade talking to the fake server; writes of Seen keys go to the fake tables.
type fakePersister struct {
	*Arcade
	f *fakeArcade
}

func (p fakePersister) Init(context.Context) error { return nil }
func (p fakePersister) Apply(_ context.Context, ops []Op) error {
	p.f.mu.Lock()
	defer p.f.mu.Unlock()
	for _, o := range ops {
		if o.Kind == OpSeen {
			p.f.tables["Seen"] = append(p.f.tables["Seen"], map[string]any{"k": o.Key, "at": o.At.UTC().Format(TimeFmt)})
		}
	}
	return nil
}

func withPage(t *testing.T, n int) {
	old := loadPage
	loadPage = n
	t.Cleanup(func() { loadPage = old })
}

func fakeStore(t *testing.T, f *fakeArcade) *Store {
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	st, err := New(fakePersister{NewArcade(srv.URL, "db", "u", "p"), f})
	if err != nil {
		t.Fatal(err)
	}
	return st
}

func TestLoadSeenBeyondServerCap(t *testing.T) {
	withPage(t, 3)
	f := &fakeArcade{cap: 5, tables: map[string][]map[string]any{}}
	now := time.Now().UTC()
	for i := 0; i < 11; i++ { // 11 keys, one more than 3 full pages; the server would cut an unbounded read at 5
		f.tables["Seen"] = append(f.tables["Seen"], map[string]any{"k": fmt.Sprintf("int\x00id%02d", i), "at": now.Format(TimeFmt)})
	}
	st := fakeStore(t, f) // a restart
	if n := len(st.s.Seen); n != 11 {
		t.Fatalf("loaded %d Seen keys, want 11", n)
	}
	for _, id := range []string{"id00", "id05", "id10"} { // the last one is beyond the cap
		if !st.Seen("int", id) {
			t.Errorf("%s not loaded", id)
		}
		if _, fresh := st.AddAccepted(Accept{Integration: "int", Kind: "site", Key: id, ID: id, Type: "article.published", At: now}); fresh {
			t.Errorf("%s re-recorded after restart", id)
		}
	}
}

func TestLoadSeenExactPageMultiple(t *testing.T) {
	withPage(t, 3)
	f := &fakeArcade{cap: 100, tables: map[string][]map[string]any{}}
	for i := 0; i < 6; i++ { // ends on a full page: needs one empty page to stop
		f.tables["Seen"] = append(f.tables["Seen"], map[string]any{"k": fmt.Sprintf("k%d", i), "at": time.Now().UTC().Format(TimeFmt)})
	}
	if n := len(fakeStore(t, f).s.Seen); n != 6 {
		t.Fatalf("loaded %d, want 6", n)
	}
}

func TestSeenSurvivesRestartThroughPersister(t *testing.T) {
	withPage(t, 3)
	f := &fakeArcade{cap: 5, tables: map[string][]map[string]any{}}
	st := fakeStore(t, f)
	now := time.Now().UTC()
	for i := 0; i < 9; i++ {
		id := fmt.Sprintf("a%d", i)
		if _, fresh := st.AddAccepted(Accept{Integration: "int", Kind: "site", Key: id, ID: id, Type: "article.published", At: now}); !fresh {
			t.Fatalf("%s not fresh the first time", id)
		}
	}
	if err := st.Flush(); err != nil {
		t.Fatal(err)
	}
	st2 := fakeStore(t, f)
	for i := 0; i < 9; i++ {
		id := fmt.Sprintf("a%d", i)
		if _, fresh := st2.AddAccepted(Accept{Integration: "int", Kind: "site", Key: id, ID: id, Type: "article.published", At: now}); fresh {
			t.Errorf("%s fresh again after restart", id)
		}
	}
}

// Reports the heap cost of a full Seen map (run with -v).
func TestSeenMemoryEstimate(t *testing.T) {
	if testing.Short() {
		t.Skip()
	}
	const n = 60000
	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	m := make(map[string]time.Time, n)
	for i := 0; i < n; i++ {
		m[fmt.Sprintf("animora-6190d2\x00video-BOSS-EN-fcc0f1-youtube-%011d", i)] = time.Now()
	}
	runtime.GC()
	runtime.ReadMemStats(&after)
	t.Logf("%d Seen keys: %.1f MB heap", n, float64(after.HeapAlloc-before.HeapAlloc)/1e6)
	runtime.KeepAlive(m)
}

// A database whose Seen[k] index fails every range scan still loads every key, because Seen is read by bucket scan.
func TestLoadSeenWhenTheKeyIndexCannotBeRangeScanned(t *testing.T) {
	withPage(t, 4)
	f := &fakeArcade{cap: 5, failKeyRange: true, tables: map[string][]map[string]any{}}
	now := time.Now().UTC()
	for i := 0; i < 11; i++ { // two full pages and a short one; the server cuts an unbounded read at 5
		f.tables["Seen"] = append(f.tables["Seen"], map[string]any{"k": fmt.Sprintf("int\x00id%02d", i), "at": now.Format(TimeFmt)})
	}
	st := fakeStore(t, f)
	if n := len(st.s.Seen); n != 11 {
		t.Fatalf("with a failing key-range scan loaded %d Seen keys, want 11", n)
	}
	for _, id := range []string{"id00", "id05", "id10"} {
		if !st.Seen("int", id) {
			t.Errorf("%s not loaded", id)
		}
	}
}

// A Seen table that ends on a full page needs one empty page to stop; the scan must not loop or drop a key.
func TestLoadSeenScanEndsOnAFullPage(t *testing.T) {
	withPage(t, 3)
	f := &fakeArcade{cap: 100, tables: map[string][]map[string]any{}}
	for i := 0; i < 6; i++ {
		f.tables["Seen"] = append(f.tables["Seen"], map[string]any{"k": fmt.Sprintf("k%d", i), "at": time.Now().UTC().Format(TimeFmt)})
	}
	if n := len(fakeStore(t, f).s.Seen); n != 6 {
		t.Fatalf("loaded %d, want 6", n)
	}
}
