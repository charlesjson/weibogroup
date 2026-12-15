package collector

import (
	"context"
	"encoding/json"
	"log/slog"
	"strings"
	"sync"
	"time"

	"weibogroup/internal/weiboclient"
)

const (
	fidMaxConcurrent = 2
	fidDefaultMaxQ   = 500
	fidMaxFailCache  = 10000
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
}

// FidWorkQueue performs bounded, deduplicated async enrichment for message FID attachments.
type FidWorkQueue struct {
	mu           sync.Mutex
	store        *Store
	client       *WeiboClient
	log          *slog.Logger
	maxPend      int
	stopped      bool
	active       int
	queue        []string
	tasks        map[string]*fidTask
	failed       map[string]fidFailEntry
	now          func() time.Time
	fetchMeta    func(ctx context.Context, fid string) (any, error)
	upsertAssets func(ctx context.Context, assets []StoredAsset) error
	ctx          context.Context
	cancel       context.CancelFunc
	wg           sync.WaitGroup
}

func NewFidWorkQueue(store *Store, client *WeiboClient, log *slog.Logger) *FidWorkQueue {
	ctx, cancel := context.WithCancel(context.Background())
	q := &FidWorkQueue{
		store:   store,
		client:  client,
		log:     log,
		maxPend: fidDefaultMaxQ,
		tasks:   make(map[string]*fidTask),
		failed:  make(map[string]fidFailEntry),
		now:     time.Now,
		ctx:     ctx,
		cancel:  cancel,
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
	grouped := make(map[string]*fidTask)
	for _, a := range assets {
		key := accountID + ":" + a.GroupID + ":" + a.AssetKey
		t, ok := grouped[key]
		if !ok {
			t = &fidTask{
				accountID:  accountID,
				groupID:    a.GroupID,
				fid:        a.AssetKey,
				messageIDs: make(map[string]struct{}),
			}
			grouped[key] = t
		}
		t.messageIDs[a.MessageID] = struct{}{}
	}
	for _, t := range grouped {
		q.Enqueue(t.accountID, t.groupID, t.fid, t.messageIDs)
	}
	return len(assets), nil
}

func (q *FidWorkQueue) Enqueue(accountID, groupID, fid string, messageIDs map[string]struct{}) {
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
		q.mu.Unlock()
		return
	}
	if len(q.queue) >= q.maxPend {
		oldest := q.queue[0]
		q.queue = q.queue[1:]
		delete(q.tasks, oldest)
	}
	ids := make(map[string]struct{}, len(messageIDs))
	for id := range messageIDs {
		ids[id] = struct{}{}
	}
	q.tasks[key] = &fidTask{accountID: accountID, groupID: groupID, fid: fid, messageIDs: ids}
	q.queue = append(q.queue, key)
	q.pumpLocked()
	q.mu.Unlock()
}

func (q *FidWorkQueue) pumpLocked() {
	for !q.stopped && q.active < fidMaxConcurrent && len(q.queue) > 0 {
		key := q.queue[0]
		q.queue = q.queue[1:]
		t := q.tasks[key]
		delete(q.tasks, key)
		if t == nil {
			continue
		}
		q.active++
		q.wg.Add(1)
		go q.runOne(t)
	}
}

func (q *FidWorkQueue) runOne(t *fidTask) {
	defer func() {
		q.mu.Lock()
		q.active--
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
		attempts := q.recordFailure(t.fid)
		if ctx.Err() == nil && q.log != nil {
			if attempts == 1 {
				q.log.Warn("failed to fetch fid meta", "fid", t.fid, "err", err.Error())
			} else {
				q.log.Debug("failed to fetch fid meta (backoff active)", "fid", t.fid, "attempts", attempts, "err", err.Error())
			}
		}
		return
	}
	m := weiboclient.Object(meta)
	filename, _ := m["filename"].(string)
	if strings.TrimSpace(filename) == "" {
		q.recordFailure(t.fid)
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
	q.queue = nil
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
