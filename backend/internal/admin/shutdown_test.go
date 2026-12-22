package admin_test

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/ardihikaru/brain-town/backend/internal/admin"
	"github.com/ardihikaru/brain-town/backend/internal/config"
	"github.com/ardihikaru/brain-town/backend/internal/hub"
	"github.com/ardihikaru/brain-town/backend/internal/store"
)

// hubEnv is newEnv with the hub exposed and the server not started yet.
func hubEnv(t *testing.T) (*env, *hub.Hub, *httptest.Server) {
	t.Helper()
	st, err := store.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	h := hub.New()
	mux := http.NewServeMux()
	admin.New(st, h, config.Config{AdminEmail: "a@x.id", AdminPassword: testPW, PublicURL: "http://x", SecretKey: testKey}).Routes(mux)
	srv := httptest.NewUnstartedServer(mux)
	srv.Start()
	t.Cleanup(srv.Close)
	return &env{st, t, srv, srv.Client()}, h, srv
}

// openStream returns once the response headers have arrived, which the handler
// flushes only after it has subscribed to the hub.
func openStream(t *testing.T, e *env, path, token string) *http.Response {
	t.Helper()
	req, _ := http.NewRequest("GET", e.srv.URL+path, nil)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := e.cl.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != 200 {
		t.Fatalf("%s: status %d", path, resp.StatusCode)
	}
	t.Cleanup(func() { resp.Body.Close() })
	return resp
}

func waitEOF(t *testing.T, name string, resp *http.Response, within time.Duration) {
	t.Helper()
	done := make(chan struct{})
	go func() { _, _ = io.Copy(io.Discard, resp.Body); close(done) }()
	select {
	case <-done:
	case <-time.After(within):
		t.Fatalf("%s: stream still open %v after the hub closed", name, within)
	}
}

func TestStreamsEndWhenTheHubCloses(t *testing.T) {
	e, h, _ := hubEnv(t)
	e.login()
	_, ctoken := consumerToken(t, e, "reader", `{}`)
	streams := map[string]*http.Response{
		"/events":          openStream(t, e, "/events", ""),
		"/admin/events":    openStream(t, e, "/admin/events", ""),
		"/consumer/events": openStream(t, e, "/consumer/events", ctoken),
	}
	h.Close()
	for name, resp := range streams {
		waitEOF(t, name, resp, 2*time.Second)
	}
}

func TestServerShutdownDoesNotWaitForSSEClients(t *testing.T) {
	e, h, srv := hubEnv(t)
	srv.Config.RegisterOnShutdown(h.Close)
	resp := openStream(t, e, "/events", "")
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	start := time.Now()
	if err := srv.Config.Shutdown(ctx); err != nil {
		t.Fatalf("Shutdown: %v", err)
	}
	if d := time.Since(start); d > time.Second {
		t.Fatalf("Shutdown took %v with one SSE client connected, want well under 1s", d)
	}
	waitEOF(t, "/events", resp, 2*time.Second)
}
