package collector

import (
	"context"
	"encoding/json"
	"log/slog"
	"strings"
	"sync"

	"weibogroup/internal/weiboclient"
)

const (
	fidMaxConcurrent = 2
	fidDefaultMaxQ   = 500
)

type fidTask struct {
	accountID  string
	groupID    string
	fid        string
	messageIDs map[string]struct{}
}

// FidWorkQueue performs bounded, deduplicated async enrichment for message FID attachments.
type FidWorkQueue struct {
	mu      sync.Mutex
	store   *Store
	client  *WeiboClient
	log     *slog.Logger
	maxPend int
	stopped bool
	active  int
	queue   []string
	tasks   map[string]*fidTask
	ctx     context.Context
	cancel  context.CancelFunc
	wg      sync.WaitGroup
}

func NewFidWorkQueue(store *Store, client *WeiboClient, log *slog.Logger) *FidWorkQueue {
	ctx, cancel := context.WithCancel(context.Background())
	return &FidWorkQueue{
		store:   store,
		client:  client,
		log:     log,
		maxPend: fidDefaultMaxQ,
		tasks:   make(map[string]*fidTask),
		ctx:     ctx,
		cancel:  cancel,
	}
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
	var meta any
	op := func() error {
		v, err := q.client.getRaw(ctx, MetaQueryURL(t.fid))
		if err != nil {
			return err
		}
		meta = v
		return nil
	}
	var err error
	if q.client.Governor != nil {
		err = q.client.Governor.Execute(ctx, ClassJob, op, true)
	} else {
		err = op()
	}
	if err != nil {
		if ctx.Err() == nil && q.log != nil {
			q.log.Warn("failed to fetch fid meta", "fid", t.fid, "err", err.Error())
		}
		return
	}
	m := weiboclient.Object(meta)
	filename, _ := m["filename"].(string)
	if strings.TrimSpace(filename) == "" {
		return
	}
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
	_ = q.store.UpsertAssets(ctx, assets)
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
