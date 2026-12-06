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
	var jr struct {
		ID           int64   `gorm:"column:id"`
		AccountID    string  `gorm:"column:account_id"`
		GroupID      string  `gorm:"column:group_id"`
		Status       string  `gorm:"column:status"`
		FetchedCount int64   `gorm:"column:fetched_count"`
		SavedCount   int64   `gorm:"column:saved_count"`
		Exhausted    bool    `gorm:"column:exhausted"`
		CursorMid    *string `gorm:"column:cursor_mid"`
		Error        *string `gorm:"column:error"`
	}
	err := s.gdb(r.Context()).Table("history_jobs AS j").
		Joins("JOIN accounts AS a ON a.account_id = j.account_id").
		Where("j.id = ? AND a.owner_user_id = ?", id, r.owner).
		Select("j.id, j.account_id, j.group_id, j.status, j.fetched_count, j.saved_count, j.exhausted <> 0 AS exhausted, j.cursor_mid, j.error").
		Take(&jr).Error
	if err != nil {
		return
	}
	job := object{
		"type":         "history-job-updated",
		"id":           jr.ID,
		"accountId":    jr.AccountID,
		"groupId":      jr.GroupID,
		"status":       jr.Status,
		"fetchedCount": jr.FetchedCount,
		"savedCount":   jr.SavedCount,
		"exhausted":    jr.Exhausted,
	}
	if jr.CursorMid != nil {
		job["cursorMid"] = *jr.CursorMid
	}
	if jr.Error != nil {
		job["error"] = *jr.Error
	}
	var event realtime.Event
	if json.Unmarshal(jsonBytes(job), &event) == nil {
		s.emit(event)
	}
}
func (e *viewerEvents) close() { e.cancel(); <-e.done; e.bus.Close() }
