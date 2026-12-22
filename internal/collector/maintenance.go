package collector

import (
	"cmp"
	"context"
	"errors"
	"log/slog"
	"math/rand/v2"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"weibogroup/internal/realtime"
	"weibogroup/internal/weiboclient"
	"weibogroup/internal/workerconfig"
)

const hostSuspendMinDrift = 2 * time.Minute

type AccountMaintenance struct {
	store             *Store
	client            *WeiboClient
	bus               *realtime.Bus
	account           RuntimeAccount
	scheduler         *LatestScheduler
	cfg               workerconfig.Application
	fallbackPollMode  string
	isRealtimeHealthy func() bool
	log               *slog.Logger

	pollInterval        time.Duration
	contactSyncInterval time.Duration
	refreshInterval     time.Duration
	outageThreshold     time.Duration

	nextPollAt      time.Time
	nextContactAt   time.Time
	nextRefreshAt   time.Time
	lastPollOkMu    sync.Mutex
	lastPollOkAt    *int64
	lastPollOkMono  time.Time
	prevWall        time.Time
	prevMono        time.Time
	resumePending   bool
	refreshInFlight sync.Mutex
	refreshActive   bool
	refreshWG       sync.WaitGroup
	contactInFlight sync.Mutex
	contactActive   bool
	contactWG       sync.WaitGroup
	contactMu       sync.Mutex
	dmInFlight      sync.Mutex
	dmActive        bool
	dmWG            sync.WaitGroup
}

func resolveRefreshInterval() time.Duration {
	if raw := strings.TrimSpace(os.Getenv("WEIBO_COOKIE_REFRESH_INTERVAL_MS")); raw != "" {
		if ms, err := strconv.ParseInt(raw, 10, 64); err == nil && ms >= 60_000 {
			return time.Duration(ms) * time.Millisecond
		}
	}
	return 20 * time.Minute
}

func resolveFallbackPollMode() string {
	if os.Getenv("WEIBO_FALLBACK_POLL_MODE") == "on-anomaly" {
		return "on-anomaly"
	}
	return "periodic"
}

func NewAccountMaintenance(
	store *Store,
	client *WeiboClient,
	bus *realtime.Bus,
	account RuntimeAccount,
	scheduler *LatestScheduler,
	cfg workerconfig.Application,
	isRealtimeHealthy func() bool,
	log *slog.Logger,
) *AccountMaintenance {
	now := time.Now()
	pollIv := time.Duration(cfg.PollIntervalMS) * time.Millisecond
	if pollIv < time.Second {
		pollIv = time.Second
	}
	contactIv := time.Duration(cfg.ContactSyncIntervalMS) * time.Millisecond
	if contactIv < time.Minute {
		contactIv = 15 * time.Minute
	}
	refreshIv := resolveRefreshInterval()
	outage := max(3*pollIv, 10*time.Minute)
	m := &AccountMaintenance{
		store:               store,
		client:              client,
		bus:                 bus,
		account:             account,
		scheduler:           scheduler,
		cfg:                 cfg,
		fallbackPollMode:    resolveFallbackPollMode(),
		isRealtimeHealthy:   isRealtimeHealthy,
		log:                 log,
		pollInterval:        pollIv,
		contactSyncInterval: contactIv,
		refreshInterval:     refreshIv,
		outageThreshold:     outage,
		nextPollAt:          now.Add(pollIv),
		nextContactAt:       now.Add(contactIv),
		lastPollOkMono:      now,
		prevWall:            now,
		prevMono:            now,
	}
	m.nextRefreshAt = now.Add(m.nextRefreshDelay())
	return m
}

func (m *AccountMaintenance) nextRefreshDelay() time.Duration {
	// Randomize between 0.75x and 1.50x of base interval (15-30m for 20m default).
	factor := 0.75 + rand.Float64()*0.75
	return time.Duration(float64(m.refreshInterval) * factor)
}

func (m *AccountMaintenance) LastSuccessfulPollAt() *int64 {
	m.lastPollOkMu.Lock()
	defer m.lastPollOkMu.Unlock()
	if m.lastPollOkAt == nil {
		return nil
	}
	v := *m.lastPollOkAt
	return &v
}

func (m *AccountMaintenance) setLastSuccessfulPoll(epoch *int64, mono time.Time) {
	m.lastPollOkMu.Lock()
	defer m.lastPollOkMu.Unlock()
	if epoch != nil {
		v := *epoch
		m.lastPollOkAt = &v
	}
	m.lastPollOkMono = mono
}

func (m *AccountMaintenance) SyncContactGroups(ctx context.Context) error {
	m.log.Info("syncing contact groups")
	raw, err := m.client.QueryContacts(ctx, 200)
	if err != nil {
		return err
	}
	root := weiboclient.Object(raw)
	contacts, ok := root["contacts"].([]any)
	if !ok {
		m.log.Warn("contacts response missing or malformed")
		return nil
	}
	seen := make(map[string]struct{})
	count := 0
	for _, c := range contacts {
		cm := weiboclient.Object(c)
		user := weiboclient.Object(cm["user"])
		if user == nil {
			continue
		}
		tp := asIntPtr(user["type"])
		if tp == nil || *tp != 2 {
			continue
		}
		gid := cmp.Or(asStr(user["idstr"]), asStr(user["id"]))
		name := cmp.Or(asStr(user["name"]), asStr(user["screen_name"]))
		if gid == "" || name == "" {
			continue
		}
		seen[gid] = struct{}{}
		if err := m.store.UpsertGroup(ctx, m.account.ID, gid, name, user, false); err != nil {
			return err
		}
		count++
	}

	// Best-effort join_groups supplement from WeiboChatDesk discovery pattern.
	if joinedRaw, jerr := m.client.QueryJoinGroups(ctx); jerr == nil {
		if jMap := weiboclient.Object(joinedRaw); jMap != nil {
			if jList, ok := jMap["join_groups"].([]any); ok {
				for _, item := range jList {
					jm := weiboclient.Object(item)
					if jm == nil {
						continue
					}
					gid := cmp.Or(asStr(jm["id"]), asStr(jm["gid"]), asStr(jm["group_id"]))
					name := cmp.Or(asStr(jm["name"]), asStr(jm["screen_name"]))
					if !IsMessageID(gid) || name == "" {
						continue
					}
					if _, exists := seen[gid]; exists {
						continue
					}
					seen[gid] = struct{}{}
					if err := m.store.UpsertGroup(ctx, m.account.ID, gid, name, jm, false); err != nil {
						return err
					}
					count++
				}
			}
		}
	}

	pruned, err := m.store.PruneNonGroupConversations(ctx, m.account.ID)
	if err != nil {
		return err
	}
	dmThreads := ParseDirectMessageContacts(m.account.ID, raw)
	unfollowedCount := 0
	if unfollowedRaw, uErr := m.client.QueryUnfollowedContacts(ctx, 100); uErr != nil {
		m.log.Debug("unfollowed DM contacts fetch skipped", "err", uErr.Error())
	} else if unfollowedThreads := ParseUnfollowedDirectMessageContacts(m.account.ID, unfollowedRaw); len(unfollowedThreads) > 0 {
		seenDM := make(map[string]struct{}, len(dmThreads))
		for _, th := range dmThreads {
			seenDM[th.PeerUID] = struct{}{}
		}
		for _, th := range unfollowedThreads {
			if _, exists := seenDM[th.PeerUID]; !exists {
				seenDM[th.PeerUID] = struct{}{}
				dmThreads = append(dmThreads, th)
				unfollowedCount++
			}
		}
	}
	if len(dmThreads) > 0 {
		if dmErr := m.store.UpsertDirectMessageThreads(ctx, m.account.ID, dmThreads); dmErr != nil {
			m.log.Warn("DM contact thread upsert failed", "err", dmErr.Error())
		}
	}
	m.log.Info("contact groups synced", "groupCount", count, "dmContacts", len(dmThreads), "unfollowedDmContacts", unfollowedCount, "pruned", pruned)
	return nil
}

func (m *AccountMaintenance) refreshContactsWithRetry(ctx context.Context, reason string) {
	if err := m.SyncContactGroups(ctx); err != nil {
		m.contactMu.Lock()
		m.nextContactAt = time.Now().Add(min(m.contactSyncInterval, time.Minute))
		m.contactMu.Unlock()
		m.log.Warn("contact group sync failed; scheduled retry", "reason", reason, "err", err.Error())
		return
	}
	m.contactMu.Lock()
	m.nextContactAt = time.Now().Add(m.contactSyncInterval)
	m.contactMu.Unlock()
	if m.scheduler != nil && ctx.Err() == nil {
		if rerr := m.scheduler.RefreshGroups(ctx); rerr != nil && ctx.Err() == nil {
			m.log.Warn("group list refresh after contact sync failed", "reason", reason, "err", rerr.Error())
		}
	}
}

func (m *AccountMaintenance) isContactSyncDue(now time.Time) bool {
	m.contactMu.Lock()
	defer m.contactMu.Unlock()
	return !now.Before(m.nextContactAt)
}

// StartBackgroundContactSync runs SyncContactGroups and refreshes the scheduler's
// tracked group cache in a single-flight background goroutine so startup and
// fallback group polls are never blocked by contact/DM thread discovery.
func (m *AccountMaintenance) StartBackgroundContactSync(ctx context.Context, reason string) {
	if ctx.Err() != nil {
		return
	}
	m.contactInFlight.Lock()
	if m.contactActive {
		m.contactInFlight.Unlock()
		return
	}
	m.contactActive = true
	m.contactWG.Add(1)
	m.contactInFlight.Unlock()

	go func() {
		defer m.contactWG.Done()
		defer func() {
			m.contactInFlight.Lock()
			m.contactActive = false
			m.contactInFlight.Unlock()
		}()
		m.refreshContactsWithRetry(ctx, reason)
	}()
}

func (m *AccountMaintenance) RunPass(ctx context.Context) {
	now := time.Now()
	monoStep := now.Sub(m.prevMono)
	// Wall vs monotonic suspend heuristic (Go time.Time carries both wall & mono).
	wallNow := now.Round(0)
	wallPrev := m.prevWall.Round(0)
	wallStep := wallNow.Sub(wallPrev)
	drift := wallStep - monoStep
	if drift > hostSuspendMinDrift {
		m.resumePending = true
		m.log.Warn("host suspend/resume detected; latest gap recovery queued", "suspendedMs", drift.Milliseconds())
	}
	m.prevMono = now
	m.prevWall = now

	gov := m.client.Governor
	if m.resumePending && (gov == nil || !gov.ShouldPauseBackgroundWork()) {
		m.log.Info("resume recovery triggered")
		m.StartBackgroundContactSync(ctx, "resume-recovery")
		if err := m.scheduler.TriggerAll(ctx, "resume-recovery", true); err != nil {
			m.log.Warn("resume recovery snapshot failed; will retry", "err", err.Error())
		} else {
			ep, _ := m.store.CurrentEpoch(ctx)
			m.setLastSuccessfulPoll(&ep, time.Now())
			m.resumePending = false
			m.nextPollAt = now.Add(m.pollInterval)
		}
	}

	if !m.resumePending && !now.Before(m.nextPollAt) {
		m.nextPollAt = now.Add(m.pollInterval)
		if gov == nil || !gov.ShouldPauseBackgroundWork() {
			contactDue := m.isContactSyncDue(now)
			m.lastPollOkMu.Lock()
			outageDur := now.Sub(m.lastPollOkMono)
			m.lastPollOkMu.Unlock()
			outageCapture := outageDur >= m.outageThreshold
			skipHealthy := m.fallbackPollMode == "on-anomaly" &&
				m.isRealtimeHealthy != nil && m.isRealtimeHealthy() && !outageCapture
			if skipHealthy {
				m.setLastSuccessfulPoll(nil, now)
			} else {
				m.log.Info("fallback poll triggered")
				if err := m.scheduler.TriggerAll(ctx, "fallback-timer", outageCapture); err == nil {
					if outageCapture {
						m.log.Warn("acquisition outage exceeded threshold; recovery session captured", "outageMs", outageDur.Milliseconds())
					}
					ep, _ := m.store.CurrentEpoch(ctx)
					m.setLastSuccessfulPoll(&ep, time.Now())
				}
			}
			// Run contact and DM syncing asynchronously after group polling so
			// discovery/DM REST calls never delay fallback group polls or red-packet discovery.
			if contactDue {
				m.StartBackgroundContactSync(ctx, "fallback-timer")
			}
			m.StartBackgroundDMSync(ctx, 15, 30)
		}
	}

	shouldProbe := gov != nil && gov.ShouldProbe()
	refreshDue := !now.Before(m.nextRefreshAt) && (gov == nil || !gov.ShouldPauseBackgroundWork())
	if ctx.Err() == nil && (shouldProbe || refreshDue) {
		if shouldProbe && gov != nil {
			err := gov.ExecuteProbe(ctx, func() error {
				if _, verr := m.client.Verify(ctx); verr != nil {
					if errors.Is(verr, weiboclient.ErrAuth) && m.client.Session != nil && m.client.Session.Jar().HasSSOCookies() {
						m.log.Info("identity probe returned auth error; attempting HTTP SSO cookie refresh")
						res, rerr := m.client.Refresh(ctx, weiboclient.RefreshRecovery)
						if rerr == nil && res != nil {
							m.log.Info("session recovered via HTTP SSO cookie refresh",
								"diffAdded", res.CookieDiff.Added,
								"diffChanged", res.CookieDiff.Changed,
								"diffExtended", res.CookieDiff.Extended,
								"wbpsessExpiresAt", res.WbpsessExpiresAt,
							)
							return nil
						}
						if rerr != nil {
							m.log.Warn("HTTP SSO cookie refresh failed during probe", "err", rerr.Error())
							return rerr
						}
					}
					return verr
				}
				return nil
			})
			if err != nil {
				m.log.Warn("account identity probe failed", "sessionStatus", gov.SessionStatus(), "err", err.Error())
				m.recoverMalformedProbe(ctx, err)
			}
		} else if refreshDue {
			m.nextRefreshAt = now.Add(m.nextRefreshDelay())
			m.startBackgroundCookieRefresh(ctx)
		}

		if gov != nil {
			status := gov.SessionStatus()
			gen := m.account.SessionGeneration
			_ = m.store.UpdateSessionStatus(ctx, m.account.ID, status, &gen)
			PublishAccountStatus(ctx, m.bus, m.account.ID, true, status)
		}
	}
}

func (m *AccountMaintenance) recoverMalformedProbe(ctx context.Context, probeErr error) {
	gov := m.client.Governor
	if gov == nil || !errors.Is(probeErr, weiboclient.ErrMalformed) || gov.SessionStatus() == AccountStatusNeedsLogin {
		return
	}
	tok := gov.BeginSessionRecovery()
	if tok == nil {
		return
	}
	res, err := m.client.Refresh(ctx, weiboclient.RefreshRecovery)
	if err != nil {
		if errors.Is(err, weiboclient.ErrAuth) {
			gov.RecordConfirmedAuthFailure()
			return
		}
		gov.RecordProbeRecoveryFailure(tok)
		return
	}
	primaryMap := weiboclient.Object(res.Primary)
	if prof := weiboclient.Object(primaryMap["profile"]); prof == nil || asStr(prof["id"]) == "" {
		gov.RecordProbeRecoveryFailure(tok)
		return
	}
	if gov.RecoverSession(tok) {
		m.log.Info("governor session recovered via HTTP cookie refresh", "sessionStatus", gov.SessionStatus())
	}
}

func (m *AccountMaintenance) startBackgroundCookieRefresh(ctx context.Context) {
	m.refreshInFlight.Lock()
	if m.refreshActive {
		m.refreshInFlight.Unlock()
		return
	}
	m.refreshActive = true
	m.refreshWG.Add(1)
	m.refreshInFlight.Unlock()

	go func() {
		defer m.refreshWG.Done()
		defer func() {
			m.refreshInFlight.Lock()
			m.refreshActive = false
			m.refreshInFlight.Unlock()
		}()
		var res *weiboclient.RefreshResult
		op := func() error {
			r, err := m.client.Refresh(ctx, weiboclient.RefreshPeriodic)
			res = r
			return err
		}
		if err := m.client.exec(ctx, ClassJob, false, op); err != nil {
			if ctx.Err() == nil {
				m.log.Warn("periodic HTTP cookie refresh failed", "err", err.Error())
			}
			return
		}
		if res != nil && res.Refreshed {
			m.log.Info("session cookies refreshed via HTTP",
				"browsedPosts", res.BrowsedPosts,
				"diffAdded", res.CookieDiff.Added,
				"diffChanged", res.CookieDiff.Changed,
				"diffExtended", res.CookieDiff.Extended,
				"wbpsessExpiresAt", res.WbpsessExpiresAt,
			)
		} else if res != nil {
			m.log.Info("periodic HTTP cookie refresh completed (no cookie changes)",
				"browsedPosts", res.BrowsedPosts,
				"wbpsessExpiresAt", res.WbpsessExpiresAt,
			)
		}
	}()
}

func (m *AccountMaintenance) StartBackgroundDMSync(ctx context.Context, maxThreads, pageCount int) {
	if ctx.Err() != nil {
		return
	}
	m.dmInFlight.Lock()
	if m.dmActive {
		m.dmInFlight.Unlock()
		return
	}
	m.dmActive = true
	m.dmWG.Add(1)
	m.dmInFlight.Unlock()

	go func() {
		defer m.dmWG.Done()
		defer func() {
			m.dmInFlight.Lock()
			m.dmActive = false
			m.dmInFlight.Unlock()
		}()
		SyncDueDirectMessages(ctx, m.store, m.client, m.account.ID, maxThreads, pageCount, m.log)
	}()
}

func (m *AccountMaintenance) Stop() {
	m.refreshWG.Wait()
	m.contactWG.Wait()
	m.dmWG.Wait()
}
