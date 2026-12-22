package collector

import (
	"cmp"
	"context"
	"errors"
	"log/slog"
	"math"
	"strconv"
	"sync"
	"time"

	"weibogroup/internal/models"
	"weibogroup/internal/realtime"
	"weibogroup/internal/weiboclient"
)

const (
	webIMInboxFallbackInterval = 500 * time.Millisecond
	webIMRepairWorkers         = 2
	webIMRepairQueueCap        = 16
	webIMFastPathWorkers       = 2
	webIMFastPathQueueCap      = 32
	webIMRecvTimeCacheMax      = 512
	webIMBreakerDelaySec       = 5
)

type inboxRecvTracker struct {
	mu    sync.Mutex
	times map[string]time.Time
}

func newInboxRecvTracker() *inboxRecvTracker {
	return &inboxRecvTracker{times: make(map[string]time.Time)}
}

func inboxRecvKey(data map[string]any) string {
	info, _ := data["info"].(map[string]any)
	if info == nil {
		return ""
	}
	gid := asStr(info["gid"])
	mid := ExtractMessageID(info)
	if gid == "" || mid == "" {
		return ""
	}
	return gid + ":" + mid
}

func (t *inboxRecvTracker) Record(data map[string]any, at time.Time) {
	if t == nil {
		return
	}
	key := inboxRecvKey(data)
	if key == "" {
		return
	}
	t.mu.Lock()
	if len(t.times) >= webIMRecvTimeCacheMax {
		cutoff := at.Add(-5 * time.Minute)
		for k, v := range t.times {
			if v.Before(cutoff) {
				delete(t.times, k)
			}
		}
		if len(t.times) >= webIMRecvTimeCacheMax {
			clear(t.times)
		}
	}
	t.times[key] = at
	t.mu.Unlock()
}

func (t *inboxRecvTracker) Take(data map[string]any) time.Time {
	if t == nil {
		return time.Time{}
	}
	key := inboxRecvKey(data)
	if key == "" {
		return time.Time{}
	}
	t.mu.Lock()
	at := t.times[key]
	delete(t.times, key)
	t.mu.Unlock()
	return at
}

// isDirectRedEnvelopeCandidate reports whether a WebIM push event is a complete
// zero-REST red-envelope push eligible to bypass webim_inbox.
func isDirectRedEnvelopeCandidate(data map[string]any) (string, bool) {
	msgCopy := PushMessage(data)
	if msgCopy == nil || !IsRedEnvelopePush(msgCopy) {
		return "", false
	}
	gid := asStr(msgCopy["gid"])
	if !IsMessageID(gid) {
		return "", false
	}
	return gid, true
}

func signalInboxWake(ch chan<- struct{}) {
	if ch == nil {
		return
	}
	select {
	case ch <- struct{}{}:
	default:
	}
}

func waitInboxWake(ctx context.Context, wake <-chan struct{}, fallback time.Duration) bool {
	if ctx.Err() != nil {
		return false
	}
	t := time.NewTimer(fallback)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-wake:
		return true
	case <-t.C:
		return true
	}
}

// needsRESTRepair reports whether a WebIM push event requires a REST API fetch
// or group refresh rather than qualifying for the zero-REST push-only fast path.
func needsRESTRepair(data map[string]any) bool {
	info, _ := data["info"].(map[string]any)
	if info == nil {
		return true
	}
	eventType := asIntPtr(data["sub_type"])
	if eventType == nil {
		eventType = asIntPtr(info["type"])
	}
	if eventType != nil && *eventType == 9999 {
		return false
	}
	if eventType != nil && *eventType == 331 && len(RecallTargetIDs(info["ids"])) > 0 {
		return false
	}
	return PushMessage(data) == nil
}

// PushMessage validates whether a realtime WebIM push payload already contains
// complete publication data or should trigger an exact-MID REST repair.
func PushMessage(data map[string]any) map[string]any {
	info, _ := data["info"].(map[string]any)
	if info == nil || !IsMessageID(ExtractMessageID(info)) || !IsMessageID(info["gid"]) {
		return nil
	}
	ts := asInt64Ptr(info["time"])
	if ts == nil || *ts <= 0 {
		return nil
	}
	eventType := asIntPtr(data["sub_type"])
	if eventType == nil {
		eventType = asIntPtr(info["type"])
	}
	typePtr := asIntPtr(info["type"])
	if typePtr == nil {
		typePtr = eventType
	}
	if typePtr == nil {
		return nil
	}
	msgCopy := make(map[string]any, len(info)+2)
	for k, v := range info {
		msgCopy[k] = v
	}
	msgCopy["id"] = ExtractMessageID(info)
	msgCopy["type"] = *typePtr

	if eventType != nil {
		switch *eventType {
		case 322, 323, 324, 331, 333, 335, 337, 344, 499:
			rs := asIntPtr(info["recall_status"])
			if asStr(info["content"]) == "" && asStr(info["template"]) == "" && asStr(info["content_template"]) == "" && !(*eventType == 331 && rs != nil && *rs != 0) {
				return nil
			}
			return msgCopy
		}
	}
	if eventType == nil || *eventType != 321 || asStr(info["from_uid"]) == "" {
		return nil
	}
	if _, ok := info["from_user"].(map[string]any); !ok {
		return nil
	}
	mt := asIntPtr(info["media_type"])
	if mt == nil {
		return nil
	}
	if c, exists := info["content"]; exists && c != nil {
		if _, ok := c.(string); !ok {
			return nil
		}
	}
	if *mt != 0 {
		if !HasPublicationMedia(msgCopy) {
			return nil
		}
	} else if asStr(info["content"]) == "" {
		return nil
	}
	return msgCopy
}

type PublicationResult string

const (
	PubProcessed     PublicationResult = "processed"
	PubRefresh       PublicationResult = "refresh"
	PubTargetMissing PublicationResult = "target-missing"
)

func PersistPublication(
	ctx context.Context,
	store *Store,
	bus *realtime.Bus,
	client *WeiboClient,
	group ResolvedGroup,
	fidQueue *FidWorkQueue,
	data map[string]any,
) (PublicationResult, error) {
	return persistPublicationTracked(ctx, store, bus, client, group, fidQueue, data, time.Time{}, false, nil)
}

func persistPublicationTracked(
	ctx context.Context,
	store *Store,
	bus *realtime.Bus,
	client *WeiboClient,
	group ResolvedGroup,
	fidQueue *FidWorkQueue,
	data map[string]any,
	recvAt time.Time,
	fastPath bool,
	log *slog.Logger,
) (PublicationResult, error) {
	info, _ := data["info"].(map[string]any)
	if info == nil {
		return PubRefresh, nil
	}
	eventType := asIntPtr(data["sub_type"])
	if eventType == nil {
		eventType = asIntPtr(info["type"])
	}
	if eventType != nil && *eventType == 9999 {
		return PubProcessed, nil
	}
	id := ExtractMessageID(info)
	recallEvent := eventType != nil && *eventType == 331
	var recalled []string
	if recallEvent {
		recalled = RecallTargetIDs(info["ids"])
	}
	msg := PushMessage(data)
	fromPush := msg != nil

	if msg == nil && len(recalled) == 0 && IsMessageID(id) {
		st, err := store.GetPublicationState(ctx, group.AccountID, group.ID, id)
		if err != nil {
			return "", err
		}
		infoMT := asIntPtr(info["media_type"])
		expectsImg := (infoMT != nil && *infoMT == 1) || (st != nil && st.MediaType != nil && *st.MediaType == 1)
		if st != nil && (!expectsImg || (st.MediaType != nil && *st.MediaType == 1 && st.HasImage)) {
			return PubProcessed, nil
		}
		pageMsgs, err := client.QueryMessages(ctx, ClassLatest, group.ID, IncrementMID(id), 2, true)
		if err != nil {
			return "", err
		}
		for _, m := range pageMsgs {
			if ExtractMessageID(m) == id {
				msg = m
				break
			}
		}
		if msg == nil {
			return PubTargetMissing, nil
		}
		msgMT := asIntPtr(msg["media_type"])
		if (expectsImg || (msgMT != nil && *msgMT == 1)) && !HasPublicationMedia(map[string]any{
			"id": id, "gid": group.ID, "media_type": 1,
			"fids": msg["fids"], "pids": msg["pids"], "pic_infos": msg["pic_infos"],
		}) {
			return PubTargetMissing, nil
		}
	}

	if msg != nil || len(recalled) > 0 {
		var msgsSlice []map[string]any
		if msg != nil {
			msgsSlice = []map[string]any{msg}
		}
		var recalledChanges int64
		var placeholderPtr *bool
		if fromPush && recallEvent {
			isPh := false
			if len(recalled) > 0 {
				for _, target := range recalled {
					if target == id {
						isPh = true
						break
					}
				}
			} else if mt := asIntPtr(msg["type"]); mt != nil && *mt == 344 {
				isPh = true
			}
			placeholderPtr = &isPh
		}

		persistStart := time.Now()
		res, err := PersistMessagesAtomically(ctx, store, group, msgsSlice, fidQueue, "realtime", func(tx *Store, _ *PersistBatchResult) error {
			ch, err := tx.MarkRecalled(ctx, group.AccountID, group.ID, recalled)
			recalledChanges = ch
			return err
		}, IngestOptions{
			PushOnly:          true,
			InsertOnly:        fromPush,
			RecallPlaceholder: placeholderPtr,
		})
		if err != nil {
			return "", err
		}
		persistDur := time.Since(persistStart)
		if res.Saved > 0 {
			if log != nil && (res.HasUrgentAlert || (msg != nil && IsRedEnvelopePush(msg))) {
				var msgTime int64
				if res.LastMessageTime != nil {
					msgTime = *res.LastMessageTime
				} else if mt := asInt64Ptr(msg["time"]); mt != nil {
					msgTime = *mt
				}
				recvToPersistMs := persistDur.Milliseconds()
				if !recvAt.IsZero() {
					recvToPersistMs = max(int64(0), time.Since(recvAt).Milliseconds())
				}
				log.Info("urgent realtime message persisted",
					"account_id", group.AccountID,
					"group_id", group.ID,
					"message_id", cmp.Or(res.NewestMID, id),
					"fast_path", fastPath,
					"msg_time", msgTime,
					"recv_to_persist_ms", recvToPersistMs,
					"persist_ms", persistDur.Milliseconds(),
					"priority", models.PriorityUrgent,
				)
			}
			PublishGroupUpdated(ctx, bus, group, res.NewestMID, res.LastMessageTime, "realtime")
		} else if recalledChanges > 0 {
			if newest, err := store.NewestMessageID(ctx, group.AccountID, group.ID); err == nil && newest != "" {
				PublishGroupUpdated(ctx, bus, group, newest, nil, "realtime-recall")
			}
		}
		return PubProcessed, nil
	}
	return PubRefresh, nil
}

func stageWebIMInboxWithRetry(
	ctx context.Context,
	store *Store,
	accountID string,
	events []map[string]any,
	seen func(),
	inboxWake chan<- struct{},
	log *slog.Logger,
) {
	for len(events) > 0 && ctx.Err() == nil {
		n, serr := store.StageWebIMInbox(ctx, accountID, events)
		if serr == nil {
			if n > 0 && seen != nil {
				seen()
			}
			signalInboxWake(inboxWake)
			return
		}
		if log != nil {
			log.Warn("WebIM packet awaiting durable storage", "err", serr.Error())
		}
		if !weiboclient.SleepContext(ctx, time.Second) {
			return
		}
	}
}

func runFastPathRedEnvelope(
	ctx context.Context,
	store *Store,
	bus *realtime.Bus,
	client *WeiboClient,
	group ResolvedGroup,
	fidQueue *FidWorkQueue,
	accountID string,
	ev map[string]any,
	recvAt time.Time,
	seen func(),
	inboxWake chan<- struct{},
	recvTimes *inboxRecvTracker,
	log *slog.Logger,
) bool {
	outcome, err := persistPublicationTracked(ctx, store, bus, client, group, fidQueue, ev, recvAt, true, log)
	if err == nil && outcome == PubProcessed {
		if seen != nil {
			seen()
		}
		return true
	}
	if ctx.Err() != nil {
		return false
	}
	if log != nil {
		if err != nil {
			log.Warn("red-envelope fast-path persist failed; falling back to webim_inbox", "group_id", group.ID, "err", err.Error())
		} else {
			log.Warn("red-envelope fast-path returned non-processed outcome; falling back to webim_inbox", "group_id", group.ID, "outcome", outcome)
		}
	}
	if recvTimes != nil && !recvAt.IsZero() {
		recvTimes.Record(ev, recvAt)
	}
	stageWebIMInboxWithRetry(ctx, store, accountID, []map[string]any{ev}, seen, inboxWake, log)
	return false
}

// ConsumePush runs the concurrent CometD WebSocket/long-polling reader and durable
// PostgreSQL webim_inbox drainer for one authenticated account.
func ConsumePush(
	ctx context.Context,
	store *Store,
	client *WeiboClient,
	scheduler *LatestScheduler,
	bus *realtime.Bus,
	fidQueue *FidWorkQueue,
	account RuntimeAccount,
	seen func(),
	onRealtimeHealth func(bool),
	log *slog.Logger,
) {
	defer func() {
		if onRealtimeHealth != nil {
			onRealtimeHealth(false)
		}
	}()

	inboxWake := make(chan struct{}, 1)
	recvTimes := newInboxRecvTracker()

	type fastPathItem struct {
		group  ResolvedGroup
		ev     map[string]any
		recvAt time.Time
	}
	fastCh := make(chan fastPathItem, webIMFastPathQueueCap)

	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		drainInboxLoop(ctx, store, client, scheduler, bus, fidQueue, account, inboxWake, recvTimes, log)
	}()

	for i := 0; i < webIMFastPathWorkers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for item := range fastCh {
				if ctx.Err() != nil {
					return
				}
				runFastPathRedEnvelope(ctx, store, bus, client, item.group, fidQueue, account.ID, item.ev, item.recvAt, seen, inboxWake, recvTimes, log)
			}
		}()
	}

	var connectMu sync.Mutex
	connectActive := false
	connectPending := false
	connectCapture := false
	triggerConnectSync := func(capture bool) {
		if scheduler == nil {
			return
		}
		connectMu.Lock()
		if connectActive {
			connectPending = true
			connectCapture = connectCapture || capture
			connectMu.Unlock()
			return
		}
		connectActive = true
		wg.Add(1)
		connectMu.Unlock()

		go func(capInit bool) {
			defer wg.Done()
			capCur := capInit
			for {
				if ctx.Err() == nil {
					_ = scheduler.TriggerAll(ctx, "webim-connect", capCur)
				}
				connectMu.Lock()
				if !connectPending || ctx.Err() != nil {
					connectActive = false
					connectPending = false
					connectCapture = false
					connectMu.Unlock()
					return
				}
				capCur = connectCapture
				connectPending = false
				connectCapture = false
				connectMu.Unlock()
			}
		}(capture)
	}

	failures := 0
	wasConnected := false
	gapPendingAfterDisconnect := false

	for ctx.Err() == nil {
		if (client.Governor != nil && client.Governor.ShouldPauseRealtimeStream()) ||
			(client.Session != nil && client.Session.Expired()) {
			if !weiboclient.SleepContext(ctx, 250*time.Millisecond) {
				break
			}
			continue
		}
		rawPkt, err := client.Session.Next(ctx)
		if client.Syncer != nil {
			_ = client.Syncer.Sync(ctx)
		}
		if err != nil {
			if ctx.Err() != nil {
				break
			}
			if onRealtimeHealth != nil {
				onRealtimeHealth(false)
			}
			if wasConnected {
				gapPendingAfterDisconnect = true
				wasConnected = false
			}
			if client.Governor != nil {
				client.Governor.RecordError(ClassLatest, err, true)
			}
			delayMs := min(120000, int(3000*math.Pow(2, float64(min(failures, 6)))))
			failures++
			log.Warn("WebIM interrupted; REST reconciliation remains scheduled", "retryMs", delayMs, "err", err.Error())
			if !weiboclient.SleepContext(ctx, time.Duration(delayMs)*time.Millisecond) {
				break
			}
			continue
		}
		if ctx.Err() != nil {
			break
		}
		pkt := weiboclient.Object(rawPkt)
		recvAt := time.Now()
		var staged []map[string]any
		if rawEvents, ok := pkt["events"].([]any); ok {
			for _, rawEv := range rawEvents {
				ev := weiboclient.Object(rawEv)
				if ev == nil || weiboclient.Object(ev["info"]) == nil {
					continue
				}
				eventMap := map[string]any{
					"type":     ev["type"],
					"sub_type": ev["sub_type"],
					"info":     ev["info"],
				}
				if gid, ok := isDirectRedEnvelopeCandidate(eventMap); ok {
					if grp, tracked := scheduler.Group(gid); tracked {
						select {
						case fastCh <- fastPathItem{group: grp, ev: eventMap, recvAt: recvAt}:
							continue
						default:
						}
					}
				}
				recvTimes.Record(eventMap, recvAt)
				staged = append(staged, eventMap)
			}
			failures = 0
		}
		if len(staged) > 0 {
			stageWebIMInboxWithRetry(ctx, store, account.ID, staged, seen, inboxWake, log)
		}
		if pkt["connected"] == true {
			if onRealtimeHealth != nil {
				onRealtimeHealth(true)
			}
			triggerConnectSync(gapPendingAfterDisconnect)
			gapPendingAfterDisconnect = false
			wasConnected = true
		}
	}

	close(fastCh)
	wg.Wait()
}

func handleInboxRow(
	ctx context.Context,
	store *Store,
	client *WeiboClient,
	scheduler *LatestScheduler,
	bus *realtime.Bus,
	fidQueue *FidWorkQueue,
	account RuntimeAccount,
	row *WebIMInboxRow,
	recvAt time.Time,
	log *slog.Logger,
) {
	grp := ResolvedGroup{
		AccountID: account.ID,
		ID:        row.GroupID,
		Name:      cmp.Or(row.GroupName, row.GroupID),
	}
	outcome, err := persistPublicationTracked(ctx, store, bus, client, grp, fidQueue, row.Payload, recvAt, false, log)
	if err != nil {
		if ctx.Err() != nil {
			return
		}
		if errors.Is(err, ErrGovernorPaused) {
			_ = store.DelayWebIMInbox(ctx, account.ID, row.ID, row.Attempts, row.TargetMisses, webIMBreakerDelaySec)
			return
		}
		if client.Governor != nil {
			client.Governor.RecordError(ClassLatest, err, true)
		}
		held, _ := store.DeferWebIMInbox(ctx, account.ID, row.ID, row.Attempts, false, row.TargetMisses)
		if held {
			log.Error("WebIM event held for operator replay", "inboxId", row.ID, "attempts", row.Attempts+1)
		} else {
			log.Warn("WebIM event deferred in PostgreSQL", "inboxId", row.ID, "attempts", row.Attempts+1)
		}
		weiboclient.SleepContext(ctx, 50*time.Millisecond)
		return
	}

	if outcome == PubTargetMissing {
		_, _ = store.DeferWebIMInbox(ctx, account.ID, row.ID, row.Attempts, true, row.TargetMisses)
		if row.TargetMisses == 0 && scheduler != nil {
			if !scheduler.Has(row.GroupID) {
				_ = scheduler.RefreshGroups(ctx)
			}
			if serr := scheduler.Trigger(ctx, row.GroupID, "realtime-hint", false); serr != nil && client.Governor != nil && !errors.Is(serr, ErrGovernorPaused) {
				client.Governor.RecordError(ClassLatest, serr, true)
			}
		}
		return
	}
	if outcome == PubRefresh {
		if scheduler != nil {
			if !scheduler.Has(row.GroupID) {
				_ = scheduler.RefreshGroups(ctx)
			}
			if serr := scheduler.Trigger(ctx, row.GroupID, "realtime-hint", false); serr != nil {
				if errors.Is(serr, ErrGovernorPaused) {
					_ = store.DelayWebIMInbox(ctx, account.ID, row.ID, row.Attempts, row.TargetMisses, webIMBreakerDelaySec)
					return
				}
				if client.Governor != nil {
					client.Governor.RecordError(ClassLatest, serr, true)
				}
				_, _ = store.DeferWebIMInbox(ctx, account.ID, row.ID, row.Attempts, false, row.TargetMisses)
				weiboclient.SleepContext(ctx, 50*time.Millisecond)
				return
			}
		}
	}
	_ = store.AcknowledgeWebIMInbox(ctx, account.ID, row.ID)
}

func drainInboxLoop(
	ctx context.Context,
	store *Store,
	client *WeiboClient,
	scheduler *LatestScheduler,
	bus *realtime.Bus,
	fidQueue *FidWorkQueue,
	account RuntimeAccount,
	inboxWake chan struct{},
	recvTimes *inboxRecvTracker,
	log *slog.Logger,
) {
	type repairItem struct {
		id     int64
		row    *WebIMInboxRow
		recvAt time.Time
	}
	repairCh := make(chan repairItem, webIMRepairQueueCap)
	var inFlightMu sync.Mutex
	inFlight := make(map[int64]struct{})
	snapshotInFlight := func() []int64 {
		inFlightMu.Lock()
		defer inFlightMu.Unlock()
		if len(inFlight) == 0 {
			return nil
		}
		ids := make([]int64, 0, len(inFlight))
		for id := range inFlight {
			ids = append(ids, id)
		}
		return ids
	}

	var repairWG sync.WaitGroup
	for i := 0; i < webIMRepairWorkers; i++ {
		repairWG.Add(1)
		go func() {
			defer repairWG.Done()
			for item := range repairCh {
				if ctx.Err() == nil {
					handleInboxRow(ctx, store, client, scheduler, bus, fidQueue, account, item.row, item.recvAt, log)
				}
				inFlightMu.Lock()
				delete(inFlight, item.id)
				inFlightMu.Unlock()
				signalInboxWake(inboxWake)
			}
		}()
	}
	defer func() {
		close(repairCh)
		repairWG.Wait()
	}()

	for ctx.Err() == nil {
		if (client.Governor != nil && client.Governor.ShouldPauseRealtimeStream()) ||
			(client.Session != nil && client.Session.Expired()) {
			if !weiboclient.SleepContext(ctx, 250*time.Millisecond) {
				return
			}
			continue
		}

		var urgentGroups []string
		if scheduler != nil {
			if cache := scheduler.PriorityCache(); cache != nil {
				urgentGroups = cache.UrgentGroupIDs(ctx)
			}
		}
		row, err := store.NextWebIMInboxFiltered(ctx, account.ID, urgentGroups, snapshotInFlight())
		if err != nil {
			if ctx.Err() == nil {
				log.Warn("WebIM inbox temporarily unavailable", "err", err.Error())
				weiboclient.SleepContext(ctx, time.Second)
			}
			continue
		}
		if row == nil {
			if !waitInboxWake(ctx, inboxWake, webIMInboxFallbackInterval) {
				return
			}
			continue
		}

		recvAt := recvTimes.Take(row.Payload)
		if !needsRESTRepair(row.Payload) {
			handleInboxRow(ctx, store, client, scheduler, bus, fidQueue, account, row, recvAt, log)
			continue
		}
		if client.Governor != nil && client.Governor.ShouldPauseBackgroundWork() {
			_ = store.DelayWebIMInbox(ctx, account.ID, row.ID, row.Attempts, row.TargetMisses, webIMBreakerDelaySec)
			continue
		}

		if parsedID, perr := strconv.ParseInt(row.ID, 10, 64); perr == nil {
			inFlightMu.Lock()
			inFlight[parsedID] = struct{}{}
			inFlightMu.Unlock()
			select {
			case repairCh <- repairItem{id: parsedID, row: row, recvAt: recvAt}:
				continue
			default:
				inFlightMu.Lock()
				delete(inFlight, parsedID)
				inFlightMu.Unlock()
			}
		}
		handleInboxRow(ctx, store, client, scheduler, bus, fidQueue, account, row, recvAt, log)
	}
}
