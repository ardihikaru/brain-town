package admin_test

import (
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
