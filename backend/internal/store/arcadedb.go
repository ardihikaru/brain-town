package store

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/ardihikaru/brain-town/backend/internal/consumer"
)

// Arcade persists to ArcadeDB over its HTTP API.
//
// Graph: vertices Integration, Org, Product, Event, Seen, Meta; edges
// BELONGS_TO (Product -> Org), PRODUCED (Integration -> Event), ABOUT (Event -> Product).
type Arcade struct {
	base, db, user, pass string
	hc                   *http.Client
}

func NewArcade(baseURL, db, user, pass string) *Arcade {
	return &Arcade{base: strings.TrimRight(baseURL, "/"), db: db, user: user, pass: pass, hc: &http.Client{Timeout: 20 * time.Second}}
}

// arcadeError is an answer from the server that is not a success. Exception is what tells a refused change from a
// server in trouble (Refused).
type arcadeError struct {
	method, path      string
	status            int
	Summary           string `json:"error"`
	Exception, Detail string
}

func (e *arcadeError) Error() string {
	return fmt.Sprintf("arcadedb %s %s: %d %s %s", e.method, e.path, e.status, e.Summary, e.Detail)
}

func (a *Arcade) do(ctx context.Context, method, path string, body, out any) error {
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, a.base+path, rd)
	if err != nil {
		return err
	}
	req.SetBasicAuth(a.user, a.pass)
	req.Header.Set("Content-Type", "application/json")
	resp, err := a.hc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 300 {
		e := &arcadeError{method: method, path: path, status: resp.StatusCode}
		_ = json.Unmarshal(b, e)
		return e
	}
	if out != nil {
		return json.Unmarshal(b, out)
	}
	return nil
}

func (a *Arcade) script(ctx context.Context, sql string, params map[string]any) error {
	return a.do(ctx, "POST", "/api/v1/command/"+url.PathEscape(a.db), map[string]any{"language": "sqlscript", "command": sql, "params": params}, nil)
}

func (a *Arcade) query(ctx context.Context, sql string, params map[string]any) ([]map[string]any, error) {
	var out struct{ Result []map[string]any }
	err := a.do(ctx, "POST", "/api/v1/query/"+url.PathEscape(a.db), map[string]any{"language": "sql", "command": sql, "params": params}, &out)
	return out.Result, err
}

// loadPage is the page size of the startup loads. ArcadeDB's HTTP query endpoint silently truncates an unbounded
// result at 20000 rows, so every type that can grow (Seen holds a key per accepted event, ~60k at 30-day
// retention) is read in pages instead of one SELECT: keyset pagination on its unique key (queryAll), or a bucket
// scan where the key index cannot be trusted (queryScan). Tests lower it.
var loadPage = 10000

// maxLoadPages guards the loop against a broken database that never returns a short page.
const maxLoadPages = 10000

// queryAll reads every row of a type through its unique key field (an indexed STRING), loadPage rows at a time.
func (a *Arcade) queryAll(ctx context.Context, proj, typ, key string) ([]map[string]any, error) {
	var all []map[string]any
	last := ""
	for page := 0; page < maxLoadPages; page++ {
		sql := fmt.Sprintf("SELECT %sFROM %s WHERE %s > :last ORDER BY %s LIMIT %d", proj, typ, key, key, loadPage)
		rows, err := a.query(ctx, sql, map[string]any{"last": last})
		if err != nil {
			return nil, err
		}
		all = append(all, rows...)
		if len(rows) < loadPage {
			return all, nil
		}
		next := str(rows[len(rows)-1], key)
		if next <= last {
			return nil, fmt.Errorf("arcadedb: %s pagination did not advance at %q", typ, last)
		}
		last = next
	}
	return nil, fmt.Errorf("arcadedb: %s has more than %d pages", typ, maxLoadPages)
}

// queryScan reads every row of a type loadPage rows at a time with LIMIT/SKIP and no WHERE or ORDER BY, so no
// index is walked: a bucket scan. Seen uses it because ArcadeDB 26.7.2 answered 500 NullPointerException to
// every range scan (`k > :last`) on the Seen[k] index of a 58k-key database, even after the index was rebuilt,
// while the rows themselves read fine. It is safe only where nothing writes the type meanwhile, as at startup.
func (a *Arcade) queryScan(ctx context.Context, proj, typ string) ([]map[string]any, error) {
	var all []map[string]any
	for page := 0; page < maxLoadPages; page++ {
		sql := fmt.Sprintf("SELECT %sFROM %s LIMIT %d SKIP %d", proj, typ, loadPage, page*loadPage)
		rows, err := a.query(ctx, sql, nil)
		if err != nil {
			return nil, err
		}
		all = append(all, rows...)
		if len(rows) < loadPage {
			return all, nil
		}
	}
	return nil, fmt.Errorf("arcadedb: %s has more than %d pages", typ, maxLoadPages)
}

// There is no index on Event.received or Seen.at, on purpose: the hourly prune ranges over them, and an LSM index
// keeps a tombstone for every deleted key, so each prune walked all the earlier ones until ArcadeDB 26.7.2 gave up
// ("Detected infinite loop while iterating index"). The prune scans the bucket instead. dropTimeIndexes removes the
// two indexes from databases made before.
const schema = `
CREATE VERTEX TYPE Integration IF NOT EXISTS;
CREATE PROPERTY Integration.id IF NOT EXISTS STRING;
CREATE INDEX IF NOT EXISTS ON Integration (id) UNIQUE;
CREATE VERTEX TYPE Consumer IF NOT EXISTS;
CREATE PROPERTY Consumer.id IF NOT EXISTS STRING;
CREATE INDEX IF NOT EXISTS ON Consumer (id) UNIQUE;
CREATE PROPERTY Consumer.name IF NOT EXISTS STRING;
CREATE INDEX IF NOT EXISTS ON Consumer (name) NOTUNIQUE;
CREATE VERTEX TYPE Org IF NOT EXISTS;
CREATE PROPERTY Org.key IF NOT EXISTS STRING;
CREATE INDEX IF NOT EXISTS ON Org (key) UNIQUE;
CREATE VERTEX TYPE Product IF NOT EXISTS;
CREATE PROPERTY Product.key IF NOT EXISTS STRING;
CREATE INDEX IF NOT EXISTS ON Product (key) UNIQUE;
CREATE VERTEX TYPE Event IF NOT EXISTS;
CREATE PROPERTY Event.seq IF NOT EXISTS LONG;
CREATE INDEX IF NOT EXISTS ON Event (seq) UNIQUE;
CREATE PROPERTY Event.received IF NOT EXISTS STRING;
CREATE VERTEX TYPE Seen IF NOT EXISTS;
CREATE PROPERTY Seen.k IF NOT EXISTS STRING;
CREATE INDEX IF NOT EXISTS ON Seen (k) UNIQUE;
CREATE PROPERTY Seen.at IF NOT EXISTS STRING;
CREATE VERTEX TYPE Meta IF NOT EXISTS;
CREATE PROPERTY Meta.name IF NOT EXISTS STRING;
CREATE INDEX IF NOT EXISTS ON Meta (name) UNIQUE;
CREATE EDGE TYPE BELONGS_TO IF NOT EXISTS;
CREATE EDGE TYPE PRODUCED IF NOT EXISTS;
CREATE EDGE TYPE ABOUT IF NOT EXISTS;
`

// dropTimeIndexes is the only place the two names appear; DROP INDEX needs them backtick-quoted.
const dropTimeIndexes = "DROP INDEX `Event[received]` IF EXISTS;\nDROP INDEX `Seen[at]` IF EXISTS;\n"

// Init creates the database when missing (needs a user allowed to) and the schema.
func (a *Arcade) Init(ctx context.Context) error {
	var ex struct{ Result bool }
	if err := a.do(ctx, "GET", "/api/v1/exists/"+url.PathEscape(a.db), nil, &ex); err != nil {
		return err
	}
	if !ex.Result {
		if err := a.do(ctx, "POST", "/api/v1/server", map[string]string{"command": "create database " + a.db}, nil); err != nil {
			return fmt.Errorf("database %q does not exist and could not be created: %w", a.db, err)
		}
	}
	return a.script(ctx, schema+dropTimeIndexes, nil)
}

func str(m map[string]any, k string) string { s, _ := m[k].(string); return s }
func num(m map[string]any, k string) int64  { f, _ := m[k].(float64); return int64(f) }
func parseT(s string) time.Time             { t, _ := time.Parse(TimeFmt, s); return t }
func jsonStr(v any) string                  { b, _ := json.Marshal(v); return string(b) }

// Load reads the whole database. The seven reads are independent, so they run concurrently (startup over a
// high-latency link is bound by round trips, not bandwidth); the rows are decoded afterwards in the original
// order, so the Snapshot is the same as a serial read. The first error in that order wins.
func (a *Arcade) Load(ctx context.Context) (Snapshot, error) {
	var sn Snapshot
	reads := []func() ([]map[string]any, error){
		func() ([]map[string]any, error) { return a.queryAll(ctx, "", "Integration", "id") },
		func() ([]map[string]any, error) { return a.queryAll(ctx, "", "Consumer", "id") },
		func() ([]map[string]any, error) { return a.queryAll(ctx, "", "Org", "key") },
		func() ([]map[string]any, error) { return a.queryAll(ctx, "", "Product", "key") },
		func() ([]map[string]any, error) {
			return a.query(ctx, fmt.Sprintf("SELECT FROM Event ORDER BY seq DESC LIMIT %d", maxEvents), nil)
		},
		func() ([]map[string]any, error) { return a.queryScan(ctx, "k, at ", "Seen") },
		func() ([]map[string]any, error) { return a.query(ctx, "SELECT FROM Meta", nil) },
	}
	res := make([][]map[string]any, len(reads))
	errs := make([]error, len(reads))
	var wg sync.WaitGroup
	for i, rd := range reads {
		wg.Add(1)
		go func() {
			defer wg.Done()
			res[i], errs[i] = rd()
		}()
	}
	wg.Wait()
	for _, err := range errs {
		if err != nil {
			return sn, err
		}
	}
	rows := res[0]
	for _, r := range rows {
		g := Integration{ID: str(r, "id"), Kind: str(r, "kind"), Name: str(r, "name"), Org: str(r, "org"), FeedURL: str(r, "feedUrl"),
			TokenHash: str(r, "tokenHash"), TokenHint: str(r, "tokenHint"), CreatedAt: parseT(str(r, "createdAt")),
			LastEventAt: parseT(str(r, "lastEventAt")), LastRejectedAt: parseT(str(r, "lastRejectedAt")),
			SecretEnc: str(r, "secretEnc"), OwnerType: str(r, "ownerType"), Instance: str(r, "instance")}
		_ = json.Unmarshal([]byte(str(r, "events")), &g.Events)
		_ = json.Unmarshal([]byte(str(r, "repos")), &g.Repos) // absent on records written before per-repo state
		sn.Integrations = append(sn.Integrations, g)
	}
	rows = res[1]
	for _, r := range rows {
		c := consumer.Consumer{ID: str(r, "id"), Name: str(r, "name"), TokenHash: str(r, "tokenHash"), TokenHint: str(r, "tokenHint"),
			CreatedAt: parseT(str(r, "createdAt")), LastSeenAt: parseT(str(r, "lastSeenAt"))}
		_ = json.Unmarshal([]byte(str(r, "scope")), &c.Scope)
		sn.Consumers = append(sn.Consumers, c)
	}
	rows = res[2]
	for _, r := range rows {
		sn.Orgs = append(sn.Orgs, Org{Key: str(r, "key"), Visibility: str(r, "visibility"), Alias: str(r, "alias")})
	}
	rows = res[3]
	for _, r := range rows {
		p := Product{Key: str(r, "key"), Org: str(r, "org"), Name: str(r, "name"), Visibility: str(r, "visibility"), Alias: str(r, "alias"), Hall: str(r, "hall")}
		_ = json.Unmarshal([]byte(str(r, "sources")), &p.Sources)
		sn.Products = append(sn.Products, p)
	}
	rows = res[4]
	for i := len(rows) - 1; i >= 0; i-- {
		r := rows[i]
		e := Event{Seq: num(r, "seq"), ID: str(r, "eventId"), Integration: str(r, "integration"), Kind: str(r, "kind"), Type: str(r, "type"),
			At: parseT(str(r, "at")), Received: parseT(str(r, "received")), Delivery: str(r, "delivery"), Status: int(num(r, "status")),
			Reason: str(r, "reason"), Product: str(r, "product"), Org: str(r, "org")}
		_ = json.Unmarshal([]byte(str(r, "raw")), &e.Raw)
		sn.Events = append(sn.Events, e)
	}
	sn.Seen = map[string]time.Time{}
	rows = res[5]
	for _, r := range rows {
		sn.Seen[str(r, "k")] = parseT(str(r, "at"))
	}
	rows = res[6]
	for _, r := range rows {
		switch str(r, "name") {
		case "settings":
			var s Settings
			if json.Unmarshal([]byte(str(r, "v")), &s) == nil {
				sn.Settings = &s
			}
		case "seq":
			sn.LastSeq = num(r, "n")
		}
	}
	return sn, nil
}

// applyChunk is how many ops one transaction carries.
const applyChunk = 100

// Apply writes ops in order. Each chunk is one transaction, so a failed chunk leaves nothing partial.
func (a *Arcade) Apply(ctx context.Context, ops []Op) error {
	for len(ops) > 0 {
		n := min(len(ops), applyChunk)
		sql, params := buildScript(ops[:n])
		if err := a.script(ctx, sql, params); err != nil {
			return err
		}
		ops = ops[n:]
	}
	return nil
}

func buildScript(ops []Op) (string, map[string]any) {
	var sb strings.Builder
	p := map[string]any{}
	sb.WriteString("BEGIN;\n")
	for i, o := range ops {
		k := func(f string) string { n := fmt.Sprintf("p%d_%s", i, f); return ":" + n }
		set := func(f string, v any) string { p[fmt.Sprintf("p%d_%s", i, f)] = v; return k(f) }
		switch o.Kind {
		case OpIntegration:
			g := o.Integration
			fmt.Fprintf(&sb, "UPDATE Integration SET id=%s, kind=%s, name=%s, org=%s, feedUrl=%s, tokenHash=%s, tokenHint=%s, createdAt=%s, lastEventAt=%s, lastRejectedAt=%s, secretEnc=%s, events=%s, ownerType=%s, instance=%s, repos=%s UPSERT WHERE id=%s;\n",
				set("id", g.ID), set("kind", g.Kind), set("name", g.Name), set("org", g.Org), set("feed", g.FeedURL), set("th", g.TokenHash), set("hint", g.TokenHint),
				set("ca", g.CreatedAt.UTC().Format(TimeFmt)), set("le", g.LastEventAt.UTC().Format(TimeFmt)), set("lr", g.LastRejectedAt.UTC().Format(TimeFmt)),
				set("se", g.SecretEnc), set("ev", jsonStr(g.Events)), set("ot", g.OwnerType), set("inst", g.Instance), set("repos", jsonStr(g.Repos)), k("id"))
		case OpIntegrationDel:
			fmt.Fprintf(&sb, "DELETE VERTEX FROM Integration WHERE id=%s;\n", set("id", o.Key))
		case OpConsumer:
			g := o.Consumer
			fmt.Fprintf(&sb, "UPDATE Consumer SET id=%s, name=%s, tokenHash=%s, tokenHint=%s, scope=%s, createdAt=%s, lastSeenAt=%s UPSERT WHERE id=%s;\n",
				set("id", g.ID), set("name", g.Name), set("th", g.TokenHash), set("hint", g.TokenHint), set("scope", jsonStr(g.Scope)),
				set("ca", g.CreatedAt.UTC().Format(TimeFmt)), set("ls", g.LastSeenAt.UTC().Format(TimeFmt)), k("id"))
		case OpConsumerDel:
			fmt.Fprintf(&sb, "DELETE VERTEX FROM Consumer WHERE id=%s;\n", set("id", o.Key))
		case OpOrg:
			g := o.Org
			fmt.Fprintf(&sb, "UPDATE Org SET key=%s, visibility=%s, alias=%s UPSERT WHERE key=%s;\n", set("key", g.Key), set("vis", g.Visibility), set("alias", g.Alias), k("key"))
		case OpProduct:
			g := o.Product
			fmt.Fprintf(&sb, "UPDATE Product SET key=%s, org=%s, name=%s, visibility=%s, alias=%s, hall=%s, sources=%s UPSERT WHERE key=%s;\n",
				set("key", g.Key), set("org", g.Org), set("name", g.Name), set("vis", g.Visibility), set("alias", g.Alias), set("hall", g.Hall), set("src", jsonStr(g.Sources)), k("key"))
			// One BELONGS_TO edge per product: replace it when the org changes.
			fmt.Fprintf(&sb, "DELETE FROM BELONGS_TO WHERE @out IN (SELECT @rid FROM Product WHERE key=%s);\n", k("key"))
			if g.Org != "" {
				fmt.Fprintf(&sb, "CREATE EDGE BELONGS_TO FROM (SELECT FROM Product WHERE key=%s) TO (SELECT FROM Org WHERE key=%s);\n", k("key"), set("o", g.Org))
			}
		case OpEvent:
			e := o.Event
			// A write whose reply was lost may have committed, and Flush sends it again. A chunk is one transaction,
			// so an event that is there has its edges too: skip it. (Deleting and inserting it again in one
			// transaction lost edges on 26.7.2; inserting alone is refused as a duplicate on every retry.)
			fmt.Fprintf(&sb, "LET e%d = SELECT seq FROM Event WHERE seq=%s;\nIF ($e%d.size() = 0) {\n", i, set("seq", e.Seq), i)
			fmt.Fprintf(&sb, "INSERT INTO Event SET seq=%s, eventId=%s, integration=%s, kind=%s, type=%s, at=%s, received=%s, delivery=%s, status=%s, reason=%s, product=%s, org=%s, raw=%s;\n",
				k("seq"), set("eid", e.ID), set("int", e.Integration), set("kind", e.Kind), set("type", e.Type), set("at", e.At.UTC().Format(TimeFmt)),
				set("rec", e.Received.UTC().Format(TimeFmt)), set("del", e.Delivery), set("st", e.Status), set("reason", e.Reason), set("prod", e.Product), set("org", e.Org), set("raw", jsonStr(e.Raw)))
			fmt.Fprintf(&sb, "CREATE EDGE PRODUCED FROM (SELECT FROM Integration WHERE id=%s) TO (SELECT FROM Event WHERE seq=%s);\n", k("int"), k("seq"))
			if e.Product != "" && e.Delivery == OK { // a rejected event names a repo that may not be a product
				fmt.Fprintf(&sb, "CREATE EDGE ABOUT FROM (SELECT FROM Event WHERE seq=%s) TO (SELECT FROM Product WHERE key=%s);\n", k("seq"), k("prod"))
			}
			sb.WriteString("}\n")
			fmt.Fprintf(&sb, "UPDATE Meta SET name='seq', n=%s UPSERT WHERE name='seq';\n", k("seq"))
		case OpEventUpdate:
			e := o.Event
			fmt.Fprintf(&sb, "UPDATE Event SET product=%s, raw=%s WHERE seq=%s;\n", set("prod", e.Product), set("raw", jsonStr(e.Raw)), set("seq", e.Seq))
			fmt.Fprintf(&sb, "DELETE FROM ABOUT WHERE @out IN (SELECT @rid FROM Event WHERE seq=%s);\n", k("seq"))
			if e.Product != "" && e.Delivery == OK {
				fmt.Fprintf(&sb, "CREATE EDGE ABOUT FROM (SELECT FROM Event WHERE seq=%s) TO (SELECT FROM Product WHERE key=%s);\n", k("seq"), k("prod"))
			}
		case OpRekeyEvents:
			// Column only, no ABOUT edges: this reaches rows older than the newest maxEvents that Load brings
			// into memory. Those rows are never loaded again, so nothing reads their edges.
			fmt.Fprintf(&sb, "UPDATE Event SET product=%s WHERE kind=%s AND product=%s;\n", set("to", o.To), set("kind", o.EventKind), set("from", o.From))
		case OpProductDel:
			fmt.Fprintf(&sb, "DELETE VERTEX FROM Product WHERE key=%s;\n", set("key", o.Key))
		case OpSeen:
			fmt.Fprintf(&sb, "UPDATE Seen SET k=%s, at=%s UPSERT WHERE k=%s;\n", set("k", o.Key), set("at", o.At.UTC().Format(TimeFmt)), k("k"))
		case OpSettings:
			fmt.Fprintf(&sb, "UPDATE Meta SET name='settings', v=%s UPSERT WHERE name='settings';\n", set("v", jsonStr(o.Settings)))
		case OpPrune:
			c := set("cut", o.Cut.UTC().Format(TimeFmt))
			fmt.Fprintf(&sb, "DELETE VERTEX FROM Event WHERE received < %s;\nDELETE FROM Seen WHERE at < %s;\n", c, c)
		}
	}
	sb.WriteString("COMMIT;")
	return sb.String(), p
}
