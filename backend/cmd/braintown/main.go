// Command braintown runs the Brain Town back-office API: admin API, ingest and SSE streams.
package main

import (
	"context"
	"encoding/json"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"
	_ "time/tzdata" // zone database embedded so the container needs no system tzdata

	"github.com/ardihikaru/brain-town/backend/internal/admin"
	"github.com/ardihikaru/brain-town/backend/internal/config"
	"github.com/ardihikaru/brain-town/backend/internal/feed"
	"github.com/ardihikaru/brain-town/backend/internal/github"
	"github.com/ardihikaru/brain-town/backend/internal/gitlab"
	"github.com/ardihikaru/brain-town/backend/internal/hub"
	"github.com/ardihikaru/brain-town/backend/internal/ingest"
	"github.com/ardihikaru/brain-town/backend/internal/store"
)

func main() {
	cfg, err := config.Load()
	if err != nil {
		log.Fatal(err)
	}
	st := openStore(cfg)
	h := hub.New()
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/healthz", healthz(st))
	co := github.NewCoalescer(st, h, github.DefaultWindow, github.DefaultMax, time.Now)
	glco := github.NewKindCoalescer("gitlab", "gl-roll-", st, h, github.DefaultWindow, github.DefaultMax, time.Now)
	// The more specific pattern wins over /ingest/{kind}/{id}: GitHub is signed, not bearer-authenticated.
	mux.Handle("POST /ingest/github/{id}", github.New(st, h, cfg.SecretKey, cfg.IngestRate, cfg.IngestBurst, co))
	mux.Handle("POST /ingest/gitlab/{id}", gitlab.New(st, h, cfg.SecretKey, cfg.IngestRate, cfg.IngestBurst, glco))
	mux.Handle("POST /ingest/{kind}/{id}", ingest.New(st, h, cfg.IngestRate, cfg.IngestBurst))
	admin.New(st, h, cfg).Routes(mux)

	srv := &http.Server{Addr: cfg.Listen, Handler: mux, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 2 * time.Minute}
	srv.RegisterOnShutdown(h.Close) // open SSE streams end now instead of when their clients leave
	stop := make(chan struct{})
	storeDone, done := make(chan struct{}), make(chan struct{})
	go func() { st.Run(stop); close(storeDone) }()
	go co.Run(stop)
	go glco.Run(stop)
	go feed.New(st, h).Run(time.Duration(cfg.FeedInterval)*time.Second, stop)
	go func() {
		sig := make(chan os.Signal, 1)
		signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
		<-sig
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
		co.FlushAll()
		glco.FlushAll() // open rollups become events before the store writes its last batch
		close(stop)
		<-storeDone
		close(done)
	}()
	log.Printf("braintown api on %s (mode=%s)", cfg.Listen, cfg.Mode)
	if err := srv.ListenAndServe(); err != http.ErrServerClosed {
		log.Fatal(err)
	}
	<-done
}

// healthz answers 503 once changes have waited too long for the database, so a monitor sees what the pages hide.
func healthz(st *store.Store) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		h := st.Health(time.Now())
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		if !h.OK {
			w.WriteHeader(http.StatusServiceUnavailable)
		}
		_ = json.NewEncoder(w).Encode(h)
	}
}

// openStore connects to ArcadeDB (retrying while it starts) or falls back to memory.
func openStore(cfg config.Config) *store.Store {
	if cfg.ArcadeURL == "" {
		log.Print("ARCADEDB_URL is empty: events are kept in memory only and are lost on restart")
		st, _ := store.New(nil)
		return st
	}
	p := store.NewArcade(cfg.ArcadeURL, cfg.ArcadeDB, cfg.ArcadeUser, cfg.ArcadePass)
	var lastErr error
	for i := 0; i < 30; i++ {
		st, err := store.Open(p, cfg.DataDir)
		if err == nil {
			log.Printf("ArcadeDB ready (%s, database %s)", cfg.ArcadeURL, cfg.ArcadeDB)
			return st
		}
		lastErr = err
		log.Printf("ArcadeDB not ready (%v), retrying", err)
		time.Sleep(2 * time.Second)
	}
	log.Fatalf("ArcadeDB unavailable: %v", lastErr)
	return nil
}
