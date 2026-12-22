package store

import (
	"context"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func at(sec int) string {
	return time.Date(2026, 1, 2, 3, 4, sec, 0, time.UTC).Format(TimeFmt)
}

func loadFake() *fakeArcade {
	return &fakeArcade{cap: 100, tables: map[string][]map[string]any{
		"Integration": {{"id": "i1", "kind": "site", "name": "One", "org": "o1"}, {"id": "i2", "kind": "qa", "name": "Two"}},
		"Consumer":    {{"id": "c1", "name": "reader", "scope": `{}`}},
		"Org":         {{"key": "o1", "visibility": "public", "alias": ""}, {"key": "o2", "visibility": "hidden", "alias": "X"}},
		"Product":     {{"key": "o1/p1", "org": "o1", "name": "P1", "visibility": "public", "sources": `["site"]`}},
		"Event": {
			{"seq": float64(3), "eventId": "e3", "type": "t"},
			{"seq": float64(2), "eventId": "e2", "type": "t"},
			{"seq": float64(1), "eventId": "e1", "type": "t"},
		},
		"Seen": {{"k": "a", "at": at(5)}, {"k": "b", "at": at(6)}},
		"Meta": {{"name": "seq", "n": float64(3)}, {"name": "settings", "v": `{}`}},
	}}
}

func TestLoadParallelSnapshotMatchesTheRows(t *testing.T) {
	withPage(t, 2) // Integration/Org/Seen span more than one page
	srv := httptest.NewServer(loadFake())
	defer srv.Close()
	sn, err := NewArcade(srv.URL, "db", "u", "p").Load(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(sn.Integrations) != 2 || sn.Integrations[0].ID != "i1" || sn.Integrations[1].ID != "i2" {
		t.Errorf("integrations: %+v", sn.Integrations)
	}
	if len(sn.Consumers) != 1 || sn.Consumers[0].ID != "c1" {
		t.Errorf("consumers: %+v", sn.Consumers)
	}
	if len(sn.Orgs) != 2 || sn.Orgs[1].Alias != "X" {
		t.Errorf("orgs: %+v", sn.Orgs)
	}
	if len(sn.Products) != 1 || sn.Products[0].Key != "o1/p1" || len(sn.Products[0].Sources) != 1 {
		t.Errorf("products: %+v", sn.Products)
	}
	if len(sn.Events) != 3 || sn.Events[0].Seq != 1 || sn.Events[2].Seq != 3 { // oldest first
		t.Errorf("events: %+v", sn.Events)
	}
	if len(sn.Seen) != 2 || !sn.Seen["b"].Equal(time.Date(2026, 1, 2, 3, 4, 6, 0, time.UTC)) {
		t.Errorf("seen: %+v", sn.Seen)
	}
	if sn.LastSeq != 3 || sn.Settings == nil {
		t.Errorf("meta: seq=%d settings=%v", sn.LastSeq, sn.Settings)
	}
}

func TestLoadFailsWhenAnySingleReadFails(t *testing.T) {
	for _, typ := range []string{"Integration", "Consumer", "Org", "Product", "Event", "Seen", "Meta"} {
		t.Run(typ, func(t *testing.T) {
			f := loadFake()
			f.failTypes = map[string]bool{typ: true}
			srv := httptest.NewServer(f)
			defer srv.Close()
			if _, err := NewArcade(srv.URL, "db", "u", "p").Load(context.Background()); err == nil || !strings.Contains(err.Error(), "500") {
				t.Fatalf("Load error = %v, want the 500 from the %s read", err, typ)
			}
		})
	}
}

func TestLoadReportsTheFirstErrorInReadOrder(t *testing.T) {
	f := loadFake()
	f.failTypes = map[string]bool{"Meta": true, "Org": true}
	srv := httptest.NewServer(f)
	defer srv.Close()
	_, err := NewArcade(srv.URL, "db", "u", "p").Load(context.Background())
	if err == nil || !strings.Contains(err.Error(), "boom Org") || strings.Contains(err.Error(), "Meta") {
		t.Fatalf("unexpected error %v", err)
	}
}
