package admin_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"time"

	"github.com/ardihikaru/brain-town/backend/internal/admin"
	"github.com/ardihikaru/brain-town/backend/internal/config"
	"github.com/ardihikaru/brain-town/backend/internal/github"
	"github.com/ardihikaru/brain-town/backend/internal/gitlab"
	"github.com/ardihikaru/brain-town/backend/internal/hub"
	"github.com/ardihikaru/brain-town/backend/internal/store"
	"strings"
	"testing"
)

func TestGitlabCreateRevealRotate(t *testing.T) {
	e := newEnv(t)
	e.login()
	c, m, _ := e.do("POST", "/api/admin/integrations", "", `{"kind":"gitlab","name":"GitLab","org":"acme","ownerType":"organization"}`)
	if c != 201 {
		t.Fatalf("create: %d %v", c, m)
	}
	i := m["integration"].(map[string]any)
	id, sec := i["id"].(string), m["token"].(string)
	if !strings.HasPrefix(id, "gitlab-") || !strings.HasPrefix(sec, "whsec_") || m["ingestPath"] != "/ingest/gitlab/"+id {
		t.Fatalf("id %q secret %q path %v", id, sec, m["ingestPath"])
	}
	if i["ownerType"] != "organization" || i["tokenHint"] != sec[len(sec)-4:] {
		t.Errorf("integration: %v", i)
	}
	if got, _ := e.st.Lookup(id); got.Kind != "gitlab" || got.TokenHash != "" || got.SecretEnc == "" || strings.Contains(got.SecretEnc, sec) {
		t.Fatalf("stored: %+v", got)
	}
	if c, m, _ = e.do("GET", "/api/admin/integrations/"+id+"/secret", "", ""); c != 200 || m["secret"] != sec {
		t.Fatalf("reveal: %d %v", c, m)
	}
	_, _, raw := e.do("GET", "/api/admin/integrations", "", "")
	for _, bad := range []string{"secretEnc", "tokenHash", sec} {
		if strings.Contains(string(raw), bad) {
			t.Errorf("list leaks %q", bad)
		}
	}
	c, m, _ = e.do("POST", "/api/admin/integrations/"+id+"/token", "", "")
	sec2, _ := m["token"].(string)
	if c != 200 || !strings.HasPrefix(sec2, "whsec_") || sec2 == sec {
		t.Fatalf("rotate: %d %v", c, m)
	}
	if got, _ := e.st.Lookup(id); got.TokenHash != "" {
		t.Error("rotate set a TokenHash on a gitlab integration")
	}
	if _, m, _ = e.do("GET", "/api/admin/integrations/"+id+"/secret", "", ""); m["secret"] != sec2 {
		t.Errorf("reveal after rotate = %v", m["secret"])
	}
	// Owner type: same validation as GitHub, patchable.
	if c, _, _ := e.do("POST", "/api/admin/integrations", "", `{"kind":"gitlab","name":"bad","ownerType":"team"}`); c != 422 {
		t.Errorf("invalid ownerType: %d", c)
	}
	if c, m, _ := e.do("PATCH", "/api/admin/integrations/"+id, "", `{"ownerType":"user"}`); c != 200 || m["ownerType"] != "user" {
		t.Errorf("patch ownerType: %d %v", c, m)
	}
}

func TestGitlabCreateAcceptsGitlabGroupPath(t *testing.T) {
	e := newEnv(t)
	e.login()
	c, m, _ := e.do("POST", "/api/admin/integrations", "", `{"kind":"gitlab","name":"GL","org":"my.group_name-1"}`)
	if c != 201 {
		t.Fatalf("create: %d %v", c, m)
	}
	if m["integration"].(map[string]any)["org"] != "my.group_name-1" {
		t.Errorf("org: %v", m["integration"])
	}
}

func TestGitlabAdminListsEventsAndRepoHookEvents(t *testing.T) {
	st, err := store.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	h := hub.New()
	clk := time.Now
	co := github.NewKindCoalescer("gitlab", "gl-roll-", st, h, 15*time.Second, 1000, clk)
	mux := http.NewServeMux()
	mux.Handle("POST /ingest/gitlab/{id}", gitlab.New(st, h, testKey, 0, 0, co))
	admin.New(st, h, config.Config{AdminEmail: "a@x.id", AdminPassword: testPW, PublicURL: "http://x", SecretKey: testKey}).Routes(mux)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	e := &env{st, t, srv, srv.Client()}
	e.login()
	c, m, _ := e.do("POST", "/api/admin/integrations", "", `{"kind":"gitlab","name":"GL","org":"acme"}`)
	if c != 201 {
		t.Fatalf("create: %d %v", c, m)
	}
	id, sec := m["integration"].(map[string]any)["id"].(string), m["token"].(string)
	n := 0
	deliver := func(event, path string) {
		n++
		body := `{"project":{"path":"` + path + `","path_with_namespace":"acme/` + path + `"}}`
		c, _, b := e.do("POST", "/ingest/gitlab/"+id, "", body, "X-Gitlab-Event", event, "X-Gitlab-Token", sec,
			"Idempotency-Key", fmt.Sprintf("k%d", n))
		if c != 202 {
			t.Fatalf("%s on %s: %d %s", event, path, c, b)
		}
	}
	deliver("Push Hook", "a")
	deliver("Issue Hook", "a")
	deliver("Pipeline Hook", "b")
	_, _, raw := e.do("GET", "/api/admin/integrations", "", "")
	var list []any
	if err := json.Unmarshal(raw, &list); err != nil {
		t.Fatal(err)
	}
	var row map[string]any
	for _, r := range list {
		if r.(map[string]any)["id"] == id {
			row = r.(map[string]any)
		}
	}
	if row == nil {
		t.Fatalf("integration missing: %s", raw)
	}
	strs := func(v any) string {
		var out []string
		for _, x := range v.([]any) {
			out = append(out, x.(string))
		}
		return strings.Join(out, ",")
	}
	if got := strs(row["events"]); got != "Push Hook,Issue Hook,Pipeline Hook" {
		t.Errorf("events = %q", got)
	}
	got := map[string]string{}
	for _, r := range row["repos"].([]any) {
		rr := r.(map[string]any)
		got[rr["name"].(string)] = strs(rr["hookEvents"])
	}
	if got["a"] != "Issue Hook,Push Hook" || got["b"] != "Pipeline Hook" || len(got) != 2 {
		t.Errorf("repos = %v", got)
	}
}
