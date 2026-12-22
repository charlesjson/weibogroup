package collector

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"

	"weibogroup/internal/realtime"
)

// LatestScheduler serializes latest-page refreshes per group and preserves
// deferred session-capture intent across transient failures.
type LatestScheduler struct {
	mu             sync.Mutex
	store          *Store
	client         *WeiboClient
	bus            *realtime.Bus
	fidQueue       *FidWorkQueue
	accountID      string
	queryCount     int
	log            *slog.Logger
	byID           map[string]ResolvedGroup
	order          []string
	running        map[string]bool
	pending        map[string]bool
	pendingCapture map[string]bool
	priorityCache  *GroupPriorityCache
}

func NewLatestScheduler(
	store *Store,
	client *WeiboClient,
	bus *realtime.Bus,
	fidQueue *FidWorkQueue,
	accountID string,
	queryCount int,
	log *slog.Logger,
) *LatestScheduler {
	return &LatestScheduler{
		store:          store,
		client:         client,
		bus:            bus,
		fidQueue:       fidQueue,
		accountID:      accountID,
		queryCount:     queryCount,
		log:            log,
		byID:           make(map[string]ResolvedGroup),
		running:        make(map[string]bool),
		pending:        make(map[string]bool),
		pendingCapture: make(map[string]bool),
	}
}

func (s *LatestScheduler) SetPriorityCache(cache *GroupPriorityCache) {
	s.mu.Lock()
	s.priorityCache = cache
	s.mu.Unlock()
}

func (s *LatestScheduler) PriorityCache() *GroupPriorityCache {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.priorityCache
}

func (s *LatestScheduler) RefreshGroups(ctx context.Context) error {
	groups, err := s.store.TrackedGroups(ctx, s.accountID)
	if err != nil {
		return err
	}
	if cache := s.PriorityCache(); cache != nil {
		groups = cache.SortGroups(ctx, groups)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.byID = make(map[string]ResolvedGroup, len(groups))
	s.order = make([]string, 0, len(groups))
	for _, g := range groups {
		s.byID[g.ID] = g
		s.order = append(s.order, g.ID)
	}
	return nil
}

func (s *LatestScheduler) Has(groupID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.byID[groupID]
	return ok
}

func (s *LatestScheduler) Group(groupID string) (ResolvedGroup, bool) {
	if s == nil {
		return ResolvedGroup{}, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	g, ok := s.byID[groupID]
	return g, ok
}

func (s *LatestScheduler) Groups() []ResolvedGroup {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]ResolvedGroup, 0, len(s.order))
	for _, id := range s.order {
		if g, ok := s.byID[id]; ok {
			out = append(out, g)
		}
	}
	return out
}

func (s *LatestScheduler) Trigger(ctx context.Context, groupID, reason string, captureSession bool) error {
	s.mu.Lock()
	g, ok := s.byID[groupID]
	s.mu.Unlock()
	if !ok {
		return nil
	}
	return s.runGroup(ctx, g, reason, captureSession, true)
}

func (s *LatestScheduler) TriggerAll(ctx context.Context, reason string, captureSession bool) error {
	if err := s.RefreshGroups(ctx); err != nil {
		return err
	}
	groups := s.Groups()
	var errs []error
	for _, g := range groups {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err := s.runGroup(ctx, g, reason, captureSession, true); err != nil {
			if s.accountMustPause(err) {
				return err
			}
			errs = append(errs, err)
			s.log.Warn("latest group refresh failed; continuing sweep", "groupId", g.ID, "reason", reason, "err", err.Error())
		}
	}
	if len(errs) > 0 {
		return fmt.Errorf("latest refresh failed for %d group(s): %w", len(errs), errs[0])
	}
	return nil
}

func (s *LatestScheduler) accountMustPause(err error) bool {
	if errors.Is(err, ErrGovernorPaused) || (s.client.Governor != nil && s.client.Governor.ShouldPauseBackgroundWork()) {
		return true
	}
	out := OutcomeFromError(err, false)
	return out == OutcomeAuth || out == OutcomeRisk || out == OutcomeRateLimit
}

func (s *LatestScheduler) runGroup(ctx context.Context, group ResolvedGroup, reason string, captureSession, allowQueued bool) error {
	s.mu.Lock()
	if s.running[group.ID] {
		s.pending[group.ID] = true
		if captureSession {
			s.pendingCapture[group.ID] = true
		}
		s.mu.Unlock()
		return nil
	}
	deferredCapture := s.pendingCapture[group.ID]
	delete(s.pendingCapture, group.ID)
	delete(s.pending, group.ID)
	captureSession = captureSession || deferredCapture
	s.running[group.ID] = true
	s.mu.Unlock()

	var err error
	accountPaused := false
	defer func() {
		s.mu.Lock()
		delete(s.running, group.ID)
		rerun := !accountPaused && allowQueued && s.pending[group.ID]
		queuedCapture := false
		if rerun {
			queuedCapture = s.pendingCapture[group.ID]
			delete(s.pendingCapture, group.ID)
			delete(s.pending, group.ID)
		}
		s.mu.Unlock()
		if rerun {
			r := "queued-update"
			if queuedCapture {
				r = "resume-recovery-queued"
			}
			_ = s.runGroup(ctx, group, r, queuedCapture, false)
		}
	}()

	s.log.Info("latest refresh triggered", "group", group.Name, "reason", reason)
	if captureSession {
		err = InitSessionAndQueueGapFills(ctx, s.store, s.client, s.bus, group, s.queryCount, s.fidQueue, s.log, "latest-poll", reason)
	} else {
		err = PollLatest(ctx, s.store, s.client, s.bus, group, reason, s.queryCount, s.fidQueue, s.log)
	}
	if err != nil {
		if captureSession {
			s.mu.Lock()
			s.pendingCapture[group.ID] = true
			s.mu.Unlock()
		}
		accountPaused = s.accountMustPause(err)
		return err
	}
	return nil
}
