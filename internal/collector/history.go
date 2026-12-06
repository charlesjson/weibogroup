package collector

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"math"
	"math/rand/v2"
	"regexp"
	"strings"
	"time"

	"weibogroup/internal/realtime"
	"weibogroup/internal/weiboclient"
)

const (
	profileScrapeBatchSize = 8
	profileScrapeDelay     = 350 * time.Millisecond
)

var bannedOrNotFoundRE = regexp.MustCompile(`(?i)not.?found|deleted|banned|不存在|已注销|用户不存在|该用户`)

func InitSessionAndQueueGapFills(
	ctx context.Context,
	store *Store,
	client *WeiboClient,
	bus *realtime.Bus,
	group ResolvedGroup,
	queryCount int,
	fidQueue *FidWorkQueue,
	log *slog.Logger,
	ingestSource, publishSource string,
) error {
	if ingestSource == "" {
		ingestSource = "startup"
	}
	if publishSource == "" {
		publishSource = "startup"
	}
	msgs, err := client.QueryMessages(ctx, ClassJob, group.ID, "0", queryCount, false)
	if err != nil {
		return err
	}
	if len(msgs) == 0 {
		return store.withTx(ctx, func(tx *Store) error {
			return tx.TouchLastPoll(ctx, group.AccountID, group.ID)
		})
	}

	var sessionID int64
	res, err := PersistMessagesAtomically(ctx, store, group, msgs, fidQueue, ingestSource, func(tx *Store, p *PersistBatchResult) error {
		if p.NewestMID == "" || p.OldestMID == "" {
			return nil
		}
		sess, cerr := tx.CreateSession(ctx, group.AccountID, group.ID, p.NewestMID, p.OldestMID)
		if cerr != nil {
			return cerr
		}
		sessionID = sess.ID
		return nil
	}, IngestOptions{})
	if err != nil {
		return err
	}
	if client.Governor != nil {
		client.Governor.RecordPagePersisted(res.Saved)
	}
	if res.Saved > 0 {
		PublishGroupUpdated(ctx, bus, group, res.NewestMID, res.LastMessageTime, publishSource)
	}
	if res.NewestMID == "" || res.OldestMID == "" || sessionID == 0 {
		return nil
	}
	log.Info("session created", "group", group.Name, "sessionId", sessionID, "newest", res.NewestMID, "oldest", res.OldestMID)

	gaps, err := store.FindGaps(ctx, group.AccountID, group.ID)
	if err != nil {
		return err
	}
	for _, g := range gaps {
		existing, err := store.GetActiveCatchupJobForSession(ctx, g.SessionID)
		if err != nil {
			return err
		}
		if existing != nil {
			continue
		}
		job, err := store.EnqueueCatchupJob(ctx, group.AccountID, group.ID, g.CursorMID, g.TargetMID, g.SessionID, queryCount, 0)
		if err != nil {
			return err
		}
		log.Info("catch-up job queued", "group", group.Name, "sessionId", g.SessionID, "target", g.TargetMID, "cursor", g.CursorMID, "jobId", job.ID)
	}
	return nil
}

func SweepDurationExpiredJobs(ctx context.Context, store *Store, bus *realtime.Bus, accountID string) ([]*HistoryJobRecord, error) {
	jobs, err := store.ExpireOverdueDurationJobs(ctx, accountID)
	for _, j := range jobs {
		PublishHistoryJobUpdated(ctx, bus, j)
	}
	return jobs, err
}

func SweepClockSkewedJobs(ctx context.Context, store *Store, bus *realtime.Bus, accountID string) ([]*HistoryJobRecord, error) {
	jobs, err := store.ReconcileClockSkewedHistoryJobs(ctx, accountID, HistoryFutureScheduleGraceSeconds())
	for _, j := range jobs {
		PublishHistoryJobUpdated(ctx, bus, j)
	}
	return jobs, err
}

func ReconcileOpenGapCatchups(ctx context.Context, store *Store, bus *realtime.Bus, accountID string, requestCount int, log *slog.Logger) ([]*HistoryJobRecord, error) {
	groupIDs, err := store.ListGroupsWithOpenGaps(ctx, accountID)
	if err != nil {
		return nil, err
	}
	var queued []*HistoryJobRecord
	for _, gid := range groupIDs {
		gaps, err := store.FindGaps(ctx, accountID, gid)
		if err != nil {
			return queued, err
		}
		for _, g := range gaps {
			active, err := store.GetActiveCatchupJobForSession(ctx, g.SessionID)
			if err != nil || active != nil {
				continue
			}
			priorTerm, _ := store.CountTerminalCatchupJobsForSession(ctx, g.SessionID)
			delay := 0
			if priorTerm > 0 {
				delay = min(GapRequeueMaxDelay, int(float64(GapRequeueBaseDelay)*math.Pow(2, float64(min(max(0, priorTerm-1), 20)))))
			}
			job, err := store.EnqueueCatchupJob(ctx, accountID, gid, g.CursorMID, g.TargetMID, g.SessionID, requestCount, delay)
			if err != nil {
				return queued, err
			}
			PublishHistoryJobUpdated(ctx, bus, job)
			queued = append(queued, job)
			log.Warn("open gap had no active catch-up job; requeued by reconciler", "groupId", gid, "sessionId", g.SessionID, "jobId", job.ID, "delaySec", delay)
		}
	}
	return queued, nil
}

type HistoryQuantumContext struct {
	Store          *Store
	Client         *WeiboClient
	Bus            *realtime.Bus
	Account        RuntimeAccount
	FIDQueue       *FidWorkQueue
	Owner          string
	CatchupRangeMS [2]int
	Log            *slog.Logger
	OnlyCanceling  bool
}

func historyJobRetryDelaySeconds(attempts int) int {
	return min(300, int(15*math.Pow(2, float64(min(max(0, attempts-1), 10)))))
}

func isSessionFailureErr(err error) bool {
	if errors.Is(err, ErrGovernorPaused) {
		return true
	}
	out := OutcomeFromError(err, false)
	return out == OutcomeAuth || out == OutcomeRisk || out == OutcomeRateLimit
}

func RunHistoryJobQuantum(ctx context.Context, hctx HistoryQuantumContext) (string, error) {
	job, err := hctx.Store.ClaimDueHistoryJob(ctx, hctx.Account.ID, hctx.Owner, hctx.OnlyCanceling)
	if err != nil || job == nil {
		return "idle", err
	}
	fence := HistoryJobFence{Owner: hctx.Owner, ClaimGeneration: job.ClaimGeneration}
	if job.Status == "canceling" {
		if cjob, cerr := hctx.Store.MarkHistoryJobCanceled(ctx, job.ID, fence, job.FetchedCount, job.SavedCount, nil); cerr == nil && cjob != nil {
			PublishHistoryJobUpdated(ctx, hctx.Bus, cjob)
		}
		return "processed", nil
	}

	if job.JobKind == "profile-sync" {
		return "processed", runProfileSyncQuantum(ctx, hctx, job, fence)
	}

	group, err := hctx.Store.GetGroup(ctx, job.AccountID, job.GroupID)
	if err != nil {
		return "processed", err
	}
	grp := ResolvedGroup{AccountID: job.AccountID, ID: job.GroupID, Name: job.GroupID}
	if group != nil {
		grp = *group
	}

	if job.DurationSeconds > 0 && job.JobKind != "catchup" && job.StartedAt != nil {
		if time.Now().Unix() >= *job.StartedAt+int64(job.DurationSeconds) {
			if done, cerr := hctx.Store.CompleteHistoryJob(ctx, job.ID, fence, job.FetchedCount, job.SavedCount, false, nil, nil, "duration"); cerr == nil && done != nil {
				PublishHistoryJobUpdated(ctx, hctx.Bus, done)
			}
			return "processed", nil
		}
	}

	from := job.CursorMID
	if from == "" {
		from = "0"
	}
	reqCount := ClampQueryMessagesCount(job.RequestCount, 20)
	msgs, err := hctx.Client.QueryMessages(ctx, ClassJob, job.GroupID, from, reqCount, false)
	if err != nil {
		if isSessionFailureErr(err) {
			_, _ = hctx.Store.ReleaseHistoryJob(ctx, job.ID, fence, SessionFailureCD, job.FetchedCount, job.SavedCount, job.PagesDone, job.Attempts, nil, nil)
			return "processed", err
		}
		nextAttempts := job.Attempts + 1
		if nextAttempts < HistoryMaxAttempts {
			delay := historyJobRetryDelaySeconds(nextAttempts)
			_, _ = hctx.Store.ReleaseHistoryJob(ctx, job.ID, fence, delay, job.FetchedCount, job.SavedCount, job.PagesDone, nextAttempts, nil, nil)
		} else {
			if fjob, ferr := hctx.Store.FailHistoryJob(ctx, job.ID, fence, err.Error(), "error", nil, &job.FetchedCount, &job.SavedCount, &job.PagesDone, &nextAttempts); ferr == nil && fjob != nil {
				PublishHistoryJobUpdated(ctx, hctx.Bus, fjob)
			}
		}
		return "processed", err
	}

	if len(msgs) == 0 {
		if job.JobKind == "catchup" {
			nextAttempts := job.Attempts + 1
			if nextAttempts < HistoryMaxAttempts {
				_, _ = hctx.Store.ReleaseHistoryJob(ctx, job.ID, fence, historyJobRetryDelaySeconds(nextAttempts), job.FetchedCount, job.SavedCount, job.PagesDone, nextAttempts, nil, nil)
				return "processed", nil
			}
			if fjob, ferr := hctx.Store.FailHistoryJob(ctx, job.ID, fence, "source exhausted before reaching catch-up target", "source-exhausted", nil, &job.FetchedCount, &job.SavedCount, &job.PagesDone, &nextAttempts); ferr == nil && fjob != nil {
				PublishHistoryJobUpdated(ctx, hctx.Bus, fjob)
			}
			return "processed", nil
		}
		if done, cerr := hctx.Store.CompleteHistoryJob(ctx, job.ID, fence, job.FetchedCount, job.SavedCount, true, nil, nil, "exhausted"); cerr == nil && done != nil {
			PublishHistoryJobUpdated(ctx, hctx.Bus, done)
		}
		return "processed", nil
	}

	p, err := PersistMessagesAtomically(ctx, hctx.Store, grp, msgs, hctx.FIDQueue, "history", func(tx *Store, res *PersistBatchResult) error {
		if res.OldestMID != "" && res.NewestMID != "" {
			if rerr := tx.RecordHistoryPage(ctx, job.AccountID, job.GroupID, from, res.NewestMID, res.OldestMID, reqCount); rerr != nil {
				return rerr
			}
		}
		if job.SessionID != nil && res.OldestMID != "" {
			_ = tx.UpdateSessionOldest(ctx, *job.SessionID, res.OldestMID)
		}
		return nil
	}, IngestOptions{})
	if err != nil {
		return "processed", err
	}
	if hctx.Client.Governor != nil {
		hctx.Client.Governor.RecordPagePersisted(p.Saved)
	}

	newFetched := job.FetchedCount + len(msgs)
	newSaved := job.SavedCount + p.Saved
	newPages := job.PagesDone + 1
	newCursor := job.CursorMID
	if p.OldestMID != "" {
		newCursor = p.OldestMID
	}
	if p.Saved > 0 {
		PublishGroupUpdated(ctx, hctx.Bus, grp, p.NewestMID, p.LastMessageTime, "history-job")
	}

	if st, _ := hctx.Store.GetHistoryJobStatus(ctx, job.ID); st == "canceling" {
		if cjob, cerr := hctx.Store.MarkHistoryJobCanceled(ctx, job.ID, fence, newFetched, newSaved, &newCursor); cerr == nil && cjob != nil {
			PublishHistoryJobUpdated(ctx, hctx.Bus, cjob)
		}
		return "processed", nil
	}

	if job.JobKind == "catchup" {
		if IsMessageID(p.OldestMID) && IsMessageID(job.TargetMID) && CompareMID(p.OldestMID, job.TargetMID) <= 0 {
			if job.SessionID != nil {
				_ = hctx.Store.SealGap(ctx, *job.SessionID)
			}
			if done, cerr := hctx.Store.CompleteHistoryJob(ctx, job.ID, fence, newFetched, newSaved, false, &newCursor, &newPages, "target-reached"); cerr == nil && done != nil {
				PublishHistoryJobUpdated(ctx, hctx.Bus, done)
			}
			return "processed", nil
		}
		if newCursor == "" || newCursor == from {
			nextAttempts := job.Attempts + 1
			if fjob, ferr := hctx.Store.FailHistoryJob(ctx, job.ID, fence, "catch-up cursor did not advance", "cursor-stalled", &newCursor, &newFetched, &newSaved, &newPages, &nextAttempts); ferr == nil && fjob != nil {
				PublishHistoryJobUpdated(ctx, hctx.Bus, fjob)
			}
			return "processed", nil
		}
		delaySec := nextCatchupDelaySeconds(hctx.CatchupRangeMS)
		_, _ = hctx.Store.ReleaseHistoryJob(ctx, job.ID, fence, delaySec, newFetched, newSaved, newPages, 0, &newCursor, nil)
		return "processed", nil
	}

	if newCursor == "" || newCursor == from {
		if done, cerr := hctx.Store.CompleteHistoryJob(ctx, job.ID, fence, newFetched, newSaved, true, &newCursor, &newPages, "exhausted"); cerr == nil && done != nil {
			PublishHistoryJobUpdated(ctx, hctx.Bus, done)
		}
		return "processed", nil
	}

	budget := job.RequestedPages
	if job.PayloadJSON != nil {
		var pm map[string]any
		if json.Unmarshal(job.PayloadJSON, &pm) == nil {
			if pb := asIntPtr(pm["pageBudget"]); pb != nil && *pb > 0 {
				budget = *pb
			}
		}
	}
	if budget > 0 && newPages >= budget {
		if done, cerr := hctx.Store.CompleteHistoryJob(ctx, job.ID, fence, newFetched, newSaved, false, &newCursor, &newPages, "pages"); cerr == nil && done != nil {
			PublishHistoryJobUpdated(ctx, hctx.Bus, done)
		}
		return "processed", nil
	}
	if job.DurationSeconds > 0 && job.StartedAt != nil && time.Now().Unix() >= *job.StartedAt+int64(job.DurationSeconds) {
		if done, cerr := hctx.Store.CompleteHistoryJob(ctx, job.ID, fence, newFetched, newSaved, false, &newCursor, &newPages, "duration"); cerr == nil && done != nil {
			PublishHistoryJobUpdated(ctx, hctx.Bus, done)
		}
		return "processed", nil
	}

	delaySec := max(1, job.IntervalSeconds)
	_, _ = hctx.Store.ReleaseHistoryJob(ctx, job.ID, fence, delaySec, newFetched, newSaved, newPages, 0, &newCursor, nil)
	return "processed", nil
}

func nextCatchupDelaySeconds(rng [2]int) int {
	lo, hi := rng[0], rng[1]
	if lo <= 0 && hi <= 0 {
		return 3
	}
	if hi <= lo {
		return max(1, (lo+999)/1000)
	}
	ms := lo + rand.IntN(hi-lo)
	return max(1, (ms+999)/1000)
}

type profileSyncPayload struct {
	IntervalSeconds int      `json:"intervalSeconds,omitempty"`
	Phase           string   `json:"phase,omitempty"`
	UIDs            []string `json:"uids,omitempty"`
	Index           int      `json:"index,omitempty"`
}

func runProfileSyncQuantum(ctx context.Context, hctx HistoryQuantumContext, job *HistoryJobRecord, fence HistoryJobFence) error {
	var state profileSyncPayload
	if len(job.PayloadJSON) > 0 {
		_ = json.Unmarshal(job.PayloadJSON, &state)
	}
	if state.Phase == "" {
		state.Phase = "members"
	}
	if state.IntervalSeconds <= 0 {
		state.IntervalSeconds = max(60, job.IntervalSeconds)
		if state.IntervalSeconds <= 6 {
			state.IntervalSeconds = ProfileSyncInterval
		}
	}

	if state.Phase == "members" {
		uidsNeeding, err := syncGroupMembers(ctx, hctx.Store, hctx.Client, job.AccountID, job.GroupID, hctx.Log)
		if err != nil {
			if isSessionFailureErr(err) {
				_, _ = hctx.Store.ReleaseHistoryJob(ctx, job.ID, fence, SessionFailureCD, job.FetchedCount, job.SavedCount, job.PagesDone, job.Attempts, nil, nil)
				return err
			}
			nextAttempts := job.Attempts + 1
			if nextAttempts < HistoryMaxAttempts {
				_, _ = hctx.Store.ReleaseHistoryJob(ctx, job.ID, fence, historyJobRetryDelaySeconds(nextAttempts), job.FetchedCount, job.SavedCount, job.PagesDone, nextAttempts, nil, nil)
				return err
			}
			_, _ = hctx.Store.FailHistoryJob(ctx, job.ID, fence, err.Error(), "error", nil, &job.FetchedCount, &job.SavedCount, &job.PagesDone, &nextAttempts)
			return err
		}
		if len(uidsNeeding) == 0 {
			if done, cerr := hctx.Store.CompleteHistoryJob(ctx, job.ID, fence, job.FetchedCount, job.SavedCount, false, nil, nil, "profile-synced"); cerr == nil && done != nil {
				PublishHistoryJobUpdated(ctx, hctx.Bus, done)
				_, _ = hctx.Store.EnqueueProfileSyncJob(ctx, job.AccountID, job.GroupID, state.IntervalSeconds, state.IntervalSeconds)
			}
			return nil
		}
		state.Phase = "scrape"
		state.UIDs = uidsNeeding
		state.Index = 0
		pb, _ := json.Marshal(state)
		_, _ = hctx.Store.ReleaseHistoryJob(ctx, job.ID, fence, 0, job.FetchedCount, job.SavedCount, job.PagesDone, 0, nil, pb)
		return nil
	}

	// Scrape phase: bounded batch of users.
	if state.Index >= len(state.UIDs) {
		if done, cerr := hctx.Store.CompleteHistoryJob(ctx, job.ID, fence, job.FetchedCount, job.SavedCount, false, nil, nil, "profile-synced"); cerr == nil && done != nil {
			PublishHistoryJobUpdated(ctx, hctx.Bus, done)
			_, _ = hctx.Store.EnqueueProfileSyncJob(ctx, job.AccountID, job.GroupID, state.IntervalSeconds, state.IntervalSeconds)
		}
		return nil
	}
	endIdx := min(len(state.UIDs), state.Index+profileScrapeBatchSize)
	batch := state.UIDs[state.Index:endIdx]
	updated, processed, scrapeErr := scrapeProfilesBatch(ctx, hctx.Store, hctx.Client, batch, hctx.Log)
	state.Index += processed
	newFetched := job.FetchedCount + processed
	newSaved := job.SavedCount + updated
	if scrapeErr != nil {
		pb, _ := json.Marshal(state)
		if isSessionFailureErr(scrapeErr) {
			_, _ = hctx.Store.ReleaseHistoryJob(ctx, job.ID, fence, SessionFailureCD, newFetched, newSaved, job.PagesDone, job.Attempts, nil, pb)
			return scrapeErr
		}
		nextAttempts := job.Attempts + 1
		if nextAttempts < HistoryMaxAttempts {
			_, _ = hctx.Store.ReleaseHistoryJob(ctx, job.ID, fence, historyJobRetryDelaySeconds(nextAttempts), newFetched, newSaved, job.PagesDone, nextAttempts, nil, pb)
			return scrapeErr
		}
		_, _ = hctx.Store.FailHistoryJob(ctx, job.ID, fence, scrapeErr.Error(), "error", nil, &newFetched, &newSaved, &job.PagesDone, &nextAttempts)
		return scrapeErr
	}
	if state.Index >= len(state.UIDs) {
		if done, cerr := hctx.Store.CompleteHistoryJob(ctx, job.ID, fence, newFetched, newSaved, false, nil, nil, "profile-synced"); cerr == nil && done != nil {
			PublishHistoryJobUpdated(ctx, hctx.Bus, done)
			_, _ = hctx.Store.EnqueueProfileSyncJob(ctx, job.AccountID, job.GroupID, state.IntervalSeconds, state.IntervalSeconds)
		}
		return nil
	}
	pb, _ := json.Marshal(state)
	_, _ = hctx.Store.ReleaseHistoryJob(ctx, job.ID, fence, 1, newFetched, newSaved, job.PagesDone+1, 0, nil, pb)
	return nil
}

func syncGroupMembers(ctx context.Context, store *Store, client *WeiboClient, accountID, groupID string, log *slog.Logger) ([]string, error) {
	var raw any
	op := func() error {
		v, err := client.getRaw(ctx, QueryGroupMembersURL(groupID))
		if err != nil {
			return err
		}
		raw = v
		return nil
	}
	var err error
	if client.Governor != nil {
		err = client.Governor.Execute(ctx, ClassJob, op, true)
	} else {
		err = op()
	}
	if err != nil {
		return nil, err
	}
	data := weiboclient.Object(raw)
	grp := weiboclient.Object(data["group"])
	if grp == nil {
		grp = data
	}
	memberInfos, hasInfos := grp["member_infos"].([]any)
	rawMembers, hasMembers := grp["members"].([]any)
	if !hasInfos && !hasMembers && grp["member_count"] == nil {
		return nil, weiboclient.ErrMalformed
	}

	seedsByUID := make(map[string]UserProfileSeed)
	uidSet := make(map[string]struct{})
	var roster []string
	addUID := func(uid string) {
		if uid == "" {
			return
		}
		if _, ok := uidSet[uid]; !ok {
			uidSet[uid] = struct{}{}
			roster = append(roster, uid)
		}
	}
	for _, mi := range memberInfos {
		m := weiboclient.Object(mi)
		if m == nil {
			continue
		}
		uid := coalesceNonEmpty(asStr(m["uid"]), asStr(m["id"]))
		if uid == "" {
			continue
		}
		addUID(uid)
		v := 0
		if m["verified"] == true {
			v = 1
		}
		seedsByUID[uid] = UserProfileSeed{
			UID:        uid,
			ScreenName: coalesceNonEmpty(asStr(m["screen_name"]), asStr(m["name"])),
			WeiboLevel: asIntPtr(m["level"]),
			Verified:   v,
			AvatarURL:  asStr(m["profile_image_url"]),
		}
	}
	for _, rm := range rawMembers {
		addUID(asStr(rm))
	}
	for i := 0; i < len(roster); i += 100 {
		end := min(len(roster), i+100)
		chunk := roster[i:end]
		if err := store.UpsertGroupMembers(ctx, accountID, groupID, chunk); err != nil {
			return nil, err
		}
		var seeds []UserProfileSeed
		for _, uid := range chunk {
			if seed, ok := seedsByUID[uid]; ok {
				seeds = append(seeds, seed)
			}
		}
		if err := store.SeedUserProfiles(ctx, seeds); err != nil {
			return nil, err
		}
	}
	staleBefore := time.Now().Unix() - StaleProfileAgeSec
	uidsNeeding, err := store.ListUidsNeedingProfileScrape(ctx, accountID, groupID, staleBefore)
	if err != nil {
		return nil, err
	}
	log.Info("group member list synced", "accountId", accountID, "groupId", groupID, "rosterCount", len(roster), "needScrape", len(uidsNeeding))
	return uidsNeeding, nil
}

func scrapeProfilesBatch(ctx context.Context, store *Store, client *WeiboClient, uids []string, log *slog.Logger) (updated, processed int, err error) {
	for i, uid := range uids {
		if ctx.Err() != nil {
			return updated, processed, ctx.Err()
		}
		var infoMap, detailMap map[string]any
		op := func() error {
			ir, e1 := client.getRaw(ctx, ProfileInfoURL(uid))
			if e1 != nil {
				return e1
			}
			dr, e2 := client.getRaw(ctx, ProfileDetailURL(uid))
			if e2 != nil {
				return e2
			}
			infoMap = weiboclient.Object(ir)
			detailMap = weiboclient.Object(dr)
			return nil
		}
		var fetchErr error
		if client.Governor != nil {
			fetchErr = client.Governor.Execute(ctx, ClassJob, op, true)
		} else {
			fetchErr = op()
		}
		if fetchErr != nil {
			if isSessionFailureErr(fetchErr) {
				return updated, processed, fetchErr
			}
			processed++
			log.Warn("profile scrape failed", "uid", uid, "err", fetchErr.Error())
			continue
		}

		notFound := isNotFoundProfile(infoMap) || isNotFoundProfile(detailMap)
		if notFound {
			b, _ := json.Marshal(map[string]any{"_weibo_error": "banned_or_deleted"})
			_ = store.UpsertUserProfile(ctx, FullUserProfile{UID: uid, RawJSON: b})
			processed++
			continue
		}
		infoData := weiboclient.Object(infoMap["data"])
		userObj := weiboclient.Object(infoData["user"])
		detailData := weiboclient.Object(detailMap["data"])
		if userObj == nil {
			processed++
			continue
		}
		prof := mapFullUserProfile(uid, userObj, detailData)
		if prof.ScreenName == "" && prof.AvatarURL == "" {
			processed++
			continue
		}
		if uerr := store.UpsertUserProfile(ctx, prof); uerr != nil {
			return updated, processed, uerr
		}
		updated++
		processed++
		if i < len(uids)-1 {
			delay := profileScrapeDelay
			if client.Governor != nil {
				delay *= time.Duration(client.Governor.QueuePacingMultiplier())
			}
			sleepCtxInterrupt(ctx, delay)
		}
	}
	return updated, processed, nil
}

func isNotFoundProfile(body map[string]any) bool {
	if body == nil {
		return false
	}
	if body["ok"] == float64(0) || body["ok"] == false || asStr(body["ok"]) == "0" {
		return bannedOrNotFoundRE.MatchString(asStr(body["msg"]))
	}
	return false
}

func mapFullUserProfile(uid string, user, career map[string]any) FullUserProfile {
	var sunshine *int
	if sc := weiboclient.Object(career["sunshine_credit"]); sc != nil {
		lvl := asStr(sc["level"])
		if lvl != "" {
			v := 2
			switch {
			case strings.Contains(lvl, "极好"):
				v = 5
			case strings.Contains(lvl, "较好"):
				v = 4
			case strings.Contains(lvl, "一般"):
				v = 3
			}
			sunshine = &v
		}
	}
	var eduStr, workStr string
	if edu := weiboclient.Object(career["education"]); edu != nil {
		eduStr = asStr(edu["school"])
	}
	if car := weiboclient.Object(career["career"]); car != nil {
		workStr = asStr(car["company"])
	}
	if workStr == "" {
		workStr = asStr(career["company"])
	}
	ver := 0
	if user["verified"] == true {
		ver = 1
	}
	rawBytes, _ := json.Marshal(map[string]any{"user": user, "career": career})
	return FullUserProfile{
		UID:            uid,
		ScreenName:     asStr(user["screen_name"]),
		Gender:         coalesceNonEmpty(asStr(user["gender"]), asStr(career["gender"])),
		Location:       asStr(user["location"]),
		Description:    coalesceNonEmpty(asStr(career["description"]), asStr(user["description"])),
		Birthday:       asStr(career["birthday"]),
		Education:      eduStr,
		WorkExperience: workStr,
		SunshineCredit: sunshine,
		RegisteredAt:   asStr(career["created_at"]),
		StatusesCount:  asIntPtr(user["statuses_count"]),
		FriendsCount:   asIntPtr(user["friends_count"]),
		FollowersCount: asIntPtr(user["followers_count"]),
		ProfileURL:     asStr(user["profile_url"]),
		AvatarURL:      coalesceNonEmpty(asStr(user["avatar_large"]), asStr(user["avatar_hd"]), asStr(user["profile_image_url"])),
		AvatarHDURL:    asStr(user["avatar_hd"]),
		WeiboLevel:     asIntPtr(user["urank"]),
		MemberLevel:    asIntPtr(user["mbrank"]),
		Verified:       ver,
		VerifiedType:   asIntPtr(user["verified_type"]),
		VerifiedReason: asStr(user["verified_reason"]),
		RawJSON:        rawBytes,
	}
}
