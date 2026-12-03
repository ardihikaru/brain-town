package visibility_test

import (
	"strings"
	"testing"
	"time"
)

func TestTownIncludesGitlabOwner(t *testing.T) {
	st := newStore(t)
	g := st.CreateSecretIntegration("gitlab", "GitLab", "acme-group", "sealed", "wxyz")
	st.AdoptOwnerType(g.ID, "organization")
	st.RegisterProduct("acme-group", "shop", "gitlab", false)
	st.RegisterProduct("acme-group", "vault", "gitlab", true)
	st.RegisterProduct("solo", "orphan", "gitlab", false) // owner without a gitlab integration still shows as a repo owner
	st.TouchRepo(g.ID, "shop", false, "Push Hook", time.Now())

	v, raw := town(t, st)
	var found bool
	for _, o := range v.Owners {
		if o.Name == "acme-group" {
			found = true
			if o.Type != "organization" || len(o.Repos) != 2 {
				t.Errorf("owner %+v", o)
			}
		}
	}
	if !found {
		t.Fatalf("gitlab owner missing: %s", raw)
	}
	if strings.Contains(raw, `"vault"`) {
		t.Errorf("hidden gitlab repo leaks its name: %s", raw)
	}
	if !strings.Contains(raw, `"shop"`) {
		t.Errorf("public gitlab repo missing: %s", raw)
	}
	if p, _ := st.GetProduct("shop"); len(p.Sources) != 1 || p.Sources[0] != "GitLab" {
		t.Errorf("sources %v", p.Sources)
	}
}
