// Package admin implements the back-office API, admin login and the two SSE streams.
package admin

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/ardihikaru/brain-town/backend/internal/config"
	"github.com/ardihikaru/brain-town/backend/internal/hub"
	"github.com/ardihikaru/brain-town/backend/internal/secret"
	"github.com/ardihikaru/brain-town/backend/internal/store"
	"github.com/ardihikaru/brain-town/backend/internal/visibility"
)

const (
	cookie     = "bt_session"
	sessionTTL = 12 * time.Hour
	heartbeat  = 15 * time.Second
)

type API struct {
	St  *store.Store
	Hub *hub.Hub
	Cfg config.Config

	mu       sync.Mutex
	sessions map[string]time.Time
	fails    []time.Time
}

func New(st *store.Store, h *hub.Hub, cfg config.Config) *API {
	return &API{St: st, Hub: h, Cfg: cfg, sessions: map[string]time.Time{}}
}

func (a *API) Routes(mux *http.ServeMux) {
	mux.HandleFunc("POST /api/admin/login", a.login)
	mux.HandleFunc("POST /api/admin/logout", a.logout)
	mux.HandleFunc("GET /api/admin/session", a.auth(a.session))
	mux.HandleFunc("GET /api/admin/integrations", a.auth(a.listIntegrations))
	mux.HandleFunc("POST /api/admin/integrations", a.auth(a.createIntegration))
	mux.HandleFunc("PATCH /api/admin/integrations/{id}", a.auth(a.updateIntegration))
	mux.HandleFunc("DELETE /api/admin/integrations/{id}", a.auth(a.deleteIntegration))
	mux.HandleFunc("POST /api/admin/integrations/{id}/token", a.auth(a.rotate))
	mux.HandleFunc("GET /api/admin/integrations/{id}/secret", a.auth(a.revealSecret))
	mux.HandleFunc("GET /api/admin/consumers", a.auth(a.listConsumers))
	mux.HandleFunc("POST /api/admin/consumers", a.auth(a.createConsumer))
	mux.HandleFunc("PATCH /api/admin/consumers/{id}", a.auth(a.updateConsumer))
	mux.HandleFunc("DELETE /api/admin/consumers/{id}", a.auth(a.deleteConsumer))
	mux.HandleFunc("POST /api/admin/consumers/{id}/token", a.auth(a.rotateConsumer))
	mux.HandleFunc("GET /consumer/events", a.consumerEvents)
	mux.HandleFunc("GET /api/admin/products", a.auth(a.products))
	mux.HandleFunc("PUT /api/admin/orgs/{key}", a.auth(a.putOrg))
	mux.HandleFunc("PUT /api/admin/products/{key}", a.auth(a.putProduct))
	mux.HandleFunc("GET /api/admin/events", a.auth(a.listEvents))
	mux.HandleFunc("GET /api/admin/settings", a.auth(a.getSettings))
	mux.HandleFunc("PUT /api/admin/settings", a.auth(a.putSettings))
	mux.HandleFunc("GET /api/admin/stats", a.auth(a.stats))
	mux.HandleFunc("GET /admin/events", a.auth(a.stream(true)))
	mux.HandleFunc("GET /events", a.stream(false))
	mux.HandleFunc("GET /api/town", a.town)
}

// town serves the public, masked snapshot of GitHub owners and repos (no auth).
func (a *API) town(w http.ResponseWriter, r *http.Request) {
	v := visibility.Town(a.St, a.St.Orgs(), a.St.Products(), a.St.Integrations(), a.St.LastEventByProduct())
	v.Timezone = a.St.Settings().Timezone
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, v)
}

// ---- helpers ----

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func decode(w http.ResponseWriter, r *http.Request, v any) bool {
	if ct := r.Header.Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
		fail(w, 415, "Content-Type must be application/json")
		return false
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(v); err != nil {
		fail(w, 400, "invalid JSON body")
		return false
	}
	return true
}

// ---- auth ----

func (a *API) auth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		c, err := r.Cookie(cookie)
		if err != nil || !a.validSession(c.Value) {
			fail(w, 401, "sign in required")
			return
		}
		// Mutations must come from JSON requests (cookie is also SameSite=Strict).
		if r.Method != http.MethodGet && r.Method != http.MethodDelete && r.ContentLength != 0 && !strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") {
			fail(w, 415, "Content-Type must be application/json")
			return
		}
		next(w, r)
	}
}

func (a *API) validSession(tok string) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	exp, ok := a.sessions[tok]
	if ok && time.Now().After(exp) {
		delete(a.sessions, tok)
		return false
	}
	return ok
}

func (a *API) tooManyFails() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	cut := time.Now().Add(-time.Minute)
	keep := a.fails[:0]
	for _, t := range a.fails {
		if t.After(cut) {
			keep = append(keep, t)
		}
	}
	a.fails = keep
	return len(a.fails) >= 10
}

func (a *API) login(w http.ResponseWriter, r *http.Request) {
	var in struct{ Email, Password string }
	if !decode(w, r, &in) {
		return
	}
	if a.tooManyFails() {
		w.Header().Set("Retry-After", "60")
		fail(w, 429, "too many attempts, try again in a minute")
		return
	}
	okE := subtle.ConstantTimeCompare([]byte(strings.ToLower(in.Email)), []byte(strings.ToLower(a.Cfg.AdminEmail)))
	okP := subtle.ConstantTimeCompare([]byte(in.Password), []byte(a.Cfg.AdminPassword))
	if okE&okP != 1 {
		a.mu.Lock()
		a.fails = append(a.fails, time.Now())
		a.mu.Unlock()
		fail(w, 401, "email or password is wrong")
		return
	}
	b := make([]byte, 32)
	_, _ = rand.Read(b)
	tok := hex.EncodeToString(b)
	a.mu.Lock()
	a.sessions[tok] = time.Now().Add(sessionTTL)
	a.mu.Unlock()
	http.SetCookie(w, &http.Cookie{Name: cookie, Value: tok, Path: "/", HttpOnly: true, Secure: a.Cfg.SecureCookies(),
		SameSite: http.SameSiteStrictMode, MaxAge: int(sessionTTL.Seconds())})
	writeJSON(w, 200, map[string]string{"email": a.Cfg.AdminEmail})
}

func (a *API) logout(w http.ResponseWriter, r *http.Request) {
	if c, err := r.Cookie(cookie); err == nil {
		a.mu.Lock()
		delete(a.sessions, c.Value)
		a.mu.Unlock()
	}
	http.SetCookie(w, &http.Cookie{Name: cookie, Value: "", Path: "/", MaxAge: -1, HttpOnly: true})
	w.WriteHeader(204)
}

func (a *API) session(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, map[string]string{"email": a.Cfg.AdminEmail, "mode": a.Cfg.Mode})
}

// ---- integrations ----

var kinds = map[string]bool{"github": true, "gitlab": true, "qa": true, "gaos": true, "site": true, "animora": true, "ai": true}

// repoRow is one repository of a GitHub integration in the admin list.
type repoRow struct {
	Name           string    `json:"name"`
	Private        bool      `json:"private"`
	HookEvents     []string  `json:"hookEvents"`
	LastEventAt    time.Time `json:"lastEventAt"`
	LastRejectedAt time.Time `json:"lastRejectedAt"`
	Today          int       `json:"today"`
	Rejected       int       `json:"rejected"`
	Product        string    `json:"product"`
	Visibility     string    `json:"visibility"`
	Alias          string    `json:"alias"`
	AliasCustom    bool      `json:"aliasCustom"`
	DefaultAlias   string    `json:"defaultAlias"`
}

func (a *API) listIntegrations(w http.ResponseWriter, r *http.Request) {
	list := a.St.Integrations()
	today := time.Now().UTC().Truncate(24 * time.Hour)
	type row struct {
		store.Integration
		Today  int       `json:"today"`
		Errors int       `json:"errors"`
		Repos  []repoRow `json:"repos"`
	}
	products := map[string]store.Product{}
	for _, p := range a.St.Products() {
		products[p.Key] = p
	}
	out := make([]row, 0, len(list))
	evs := a.St.Events(store.Query{Limit: 500, Newest: true})
	for _, i := range list {
		rw := row{Integration: i, Repos: []repoRow{}}
		perRepo := map[string]*repoRow{}
		for name, rs := range i.Repos {
			rr := &repoRow{Name: name, Private: rs.Private, HookEvents: append([]string{}, rs.HookEvents...),
				LastEventAt: rs.LastEventAt, LastRejectedAt: rs.LastRejectedAt, Visibility: store.Public}
			if rs.Private {
				rr.Visibility = store.Hidden
			}
			if p, ok := products[name]; ok {
				rr.Product, rr.Visibility, rr.Alias = p.Key, p.Visibility, p.Alias
				rr.AliasCustom = store.AliasCustom(p.Alias, p.Key)
				rr.DefaultAlias = a.St.DefaultProductAlias(p.Key)
			}
			perRepo[name] = rr
		}
		for _, e := range evs {
			if e.Integration != i.ID || e.Received.Before(today) {
				continue
			}
			rr := perRepo[e.Product]
			if e.Delivery == store.OK {
				rw.Today++
				if rr != nil {
					rr.Today++
				}
			} else {
				rw.Errors++
				if rr != nil {
					rr.Rejected++
				}
			}
		}
		for _, rr := range perRepo {
			rw.Repos = append(rw.Repos, *rr)
		}
		sort.Slice(rw.Repos, func(x, y int) bool { return rw.Repos[x].Name < rw.Repos[y].Name })
		out = append(out, rw)
	}
	writeJSON(w, 200, out)
}

func (a *API) createIntegration(w http.ResponseWriter, r *http.Request) {
	var in struct{ Kind, Name, Org, OwnerType string }
	if !decode(w, r, &in) {
		return
	}
	if store.IsWebhookKind(in.Kind) && !store.ValidOwnerType(in.OwnerType) {
		fail(w, 422, "ownerType must be user or organization")
		return
	}
	if !kinds[in.Kind] || strings.TrimSpace(in.Name) == "" || utf8.RuneCountInString(strings.TrimSpace(in.Name)) > 80 {
		fail(w, 422, "kind must be github, gitlab, qa, gaos, site, animora or ai, and name is required")
		return
	}
	if in.Kind == "qa" && a.nameTaken("qa", in.Name, "") {
		fail(w, 409, "another QA integration already uses this name")
		return
	}
	if store.IsWebhookKind(in.Kind) {
		label := map[string]string{"github": "GitHub", "gitlab": "GitLab"}[in.Kind]
		sealed, hint, plain, err := a.newWebhookSecret()
		if err != nil {
			fail(w, 503, "BRAIN_TOWN_SECRET_KEY is not configured, so "+label+" secrets cannot be stored")
			return
		}
		i := a.St.CreateSecretIntegration(in.Kind, strings.TrimSpace(in.Name), in.Org, sealed, hint)
		if in.OwnerType != "" {
			i, _ = a.St.SetOwnerType(i.ID, in.OwnerType)
		}
		writeJSON(w, 201, map[string]any{"integration": i, "token": plain, "ingestPath": ingestPath(i)})
		return
	}
	i, tok := a.St.CreateIntegration(in.Kind, strings.TrimSpace(in.Name), in.Org)
	// The plaintext token is shown only here and on rotate.
	writeJSON(w, 201, map[string]any{"integration": i, "token": tok, "ingestPath": ingestPath(i)})
}

// nameTaken reports whether another integration of the same kind (not except) has the same trimmed name, ignoring case.
func (a *API) nameTaken(kind, name, except string) bool {
	name = strings.TrimSpace(name)
	for _, o := range a.St.Integrations() {
		if o.Kind == kind && o.ID != except && strings.EqualFold(strings.TrimSpace(o.Name), name) {
			return true
		}
	}
	return false
}

func ingestPath(i store.Integration) string {
	return "/ingest/" + i.Kind + "/" + i.ID
}

func (a *API) updateIntegration(w http.ResponseWriter, r *http.Request) {
	var in struct{ Name, Org, FeedURL, OwnerType *string }
	if !decode(w, r, &in) {
		return
	}
	if in.OwnerType != nil && !store.ValidOwnerType(*in.OwnerType) {
		fail(w, 422, "ownerType must be user or organization")
		return
	}
	if in.FeedURL != nil {
		*in.FeedURL = strings.TrimSpace(*in.FeedURL)
		if u, err := url.Parse(*in.FeedURL); *in.FeedURL != "" && (err != nil || u.Scheme != "https" || u.Host == "" || len(*in.FeedURL) > 512) {
			fail(w, 422, "feedUrl must be an https URL (or empty to disable pulling)")
			return
		}
	}
	if in.Name != nil {
		cur, found := a.St.GetIntegration(r.PathValue("id"))
		if !found {
			fail(w, 404, "no such integration")
			return
		}
		n := strings.TrimSpace(*in.Name)
		if n == "" || utf8.RuneCountInString(n) > 80 {
			fail(w, 422, "name is required (max 80 characters)")
			return
		}
		if a.nameTaken(cur.Kind, n, cur.ID) {
			fail(w, 409, "another "+cur.Kind+" integration already uses this name")
			return
		}
		in.Name = &n
	}
	i, ok := a.St.UpdateIntegration(r.PathValue("id"), in.Name, in.Org, in.FeedURL)
	if !ok {
		fail(w, 404, "no such integration")
		return
	}
	if in.OwnerType != nil && store.IsWebhookKind(i.Kind) {
		i, _ = a.St.SetOwnerType(i.ID, *in.OwnerType)
	}
	writeJSON(w, 200, i)
}

func (a *API) deleteIntegration(w http.ResponseWriter, r *http.Request) {
	if !a.St.DeleteIntegration(r.PathValue("id")) {
		fail(w, 404, "no such integration")
		return
	}
	w.WriteHeader(204)
}

// newWebhookSecret makes a whsec_ secret and returns it sealed, its hint (last 4) and the plaintext.
func (a *API) newWebhookSecret() (sealed, hint, plain string, err error) {
	b := make([]byte, 32)
	if _, err = rand.Read(b); err != nil {
		return
	}
	plain = "whsec_" + base64.RawURLEncoding.EncodeToString(b)
	if sealed, err = secret.Seal(a.Cfg.SecretKey, plain); err != nil {
		return "", "", "", err
	}
	return sealed, plain[len(plain)-4:], plain, nil
}

// revealSecret returns the GitHub or GitLab webhook secret so the setup page can show and copy it again.
func (a *API) revealSecret(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	i, ok := a.St.Lookup(r.PathValue("id"))
	if !ok || !store.IsWebhookKind(i.Kind) {
		fail(w, 404, "no such GitHub or GitLab integration")
		return
	}
	plain, err := secret.Open(a.Cfg.SecretKey, i.SecretEnc)
	if err != nil || i.SecretEnc == "" {
		fail(w, 503, "the secret cannot be decrypted: check BRAIN_TOWN_SECRET_KEY, or rotate the secret")
		return
	}
	writeJSON(w, 200, map[string]string{"secret": plain})
}

func (a *API) rotate(w http.ResponseWriter, r *http.Request) {
	if i, ok := a.St.Lookup(r.PathValue("id")); ok && store.IsWebhookKind(i.Kind) {
		sealed, hint, plain, err := a.newWebhookSecret()
		if err != nil {
			fail(w, 503, "BRAIN_TOWN_SECRET_KEY is not configured, so webhook secrets cannot be stored")
			return
		}
		a.St.RotateSecret(i.ID, sealed, hint)
		writeJSON(w, 200, map[string]string{"token": plain})
		return
	}
	tok, ok := a.St.RotateToken(r.PathValue("id"))
	if !ok {
		fail(w, 404, "no such integration")
		return
	}
	writeJSON(w, 200, map[string]string{"token": tok})
}

// ---- products ----

func (a *API) products(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, map[string]any{"orgs": a.St.Orgs(), "products": a.St.Products()})
}

type visIn struct{ Visibility, Alias, Hall *string }

func (v visIn) bad() bool {
	return v.Visibility != nil && *v.Visibility != store.Public && *v.Visibility != store.Hidden
}

func (a *API) putOrg(w http.ResponseWriter, r *http.Request) {
	var in visIn
	if !decode(w, r, &in) {
		return
	}
	if in.bad() {
		fail(w, 422, "visibility must be public or hidden")
		return
	}
	o, err := a.St.SetOrg(r.PathValue("key"), in.Visibility, in.Alias)
	switch {
	case errors.Is(err, store.ErrOrgNotFound):
		fail(w, 404, "no such org")
		return
	case errors.Is(err, store.ErrConflict):
		fail(w, 409, err.Error())
		return
	case errors.Is(err, store.ErrInvalid):
		fail(w, 422, err.Error())
		return
	case err != nil:
		fail(w, 500, "internal error")
		return
	}
	writeJSON(w, 200, o)
}

func (a *API) putProduct(w http.ResponseWriter, r *http.Request) {
	var in visIn
	if !decode(w, r, &in) {
		return
	}
	if in.bad() {
		fail(w, 422, "visibility must be public or hidden")
		return
	}
	p, ok := a.St.SetProduct(r.PathValue("key"), in.Visibility, in.Alias, in.Hall)
	if !ok {
		fail(w, 404, "no such product")
		return
	}
	writeJSON(w, 200, p)
}

// ---- events, settings, stats ----

type adminEvent struct {
	store.Event
	Public map[string]any `json:"public"`
}

func (a *API) listEvents(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	lim, _ := strconv.Atoi(q.Get("limit"))
	evs := a.St.Events(store.Query{Integration: q.Get("integration"), Type: q.Get("type"), Delivery: q.Get("delivery"),
		Text: q.Get("q"), Limit: lim, Newest: true})
	out := make([]adminEvent, len(evs))
	for i, e := range evs {
		out[i] = adminEvent{e, visibility.View(a.St, e)}
	}
	writeJSON(w, 200, out)
}

func (a *API) getSettings(w http.ResponseWriter, r *http.Request) { writeJSON(w, 200, a.St.Settings()) }

func (a *API) putSettings(w http.ResponseWriter, r *http.Request) {
	var in store.Settings
	if !decode(w, r, &in) {
		return
	}
	in.Timezone = strings.TrimSpace(in.Timezone)
	if in.Timezone != "" {
		// "Local" and "" are accepted by time.LoadLocation but are not portable IANA zones.
		if _, err := time.LoadLocation(in.Timezone); err != nil || strings.EqualFold(in.Timezone, "local") {
			fail(w, 422, "timezone must be an IANA time zone name such as Asia/Jakarta or UTC")
			return
		}
	}
	writeJSON(w, 200, a.St.SetSettings(in)) // an empty timezone keeps the current one
}

func (a *API) stats(w http.ResponseWriter, r *http.Request) { writeJSON(w, 200, a.St.Counts()) }

// ---- SSE ----

// stream serves /events (public, accepted events only, masked) and /admin/events
// (admin: every delivery, raw plus the public view).
func (a *API) stream(admin bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		fl, ok := w.(http.Flusher)
		if !ok {
			fail(w, 500, "streaming unsupported")
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("X-Accel-Buffering", "no")
		ch, cancel := a.Hub.Subscribe() // subscribe first so nothing is lost during replay
		defer cancel()
		last, _ := strconv.ParseInt(r.Header.Get("Last-Event-ID"), 10, 64)
		// ?kind=github keeps one source; ?replay=N (1..500) starts a new subscriber with the newest N events, oldest first.
		kind := r.URL.Query().Get("kind")
		replay, _ := strconv.Atoi(r.URL.Query().Get("replay"))
		send := func(e store.Event) {
			if !admin && e.Delivery != store.OK {
				return
			}
			if kind != "" && e.Kind != kind {
				last = e.Seq
				return
			}
			var data any = visibility.View(a.St, e)
			if admin {
				data = adminEvent{e, visibility.View(a.St, e)}
			}
			b, _ := json.Marshal(data)
			fmt.Fprintf(w, "id: %d\nevent: %s\ndata: %s\n\n", e.Seq, e.Type, b)
			last = e.Seq
		}
		fmt.Fprint(w, "retry: 3000\n\n")
		if last > 0 {
			for _, e := range a.St.Events(store.Query{AfterSeq: last, Limit: 500}) {
				send(e)
			}
		} else if replay > 0 {
			q := store.Query{Newest: true, Limit: min(replay, 500), Kind: kind}
			if !admin {
				q.Delivery = store.OK
			}
			evs := a.St.Events(q)
			for i := len(evs) - 1; i >= 0; i-- {
				send(evs[i])
			}
		}
		fl.Flush()
		tick := time.NewTicker(heartbeat)
		defer tick.Stop()
		for {
			select {
			case e := <-ch:
				if e.Seq > last {
					send(e)
				}
			case <-tick.C:
				fmt.Fprint(w, ": heartbeat\n\n")
			case <-r.Context().Done():
				return
			case <-a.Hub.Done():
				return
			}
			fl.Flush()
		}
	}
}
