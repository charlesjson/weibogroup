package viewer

import (
	"context"
	"encoding/json"
	"log"
	"weibogroup/internal/realtime"
)

// PostgreSQL owns state. One bounded publisher provides low-latency hints to
// native peers and to the legacy WS owner during a route-group transition.
// A disconnected Redis never extends a write transaction or creates retries.
type viewerEvents struct {
	bus    *realtime.Bus
	queue  chan realtime.Event
	cancel context.CancelFunc
	done   chan struct{}
}

func (s *Server) startEvents() error {
	bus, err := realtime.New(s.cfg)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithCancel(context.Background())
	e := &viewerEvents{bus: bus, queue: make(chan realtime.Event, 128), cancel: cancel, done: make(chan struct{})}
	s.events = e
	go func() {
		defer close(e.done)
		for {
			select {
			case <-ctx.Done():
				return
			case event := <-e.queue:
				if err := bus.Publish(ctx, event); err != nil && ctx.Err() == nil {
					log.Printf("viewer event hint unavailable: %T", err)
				}
			}
		}
	}()
	return nil
}
func (s *Server) emit(event realtime.Event) {
	if h := s.realtime; h != nil {
		h.mu.Lock()
		if !h.stopping && h.ctx.Err() == nil {
			for peer := range h.peers {
				select {
				case peer.hints <- event:
				default:
				}
			}
		}
		h.mu.Unlock()
	}
	if e := s.events; e != nil {
		select {
		case e.queue <- event:
		default:
		}
	}
}
func (s *Server) publishHistory(r *request, id int64) {
	job, err := row(r.Context(), s.db, `select 'history-job-updated' type,j.id,j.account_id "accountId",j.group_id "groupId",j.status,j.fetched_count "fetchedCount",j.saved_count "savedCount",j.exhausted<>0 exhausted,j.cursor_mid "cursorMid",j.error from history_jobs j join accounts a using(account_id) where j.id=$1 and a.owner_user_id=$2`, id, r.owner)
	if err != nil {
		return
	}
	for k, v := range job {
		if v == nil {
			delete(job, k)
		}
	}
	var event realtime.Event
	if json.Unmarshal(jsonBytes(job), &event) == nil {
		s.emit(event)
	}
}
func (e *viewerEvents) close() { e.cancel(); <-e.done; e.bus.Close() }
