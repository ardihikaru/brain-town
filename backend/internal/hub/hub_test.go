package hub

import (
	"sync"
	"testing"
	"time"

	"github.com/ardihikaru/brain-town/backend/internal/store"
)

func TestCloseIsIdempotentAndConcurrent(t *testing.T) {
	h := New()
	select {
	case <-h.Done():
		t.Fatal("Done closed before Close")
	default:
	}
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); h.Close() }()
	}
	wg.Wait()
	h.Close()
	select {
	case <-h.Done():
	case <-time.After(time.Second):
		t.Fatal("Done not closed after Close")
	}
}

func TestPublishSubscribeAfterCloseDoNotPanic(t *testing.T) {
	h := New()
	ch, cancel := h.Subscribe()
	h.Publish(store.Event{Seq: 1})
	if (<-ch).Seq != 1 {
		t.Fatal("event before Close not delivered")
	}
	h.Close()
	h.Publish(store.Event{Seq: 2}) // in-flight ingest: a no-op, never a panic
	select {
	case e := <-ch:
		t.Fatalf("event %d delivered after Close", e.Seq)
	default:
	}
	cancel()
	cancel()
	_, cancel2 := h.Subscribe() // a late subscriber is allowed; its stream sees Done at once
	cancel2()
	h.Publish(store.Event{Seq: 3})
}

func TestPublishRacesClose(t *testing.T) {
	h := New()
	_, cancel := h.Subscribe()
	defer cancel()
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(2)
		go func() {
			defer wg.Done()
			for j := 0; j < 200; j++ {
				h.Publish(store.Event{Seq: int64(j)})
			}
		}()
		go func() { defer wg.Done(); h.Close() }()
	}
	wg.Wait()
}
