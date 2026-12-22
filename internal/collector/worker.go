package collector

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"weibogroup/internal/realtime"
	"weibogroup/internal/weiboclient"
	"weibogroup/internal/workerconfig"
)

func workerOwnerIdentity() string {
	host, _ := os.Hostname()
	if host == "" {
		host = "collector"
	}
	return fmt.Sprintf("%s#%d", host, os.Getpid())
}

type WorkerDeps struct {
	Store          *Store
	Bus            *realtime.Bus
	Cfg            workerconfig.Application
	SessionFactory func() *weiboclient.Session
	RuleVersion    *atomic.Uint64
	Log            *slog.Logger
}

func RunStartupCollectionPass(ctx context.Context, deps WorkerDeps, client *WeiboClient, groups []ResolvedGroup, fidQueue *FidWorkQueue, log *slog.Logger) error {
	for _, g := range groups {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err := InitSessionAndQueueGapFills(ctx, deps.Store, client, deps.Bus, g, deps.Cfg.QueryCount, fidQueue, log, "startup", "startup"); err != nil {
			return err
		}
		if deps.Cfg.HistoryScrollPages > 0 {
			doneInit, _ := deps.Store.HasCompletedInitialBackfillJob(ctx, g.AccountID, g.ID)
			if !doneInit {
				_, _ = deps.Store.EnqueueInitialBackfillJob(ctx, g.AccountID, g.ID, deps.Cfg.QueryCount, int(deps.Cfg.HistoryScrollPages))
			}
		}
		_, _ = deps.Store.EnqueueProfileSyncJob(ctx, g.AccountID, g.ID, ProfileSyncInterval, 0)
	}
	return nil
}

func RunOneShotCollectionPass(ctx context.Context, deps WorkerDeps, client *WeiboClient, groups []ResolvedGroup, fidQueue *FidWorkQueue, log *slog.Logger) error {
	if err := RunStartupCollectionPass(ctx, deps, client, groups, fidQueue, log); err != nil {
		return err
	}
	for _, g := range groups {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err := PollLatest(ctx, deps.Store, client, deps.Bus, g, "once", deps.Cfg.QueryCount, fidQueue, log); err != nil {
			return err
		}
	}
	return nil
}

func RunAccountWorker(ctx context.Context, deps WorkerDeps, account RuntimeAccount, runOnce bool) (AccountRunOutcome, error) {
	log := deps.Log.With("account", cmp.Or(account.Label, account.ID))
	owner := workerOwnerIdentity()
	leaseKey := account.ConfigID
	if leaseKey == "" {
		leaseKey = account.ID
	}
	acquired, err := deps.Store.AcquireAccountLease(ctx, leaseKey, owner, DefaultLeaseTTLSec)
	if err != nil {
		return OutcomeFailed, err
	}
	if !acquired {
		log.Warn("account is leased by another collector; skipping", "leaseKey", leaseKey)
		return OutcomeLeased, nil
	}

	workerCtx, cancelWorker := context.WithCancel(ctx)
	defer cancelWorker()

	var leaseHeld atomic.Bool
	leaseHeld.Store(true)
	var lastLeaseOK atomic.Int64
	lastLeaseOK.Store(time.Now().UnixNano())
	ttlDur := time.Duration(DefaultLeaseTTLSec) * time.Second

	renewLease := func(phase string) bool {
		ok, lerr := deps.Store.RenewAccountLease(context.Background(), leaseKey, owner, DefaultLeaseTTLSec)
		if lerr != nil {
			elapsed := time.Since(time.Unix(0, lastLeaseOK.Load()))
			if elapsed >= ttlDur {
				leaseHeld.Store(false)
				log.Error("account lease renewal failed past local TTL", "phase", phase, "err", lerr.Error())
				cancelWorker()
				return false
			}
			log.Warn("account lease renewal error; retaining within TTL", "phase", phase, "err", lerr.Error())
			return true
		}
		if ok {
			lastLeaseOK.Store(time.Now().UnixNano())
			return true
		}
		leaseHeld.Store(false)
		log.Error("account lease lost", "phase", phase)
		cancelWorker()
		return false
	}

	var watchdogMu sync.Mutex
	watchdogFn := func() {
		renewLease("startup")
	}
	var watchdogWG sync.WaitGroup
	watchdogWG.Add(1)
	go func() {
		defer watchdogWG.Done()
		ticker := time.NewTicker(WatchdogInterval)
		defer ticker.Stop()
		for {
			select {
			case <-workerCtx.Done():
				return
			case <-ticker.C:
				watchdogMu.Lock()
				fn := watchdogFn
				watchdogMu.Unlock()
				fn()
			}
		}
	}()

	var fidQueue *FidWorkQueue
	var maint *AccountMaintenance
	var realtimeWG sync.WaitGroup
	var sess *weiboclient.Session
	generation := account.SessionGeneration

	defer func() {
		cancelWorker()
		if fidQueue != nil {
			dctx, dcancel := context.WithTimeout(context.Background(), 15*time.Second)
			fidQueue.Drain(dctx)
			dcancel()
		}
		if sess != nil {
			sess.CloseLive()
		}
		watchdogWG.Wait()
		if maint != nil {
			maint.Stop()
		}
		realtimeWG.Wait()
		if sess != nil && sess.Expired() && leaseHeld.Load() {
			_ = deps.Store.UpdateSessionStatus(context.Background(), account.ID, AccountStatusNeedsLogin, &generation)
		}
		PublishAccountStatus(context.Background(), deps.Bus, account.ID, false, "")
		if leaseHeld.Load() {
			_ = deps.Store.ReleaseAccountLease(context.Background(), leaseKey, owner)
		}
		log.Info("session offline")
	}()

	curStatus, _ := deps.Store.GetSessionStatus(workerCtx, account.ID)
	if curStatus == AccountStatusNeedsLogin {
		return OutcomeAlreadyNeedsLogin, nil
	}
	rowAcc, err := deps.Store.GetAccount(workerCtx, account.ID, account.OwnerUserID)
	if err != nil || rowAcc == nil {
		return OutcomeFailed, fmt.Errorf("account unavailable: %w", err)
	}
	generation = rowAcc.SessionGeneration

	preserved, scoped, prevPtr, err := SplitPreservedCookies(rowAcc.CookiesJSON)
	if err != nil {
		if leaseHeld.Load() {
			_ = deps.Store.UpdateSessionStatus(context.Background(), account.ID, AccountStatusNeedsLogin, &generation)
		}
		return OutcomeNeedsLogin, nil
	}
	expectedUID := cmp.Or(rowAcc.UID, account.ID)
	if !IsMessageID(expectedUID) {
		return OutcomeNeedsLogin, nil
	}
	boundAcc, boundOwner, okBound, err := deps.Store.AccountForVerifiedUID(workerCtx, expectedUID)
	if err != nil || !okBound || boundAcc != account.ID || boundOwner != rowAcc.OwnerUserID {
		return OutcomeFailed, errors.New("account identity mismatch")
	}

	if deps.SessionFactory != nil {
		sess = deps.SessionFactory()
	} else {
		sess = weiboclient.NewSession(nil, nil)
	}
	primary, err := sess.Restore(workerCtx, expectedUID, scoped)
	if err != nil {
		if errors.Is(err, weiboclient.ErrAuth) {
			_ = deps.Store.UpdateSessionStatus(context.Background(), account.ID, AccountStatusNeedsLogin, &generation)
			return OutcomeNeedsLogin, nil
		}
		_ = deps.Store.UpdateSessionStatus(context.Background(), account.ID, AccountStatusDegraded, &generation)
		return OutcomeFailed, err
	}

	syncer := NewCookieSyncer(deps.Store, *rowAcc, leaseKey, owner, sess, prevPtr, preserved)
	syncCtx, syncCancel := context.WithTimeout(context.WithoutCancel(workerCtx), 10*time.Second)
	if syncErr := syncer.Sync(syncCtx); syncErr != nil {
		log.Warn("initial cookie sync failed after session restore", "err", syncErr.Error())
	}
	syncCancel()

	govMode := GovernorEnforce
	if deps.Cfg.GovernorMode == "observe" {
		govMode = GovernorObserve
	}
	gov := NewGovernor(GovernorOptions{
		Mode:           govMode,
		Burst:          deps.Cfg.WeiboRateLimit.Burst,
		RefillInterval: time.Duration(deps.Cfg.WeiboRateLimit.IntervalMS) * time.Millisecond,
		ShouldStop:     func() bool { return workerCtx.Err() != nil || !leaseHeld.Load() || sess.Expired() },
	})
	gov.SetSessionStatus(AccountStatusActive)

	client := &WeiboClient{Session: sess, Syncer: syncer, Governor: gov}
	userID := expectedUID
	if okProf, uerr := deps.Store.RefreshVerifiedProfile(workerCtx, account.ID, account.OwnerUserID, userID, primary, generation); uerr != nil {
		return OutcomeFailed, uerr
	} else if !okProf {
		return OutcomeAccountChanged, nil
	}

	fidQueue = NewFidWorkQueue(deps.Store, client, log)
	scheduler := NewLatestScheduler(deps.Store, client, deps.Bus, fidQueue, account.ID, deps.Cfg.QueryCount, log)
	scheduler.SetPriorityCache(NewGroupPriorityCache(deps.Store, rowAcc.OwnerUserID, account.ID, deps.RuleVersion))

	var realtimeHealthy atomic.Bool
	var realtimeSeen atomic.Bool
	maint = NewAccountMaintenance(deps.Store, client, deps.Bus, *rowAcc, scheduler, deps.Cfg, func() bool {
		return realtimeHealthy.Load()
	}, log)

	// Load existing tracked groups from DB first so persistent accounts can bring
	// WebIM realtime online immediately without waiting on SyncContactGroups or
	// ListBrokenFIDAssets. Fresh accounts (0 tracked groups) and --once still sync
	// contacts synchronously before collecting.
	if err := scheduler.RefreshGroups(workerCtx); err != nil {
		return OutcomeFailed, err
	}
	groups := scheduler.Groups()
	needSyncContactsNow := runOnce || len(groups) == 0
	if needSyncContactsNow {
		if err := maint.SyncContactGroups(workerCtx); err != nil {
			return OutcomeFailed, err
		}
		if err := scheduler.RefreshGroups(workerCtx); err != nil {
			return OutcomeFailed, err
		}
		groups = scheduler.Groups()
	}

	_ = deps.Store.UpdateSessionStatus(workerCtx, account.ID, AccountStatusActive, &generation)
	PublishAccountStatus(workerCtx, deps.Bus, account.ID, true, AccountStatusActive)
	log.Info("session online", "sessionStatus", AccountStatusActive)
	log.Info("tracking groups", "count", len(groups))

	if runOnce {
		if _, err := fidQueue.EnqueueMissingRepairs(workerCtx, account.ID, ""); err != nil {
			log.Warn("failed to enqueue missing fid repairs", "err", err.Error())
		}
		if len(groups) == 0 {
			return OutcomeNoGroups, nil
		}
		if err := RunOneShotCollectionPass(workerCtx, deps, client, groups, fidQueue, log); err != nil {
			if errors.Is(err, weiboclient.ErrAuth) || sess.Expired() {
				_ = deps.Store.UpdateSessionStatus(context.Background(), account.ID, AccountStatusNeedsLogin, &generation)
				return OutcomeNeedsLogin, nil
			}
			_ = deps.Store.UpdateSessionStatus(context.Background(), account.ID, AccountStatusDegraded, &generation)
			return OutcomeFailed, err
		}
		if workerCtx.Err() != nil {
			return OutcomeInterrupted, nil
		}
		return OutcomeCollected, nil
	}

	// Install full watchdog before startup collection so heartbeats run immediately.
	// Heavy housekeeping sweeps run in a single-flight background goroutine so DB I/O
	// stalls can never block account lease renewal.
	var sweepInFlight sync.Mutex
	sweepActive := false
	triggerHousekeepingSweeps := func() {
		if workerCtx.Err() != nil {
			return
		}
		sweepInFlight.Lock()
		if sweepActive {
			sweepInFlight.Unlock()
			return
		}
		sweepActive = true
		watchdogWG.Add(1)
		sweepInFlight.Unlock()

		go func() {
			defer watchdogWG.Done()
			defer func() {
				sweepInFlight.Lock()
				sweepActive = false
				sweepInFlight.Unlock()
			}()
			_, _ = SweepDurationExpiredJobs(workerCtx, deps.Store, deps.Bus, account.ID)
			_, _ = SweepClockSkewedJobs(workerCtx, deps.Store, deps.Bus, account.ID)
			_, _ = ReconcileOpenGapCatchups(workerCtx, deps.Store, deps.Bus, account.ID, deps.Cfg.QueryCount, log)
		}()
	}

	watchdogMu.Lock()
	watchdogFn = func() {
		PublishAccountStatus(workerCtx, deps.Bus, account.ID, true, gov.SessionStatus())
		if !renewLease("watchdog") {
			return
		}
		extReq, _ := deps.Store.ConsumeExternalRequests(workerCtx, leaseKey)
		gov.RecordExternalRequests(extReq)
		snap := gov.Snapshot()
		touchRT := realtimeSeen.Swap(false)
		countersObj := map[string]any{
			"requests": snap.Counters,
			"metrics":  snap.Metrics,
		}
		if herr := deps.Store.UpsertHeartbeat(workerCtx, leaseKey, owner, snap.SessionStatus, string(snap.BreakerState), touchRT, maint.LastSuccessfulPollAt(), snap.RequestsLastMin, countersObj); herr != nil && touchRT {
			realtimeSeen.Store(true)
		}
		_ = deps.Store.UpdateSessionStatus(workerCtx, account.ID, snap.SessionStatus, &generation)
		triggerHousekeepingSweeps()
	}
	watchdogMu.Unlock()

	if deps.Cfg.RealtimeEnabled {
		log.Info("starting realtime listener in background")
		realtimeWG.Add(1)
		go func() {
			defer realtimeWG.Done()
			ConsumePush(workerCtx, deps.Store, client, scheduler, deps.Bus, fidQueue, *rowAcc,
				func() { realtimeSeen.Store(true) },
				func(h bool) { realtimeHealthy.Store(h) },
				log,
			)
		}()
	}

	if !needSyncContactsNow {
		maint.StartBackgroundContactSync(workerCtx, "startup")
	}
	// Run broken-FID repair scan asynchronously after WebIM realtime has started so
	// large message_assets scans never delay WebIM connection or red-packet delivery.
	realtimeWG.Add(1)
	go func() {
		defer realtimeWG.Done()
		if _, rerr := fidQueue.EnqueueMissingRepairs(workerCtx, account.ID, ""); rerr != nil && workerCtx.Err() == nil {
			log.Warn("failed to enqueue missing fid repairs", "err", rerr.Error())
		}
	}()

	if err := RunStartupCollectionPass(workerCtx, deps, client, groups, fidQueue, log); err != nil {
		return OutcomeFailed, err
	}
	maint.StartBackgroundDMSync(workerCtx, 10, 30)
	if !leaseHeld.Load() || workerCtx.Err() != nil {
		return OutcomeInterrupted, nil
	}

	hctx := HistoryQuantumContext{
		Store:          deps.Store,
		Client:         client,
		Bus:            deps.Bus,
		Account:        *rowAcc,
		FIDQueue:       fidQueue,
		Owner:          owner,
		CatchupRangeMS: deps.Cfg.CatchupIntervalMSRange,
		Log:            log,
	}
	cctx := CommandQuantumContext{
		Store:        deps.Store,
		Client:       client,
		Bus:          deps.Bus,
		Account:      *rowAcc,
		FIDQueue:     fidQueue,
		Owner:        owner,
		Log:          log,
		DefaultCount: deps.Cfg.QueryCount,
	}

	preferPost := false
	for workerCtx.Err() == nil && leaseHeld.Load() && !sess.Expired() {
		quantum := "idle"
		// Fair prioritized quantum: canceling history -> commands/post-reads -> active history.
		hctx.OnlyCanceling = true
		if st, qerr := RunHistoryJobQuantum(workerCtx, hctx); qerr == nil && st == "processed" {
			quantum = "processed"
		} else {
			var res string
			if preferPost {
				res, _ = RunPostRead(workerCtx, deps.Store, client, account.ID, rowAcc.OwnerUserID)
				if res != "processed" {
					res, _ = RunCommandQuantum(workerCtx, cctx)
				}
			} else {
				res, _ = RunCommandQuantum(workerCtx, cctx)
				if res != "processed" {
					res, _ = RunPostRead(workerCtx, deps.Store, client, account.ID, rowAcc.OwnerUserID)
				}
			}
			preferPost = !preferPost
			if res == "processed" {
				quantum = "processed"
			} else if !gov.ShouldPauseBackgroundWork() {
				hctx.OnlyCanceling = false
				if st, qerr := RunHistoryJobQuantum(workerCtx, hctx); qerr == nil && st == "processed" {
					quantum = "processed"
				}
			}
		}

		if workerCtx.Err() != nil || !leaseHeld.Load() {
			break
		}
		maint.RunPass(workerCtx)

		pause := time.Second
		if quantum == "processed" {
			pause = 200 * time.Millisecond
		}
		weiboclient.SleepContext(workerCtx, pause)
	}
	return OutcomeInterrupted, nil
}
