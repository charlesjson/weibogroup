package collector

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"time"

	"weibogroup/internal/weiboclient"
)

const (
	fidMaxConcurrent          = 2
	fidMaxRepairConcurrent    = 1
	fidDefaultMaxQ            = 500
	fidMaxFailCache           = 10000
	fidDefaultRepairBasePace  = 2 * time.Second
	fidDefaultRepairMaxPace   = 30 * time.Second
	fidGovernorPausedCooldown = 10 * time.Second
)

var fidRetrySchedule = []time.Duration{
	10 * time.Minute,
	30 * time.Minute,
	2 * time.Hour,
	12 * time.Hour,
	24 * time.Hour,
}

type fidFailEntry struct {
	attempts    int
	nextRetryAt time.Time
}

type fidTask struct {
	accountID  string
	groupID    string
	fid        string
	messageIDs map[string]struct{}
	isRepair   bool
}

// FidWorkQueue performs bounded, deduplicated async enrichment for message FID attachments.
// Live tasks run ahead of background broken-FID repairs, and background repairs are
// concurrency-limited and paced with exponential consecutive-failure backoff so old
// unresolvable FIDs do not drain the Weibo REST governor budget.
type FidWorkQueue struct {
	mu                sync.Mutex
	store             *Store
	client            *WeiboClient
	log               *slog.Logger
	maxPend           int
	stopped           bool
	active            int
	activeRepairs     int
	liveQueue         []string
	repairQueue       []string
	tasks             map[string]*fidTask
	failed            map[string]fidFailEntry
	repairBasePace    time.Duration
	repairMaxPace     time.Duration
	consecRepairFails int
	now               func() time.Time
	fetchMeta         func(ctx context.Context, fid string) (any, error)
	upsertAssets      func(ctx context.Context, assets []StoredAsset) error
	ctx               context.Context
	cancel            context.CancelFunc
	wg                sync.WaitGroup
}

func NewFidWorkQueue(store *Store, client *WeiboClient, log *slog.Logger) *FidWorkQueue {
	ctx, cancel := context.WithCancel(context.Background())
	q := &FidWorkQueue{
		store:          store,
		client:         client,
		log:            log,
		maxPend:        fidDefaultMaxQ,
		tasks:          make(map[string]*fidTask),
		failed:         make(map[string]fidFailEntry),
		repairBasePace: fidDefaultRepairBasePace,
		repairMaxPace:  fidDefaultRepairMaxPace,
		now:            time.Now,
		ctx:            ctx,
		cancel:         cancel,
	}
	if client != nil {
		q.fetchMeta = func(ctx context.Context, fid string) (any, error) {
			return client.governedGet(ctx, ClassJob, MetaQueryURL(fid), true)
		}
	}
	if store != nil {
		q.upsertAssets = store.UpsertAssets
	}
	return q
}

func fidBackoff(attempts int) time.Duration {
	if attempts <= 1 {
		return fidRetrySchedule[0]
	}
	idx := min(attempts-1, len(fidRetrySchedule)-1)
	return fidRetrySchedule[idx]
}

func (q *FidWorkQueue) nowFn() time.Time {
	if q.now != nil {
		return q.now()
	}
	return time.Now()
}

func (q *FidWorkQueue) EnqueueMissingRepairs(ctx context.Context, accountID, groupID string) (int, error) {
	assets, err := q.store.ListBrokenFIDAssets(ctx, accountID, groupID)
	if err != nil {
		return 0, err
	}
	if ctx.Err() != nil {
		return 0, ctx.Err()
	}
	grouped := make(map[string]*fidTask)
	order := make([]string, 0, len(assets))
	for _, a := range assets {
		key := accountID + ":" + a.GroupID + ":" + a.AssetKey
		t, ok := grouped[key]
		if !ok {
			t = &fidTask{
				accountID:  accountID,
				groupID:    a.GroupID,
				fid:        a.AssetKey,
				messageIDs: make(map[string]struct{}),
				isRepair:   true,
			}
			grouped[key] = t
			order = append(order, key)
		}
		t.messageIDs[a.MessageID] = struct{}{}
	}
	for _, key := range order {
		if ctx.Err() != nil {
			break
		}
		t := grouped[key]
		q.enqueueTask(t.accountID, t.groupID, t.fid, t.messageIDs, true)
	}
	return len(assets), nil
}

func (q *FidWorkQueue) Enqueue(accountID, groupID, fid string, messageIDs map[string]struct{}) {
	q.enqueueTask(accountID, groupID, fid, messageIDs, false)
}

func (q *FidWorkQueue) enqueueTask(accountID, groupID, fid string, messageIDs map[string]struct{}, isRepair bool) {
	if fid == "" || len(messageIDs) == 0 {
		return
	}
	q.mu.Lock()
	if q.stopped {
		q.mu.Unlock()
		return
	}
	if entry, ok := q.failed[fid]; ok && q.nowFn().Before(entry.nextRetryAt) {
		q.mu.Unlock()
		return
	}
	key := accountID + ":" + groupID + ":" + fid
	if existing, ok := q.tasks[key]; ok {
		for id := range messageIDs {
			existing.messageIDs[id] = struct{}{}
		}
		// Promote a queued repair task to live priority if observed in fresh traffic.
		if existing.isRepair && !isRepair {
			existing.isRepair = false
			q.liveQueue = append(q.liveQueue, key)
		}
		q.pumpLocked()
		q.mu.Unlock()
		return
	}
	if len(q.tasks) >= q.maxPend {
		q.evictOneLocked()
	}
	ids := make(map[string]struct{}, len(messageIDs))
	for id := range messageIDs {
		ids[id] = struct{}{}
	}
	q.tasks[key] = &fidTask{accountID: accountID, groupID: groupID, fid: fid, messageIDs: ids, isRepair: isRepair}
	if isRepair {
		q.repairQueue = append(q.repairQueue, key)
	} else {
		q.liveQueue = append(q.liveQueue, key)
	}
	q.pumpLocked()
	q.mu.Unlock()
}

func (q *FidWorkQueue) evictOneLocked() {
	// Prefer evicting oldest background repair task before any live task.
	for len(q.repairQueue) > 0 {
		oldest := q.repairQueue[0]
		q.repairQueue = q.repairQueue[1:]
		if t, ok := q.tasks[oldest]; ok && t.isRepair {
			delete(q.tasks, oldest)
			return
		}
	}
	for len(q.liveQueue) > 0 {
		oldest := q.liveQueue[0]
		q.liveQueue = q.liveQueue[1:]
		if _, ok := q.tasks[oldest]; ok {
			delete(q.tasks, oldest)
			return
		}
	}
}

func (q *FidWorkQueue) popNextLocked() *fidTask {
	for len(q.liveQueue) > 0 {
		key := q.liveQueue[0]
		q.liveQueue = q.liveQueue[1:]
		if t, ok := q.tasks[key]; ok && t != nil {
			delete(q.tasks, key)
			return t
		}
	}
	if q.activeRepairs >= fidMaxRepairConcurrent {
		return nil
	}
	for len(q.repairQueue) > 0 {
		key := q.repairQueue[0]
		q.repairQueue = q.repairQueue[1:]
		if t, ok := q.tasks[key]; ok && t != nil {
			delete(q.tasks, key)
			return t
		}
	}
	return nil
}

func (q *FidWorkQueue) pumpLocked() {
	for !q.stopped && q.active < fidMaxConcurrent {
		t := q.popNextLocked()
		if t == nil {
			return
		}
		q.active++
		if t.isRepair {
			q.activeRepairs++
		}
		q.wg.Add(1)
		go q.runOne(t)
	}
}

func (q *FidWorkQueue) nextRepairDelay(failed bool) time.Duration {
	q.mu.Lock()
	defer q.mu.Unlock()
	if failed {
		q.consecRepairFails++
	} else {
		q.consecRepairFails = 0
	}
	base := q.repairBasePace
	if base <= 0 {
		return 0
	}
	if q.consecRepairFails == 0 {
		return base
	}
	maxPace := q.repairMaxPace
	if maxPace < base {
		maxPace = base
	}
	shift := min(q.consecRepairFails-1, 4)
	d := base << shift
	if d > maxPace {
		d = maxPace
	}
	return d
}

func (q *FidWorkQueue) runOne(t *fidTask) {
	defer func() {
		q.mu.Lock()
		q.active--
		if t.isRepair && q.activeRepairs > 0 {
			q.activeRepairs--
		}
		q.pumpLocked()
		q.mu.Unlock()
		q.wg.Done()
	}()

	ctx := q.ctx
	if ctx == nil {
		ctx = context.Background()
	}
	if ctx.Err() != nil {
		return
	}
	if t.isRepair && q.client != nil && q.client.Governor != nil && q.client.Governor.ShouldPauseBackgroundWork() {
		// Pause background repairs quietly while REST circuit breaker is open.
		weiboclient.SleepContext(ctx, fidGovernorPausedCooldown)
		return
	}
	fetch := q.fetchMeta
	if fetch == nil && q.client != nil {
		fetch = func(ctx context.Context, fid string) (any, error) {
			return q.client.governedGet(ctx, ClassJob, MetaQueryURL(fid), true)
		}
	}
	if fetch == nil {
		return
	}
	meta, err := fetch(ctx, t.fid)
	if err != nil {
		if errors.Is(err, ErrGovernorPaused) || errors.Is(err, ErrGovernorAborted) {
			if t.isRepair {
				weiboclient.SleepContext(ctx, fidGovernorPausedCooldown)
			}
			return
		}
		attempts := q.recordFailure(t.fid)
		if ctx.Err() == nil && q.log != nil {
			if attempts == 1 && !t.isRepair {
				q.log.Warn("failed to fetch fid meta", "fid", t.fid, "err", err.Error())
			} else {
				q.log.Debug("failed to fetch fid meta (backoff active)", "fid", t.fid, "attempts", attempts, "repair", t.isRepair, "err", err.Error())
			}
		}
		if t.isRepair {
			if pace := q.nextRepairDelay(true); pace > 0 {
				weiboclient.SleepContext(ctx, pace)
			}
		}
		return
	}
	m := weiboclient.Object(meta)
	filename, _ := m["filename"].(string)
	if strings.TrimSpace(filename) == "" {
		q.recordFailure(t.fid)
		if t.isRepair {
			if pace := q.nextRepairDelay(true); pace > 0 {
				weiboclient.SleepContext(ctx, pace)
			}
		}
		return
	}
	q.clearFailure(t.fid)
	rawBytes, _ := json.Marshal(m)
	thumbURL := FileMSGetURL(t.fid)
	assets := make([]StoredAsset, 0, len(t.messageIDs))
	for mid := range t.messageIDs {
		assets = append(assets, StoredAsset{
			AccountID: t.accountID,
			GroupID:   t.groupID,
			MessageID: mid,
			AssetType: "fid",
			AssetKey:  t.fid,
			URL:       thumbURL,
			Title:     filename,
			RawJSON:   rawBytes,
		})
	}
	upsert := q.upsertAssets
	if upsert == nil && q.store != nil {
		upsert = q.store.UpsertAssets
	}
	if upsert != nil {
		_ = upsert(ctx, assets)
	}
	if t.isRepair {
		if pace := q.nextRepairDelay(false); pace > 0 {
			weiboclient.SleepContext(ctx, pace)
		}
	}
}

func (q *FidWorkQueue) recordFailure(fid string) int {
	now := q.nowFn()
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.failed == nil {
		q.failed = make(map[string]fidFailEntry)
	}
	if len(q.failed) >= fidMaxFailCache {
		for k, v := range q.failed {
			if !now.Before(v.nextRetryAt) {
				delete(q.failed, k)
			}
		}
		if len(q.failed) >= fidMaxFailCache {
			for k := range q.failed {
				delete(q.failed, k)
				if len(q.failed) < fidMaxFailCache/2 {
					break
				}
			}
		}
	}
	prev := q.failed[fid]
	attempts := prev.attempts + 1
	q.failed[fid] = fidFailEntry{
		attempts:    attempts,
		nextRetryAt: now.Add(fidBackoff(attempts)),
	}
	return attempts
}

func (q *FidWorkQueue) clearFailure(fid string) {
	q.mu.Lock()
	delete(q.failed, fid)
	q.mu.Unlock()
}

func (q *FidWorkQueue) Drain(ctx context.Context) {
	q.mu.Lock()
	q.stopped = true
	q.liveQueue = nil
	q.repairQueue = nil
	q.tasks = make(map[string]*fidTask)
	cancel := q.cancel
	q.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	done := make(chan struct{})
	go func() {
		q.wg.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-ctx.Done():
	}
}
