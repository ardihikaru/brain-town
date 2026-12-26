package store

import (
	"bytes"
	"context"
	"encoding/gob"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"time"
)

// The write queue. Changes are written behind: kept in memory and sent to the database every second. The database
// is reached over a network that drops for seconds to minutes, so three things must hold:
//
//   - a failure of the network or the server keeps the queue, in order, and is retried;
//   - a change the database refuses for what it is (Refused) is set aside, so it cannot block the ones behind it;
//   - while the queue cannot be written it is also on disk, so a restart does not lose it.

const (
	behindLimit  = 2 * time.Minute // how long changes may wait before Health reports it
	maxBackoff   = 30 * time.Second
	spoolEvery   = 10 * time.Second // how often the queue is copied again between two tries
	spoolFile    = "queue.gob"
	rejectedFile = "rejected.jsonl"
	maxRejected  = 5 << 20 // stop appending to rejectedFile beyond this size; the log line remains
)

// Health is the state of the write queue.
type Health struct {
	OK       bool `json:"ok"`
	Pending  int  `json:"pending"`         // changes not in the database yet
	Behind   int  `json:"behindSeconds"`   // how long writes have been failing
	Rejected int  `json:"rejectedChanges"` // changes the database refused since the start
}

// Health reports the queue. It is not OK once writes have failed for longer than behindLimit.
func (st *Store) Health(now time.Time) Health {
	st.mu.RLock()
	defer st.mu.RUnlock()
	h := Health{OK: true, Pending: len(st.ops) + st.inFlight, Rejected: st.rejected}
	if !st.failingSince.IsZero() {
		d := now.Sub(st.failingSince)
		h.Behind, h.OK = int(d.Seconds()), d <= behindLimit
	}
	return h
}

// Flush writes the queue to the database, one transaction's worth at a time. On failure the changes not yet
// confirmed stay queued and are retried; the chunks before them are done and are not sent again.
func (st *Store) Flush() error {
	if st.p == nil {
		return nil
	}
	st.flushMu.Lock()
	defer st.flushMu.Unlock()
	st.mu.Lock()
	ops := st.ops
	st.ops, st.inFlight = nil, len(ops)
	st.mu.Unlock()
	if len(ops) == 0 {
		return nil
	}
	rest, err := st.write(ops)
	now := time.Now()
	st.mu.Lock()
	st.ops, st.inFlight = append(rest, st.ops...), 0
	if err == nil {
		st.failingSince, st.backoff, st.nextTry = time.Time{}, 0, time.Time{}
	} else {
		if st.failingSince.IsZero() {
			st.failingSince = now
		}
		st.backoff = min(max(2*st.backoff, time.Second), maxBackoff)
		st.nextTry = now.Add(st.backoff)
	}
	keep := append([]Op(nil), st.ops...)
	st.mu.Unlock()
	if err == nil {
		st.dropSpool()
		return nil
	}
	log.Printf("store: write failed, %d changes kept for retry: %v", len(keep), err)
	st.saveSpool(keep)
	return err
}

// tick is Flush on the schedule Run keeps: it waits out the backoff after a failure.
func (st *Store) tick(now time.Time) {
	st.flushMu.Lock()
	st.mu.RLock()
	wait := now.Before(st.nextTry)
	var keep []Op
	if wait && now.Sub(st.spooledAt) >= spoolEvery { // what arrived since the last try
		keep = append(keep, st.ops...)
	}
	st.mu.RUnlock()
	st.saveSpool(keep)
	st.flushMu.Unlock()
	if !wait {
		_ = st.Flush()
	}
}

// write applies ops in order and returns those not confirmed. A chunk the database refuses is sent again one change
// at a time, and only the refused changes are set aside. The same goes for a chunk with a prune that the database
// answered with an error: a prune that fails is skipped, never retried at the head of the queue.
func (st *Store) write(ops []Op) ([]Op, error) {
	for len(ops) > 0 {
		n := min(len(ops), applyChunk)
		err := st.p.Apply(context.Background(), ops[:n]) // bounded by the client's timeout
		if err == nil {
			ops = ops[n:]
			continue
		}
		if !Refused(err) && !(answered(err) && hasPrune(ops[:n])) {
			return ops, err
		}
		for ; n > 0; n-- {
			if err := st.p.Apply(context.Background(), ops[:1]); err != nil {
				switch {
				case Refused(err):
					st.reject(ops[0], err)
				case ops[0].Kind == OpPrune && answered(err):
					// The next hourly prune covers a later cut, so skipping loses nothing; retrying would block the queue.
					log.Printf("store: the database failed a prune, skipped: %v", err)
				default:
					return ops, err
				}
			}
			ops = ops[1:]
		}
	}
	return nil, nil
}

// answered says the database replied with an error, as opposed to not being reached.
func answered(err error) bool {
	var e *arcadeError
	return errors.As(err, &e)
}

func hasPrune(ops []Op) bool {
	for _, o := range ops {
		if o.Kind == OpPrune {
			return true
		}
	}
	return false
}

// refusals are the ArcadeDB exceptions that answer the statement itself: sending it again changes nothing. The status
// code cannot tell, 26.7.2 answers 500 for a validation error and for an expired transaction alike. Anything not
// listed is treated as an outage, which keeps the data and turns Health red.
var refusals = map[string]bool{
	"com.arcadedb.exception.DuplicatedKeyException":     true,
	"com.arcadedb.exception.ValidationException":        true,
	"com.arcadedb.exception.SchemaException":            true,
	"com.arcadedb.exception.CommandSQLParsingException": true,
	"com.arcadedb.exception.CommandParsingException":    true,
	"java.lang.IllegalArgumentException":                true,
}

// Refused says whether err is the database refusing a change for what it is.
func Refused(err error) bool {
	var e *arcadeError
	return errors.As(err, &e) && refusals[e.Exception]
}

// reject sets one change aside: a log line, and a line in rejectedFile when there is a data directory.
func (st *Store) reject(o Op, cause error) {
	st.mu.Lock()
	st.rejected++
	st.mu.Unlock()
	log.Printf("store: the database refused a change, set aside (kind %d, key %q): %v", o.Kind, opKey(o), cause)
	if st.dir == "" {
		return
	}
	// Never the whole op: an integration or a consumer carries credential hashes.
	line, err := json.Marshal(map[string]any{"at": time.Now().UTC(), "kind": o.Kind, "key": opKey(o), "event": o.Event, "error": cause.Error()})
	if err != nil {
		return
	}
	path := filepath.Join(st.dir, rejectedFile)
	if fi, err := os.Stat(path); err == nil && fi.Size() > maxRejected {
		return
	}
	f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		log.Printf("store: %v", err)
		return
	}
	defer f.Close()
	_, _ = f.Write(append(line, '\n'))
}

func opKey(o Op) string {
	switch {
	case o.Event != nil:
		return fmt.Sprintf("event %d", o.Event.Seq)
	case o.Integration != nil:
		return o.Integration.ID
	case o.Consumer != nil:
		return o.Consumer.ID
	case o.Org != nil:
		return o.Org.Key
	case o.Product != nil:
		return o.Product.Key
	}
	return o.Key
}

// spoolOp is an Op on disk. gob, not JSON: the JSON tags hide fields from the admin API (a consumer's token hash, an
// integration's repos) and a queue read back without them would erase them. Raw is JSON because gob cannot carry
// the nulls inside a decoded payload.
type spoolOp struct {
	Op  Op
	Raw []byte
}

func encodeSpool(ops []Op) ([]byte, error) {
	out := make([]spoolOp, len(ops))
	for i, o := range ops {
		if o.Event != nil {
			e := *o.Event
			raw, err := json.Marshal(e.Raw)
			if err != nil {
				return nil, err
			}
			e.Raw = nil
			o.Event, out[i].Raw = &e, raw
		}
		out[i].Op = o
	}
	var b bytes.Buffer
	err := gob.NewEncoder(&b).Encode(out)
	return b.Bytes(), err
}

func decodeSpool(b []byte) ([]Op, error) {
	var in []spoolOp
	if err := gob.NewDecoder(bytes.NewReader(b)).Decode(&in); err != nil {
		return nil, err
	}
	ops := make([]Op, len(in))
	for i, s := range in {
		if s.Op.Event != nil {
			if err := json.Unmarshal(s.Raw, &s.Op.Event.Raw); err != nil {
				return nil, err
			}
		}
		ops[i] = s.Op
	}
	return ops, nil
}

// saveSpool replaces the copy on disk. Written aside and renamed, so a crash leaves the old copy or the new one.
func (st *Store) saveSpool(ops []Op) {
	if st.dir == "" || len(ops) == 0 {
		return
	}
	b, err := encodeSpool(ops)
	path := filepath.Join(st.dir, spoolFile)
	if err == nil {
		err = writeSynced(path+".tmp", b)
	}
	if err == nil {
		err = os.Rename(path+".tmp", path)
	}
	if err != nil {
		log.Printf("store: the queue could not be copied to disk: %v", err)
		return
	}
	st.spooledAt = time.Now()
}

func writeSynced(path string, b []byte) error {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if _, err = f.Write(b); err == nil {
		err = f.Sync()
	}
	return errors.Join(err, f.Close())
}

func (st *Store) dropSpool() {
	if st.dir == "" || st.spooledAt.IsZero() {
		return
	}
	if err := os.Remove(filepath.Join(st.dir, spoolFile)); err != nil && !os.IsNotExist(err) {
		log.Printf("store: %v", err)
		return
	}
	st.spooledAt = time.Time{}
}

// replaySpool writes the queue an earlier process left behind. It runs before Load, so memory starts from it.
func (st *Store) replaySpool() error {
	if st.dir == "" {
		return nil
	}
	path := filepath.Join(st.dir, spoolFile)
	b, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	ops, err := decodeSpool(b)
	if err != nil {
		log.Printf("store: the saved queue cannot be read, kept as %s.bad: %v", spoolFile, err)
		return os.Rename(path, path+".bad")
	}
	st.spooledAt = time.Now()
	rest, err := st.write(ops)
	if err != nil {
		st.saveSpool(rest)
		return fmt.Errorf("replaying %d saved changes: %w", len(rest), err)
	}
	st.dropSpool()
	log.Printf("store: %d changes saved by an earlier run are now in the database", len(ops))
	return nil
}

// close is the last flush. The copy goes to disk first: the container is killed a few seconds after it is asked to
// stop, which is shorter than one timed-out write.
func (st *Store) close() {
	st.flushMu.Lock()
	st.mu.RLock()
	keep := append([]Op(nil), st.ops...)
	st.mu.RUnlock()
	st.saveSpool(keep)
	st.flushMu.Unlock()
	_ = st.Flush()
}
