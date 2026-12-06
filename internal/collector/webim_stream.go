package collector

import (
	"context"
	"log/slog"
	"math"
	"sync"
	"time"

	"weibogroup/internal/realtime"
	"weibogroup/internal/weiboclient"
)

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
		if res.Saved > 0 {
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

	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		drainInboxLoop(ctx, store, client, scheduler, bus, fidQueue, account, log)
	}()

	failures := 0
	wasConnected := false
	gapPendingAfterDisconnect := false

	for ctx.Err() == nil {
		if client.Governor != nil && client.Governor.ShouldPauseBackgroundWork() {
			if !sleepCtxInterrupt(ctx, 250*time.Millisecond) {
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
				client.Governor.RecordError(ClassLatest, err, false)
			}
			delayMs := min(120000, int(3000*math.Pow(2, float64(min(failures, 6)))))
			failures++
			log.Warn("WebIM interrupted; REST reconciliation remains scheduled", "retryMs", delayMs, "err", err.Error())
			if !sleepCtxInterrupt(ctx, time.Duration(delayMs)*time.Millisecond) {
				break
			}
			continue
		}
		if ctx.Err() != nil {
			break
		}
		pkt := weiboclient.Object(rawPkt)
		var staged []map[string]any
		if rawEvents, ok := pkt["events"].([]any); ok {
			for _, rawEv := range rawEvents {
				ev := weiboclient.Object(rawEv)
				if ev == nil || weiboclient.Object(ev["info"]) == nil {
					continue
				}
				staged = append(staged, map[string]any{
					"type":     ev["type"],
					"sub_type": ev["sub_type"],
					"info":     ev["info"],
				})
			}
			failures = 0
		}
		for len(staged) > 0 && ctx.Err() == nil {
			n, serr := store.StageWebIMInbox(ctx, account.ID, staged)
			if serr == nil {
				if n > 0 && seen != nil {
					seen()
				}
				break
			}
			log.Warn("WebIM packet awaiting durable storage", "err", serr.Error())
			if !sleepCtxInterrupt(ctx, time.Second) {
				break
			}
		}
		if pkt["connected"] == true {
			if onRealtimeHealth != nil {
				onRealtimeHealth(true)
			}
			_ = scheduler.TriggerAll(ctx, "webim-connect", gapPendingAfterDisconnect)
			gapPendingAfterDisconnect = false
			wasConnected = true
		}
	}

	wg.Wait()
}

func drainInboxLoop(
	ctx context.Context,
	store *Store,
	client *WeiboClient,
	scheduler *LatestScheduler,
	bus *realtime.Bus,
	fidQueue *FidWorkQueue,
	account RuntimeAccount,
	log *slog.Logger,
) {
	repairClient := &WeiboClient{Session: client.Session, Syncer: client.Syncer, Governor: client.Governor}
	for ctx.Err() == nil {
		if client.Governor != nil && client.Governor.ShouldPauseBackgroundWork() {
			if !sleepCtxInterrupt(ctx, 250*time.Millisecond) {
				return
			}
			continue
		}
		row, err := store.NextWebIMInbox(ctx, account.ID)
		if err != nil {
			if ctx.Err() == nil {
				log.Warn("WebIM inbox temporarily unavailable", "err", err.Error())
				sleepCtxInterrupt(ctx, time.Second)
			}
			continue
		}
		if row == nil {
			if !sleepCtxInterrupt(ctx, 250*time.Millisecond) {
				return
			}
			continue
		}

		tracked, err := store.GetCollectionGroup(ctx, account.ID, row.GroupID, account.OwnerUserID)
		if err != nil {
			if ctx.Err() == nil {
				_, _ = store.DeferWebIMInbox(ctx, account.ID, row.ID, row.Attempts, false, row.TargetMisses)
				sleepCtxInterrupt(ctx, 50*time.Millisecond)
			}
			continue
		}
		outcome := PubProcessed
		if tracked != nil && tracked.Tracked {
			grp := ResolvedGroup{AccountID: account.ID, ID: row.GroupID, Name: tracked.Name}
			outcome, err = PersistPublication(ctx, store, bus, repairClient, grp, fidQueue, row.Payload)
		}
		if err != nil {
			if ctx.Err() != nil {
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
			sleepCtxInterrupt(ctx, 50*time.Millisecond)
			continue
		}

		if outcome == PubTargetMissing {
			_, _ = store.DeferWebIMInbox(ctx, account.ID, row.ID, row.Attempts, true, row.TargetMisses)
			if row.TargetMisses == 0 {
				if !scheduler.Has(row.GroupID) {
					_ = scheduler.RefreshGroups(ctx)
				}
				if serr := scheduler.Trigger(ctx, row.GroupID, "realtime-hint", false); serr != nil && client.Governor != nil {
					client.Governor.RecordError(ClassLatest, serr, true)
				}
			}
			continue
		}
		if outcome == PubRefresh {
			if !scheduler.Has(row.GroupID) {
				_ = scheduler.RefreshGroups(ctx)
			}
			if serr := scheduler.Trigger(ctx, row.GroupID, "realtime-hint", false); serr != nil {
				if client.Governor != nil {
					client.Governor.RecordError(ClassLatest, serr, true)
				}
				_, _ = store.DeferWebIMInbox(ctx, account.ID, row.ID, row.Attempts, false, row.TargetMisses)
				sleepCtxInterrupt(ctx, 50*time.Millisecond)
				continue
			}
		}
		_ = store.AcknowledgeWebIMInbox(ctx, account.ID, row.ID)
	}
}

func sleepCtxInterrupt(ctx context.Context, d time.Duration) bool {
	if d <= 0 {
		return ctx.Err() == nil
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}
