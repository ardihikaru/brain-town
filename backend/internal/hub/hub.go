// Package hub fans accepted events out to connected SSE clients.
package hub

import (
	"sync"

	"github.com/ardihikaru/brain-town/backend/internal/store"
)

type Hub struct {
	mu   sync.Mutex
	subs map[chan store.Event]struct{}
	done chan struct{}
	once sync.Once
}

func New() *Hub {
	return &Hub{subs: map[chan store.Event]struct{}{}, done: make(chan struct{})}
}

// Close tells every stream to end (Done is closed). It is idempotent and safe
// to call concurrently. Subscriber channels are left open so a late Publish can
// never race with a close; Publish after Close is a no-op.
func (h *Hub) Close() { h.once.Do(func() { close(h.done) }) }

// Done is closed once the hub is closed; SSE loops return on it so a server
// shutdown does not wait for clients to leave.
func (h *Hub) Done() <-chan struct{} { return h.done }

func (h *Hub) Subscribe() (<-chan store.Event, func()) {
	ch := make(chan store.Event, 64)
	h.mu.Lock()
	h.subs[ch] = struct{}{}
	h.mu.Unlock()
	return ch, func() { h.mu.Lock(); delete(h.subs, ch); h.mu.Unlock() }
}

// Publish never blocks: a client that cannot keep up misses live events and can
// catch up with Last-Event-ID on reconnect.
func (h *Hub) Publish(ev store.Event) {
	h.mu.Lock()
	defer h.mu.Unlock()
	select {
	case <-h.done:
		return
	default:
	}
	for ch := range h.subs {
		select {
		case ch <- ev:
		default:
		}
	}
}
