package collector

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"time"

	"weibogroup/internal/models"
	"weibogroup/internal/realtime"
	"weibogroup/internal/weiboclient"
)

// CookieSyncer atomically persists Weibo cookie jar rotations back to PostgreSQL
// while preserving non-Weibo legacy cookies and enforcing account lease + generation.
type CookieSyncer struct {
	mu         sync.Mutex
	store      *Store
	accountID  string
	owner      string
	leaseKey   string
	leaseOwner string
	generation int
	previous   *string
	preserved  []weiboclient.StoredCookie
	lastRev    uint64
	session    *weiboclient.Session
}

func isLocalWeiboCookie(c weiboclient.StoredCookie) bool {
	dom := strings.ToLower(strings.TrimPrefix(c.Domain, "."))
	return dom == "weibo.com" || strings.HasSuffix(dom, ".weibo.com") ||
		dom == "weibo.cn" || strings.HasSuffix(dom, ".weibo.cn") ||
		dom == "sina.com.cn" || strings.HasSuffix(dom, ".sina.com.cn")
}

func SplitPreservedCookies(rawJSON string) (preserved, scoped []weiboclient.StoredCookie, prevPtr *string, err error) {
	if strings.TrimSpace(rawJSON) == "" {
		return nil, nil, nil, weiboclient.ErrAuth
	}
	var all []weiboclient.StoredCookie
	if uerr := json.Unmarshal([]byte(rawJSON), &all); uerr != nil || len(all) == 0 {
		return nil, nil, nil, weiboclient.ErrAuth
	}
	for _, c := range all {
		if isLocalWeiboCookie(c) {
			scoped = append(scoped, c)
		} else {
			preserved = append(preserved, c)
		}
	}
	if len(scoped) == 0 {
		return nil, nil, nil, weiboclient.ErrAuth
	}
	cp := rawJSON
	return preserved, scoped, &cp, nil
}

func NewCookieSyncer(store *Store, acc RuntimeAccount, leaseKey, leaseOwner string, sess *weiboclient.Session, prev *string, preserved []weiboclient.StoredCookie) *CookieSyncer {
	return &CookieSyncer{
		store:      store,
		accountID:  acc.ID,
		owner:      acc.OwnerUserID,
		leaseKey:   leaseKey,
		leaseOwner: leaseOwner,
		generation: acc.SessionGeneration,
		previous:   prev,
		preserved:  preserved,
		lastRev:    0,
		session:    sess,
	}
}

func (c *CookieSyncer) Sync(ctx context.Context) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	rev, scoped := c.session.Jar().Snapshot()
	if rev <= c.lastRev {
		return nil
	}
	merged := make([]weiboclient.StoredCookie, 0, len(c.preserved)+len(scoped))
	merged = append(merged, c.preserved...)
	merged = append(merged, scoped...)
	b, err := json.Marshal(merged)
	if err != nil {
		return err
	}
	next := string(b)
	ok, err := c.store.RotateCookies(ctx, c.accountID, c.owner, c.previous, next, c.generation, c.leaseKey, c.leaseOwner)
	if err != nil {
		return err
	}
	if !ok {
		return errors.New("account session replaced")
	}
	c.previous = &next
	c.lastRev = rev
	return nil
}

// WeiboClient wraps weiboclient.Session with governor pacing and automatic cookie persistence.
type WeiboClient struct {
	Session  *weiboclient.Session
	Syncer   *CookieSyncer
	Governor *AccountSessionGovernor
}

func (w *WeiboClient) getRaw(ctx context.Context, urlStr string) (any, error) {
	v, err := w.Session.Get(ctx, urlStr)
	if w.Syncer != nil {
		_ = w.Syncer.Sync(ctx)
	}
	return v, err
}

func (w *WeiboClient) Verify(ctx context.Context) (any, error) {
	v, err := w.Session.Verify(ctx, w.Session.UID())
	if w.Syncer != nil {
		_ = w.Syncer.Sync(ctx)
	}
	return v, err
}

func (w *WeiboClient) Refresh(ctx context.Context, mode weiboclient.RefreshMode) (*weiboclient.RefreshResult, error) {
	res, err := w.Session.Refresh(ctx, weiboclient.RefreshOptions{Mode: mode})
	if w.Syncer != nil {
		syncCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		if syncErr := w.Syncer.Sync(syncCtx); syncErr != nil {
			return nil, syncErr
		}
	}
	return res, err
}

func (w *WeiboClient) exec(ctx context.Context, class RequestClass, malformedIsTransient bool, op func() error) error {
	if w.Governor != nil {
		return w.Governor.Execute(ctx, class, op, malformedIsTransient)
	}
	return op()
}

func (w *WeiboClient) governedGet(ctx context.Context, class RequestClass, urlStr string, malformedIsTransient bool) (any, error) {
	var out any
	err := w.exec(ctx, class, malformedIsTransient, func() error {
		v, e := w.getRaw(ctx, urlStr)
		if e != nil {
			return e
		}
		out = v
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

func (w *WeiboClient) QueryMessages(ctx context.Context, class RequestClass, groupID, maxMID string, count int, malformedIsTransient bool) ([]map[string]any, error) {
	raw, err := w.governedGet(ctx, class, QueryMessagesURL(groupID, maxMID, count), malformedIsTransient)
	if err != nil {
		return nil, err
	}
	m := weiboclient.Object(raw)
	if m == nil || m["result"] == false || m["error_code"] != nil {
		return nil, weiboclient.ErrMalformed
	}
	arr, ok := m["messages"].([]any)
	if !ok {
		return nil, weiboclient.ErrMalformed
	}
	msgs := make([]map[string]any, 0, len(arr))
	for _, item := range arr {
		row := weiboclient.Object(item)
		if row == nil || !IsMessageID(ExtractMessageID(row)) {
			return nil, weiboclient.ErrMalformed
		}
		if gid := asStr(row["gid"]); gid != "" && gid != groupID {
			return nil, weiboclient.ErrMalformed
		}
		if c, exists := row["content"]; exists && c != nil {
			if _, ok := c.(string); !ok {
				return nil, weiboclient.ErrMalformed
			}
		}
		msgs = append(msgs, row)
	}
	return msgs, nil
}

func (w *WeiboClient) QueryContacts(ctx context.Context, count int) (any, error) {
	return w.governedGet(ctx, ClassJob, QueryContactsURL(count), false)
}

func (w *WeiboClient) QueryUnfollowedContacts(ctx context.Context, count int) (any, error) {
	return w.governedGet(ctx, ClassJob, QueryUnfollowedContactsURL(count), false)
}

func (w *WeiboClient) QueryDirectMessages(ctx context.Context, uid, maxID string, count int) (any, error) {
	return w.governedGet(ctx, ClassJob, QueryDirectMessagesURL(uid, maxID, count), false)
}

func (w *WeiboClient) QueryUnfollowedDirectMessages(ctx context.Context, uid, maxID string, count int) (any, error) {
	return w.governedGet(ctx, ClassJob, QueryUnfollowedDirectMessagesURL(uid, maxID, count), false)
}

func (w *WeiboClient) QueryJoinGroups(ctx context.Context) (any, error) {
	return w.getRaw(ctx, QueryJoinGroupsURL())
}

// ── Shared Persistence & Event Publishing ────────────────────────────────────

func PersistBatch(ctx context.Context, tx *Store, group ResolvedGroup, rawMessages []map[string]any, source string, opts IngestOptions) (*PersistBatchResult, error) {
	res := &PersistBatchResult{
		SavedMessageIDs: make(map[string]struct{}),
		FIDOwners:       make(map[string]map[string]struct{}),
	}
	normalizedList := make([]*NormalizedMessage, 0, len(rawMessages))
	usersByUID := make(map[string]StoredUser)

	for _, raw := range rawMessages {
		norm, err := NormalizeMessage(group.AccountID, group.ID, raw)
		if err != nil {
			return nil, fmt.Errorf("could not normalize message: %w", err)
		}
		normalizedList = append(normalizedList, norm)
		if norm.User != nil {
			usersByUID[norm.User.UID] = *norm.User
		}
	}

	if len(usersByUID) > 0 {
		users := make([]StoredUser, 0, len(usersByUID))
		for _, u := range usersByUID {
			users = append(users, u)
		}
		if err := tx.UpsertUsers(ctx, users); err != nil {
			return nil, err
		}
	}

	var preBatchNewest *quoteBoundary
	for _, norm := range normalizedList {
		if norm.Message.Quote == nil && norm.Message.MessageTime != nil {
			var err error
			preBatchNewest, err = tx.newestVisibleQuoteBoundary(ctx, group.AccountID, group.ID, nil)
			if err != nil {
				return nil, err
			}
			break
		}
	}

	var quoteCandidateIDs []string
	var newlyEligibleIDs []string
	var recalledObservedIDs []string
	var allAssets []StoredAsset
	var alerts []PendingAlertEvent
	emojiSet := make(map[string]struct{})

	for _, norm := range normalizedList {
		norm.Message.Source = source
		norm.Message.AlertEligible = !opts.SilentBulk
		wr, err := tx.UpsertMessage(ctx, norm.Message, opts.InsertOnly, opts.RecallPlaceholder)
		if err != nil {
			return nil, err
		}
		mid := norm.Message.MessageID
		if wr.IsRecalled {
			recalledObservedIDs = append(recalledObservedIDs, mid)
		}

		assetsToWrite := norm.Assets
		if opts.InsertOnly && !wr.Changed {
			if norm.Message.MediaType == nil || *norm.Message.MediaType != 1 || wr.Placeholder {
				continue
			}
			st, err := tx.GetPublicationState(ctx, group.AccountID, group.ID, mid)
			if err != nil {
				return nil, err
			}
			if st == nil || st.MediaType == nil || *st.MediaType != 1 || st.HasImage {
				continue
			}
			var imgOnly []StoredAsset
			for _, a := range assetsToWrite {
				if imageAssetTypeSet[a.AssetType] {
					imgOnly = append(imgOnly, a)
				}
			}
			assetsToWrite = imgOnly
		}

		if wr.Changed {
			res.Saved++
			if wr.Inserted {
				res.SavedMessageIDs[mid] = struct{}{}
			}
		}

		if opts.RecallPlaceholder == nil && norm.Message.MessageType != nil && (*norm.Message.MessageType == 331 || *norm.Message.MessageType == 344) {
			rObj := norm.Message.RawObj
			if rObj == nil && len(norm.Message.RawJSON) > 0 {
				_ = json.Unmarshal(norm.Message.RawJSON, &rObj)
			}
			if targets := RecallTargetIDs(rObj["ids"]); len(targets) > 0 {
				if _, err := tx.MarkRecalled(ctx, group.AccountID, group.ID, targets); err != nil {
					return nil, err
				}
				recalledObservedIDs = append(recalledObservedIDs, targets...)
			}
		}

		if res.NewestMID == "" || CompareMID(mid, res.NewestMID) > 0 {
			res.NewestMID = mid
		}
		if res.OldestMID == "" || CompareMID(mid, res.OldestMID) < 0 {
			res.OldestMID = mid
		}
		if norm.Message.MessageTime != nil && (res.LastMessageTime == nil || *norm.Message.MessageTime > *res.LastMessageTime) {
			t := *norm.Message.MessageTime
			res.LastMessageTime = &t
		}
		if wr.Placeholder {
			continue
		}
		if wr.NewlyAlertable && !opts.SilentBulk {
			newlyEligibleIDs = append(newlyEligibleIDs, mid)
			pb, _ := json.Marshal(AlertEventPayload{
				Content:     wr.Content,
				SenderUID:   wr.SenderUID,
				SenderName:  cmp.Or(wr.SenderName, wr.SenderUID),
				MessageTime: wr.MessageTime,
				GroupName:   group.Name,
			})
			priority := models.PriorityNormal
			if slices.Contains(wr.MessageTypes, "red_envelope") {
				priority = models.PriorityUrgent
				res.HasUrgentAlert = true
			}
			alerts = append(alerts, PendingAlertEvent{
				AccountID:   group.AccountID,
				GroupID:     group.ID,
				MessageID:   mid,
				Source:      source,
				PayloadJSON: string(pb),
				Priority:    priority,
			})
		}

		if wr.Changed || wr.Inserted {
			skipQuoteRepair := wr.Inserted && norm.Message.Quote == nil && norm.Message.MessageTime != nil &&
				(preBatchNewest == nil || preBatchNewest.strictlyPrecedes(mid, norm.Message.MessageTime))
			if !skipQuoteRepair {
				quoteCandidateIDs = append(quoteCandidateIDs, mid)
			}
		}

		allAssets = append(allAssets, assetsToWrite...)
		for _, fid := range norm.FIDs {
			owners, ok := res.FIDOwners[fid]
			if !ok {
				owners = make(map[string]struct{})
				res.FIDOwners[fid] = owners
			}
			owners[mid] = struct{}{}
		}
		if norm.Message.Content != nil {
			for _, fn := range ExtractEmojiFilenames(*norm.Message.Content) {
				if _, ok := emojiSet[fn]; !ok {
					emojiSet[fn] = struct{}{}
					res.EmojiFilenames = append(res.EmojiFilenames, fn)
				}
			}
		}
	}

	if len(allAssets) > 0 {
		if err := tx.UpsertAssets(ctx, allAssets); err != nil {
			return nil, err
		}
	}

	if !opts.SilentBulk {
		if len(recalledObservedIDs) > 0 {
			if err := tx.RepairEmptyRecallOriginals(ctx, group.AccountID, group.ID, recalledObservedIDs, newlyEligibleIDs, source); err != nil {
				return nil, err
			}
		}
		if len(alerts) > 0 {
			if err := tx.InsertAlertEvents(ctx, alerts); err != nil {
				return nil, err
			}
		}
	}

	if len(quoteCandidateIDs) > 0 {
		if err := tx.EnqueueQuoteRepairs(ctx, group.AccountID, group.ID, quoteCandidateIDs); err != nil {
			return nil, err
		}
	}
	return res, nil
}

func PersistMessagesAtomically(
	ctx context.Context,
	store *Store,
	group ResolvedGroup,
	rawMessages []map[string]any,
	fidQueue *FidWorkQueue,
	source string,
	afterPersist func(tx *Store, res *PersistBatchResult) error,
	opts IngestOptions,
) (*PersistBatchResult, error) {
	var result *PersistBatchResult
	err := store.withTx(ctx, func(tx *Store) error {
		if !opts.PushOnly {
			if err := tx.LockCoverageGroup(ctx, group.AccountID, group.ID); err != nil {
				return err
			}
		}
		p, err := PersistBatch(ctx, tx, group, rawMessages, source, opts)
		if err != nil {
			return err
		}
		if afterPersist != nil {
			if err := afterPersist(tx, p); err != nil {
				return err
			}
		}
		if !opts.PushOnly && (source == "realtime" || source == "latest-poll") {
			if err := tx.TouchLastPoll(ctx, group.AccountID, group.ID); err != nil {
				return err
			}
		}
		result = p
		return nil
	})
	if err != nil {
		return nil, err
	}
	if fidQueue != nil && len(result.FIDOwners) > 0 {
		for fid, mids := range result.FIDOwners {
			fidQueue.Enqueue(group.AccountID, group.ID, fid, mids)
		}
	}
	return result, nil
}

func PollLatest(
	ctx context.Context,
	store *Store,
	client *WeiboClient,
	bus *realtime.Bus,
	group ResolvedGroup,
	source string,
	queryCount int,
	fidQueue *FidWorkQueue,
	log *slog.Logger,
) error {
	msgs, err := client.QueryMessages(ctx, ClassLatest, group.ID, "0", queryCount, false)
	if err != nil {
		return err
	}
	ingestSource := "latest-poll"
	if strings.HasPrefix(source, "realtime") {
		ingestSource = "realtime"
	}
	p, err := PersistMessagesAtomically(ctx, store, group, msgs, fidQueue, ingestSource, func(tx *Store, res *PersistBatchResult) error {
		if res.NewestMID != "" && res.OldestMID != "" {
			return tx.RecordLatestPageCoverage(ctx, group.AccountID, group.ID, res.NewestMID, res.OldestMID, queryCount)
		}
		return nil
	}, IngestOptions{})
	if err != nil {
		return err
	}
	if client.Governor != nil {
		client.Governor.RecordPagePersisted(p.Saved)
	}
	log.Info("latest poll", "source", source, "fetched", len(msgs), "saved", p.Saved, "newest", p.NewestMID)
	if p.Saved > 0 {
		PublishGroupUpdated(ctx, bus, group, p.NewestMID, p.LastMessageTime, source)
	}
	return nil
}

func PublishGroupUpdated(_ context.Context, bus *realtime.Bus, group ResolvedGroup, newestMID string, lastTime *int64, source string) {
	if bus == nil || newestMID == "" {
		return
	}
	bus.PublishAsync(realtime.Event{
		Type:            realtime.GroupUpdated,
		AccountID:       group.AccountID,
		GroupID:         group.ID,
		NewestMessageID: &newestMID,
		LastMessageTime: lastTime,
		Source:          &source,
	})
}

func PublishAccountStatus(_ context.Context, bus *realtime.Bus, accountID string, online bool, sessionStatus string) {
	if bus == nil {
		return
	}
	bus.PublishAsync(realtime.Event{
		Type:          realtime.AccountStatus,
		AccountID:     accountID,
		Online:        &online,
		SessionStatus: sessionStatus,
	})
}

func PublishHistoryJobUpdated(_ context.Context, bus *realtime.Bus, job *HistoryJobRecord) {
	if bus == nil || job == nil {
		return
	}
	id := job.ID
	fetched := int64(job.FetchedCount)
	saved := int64(job.SavedCount)
	exh := job.Exhausted
	ev := realtime.Event{
		Type:         realtime.HistoryJobUpdated,
		AccountID:    job.AccountID,
		GroupID:      job.GroupID,
		ID:           &id,
		Status:       job.Status,
		FetchedCount: &fetched,
		SavedCount:   &saved,
		Exhausted:    &exh,
	}
	if job.CursorMID != "" {
		cm := job.CursorMID
		ev.CursorMID = &cm
	}
	if job.Error != "" {
		e := job.Error
		ev.Error = &e
	}
	bus.PublishAsync(ev)
}
