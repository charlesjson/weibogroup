package collector

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"path/filepath"
	"time"

	"weibogroup/internal/weiboclient"
	"weibogroup/internal/workerconfig"
)

// RunOnboardingLoop polls account_onboarding_sessions and drives owner-scoped
// Weibo QR logins directly in-process via weiboclient.Session.
func RunOnboardingLoop(
	ctx context.Context,
	store *Store,
	cfg workerconfig.Application,
	sessionFactory func() *weiboclient.Session,
	onReady func(ctx context.Context, accountID string),
	log *slog.Logger,
) {
	if sessionFactory == nil {
		sessionFactory = func() *weiboclient.Session { return weiboclient.NewSession(nil, nil) }
	}
	for ctx.Err() == nil {
		if err := store.ExpireStaleOnboarding(ctx, 240); err == nil {
			task, cerr := store.ClaimNextPendingOnboarding(ctx)
			if cerr != nil {
				log.Warn("onboarding claim failed", "err", cerr.Error())
			} else if task != nil {
				accountID, derr := driveQR(ctx, store, cfg, sessionFactory(), task)
				if derr != nil {
					if derr.Error() == "QR_EXPIRED" {
						st := "expired"
						empty := ""
						_ = store.UpdateOnboardingStatus(ctx, task.ID, st, &empty, nil, nil)
						continue
					}
					reason := classifyOnboardingError(derr)
					st := "failed"
					empty := ""
					_ = store.UpdateOnboardingStatus(ctx, task.ID, st, &empty, nil, &reason)
					log.Warn("QR login failed", "id", task.ID, "reason", reason, "err", derr.Error())
				} else if accountID != "" && onReady != nil {
					onReady(ctx, accountID)
				}
			}
		} else {
			log.Warn("onboarding loop database error", "err", err.Error())
		}
		if !weiboclient.SleepContext(ctx, 2*time.Second) {
			return
		}
	}
}

func classifyOnboardingError(err error) string {
	if errors.Is(err, weiboclient.ErrRisk) {
		return "MANUAL_VERIFICATION"
	}
	switch err.Error() {
	case "UID_TAKEN", "UID_MISMATCH", "USE_RESCAN", "ACCOUNT_BUSY":
		return err.Error()
	default:
		return "QR_UNAVAILABLE"
	}
}

func driveQR(ctx context.Context, store *Store, cfg workerconfig.Application, sess *weiboclient.Session, task *OnboardingSession) (string, error) {
	if task.Mode != "qr" {
		return "", errors.New("QR_REQUIRED")
	}
	initRes, err := sess.QR(ctx, true)
	if err != nil {
		return "", err
	}
	initMap := weiboclient.Object(initRes)
	img, _ := initMap["image"].(string)
	if asStr(initMap["state"]) != "awaiting_scan" || img == "" {
		return "", errors.New("QR_UNAVAILABLE")
	}
	deadline := time.Now().Add(90 * time.Second)
	expUnix := deadline.Unix()
	_ = store.UpdateOnboardingStatus(ctx, task.ID, "awaiting_scan", &img, &expUnix, nil)

	for time.Now().Before(deadline) && weiboclient.SleepContext(ctx, 2200*time.Millisecond) {
		st, gerr := store.GetOnboardingSessionStatus(ctx, task.ID, task.OwnerUserID)
		if gerr != nil || (st != "awaiting_scan" && st != "awaiting_confirm") {
			return "", nil
		}
		chk, err := sess.QR(ctx, false)
		if err != nil {
			return "", err
		}
		chkMap := weiboclient.Object(chk)
		state := asStr(chkMap["state"])
		if ctx.Err() != nil || !time.Now().Before(deadline) || state == "expired" {
			break
		}
		if state == "confirmed" {
			primary := chkMap["primary"]
			pMap := weiboclient.Object(primary)
			prof := weiboclient.Object(pMap["profile"])
			uid := asStr(prof["id"])
			screenName := cmp.Or(asStr(prof["screen_name"]), asStr(prof["name"]))
			avatarURL := asStr(prof["profileImageUrl"])
			label := cmp.Or(task.Label, screenName, uid)
			profDir := filepath.Join(cfg.ProfilesRootDir, uid)
			cookiesBytes, _ := json.Marshal(chkMap["cookies"])
			ok, savedAccID, cerr := store.CompleteQROnboarding(
				ctx, task.ID, task.OwnerUserID, uid, label, profDir, screenName, avatarURL, primary, string(cookiesBytes),
			)
			if cerr != nil {
				return "", cerr
			}
			if ok {
				if task.TargetAccountID != "" {
					return task.TargetAccountID, nil
				}
				return savedAccID, nil
			}
			empty := ""
			_ = store.UpdateOnboardingStatus(ctx, task.ID, "expired", &empty, nil, nil)
			return "", nil
		}
		if state != "" && state != st {
			empty := ""
			_ = store.UpdateOnboardingStatus(ctx, task.ID, state, &empty, nil, nil)
		}
	}
	empty := ""
	_ = store.UpdateOnboardingStatus(ctx, task.ID, "expired", &empty, nil, nil)
	return "", nil
}
