package collector

import (
	"cmp"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/lib/pq"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"weibogroup/internal/models"
	"weibogroup/internal/msgtype"
	"weibogroup/internal/pgnotify"
	"weibogroup/internal/workerconfig"
)

const nowEpochExpr = `extract(epoch from clock_timestamp())::int`

// Store provides all PostgreSQL operations required by the collector runtime.
type Store struct {
	orm  *gorm.DB
	inTx bool
}

func NewStore(db *sql.DB) *Store {
	var orm *gorm.DB
	if db != nil {
		orm, _ = workerconfig.OpenGorm(db)
	}
	return &Store{orm: orm}
}

func (s *Store) gdb(ctx context.Context) *gorm.DB {
	return s.orm.WithContext(ctx)
}

func (s *Store) withTx(ctx context.Context, fn func(txStore *Store) error) error {
	return s.orm.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		return fn(&Store{orm: tx, inTx: true})
	})
}

func (s *Store) runInTx(ctx context.Context, fn func(txStore *Store) error) error {
	if s.inTx {
		return fn(s)
	}
	return s.withTx(ctx, fn)
}

func nullIfEmpty(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func nullPtr[T any](p *T) any {
	if p == nil {
		return nil
	}
	return *p
}

func strPtrIfNonEmpty(s string) *string {
	if s == "" {
		return nil
	}
	v := s
	return &v
}

type userUpsertRow struct {
	AccountID  string  `gorm:"column:account_id;primaryKey"`
	UID        string  `gorm:"column:uid;primaryKey"`
	ScreenName *string `gorm:"column:screen_name"`
	ProfileURL *string `gorm:"column:profile_url"`
	AvatarURL  *string `gorm:"column:avatar_url"`
	RawJSON    []byte  `gorm:"column:raw_json;type:jsonb"`
	UpdatedAt  int64   `gorm:"column:updated_at"`
}

func (userUpsertRow) TableName() string { return "users" }

// ── Accounts & Leases ────────────────────────────────────────────────────────

func (s *Store) ListEnabledAccounts(ctx context.Context, collectibleOnly bool) ([]RuntimeAccount, error) {
	q := s.gdb(ctx).Model(&models.Account{}).
		Where("enabled = 1 AND archived_at IS NULL")
	if collectibleOnly {
		q = q.Where("session_status <> 'needs-login'")
	}
	var out []RuntimeAccount
	err := q.Select(`account_id AS id, owner_user_id, COALESCE(NULLIF(config_id, ''), account_id) AS config_id,
		session_generation, COALESCE(NULLIF(screen_name, ''), NULLIF(label, ''), account_id) AS label,
		COALESCE(NULLIF(screen_name, ''), '') AS screen_name, profile_dir, COALESCE(uid, '') AS uid,
		COALESCE(cookies_json, '') AS cookies_json, session_status, enabled = 1 AS enabled`).
		Order("COALESCE(display_order, 2147483647), account_id").
		Scan(&out).Error
	return out, err
}

func (s *Store) GetAccount(ctx context.Context, accountID, owner string) (*RuntimeAccount, error) {
	q := s.gdb(ctx).Model(&models.Account{}).
		Where("account_id = ? AND archived_at IS NULL", accountID)
	if owner != "" {
		q = q.Where("owner_user_id = ?", owner)
	}
	var a RuntimeAccount
	err := q.Select(`account_id AS id, owner_user_id, COALESCE(NULLIF(config_id, ''), account_id) AS config_id,
		session_generation, COALESCE(label, '') AS label, COALESCE(screen_name, '') AS screen_name,
		profile_dir, COALESCE(uid, '') AS uid, COALESCE(cookies_json, '') AS cookies_json,
		session_status, enabled = 1 AS enabled`).
		Take(&a).Error
	if models.IsNotFound(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &a, nil
}

func (s *Store) AccountForVerifiedUID(ctx context.Context, uid string) (accountID, ownerUserID string, ok bool, err error) {
	var row struct {
		AccountID   string `gorm:"column:account_id"`
		OwnerUserID string `gorm:"column:owner_user_id"`
	}
	err = s.gdb(ctx).Model(&models.Account{}).
		Where("archived_at IS NULL AND COALESCE(NULLIF(uid, ''), account_id) = ?", uid).
		Select("account_id, owner_user_id").
		Take(&row).Error
	if models.IsNotFound(err) {
		return "", "", false, nil
	}
	if err != nil {
		return "", "", false, err
	}
	return row.AccountID, row.OwnerUserID, true, nil
}

func (s *Store) AcquireAccountLease(ctx context.Context, leaseKey, owner string, ttlSec int) (bool, error) {
	if ttlSec < 1 {
		ttlSec = DefaultLeaseTTLSec
	}
	res := s.gdb(ctx).Table(models.AccountLease{}.TableName()).Clauses(clause.OnConflict{
		Columns: []clause.Column{{Name: "account_id"}},
		DoUpdates: clause.Assignments(map[string]any{
			"owner":       gorm.Expr("excluded.owner"),
			"expires_at":  gorm.Expr("excluded.expires_at"),
			"acquired_at": gorm.Expr("excluded.acquired_at"),
			"updated_at":  gorm.Expr("excluded.updated_at"),
		}),
		Where: clause.Where{Exprs: []clause.Expression{
			clause.Expr{SQL: "account_leases.expires_at <= " + nowEpochExpr + " OR account_leases.owner = excluded.owner"},
		}},
	}).Create(map[string]any{
		"account_id":  leaseKey,
		"owner":       owner,
		"expires_at":  gorm.Expr(nowEpochExpr+" + ?", ttlSec),
		"acquired_at": gorm.Expr(nowEpochExpr),
		"updated_at":  gorm.Expr(nowEpochExpr),
	})
	if res.Error != nil {
		return false, res.Error
	}
	return res.RowsAffected > 0, nil
}

func (s *Store) RenewAccountLease(ctx context.Context, leaseKey, owner string, ttlSec int) (bool, error) {
	if ttlSec < 1 {
		ttlSec = DefaultLeaseTTLSec
	}
	res := s.gdb(ctx).Model(&models.AccountLease{}).
		Where("account_id = ? AND owner = ? AND expires_at > "+nowEpochExpr, leaseKey, owner).
		Updates(map[string]any{
			"expires_at": gorm.Expr(nowEpochExpr+" + ?", ttlSec),
			"updated_at": gorm.Expr(nowEpochExpr),
		})
	if res.Error != nil {
		return false, res.Error
	}
	return res.RowsAffected > 0, nil
}

func (s *Store) ReleaseAccountLease(ctx context.Context, leaseKey, owner string) error {
	return s.gdb(ctx).Where("account_id = ? AND owner = ?", leaseKey, owner).Delete(&models.AccountLease{}).Error
}

func (s *Store) RefreshVerifiedProfile(ctx context.Context, accountID, owner, uid string, primary any, generation int) (bool, error) {
	pMap, _ := primary.(map[string]any)
	prof, _ := pMap["profile"].(map[string]any)
	screenName := asStr(prof["screen_name"])
	if screenName == "" {
		screenName = asStr(prof["name"])
	}
	avatarURL := asStr(prof["profileImageUrl"])
	rawBytes, _ := json.Marshal(primary)
	res := s.gdb(ctx).Model(&models.Account{}).
		Where("account_id = ? AND owner_user_id = ? AND enabled = 1 AND session_generation = ? AND archived_at IS NULL", accountID, owner, generation).
		Updates(map[string]any{
			"uid":         uid,
			"screen_name": nullIfEmpty(screenName),
			"avatar_url":  nullIfEmpty(avatarURL),
			"raw_json":    string(rawBytes),
			"updated_at":  gorm.Expr(nowEpochExpr),
		})
	if res.Error != nil {
		return false, res.Error
	}
	return res.RowsAffected == 1, nil
}

func (s *Store) RotateCookies(ctx context.Context, accountID, owner string, previous *string, next string, generation int, leaseKey, leaseOwner string) (bool, error) {
	leaseSub := s.gdb(ctx).Session(&gorm.Session{NewDB: true}).
		Model(&models.AccountLease{}).
		Select("1").
		Where("account_id = ? AND owner = ? AND expires_at > "+nowEpochExpr, leaseKey, leaseOwner)
	q := s.gdb(ctx).Model(&models.Account{}).
		Where("account_id = ? AND owner_user_id = ? AND session_generation = ?", accountID, owner, generation).
		Where("EXISTS (?)", leaseSub)
	if previous == nil {
		q = q.Where("cookies_json IS NULL")
	} else {
		q = q.Where("cookies_json = ?", *previous)
	}
	res := q.Updates(map[string]any{
		"cookies_json": next,
		"updated_at":   gorm.Expr(nowEpochExpr),
	})
	if res.Error != nil {
		return false, res.Error
	}
	return res.RowsAffected == 1, nil
}

func (s *Store) UpdateSessionStatus(ctx context.Context, accountID, status string, generation *int) error {
	q := s.gdb(ctx).Model(&models.Account{}).Where("account_id = ?", accountID)
	if generation != nil {
		q = q.Where("session_generation = ?", *generation)
	}
	return q.Updates(map[string]any{
		"session_status":     status,
		"session_checked_at": gorm.Expr(nowEpochExpr),
		"updated_at":         gorm.Expr(nowEpochExpr),
	}).Error
}

func (s *Store) GetSessionStatus(ctx context.Context, accountID string) (string, error) {
	var st string
	err := s.gdb(ctx).Model(&models.Account{}).Where("account_id = ?", accountID).Select("session_status").Take(&st).Error
	if models.IsNotFound(err) {
		return AccountStatusUnknown, nil
	}
	return st, err
}

// ── Groups & Coverage ────────────────────────────────────────────────────────

func (s *Store) CurrentEpoch(ctx context.Context) (int64, error) {
	var v int64
	err := s.gdb(ctx).Table("pg_catalog.pg_database").Where("datname = current_database()").Select(nowEpochExpr).Take(&v).Error
	return v, err
}

func (s *Store) UpsertGroup(ctx context.Context, accountID, groupID, name string, raw map[string]any, trackedDefault bool) error {
	rawBytes, _ := json.Marshal(raw)
	tracked := 0
	if trackedDefault {
		tracked = 1
	}
	rec := models.Group{
		AccountID: accountID,
		GroupID:   groupID,
		Name:      name,
		Tracked:   tracked,
		RawJSON:   rawBytes,
		UpdatedAt: time.Now().Unix(),
	}
	return s.gdb(ctx).Select("AccountID", "GroupID", "Name", "Tracked", "RawJSON", "UpdatedAt").Clauses(clause.OnConflict{
		Columns: []clause.Column{{Name: "account_id"}, {Name: "group_id"}},
		DoUpdates: clause.Assignments(map[string]any{
			"name":       gorm.Expr("excluded.name"),
			"raw_json":   gorm.Expr("excluded.raw_json"),
			"updated_at": gorm.Expr(nowEpochExpr),
		}),
		Where: clause.Where{Exprs: []clause.Expression{clause.Expr{
			SQL: `groups.name IS DISTINCT FROM excluded.name OR (groups.raw_json - ARRAY['lastChangeTime','show_message_count','position','online_status']::text[]) IS DISTINCT FROM (excluded.raw_json - ARRAY['lastChangeTime','show_message_count','position','online_status']::text[])`,
		}}},
	}).Create(&rec).Error
}

func (s *Store) PruneNonGroupConversations(ctx context.Context, accountID string) (int64, error) {
	res := s.gdb(ctx).Where("account_id = ? AND raw_json IS NOT NULL AND (raw_json->>'type') ~ '^-?[0-9]+$' AND (raw_json->>'type')::int <> 2", accountID).
		Delete(&models.Group{})
	return res.RowsAffected, res.Error
}

func (s *Store) TrackedGroups(ctx context.Context, accountID string) ([]ResolvedGroup, error) {
	var out []ResolvedGroup
	err := s.gdb(ctx).Model(&models.Group{}).
		Where("account_id = ? AND tracked = 1", accountID).
		Select("account_id, group_id AS id, name").
		Order("COALESCE(display_order, 2147483647), name, group_id").
		Scan(&out).Error
	return out, err
}

func (s *Store) GetGroup(ctx context.Context, accountID, groupID string) (*ResolvedGroup, error) {
	var g ResolvedGroup
	err := s.gdb(ctx).Model(&models.Group{}).
		Where("account_id = ? AND group_id = ?", accountID, groupID).
		Select("account_id, group_id AS id, name").
		Take(&g).Error
	if models.IsNotFound(err) {
		return nil, nil
	}
	return &g, err
}

func (s *Store) GetCollectionGroup(ctx context.Context, accountID, groupID, ownerUserID string) (*CollectionGroupState, error) {
	var row struct {
		Tracked int    `gorm:"column:tracked"`
		Name    string `gorm:"column:name"`
	}
	err := s.gdb(ctx).Model(&models.Group{}).
		Joins("JOIN accounts AS a ON a.account_id = groups.account_id").
		Where("groups.account_id = ? AND groups.group_id = ? AND a.owner_user_id = ? AND a.archived_at IS NULL", accountID, groupID, ownerUserID).
		Select("groups.tracked, groups.name").
		Take(&row).Error
	if models.IsNotFound(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &CollectionGroupState{Tracked: row.Tracked == 1, Name: row.Name}, nil
}

func (s *Store) LockCoverageGroup(ctx context.Context, accountID, groupID string) error {
	var gid string
	return s.gdb(ctx).Model(&models.Group{}).
		Clauses(clause.Locking{Strength: "UPDATE"}).
		Where("account_id = ? AND group_id = ?", accountID, groupID).
		Select("group_id").
		Find(&gid).Error
}

func (s *Store) TouchLastPoll(ctx context.Context, accountID, groupID string) error {
	if err := s.gdb(ctx).Model(&models.Group{}).
		Where("account_id = ? AND group_id = ?", accountID, groupID).
		Update("last_poll_at", gorm.Expr(nowEpochExpr)).Error; err != nil {
		return err
	}
	sub := s.gdb(ctx).Model(&models.CrawlSession{}).
		Where("account_id = ? AND group_id = ?", accountID, groupID).
		Order("id DESC").
		Limit(1).
		Select("id")
	return s.gdb(ctx).Model(&models.CrawlSession{}).
		Where("id = (?)", sub).
		Update("last_poll_at", gorm.Expr(nowEpochExpr)).Error
}

func (s *Store) ListSessions(ctx context.Context, accountID, groupID string) ([]CrawlSessionRecord, error) {
	var out []CrawlSessionRecord
	err := s.gdb(ctx).Model(&models.CrawlSession{}).
		Where("account_id = ? AND group_id = ?", accountID, groupID).
		Select("id, account_id, group_id, session_newest, session_oldest, gap_filled_at, last_poll_at, last_history_at").
		Order("id ASC").
		Scan(&out).Error
	return out, err
}

func (s *Store) LatestSession(ctx context.Context, accountID, groupID string) (*CrawlSessionRecord, error) {
	list, err := s.ListSessions(ctx, accountID, groupID)
	if err != nil || len(list) == 0 {
		return nil, err
	}
	rec := list[len(list)-1]
	return &rec, nil
}

func (s *Store) CreateSession(ctx context.Context, accountID, groupID, newest, oldest string) (*CrawlSessionRecord, error) {
	if err := s.LockCoverageGroup(ctx, accountID, groupID); err != nil {
		return nil, err
	}
	if !IsMessageID(newest) || !IsMessageID(oldest) || CompareMID(newest, oldest) < 0 {
		return nil, fmt.Errorf("invalid session range %s..%s", oldest, newest)
	}
	all, err := s.ListSessions(ctx, accountID, groupID)
	if err != nil {
		return nil, err
	}
	var latest *CrawlSessionRecord
	if len(all) > 0 {
		l := all[len(all)-1]
		latest = &l
	}
	isEmpty := latest != nil && latest.SessionNewest == "0" && latest.SessionOldest == "0"
	var prev *CrawlSessionRecord
	if isEmpty {
		for i := len(all) - 1; i >= 0; i-- {
			if IsMessageID(all[i].SessionNewest) && IsMessageID(all[i].SessionOldest) {
				p := all[i]
				prev = &p
				break
			}
		}
	} else {
		prev = latest
	}
	filled := prev == nil || CompareMID(oldest, prev.SessionNewest) <= 0
	if isEmpty {
		gapExpr := gorm.Expr("NULL::int")
		if filled {
			gapExpr = gorm.Expr(nowEpochExpr)
		}
		if err := s.gdb(ctx).Model(&models.CrawlSession{}).Where("id = ?", latest.ID).Updates(map[string]any{
			"session_newest": newest,
			"session_oldest": oldest,
			"gap_filled_at":  gapExpr,
			"updated_at":     gorm.Expr(nowEpochExpr),
		}).Error; err != nil {
			return nil, err
		}
		return s.LatestSession(ctx, accountID, groupID)
	}

	now, err := s.CurrentEpoch(ctx)
	if err != nil {
		return nil, err
	}
	rec := models.CrawlSession{
		AccountID:     accountID,
		GroupID:       groupID,
		SessionNewest: newest,
		SessionOldest: oldest,
		CreatedAt:     now,
		UpdatedAt:     now,
	}
	if filled {
		rec.GapFilledAt = &now
	}
	if err := s.gdb(ctx).Select("AccountID", "GroupID", "SessionNewest", "SessionOldest", "GapFilledAt", "CreatedAt", "UpdatedAt").Create(&rec).Error; err != nil {
		return nil, err
	}
	newID := int64(rec.ID)
	_ = s.pruneOldSessions(ctx, accountID, groupID, 10)
	list, err := s.ListSessions(ctx, accountID, groupID)
	if err != nil {
		return nil, err
	}
	for i := range list {
		if list[i].ID == newID {
			return &list[i], nil
		}
	}
	return nil, fmt.Errorf("created session %d not found", newID)
}

func (s *Store) pruneOldSessions(ctx context.Context, accountID, groupID string, keepCount int) error {
	sessions, err := s.ListSessions(ctx, accountID, groupID)
	if err != nil || len(sessions) <= keepCount {
		return err
	}
	var deepestID int64
	err = s.gdb(ctx).Model(&models.CrawlSession{}).
		Where("account_id = ? AND group_id = ? AND session_oldest <> '0' AND session_newest <> '0'", accountID, groupID).
		Select("id").
		Order(models.MessageIDOrderFor("session_oldest") + " ASC, id ASC").
		Limit(1).
		Take(&deepestID).Error
	if err != nil && !models.IsNotFound(err) {
		return err
	}
	var toDelete []int64
	for i := 0; i < len(sessions)-keepCount; i++ {
		if sessions[i].ID != deepestID && sessions[i].GapFilledAt != nil && sessions[i+1].GapFilledAt != nil {
			toDelete = append(toDelete, sessions[i].ID)
		}
	}
	if len(toDelete) == 0 {
		return nil
	}
	return s.gdb(ctx).Where("id IN ?", toDelete).Delete(&models.CrawlSession{}).Error
}

func (s *Store) FindGaps(ctx context.Context, accountID, groupID string) ([]GapRecord, error) {
	all, err := s.ListSessions(ctx, accountID, groupID)
	if err != nil {
		return nil, err
	}
	var valid []CrawlSessionRecord
	for _, sess := range all {
		if IsMessageID(sess.SessionNewest) && IsMessageID(sess.SessionOldest) {
			valid = append(valid, sess)
		}
	}
	var gaps []GapRecord
	for i := 1; i < len(valid); i++ {
		if valid[i].GapFilledAt == nil {
			gaps = append(gaps, GapRecord{
				SessionID: valid[i].ID,
				CursorMID: valid[i].SessionOldest,
				TargetMID: valid[i-1].SessionNewest,
			})
		}
	}
	return gaps, nil
}

func (s *Store) ListGroupsWithOpenGaps(ctx context.Context, accountID string) ([]string, error) {
	var out []string
	err := s.gdb(ctx).Model(&models.CrawlSession{}).
		Joins("JOIN groups AS g ON g.account_id = crawl_sessions.account_id AND g.group_id = crawl_sessions.group_id").
		Where("crawl_sessions.account_id = ? AND g.tracked = 1 AND crawl_sessions.gap_filled_at IS NULL AND crawl_sessions.session_newest <> '0' AND crawl_sessions.session_oldest <> '0'", accountID).
		Distinct("crawl_sessions.group_id").
		Pluck("crawl_sessions.group_id", &out).Error
	return out, err
}

func (s *Store) RecordLatestPageCoverage(ctx context.Context, accountID, groupID, newest, oldest string, requestCount int) error {
	if err := s.LockCoverageGroup(ctx, accountID, groupID); err != nil {
		return err
	}
	if !IsMessageID(newest) || !IsMessageID(oldest) || CompareMID(newest, oldest) < 0 {
		return fmt.Errorf("invalid range %s..%s", oldest, newest)
	}
	session, err := s.LatestSession(ctx, accountID, groupID)
	if err != nil {
		return err
	}
	if session == nil || (session.SessionNewest == "0" && session.SessionOldest == "0") {
		mat, err := s.CreateSession(ctx, accountID, groupID, newest, oldest)
		if err != nil {
			return err
		}
		if mat != nil && mat.GapFilledAt == nil {
			gaps, err := s.FindGaps(ctx, accountID, groupID)
			if err != nil {
				return err
			}
			for _, g := range gaps {
				if g.SessionID == mat.ID {
					_, err = s.EnqueueCatchupJob(ctx, accountID, groupID, g.CursorMID, g.TargetMID, g.SessionID, requestCount, 0)
					return err
				}
			}
		}
		return nil
	}
	if CompareMID(newest, session.SessionNewest) <= 0 {
		return nil
	}
	if CompareMID(oldest, session.SessionNewest) <= 0 {
		return s.gdb(ctx).Model(&models.CrawlSession{}).Where("id = ?", session.ID).Updates(map[string]any{
			"session_newest": newest,
			"updated_at":     gorm.Expr(nowEpochExpr),
		}).Error
	}
	next, err := s.CreateSession(ctx, accountID, groupID, newest, oldest)
	if err != nil {
		return err
	}
	_, err = s.EnqueueCatchupJob(ctx, accountID, groupID, oldest, session.SessionNewest, next.ID, requestCount, 0)
	return err
}

func (s *Store) RecordHistoryPage(ctx context.Context, accountID, groupID, from, newest, oldest string, count int) error {
	if !IsMessageID(newest) || !IsMessageID(oldest) || CompareMID(newest, oldest) < 0 {
		return fmt.Errorf("invalid history page range %s..%s", oldest, newest)
	}
	if from != "0" && (!IsMessageID(from) || CompareMID(newest, from) > 0) {
		return errors.New("invalid history page cursor")
	}
	if from == "0" {
		if err := s.RecordLatestPageCoverage(ctx, accountID, groupID, newest, oldest, count); err != nil {
			return err
		}
		latest, err := s.LatestSession(ctx, accountID, groupID)
		if err != nil || latest == nil {
			return err
		}
		return s.gdb(ctx).Model(&models.CrawlSession{}).Where("id = ?", latest.ID).
			Update("last_history_at", gorm.Expr(nowEpochExpr)).Error
	}
	fromKey := models.MessageIDOrderKey(from)
	oldestKey := models.MessageIDOrderKey(oldest)
	res := s.gdb(ctx).Model(&models.CrawlSession{}).
		Where("account_id = ? AND group_id = ? AND "+models.MessageIDOrderFor("session_oldest")+" <= ? AND "+models.MessageIDOrderFor("session_newest")+" >= ?",
			accountID, groupID, fromKey, fromKey).
		Updates(map[string]any{
			"session_oldest":  gorm.Expr("CASE WHEN ? < "+models.MessageIDOrderFor("session_oldest")+" THEN ? ELSE session_oldest END", oldestKey, oldest),
			"last_history_at": gorm.Expr(nowEpochExpr),
			"updated_at":      gorm.Expr(nowEpochExpr),
		})
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return errors.New("history cursor no longer belongs to a saved REST interval")
	}
	return nil
}

func (s *Store) UpdateSessionOldest(ctx context.Context, sessionID int64, sessionOldest string) error {
	if !IsMessageID(sessionOldest) {
		return errors.New("invalid history MID")
	}
	oldestKey := models.MessageIDOrderKey(sessionOldest)
	return s.gdb(ctx).Model(&models.CrawlSession{}).Where("id = ?", sessionID).Updates(map[string]any{
		"session_oldest": gorm.Expr("CASE WHEN ? < "+models.MessageIDOrderFor("session_oldest")+" THEN ? ELSE session_oldest END", oldestKey, sessionOldest),
		"updated_at":     gorm.Expr(nowEpochExpr),
	}).Error
}

func (s *Store) SealGap(ctx context.Context, sessionID int64) error {
	return s.gdb(ctx).Model(&models.CrawlSession{}).Where("id = ?", sessionID).Updates(map[string]any{
		"gap_filled_at": gorm.Expr(nowEpochExpr),
		"updated_at":    gorm.Expr(nowEpochExpr),
	}).Error
}

func (s *Store) HistoryCursor(ctx context.Context, accountID, groupID string) (string, error) {
	var oldest string
	err := s.gdb(ctx).Model(&models.CrawlSession{}).
		Where("account_id = ? AND group_id = ? AND session_oldest <> '0' AND session_newest <> '0'", accountID, groupID).
		Select("session_oldest").
		Order(models.MessageIDOrderFor("session_oldest") + " ASC, id ASC").
		Limit(1).
		Take(&oldest).Error
	if models.IsNotFound(err) {
		return "0", nil
	}
	return oldest, err
}

// ── Messages, Users, Assets, Recalls & Alerts ────────────────────────────────

func (s *Store) UpsertUsers(ctx context.Context, users []StoredUser) error {
	if len(users) == 0 {
		return nil
	}
	type userKey struct{ accountID, uid string }
	byKey := make(map[userKey]StoredUser, len(users))
	keys := make([]userKey, 0, len(users))
	for _, u := range users {
		k := userKey{u.AccountID, u.UID}
		if prev, ok := byKey[k]; ok {
			if u.ScreenName == "" {
				u.ScreenName = prev.ScreenName
			}
			if u.ProfileURL == "" {
				u.ProfileURL = prev.ProfileURL
			}
			if u.AvatarURL == "" {
				u.AvatarURL = prev.AvatarURL
			}
			if len(u.RawJSON) == 0 {
				u.RawJSON = prev.RawJSON
			}
			byKey[k] = u
		} else {
			byKey[k] = u
			keys = append(keys, k)
		}
	}
	slices.SortFunc(keys, func(a, b userKey) int {
		return cmp.Or(cmp.Compare(a.accountID, b.accountID), cmp.Compare(a.uid, b.uid))
	})
	now := time.Now().Unix()
	const batchSize = 200
	for start := 0; start < len(keys); start += batchSize {
		end := min(start+batchSize, len(keys))
		rows := make([]userUpsertRow, 0, end-start)
		for _, k := range keys[start:end] {
			u := byKey[k]
			raw := u.RawJSON
			if len(raw) == 0 {
				raw = []byte("{}")
			}
			rows = append(rows, userUpsertRow{
				AccountID:  u.AccountID,
				UID:        u.UID,
				ScreenName: strPtrIfNonEmpty(u.ScreenName),
				ProfileURL: strPtrIfNonEmpty(u.ProfileURL),
				AvatarURL:  strPtrIfNonEmpty(u.AvatarURL),
				RawJSON:    raw,
				UpdatedAt:  now,
			})
		}
		if err := s.gdb(ctx).Clauses(clause.OnConflict{
			Columns: []clause.Column{{Name: "account_id"}, {Name: "uid"}},
			DoUpdates: clause.Assignments(map[string]any{
				"screen_name": gorm.Expr("COALESCE(excluded.screen_name, users.screen_name)"),
				"profile_url": gorm.Expr("COALESCE(excluded.profile_url, users.profile_url)"),
				"avatar_url": gorm.Expr(`CASE
					WHEN excluded.avatar_url IS NULL THEN users.avatar_url
					WHEN split_part(COALESCE(users.avatar_url,''), '?', 1) IS DISTINCT FROM split_part(COALESCE(excluded.avatar_url,''), '?', 1) THEN excluded.avatar_url
					ELSE users.avatar_url
				END`),
				"raw_json":   gorm.Expr("excluded.raw_json"),
				"updated_at": gorm.Expr(nowEpochExpr),
			}),
			Where: clause.Where{Exprs: []clause.Expression{clause.Expr{
				SQL: `(excluded.screen_name IS NOT NULL AND users.screen_name IS DISTINCT FROM excluded.screen_name)
					OR (excluded.profile_url IS NOT NULL AND users.profile_url IS DISTINCT FROM excluded.profile_url)
					OR (excluded.avatar_url IS NOT NULL AND split_part(COALESCE(users.avatar_url,''), '?', 1) IS DISTINCT FROM split_part(COALESCE(excluded.avatar_url,''), '?', 1))`,
			}}},
		}).Create(&rows).Error; err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) MarkRecalled(ctx context.Context, accountID, groupID string, ids []string) (int64, error) {
	if len(ids) == 0 {
		return 0, nil
	}
	recalls := make([]models.MessageRecall, 0, len(ids))
	for _, id := range ids {
		recalls = append(recalls, models.MessageRecall{AccountID: accountID, GroupID: groupID, MessageID: id})
	}
	var affected int64
	err := s.runInTx(ctx, func(tx *Store) error {
		if err := tx.gdb(ctx).Clauses(clause.OnConflict{DoNothing: true}).Create(&recalls).Error; err != nil {
			return err
		}
		res := tx.gdb(ctx).Model(&models.Message{}).
			Where("account_id = ? AND group_id = ? AND message_id IN ? AND is_recalled = 0", accountID, groupID, ids).
			Updates(map[string]any{
				"is_recalled":   1,
				"message_types": gorm.Expr("CASE WHEN 'recall' = ANY(message_types) THEN message_types ELSE array_append(array_remove(message_types, 'text'), 'recall') END"),
				"updated_at":    gorm.Expr(nowEpochExpr),
			})
		affected = res.RowsAffected
		return res.Error
	})
	return affected, err
}

func (s *Store) GetPublicationState(ctx context.Context, accountID, groupID, messageID string) (*PublicationState, error) {
	var row struct {
		MediaType *int `gorm:"column:media_type"`
		HasImage  bool `gorm:"column:has_image"`
	}
	hasImgSub := s.gdb(ctx).Session(&gorm.Session{NewDB: true}).
		Model(&models.MessageAsset{}).
		Select("1").
		Where("message_assets.account_id = messages.account_id AND message_assets.group_id = messages.group_id AND message_assets.message_id = messages.message_id AND message_assets.asset_type IN ?", []string{"fid", "image", "image_pid"})
	err := s.gdb(ctx).Model(&models.Message{}).
		Where("messages.account_id = ? AND messages.group_id = ? AND messages.message_id = ? AND messages.recall_placeholder = 0", accountID, groupID, messageID).
		Select("messages.media_type, EXISTS(?) AS has_image", hasImgSub).
		Take(&row).Error
	if models.IsNotFound(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &PublicationState{MediaType: row.MediaType, HasImage: row.HasImage}, nil
}

func (s *Store) NewestMessageID(ctx context.Context, accountID, groupID string) (string, error) {
	var id string
	err := s.gdb(ctx).Model(&models.Message{}).
		Where("account_id = ? AND group_id = ? AND is_deleted = 0", accountID, groupID).
		Select("message_id").
		Order("COALESCE(message_time, 0) DESC, " + models.MessageIDOrderFor("messages.message_id") + " DESC, message_id DESC").
		Limit(1).
		Take(&id).Error
	if models.IsNotFound(err) {
		return "", nil
	}
	return id, err
}

type UpsertMessageResult struct {
	Changed        bool
	Inserted       bool
	Placeholder    bool
	NewlyAlertable bool
	IsRecalled     bool
	MessageTypes   []string
	Content        string
	SenderUID      string
	SenderName     string
	MessageTime    *int64
}

func decodeJSONMap(raw []byte) (map[string]any, bool) {
	if len(raw) == 0 || string(raw) == "null" {
		return nil, false
	}
	var m map[string]any
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.UseNumber()
	if err := dec.Decode(&m); err != nil || m == nil {
		return nil, false
	}
	return m, true
}

func sameJSONOptionalText(a, b any) bool {
	if a == nil && b == nil {
		return true
	}
	if a == nil || b == nil {
		return false
	}
	return asStr(a) == asStr(b)
}

func mergeEffectiveQuote(priorRaw, incomingRaw []byte) []byte {
	inMap, okIn := decodeJSONMap(incomingRaw)
	if !okIn {
		return incomingRaw
	}
	prevMap, okPrev := decodeJSONMap(priorRaw)
	if !okPrev {
		return incomingRaw
	}
	if prevMsgID, ok := prevMap["messageId"]; ok && prevMsgID != nil {
		inQC, hasInQC := inMap["quotedContent"]
		if hasInQC && inQC != nil && sameJSONOptionalText(prevMap["quotedContent"], inQC) && !mediaPlaceholders[asStr(inQC)] {
			inMap["messageId"] = prevMsgID
			if inMap["sender"] == nil && prevMap["sender"] != nil {
				inMap["sender"] = prevMap["sender"]
			}
			if inMap["senderUid"] == nil && prevMap["senderUid"] != nil {
				inMap["senderUid"] = prevMap["senderUid"]
			}
		}
	}
	if prevNested, ok := prevMap["nested"].(map[string]any); ok {
		if inNested, ok2 := inMap["nested"].(map[string]any); ok2 && sameJSONOptionalText(prevNested["text"], inNested["text"]) {
			if prevNested["messageId"] != nil || prevNested["sender"] != nil || prevNested["senderUid"] != nil || prevNested["nested"] != nil {
				inMap["nested"] = prevNested
			}
		}
	}
	b, err := json.Marshal(inMap)
	if err != nil {
		return incomingRaw
	}
	return b
}

func (s *Store) UpsertMessage(ctx context.Context, msg StoredMessage, insertOnly bool, envelopePlaceholder *bool) (UpsertMessageResult, error) {
	rawObj := msg.RawObj
	if rawObj == nil && len(msg.RawJSON) > 0 {
		_ = json.Unmarshal(msg.RawJSON, &rawObj)
	}
	var targets []string
	if msg.MessageType != nil && (*msg.MessageType == 331 || *msg.MessageType == 344) && rawObj != nil {
		targets = RecallTargetIDs(rawObj["ids"])
	}
	var placeholder bool
	if envelopePlaceholder != nil {
		placeholder = *envelopePlaceholder
	} else if len(targets) > 0 {
		for _, t := range targets {
			if t == msg.MessageID {
				placeholder = true
				break
			}
		}
	} else {
		var contentStr string
		if msg.Content != nil {
			contentStr = *msg.Content
		}
		placeholder = IsRecallNotice(msg.MessageType, contentStr, asStr(rawObj["template"]), asStr(rawObj["content_template"]))
	}

	isRecalledInt := 0
	if placeholder || msg.IsRecalled {
		isRecalledInt = 1
	}
	isSystemInt := 0
	if placeholder || len(targets) > 0 || msg.IsSystem {
		isSystemInt = 1
	}
	msgKind := msg.MessageKind
	if msgKind == "" {
		msgKind = "user_message"
	}
	if placeholder || len(targets) > 0 {
		msgKind = "system_notice"
	}
	alertEligibleInt := 0
	if !placeholder && msg.AlertEligible {
		alertEligibleInt = 1
	}
	placeholderInt := 0
	if placeholder {
		placeholderInt = 1
	}
	var quoteBytes []byte
	if msg.Quote != nil {
		quoteBytes, _ = json.Marshal(msg.Quote)
	}
	rawBytes := msg.RawJSON
	if len(rawBytes) == 0 {
		rawBytes = []byte("{}")
	}
	src := msg.Source
	if src == "" {
		src = "unknown"
	}

	msgSelectCols := []string{
		"AccountID", "GroupID", "MessageID", "MessageTime", "SenderUID", "SenderName", "Content",
		"MessageType", "SubType", "MediaType", "RecallStatus", "RecallPlaceholder", "IsRecalled",
		"IsSystem", "MessageKind", "MessageTypes", "Source", "AlertEligible", "RawJSON", "Quote", "InsertedAt", "UpdatedAt",
	}
	contentText := ""
	if msg.Content != nil {
		contentText = *msg.Content
	}

	var out UpsertMessageResult
	err := s.runInTx(ctx, func(tx *Store) error {
		initialRecalled := isRecalledInt
		if initialRecalled == 0 {
			var recallExists int
			err := tx.gdb(ctx).Model(&models.MessageRecall{}).
				Select("1").
				Where("account_id = ? AND group_id = ? AND message_id = ?", msg.AccountID, msg.GroupID, msg.MessageID).
				Limit(1).
				Take(&recallExists).Error
			if err == nil {
				initialRecalled = 1
			} else if !models.IsNotFound(err) {
				return err
			}
		}
		baseTypes := msgtype.Classify(msg.MediaType, msg.MessageType, msg.SubType, isSystemInt, initialRecalled, msgKind, contentText, rawObj, false)
		now := time.Now().Unix()
		rec := models.Message{
			AccountID:         msg.AccountID,
			GroupID:           msg.GroupID,
			MessageID:         msg.MessageID,
			MessageTime:       msg.MessageTime,
			SenderUID:         strPtrIfNonEmpty(msg.SenderUID),
			SenderName:        strPtrIfNonEmpty(msg.SenderName),
			Content:           msg.Content,
			MessageType:       msg.MessageType,
			SubType:           msg.SubType,
			MediaType:         msg.MediaType,
			RecallStatus:      msg.RecallStatus,
			RecallPlaceholder: placeholderInt,
			IsRecalled:        initialRecalled,
			IsSystem:          isSystemInt,
			MessageKind:       msgKind,
			MessageTypes:      pq.StringArray(baseTypes),
			Source:            src,
			AlertEligible:     alertEligibleInt,
			RawJSON:           rawBytes,
			Quote:             quoteBytes,
			InsertedAt:        now,
			UpdatedAt:         now,
		}
		ins := tx.gdb(ctx).Select(msgSelectCols).Clauses(clause.OnConflict{DoNothing: true}).Create(&rec)
		if ins.Error != nil {
			return ins.Error
		}
		if ins.RowsAffected > 0 {
			if placeholder {
				out = UpsertMessageResult{Changed: true, Inserted: true, Placeholder: true, IsRecalled: true, MessageTypes: baseTypes}
				return nil
			}
			out = UpsertMessageResult{
				Changed:        true,
				Inserted:       true,
				NewlyAlertable: alertEligibleInt == 1,
				IsRecalled:     initialRecalled == 1,
				MessageTypes:   baseTypes,
				SenderUID:      msg.SenderUID,
				SenderName:     msg.SenderName,
				MessageTime:    msg.MessageTime,
			}
			if msg.Content != nil {
				out.Content = *msg.Content
			}
			return nil
		}

		if placeholder {
			upd := tx.gdb(ctx).Model(&models.Message{}).
				Where("account_id = ? AND group_id = ? AND message_id = ? AND is_recalled = 0", msg.AccountID, msg.GroupID, msg.MessageID).
				Updates(map[string]any{
					"is_recalled":   1,
					"message_types": gorm.Expr("CASE WHEN 'recall' = ANY(message_types) THEN message_types ELSE array_append(array_remove(message_types, 'text'), 'recall') END"),
					"updated_at":    gorm.Expr(nowEpochExpr),
				})
			if upd.Error != nil {
				return upd.Error
			}
			out = UpsertMessageResult{Changed: upd.RowsAffected > 0, Placeholder: true, IsRecalled: true}
			return nil
		}

		var prior struct {
			IsDeleted         int            `gorm:"column:is_deleted"`
			RecallPlaceholder int            `gorm:"column:recall_placeholder"`
			AlertEligible     int            `gorm:"column:alert_eligible"`
			IsRecalled        int            `gorm:"column:is_recalled"`
			MessageTypes      pq.StringArray `gorm:"column:message_types;type:text[]"`
			Content           sql.NullString `gorm:"column:content"`
			SenderUID         sql.NullString `gorm:"column:sender_uid"`
			SenderName        sql.NullString `gorm:"column:sender_name"`
			MessageTime       sql.NullInt64  `gorm:"column:message_time"`
			Quote             []byte         `gorm:"column:quote"`
		}
		if err := tx.gdb(ctx).Model(&models.Message{}).
			Clauses(clause.Locking{Strength: "UPDATE"}).
			Where("account_id = ? AND group_id = ? AND message_id = ?", msg.AccountID, msg.GroupID, msg.MessageID).
			Select("is_deleted, recall_placeholder, alert_eligible, is_recalled, message_types, content, sender_uid, sender_name, message_time, quote").
			Take(&prior).Error; err != nil {
			return err
		}

		mergedQuote := mergeEffectiveQuote(prior.Quote, quoteBytes)
		var mergedQuoteParam any
		if len(mergedQuote) > 0 {
			mergedQuoteParam = string(mergedQuote)
		}
		recallSub := tx.gdb(ctx).Session(&gorm.Session{NewDB: true}).
			Model(&models.MessageRecall{}).
			Select("1").
			Where("account_id = ? AND group_id = ? AND message_id = ?", msg.AccountID, msg.GroupID, msg.MessageID)

		effectiveRecalled := 0
		if initialRecalled == 1 || prior.IsRecalled == 1 {
			effectiveRecalled = 1
		} else {
			var recallExists int
			err := tx.gdb(ctx).Model(&models.MessageRecall{}).
				Select("1").
				Where("account_id = ? AND group_id = ? AND message_id = ?", msg.AccountID, msg.GroupID, msg.MessageID).
				Limit(1).
				Take(&recallExists).Error
			if err == nil {
				effectiveRecalled = 1
			} else if !models.IsNotFound(err) {
				return err
			}
		}
		hasAudioAsset := false
		var audioExists int
		if err := tx.gdb(ctx).Model(&models.MessageAsset{}).
			Select("1").
			Where("account_id = ? AND group_id = ? AND message_id = ? AND (asset_type = 'audio' OR (asset_type = 'fid' AND title = ?))", msg.AccountID, msg.GroupID, msg.MessageID, AudioFIDMarker).
			Limit(1).
			Take(&audioExists).Error; err == nil {
			hasAudioAsset = true
		} else if !models.IsNotFound(err) {
			return err
		}
		updateTypes := msgtype.Classify(msg.MediaType, msg.MessageType, msg.SubType, isSystemInt, effectiveRecalled, msgKind, contentText, rawObj, hasAudioAsset)

		upd := tx.gdb(ctx).Model(&models.Message{}).
			Where("account_id = ? AND group_id = ? AND message_id = ?", msg.AccountID, msg.GroupID, msg.MessageID).
			Where(`(NOT ?::boolean OR recall_placeholder = 1) AND (
				recall_placeholder = 1
				OR ROW(message_time, sender_uid, sender_name, content, message_type, sub_type, media_type, recall_status, is_system, message_kind)
					IS DISTINCT FROM ROW(?::bigint, ?::text, ?::text, ?::text, ?::int, ?::int, ?::int, ?::int, ?::int, ?::text)
				OR quote IS DISTINCT FROM ?::jsonb
				OR message_types IS DISTINCT FROM ?::text[]
				OR ? > is_recalled
				OR (is_recalled = 0 AND EXISTS(?))
				OR (? > alert_eligible AND is_deleted = 0)
			)`,
				insertOnly,
				nullPtr(msg.MessageTime), nullIfEmpty(msg.SenderUID), nullIfEmpty(msg.SenderName), nullPtr(msg.Content),
				nullPtr(msg.MessageType), nullPtr(msg.SubType), nullPtr(msg.MediaType), nullPtr(msg.RecallStatus), isSystemInt, msgKind,
				mergedQuoteParam,
				pq.Array(updateTypes),
				effectiveRecalled, recallSub, alertEligibleInt,
			).
			Updates(map[string]any{
				"message_time":       nullPtr(msg.MessageTime),
				"sender_uid":         nullIfEmpty(msg.SenderUID),
				"sender_name":        nullIfEmpty(msg.SenderName),
				"content":            nullPtr(msg.Content),
				"message_type":       nullPtr(msg.MessageType),
				"sub_type":           nullPtr(msg.SubType),
				"media_type":         nullPtr(msg.MediaType),
				"recall_status":      nullPtr(msg.RecallStatus),
				"recall_placeholder": 0,
				"source":             gorm.Expr("CASE WHEN recall_placeholder = 1 OR (? > alert_eligible AND is_deleted = 0) THEN ? ELSE source END", alertEligibleInt, src),
				"is_recalled":        gorm.Expr("GREATEST(is_recalled, CASE WHEN ? = 1 OR EXISTS(?) THEN 1 ELSE 0 END)", isRecalledInt, recallSub),
				"is_system":          isSystemInt,
				"message_kind":       msgKind,
				"message_types": gorm.Expr(
					"CASE WHEN (GREATEST(is_recalled, CASE WHEN ? = 1 OR EXISTS(?) THEN 1 ELSE 0 END) = 1) AND NOT ('recall' = ANY(?::text[])) THEN array_append(array_remove(?::text[], 'text'), 'recall') ELSE ?::text[] END",
					isRecalledInt, recallSub, pq.Array(updateTypes), pq.Array(updateTypes), pq.Array(updateTypes),
				),
				"alert_eligible":     gorm.Expr("CASE WHEN is_deleted = 0 THEN GREATEST(alert_eligible, ?) ELSE alert_eligible END", alertEligibleInt),
				"raw_json":           string(rawBytes),
				"quote":              mergedQuoteParam,
				"embedding_revision": gorm.Expr("CASE WHEN content IS DISTINCT FROM ?::text THEN embedding_revision + 1 ELSE embedding_revision END", nullPtr(msg.Content)),
				"updated_at":         gorm.Expr(nowEpochExpr),
			})
		if upd.Error != nil {
			return upd.Error
		}
		if upd.RowsAffected > 0 {
			out = UpsertMessageResult{
				Changed:        true,
				NewlyAlertable: prior.IsDeleted == 0 && alertEligibleInt == 1 && (prior.RecallPlaceholder == 1 || prior.AlertEligible == 0),
				IsRecalled:     effectiveRecalled == 1,
				MessageTypes:   updateTypes,
				SenderUID:      msg.SenderUID,
				SenderName:     msg.SenderName,
				MessageTime:    msg.MessageTime,
			}
			if msg.Content != nil {
				out.Content = *msg.Content
			}
			return nil
		}
		if insertOnly && msg.AlertEligible && prior.IsDeleted == 0 && prior.RecallPlaceholder == 0 && prior.AlertEligible == 0 {
			fUpd := tx.gdb(ctx).Model(&models.Message{}).
				Where("account_id = ? AND group_id = ? AND message_id = ? AND is_deleted = 0 AND recall_placeholder = 0 AND alert_eligible = 0", msg.AccountID, msg.GroupID, msg.MessageID).
				Updates(map[string]any{
					"alert_eligible": 1,
					"source":         src,
					"updated_at":     gorm.Expr(nowEpochExpr),
				})
			if fUpd.Error != nil {
				return fUpd.Error
			}
			if fUpd.RowsAffected > 0 {
				var mtPtr *int64
				if prior.MessageTime.Valid {
					v := prior.MessageTime.Int64
					mtPtr = &v
				}
				mtypes := []string(prior.MessageTypes)
				if len(mtypes) == 0 {
					mtypes = updateTypes
				}
				out = UpsertMessageResult{
					Changed:        true,
					NewlyAlertable: true,
					IsRecalled:     effectiveRecalled == 1,
					MessageTypes:   mtypes,
					Content:        prior.Content.String,
					SenderUID:      prior.SenderUID.String,
					SenderName:     prior.SenderName.String,
					MessageTime:    mtPtr,
				}
				return nil
			}
		}
		out.IsRecalled = effectiveRecalled == 1
		out.MessageTypes = updateTypes
		return nil
	})
	if err != nil {
		return UpsertMessageResult{}, err
	}
	return out, nil
}

func (s *Store) UpsertAssets(ctx context.Context, assets []StoredAsset) error {
	if len(assets) == 0 {
		return nil
	}
	type assetKey struct{ accountID, groupID, messageID, assetType, assetKey string }
	byKey := make(map[assetKey]StoredAsset, len(assets))
	keys := make([]assetKey, 0, len(assets))
	for _, a := range assets {
		k := assetKey{a.AccountID, a.GroupID, a.MessageID, a.AssetType, a.AssetKey}
		if prev, ok := byKey[k]; ok {
			if a.URL == "" {
				a.URL = prev.URL
			}
			if a.Title == "" {
				a.Title = prev.Title
			}
			if len(a.RawJSON) == 0 {
				a.RawJSON = prev.RawJSON
			}
			byKey[k] = a
		} else {
			byKey[k] = a
			keys = append(keys, k)
		}
	}
	slices.SortFunc(keys, func(a, b assetKey) int {
		return cmp.Or(
			cmp.Compare(a.accountID, b.accountID),
			cmp.Compare(a.groupID, b.groupID),
			cmp.Compare(a.messageID, b.messageID),
			cmp.Compare(a.assetType, b.assetType),
			cmp.Compare(a.assetKey, b.assetKey),
		)
	})
	now := time.Now().Unix()
	const batchSize = 200
	type msgTuple struct{ accountID, groupID, messageID string }
	audioMsgs := make(map[msgTuple]struct{})
	for start := 0; start < len(keys); start += batchSize {
		end := min(start+batchSize, len(keys))
		rows := make([]models.MessageAsset, 0, end-start)
		for _, k := range keys[start:end] {
			asset := byKey[k]
			if asset.AssetType == "audio" || (asset.AssetType == "fid" && asset.Title == AudioFIDMarker) {
				audioMsgs[msgTuple{asset.AccountID, asset.GroupID, asset.MessageID}] = struct{}{}
			}
			var rawBytes []byte
			if len(asset.RawJSON) > 0 {
				rawBytes = asset.RawJSON
			}
			rows = append(rows, models.MessageAsset{
				AccountID: asset.AccountID,
				GroupID:   asset.GroupID,
				MessageID: asset.MessageID,
				AssetType: asset.AssetType,
				AssetKey:  asset.AssetKey,
				URL:       strPtrIfNonEmpty(asset.URL),
				Title:     strPtrIfNonEmpty(asset.Title),
				RawJSON:   rawBytes,
				UpdatedAt: now,
			})
		}
		if err := s.gdb(ctx).Select("AccountID", "GroupID", "MessageID", "AssetType", "AssetKey", "URL", "Title", "RawJSON", "UpdatedAt").Clauses(clause.OnConflict{
			Columns: []clause.Column{{Name: "account_id"}, {Name: "group_id"}, {Name: "message_id"}, {Name: "asset_type"}, {Name: "asset_key"}},
			DoUpdates: clause.Assignments(map[string]any{
				"url":        gorm.Expr("COALESCE(excluded.url, message_assets.url)"),
				"title":      gorm.Expr("COALESCE(excluded.title, message_assets.title)"),
				"raw_json":   gorm.Expr("COALESCE(excluded.raw_json, message_assets.raw_json)"),
				"updated_at": gorm.Expr(nowEpochExpr),
			}),
			Where: clause.Where{Exprs: []clause.Expression{clause.Expr{
				SQL: `message_assets.url IS DISTINCT FROM COALESCE(excluded.url, message_assets.url)
					OR message_assets.title IS DISTINCT FROM COALESCE(excluded.title, message_assets.title)
					OR message_assets.raw_json IS DISTINCT FROM COALESCE(excluded.raw_json, message_assets.raw_json)`,
			}}},
		}).Create(&rows).Error; err != nil {
			return err
		}
	}
	if len(audioMsgs) > 0 {
		tuples := make([][]any, 0, len(audioMsgs))
		for t := range audioMsgs {
			tuples = append(tuples, []any{t.accountID, t.groupID, t.messageID})
		}
		for start := 0; start < len(tuples); start += batchSize {
			end := min(start+batchSize, len(tuples))
			if err := s.gdb(ctx).Model(&models.Message{}).
				Where("(account_id, group_id, message_id) IN ? AND NOT ('audio' = ANY(message_types))", tuples[start:end]).
				Updates(map[string]any{
					"message_types": gorm.Expr("array_append(array_remove(message_types, 'text'), 'audio')"),
				}).Error; err != nil {
				return err
			}
		}
	}
	return nil
}

const maxBrokenFIDAssetsPerScan = 500

func (s *Store) ListBrokenFIDAssets(ctx context.Context, accountID, groupID string) ([]BrokenFIDAsset, error) {
	q := s.gdb(ctx).Model(&models.MessageAsset{}).
		Joins("JOIN messages AS m ON m.account_id = message_assets.account_id AND m.group_id = message_assets.group_id AND m.message_id = message_assets.message_id").
		Where("message_assets.account_id = ? AND m.is_deleted = 0", accountID).
		Where("message_assets.asset_type = 'fid' AND (message_assets.title IS NULL OR btrim(message_assets.title) = '' OR message_assets.title IN ('__weibo_audio__', '__weibo_audio_fid__'))")
	if groupID != "" {
		q = q.Where(map[string]any{"message_assets.group_id": groupID})
	}
	var out []BrokenFIDAsset
	err := q.Select("message_assets.group_id, message_assets.message_id, message_assets.asset_key").
		Order("message_assets.group_id ASC, message_assets.message_id DESC").
		Limit(maxBrokenFIDAssetsPerScan).
		Scan(&out).Error
	return out, err
}

func (s *Store) RepairEmptyRecallOriginals(ctx context.Context, accountID, groupID string, ids, newlyEligible []string, source string) error {
	if len(ids) == 0 {
		return nil
	}
	var ignored []sql.NullString
	q := s.gdb(ctx).Model(&models.AlertEvent{}).
		Joins("JOIN messages AS m ON m.account_id = alert_events.account_id AND m.group_id = alert_events.group_id AND m.message_id = alert_events.message_id").
		Where("alert_events.account_id = ? AND alert_events.group_id = ? AND alert_events.message_id IN ? AND m.is_recalled = 1 AND m.recall_placeholder = 0 AND m.alert_eligible = 1 AND (alert_events.status = 'awaiting-original' OR (alert_events.status = 'dead' AND alert_events.error = 'invalid alert payload'))",
			accountID, groupID, ids)
	if len(newlyEligible) == 0 {
		return q.Select("repair_empty_recall_original(alert_events.id, NULL::text)").Scan(&ignored).Error
	}
	return q.Select("repair_empty_recall_original(alert_events.id, CASE WHEN alert_events.message_id IN ? THEN ?::text ELSE NULL::text END)", newlyEligible, source).Scan(&ignored).Error
}

func (s *Store) InsertAlertEvents(ctx context.Context, events []PendingAlertEvent) error {
	if len(events) == 0 {
		return nil
	}
	type alertKey struct{ accountID, groupID, messageID string }
	byKey := make(map[alertKey]PendingAlertEvent, len(events))
	keys := make([]alertKey, 0, len(events))
	for _, ev := range events {
		k := alertKey{ev.AccountID, ev.GroupID, ev.MessageID}
		if _, ok := byKey[k]; !ok {
			keys = append(keys, k)
		}
		byKey[k] = ev
	}
	slices.SortFunc(keys, func(a, b alertKey) int {
		return cmp.Or(
			cmp.Compare(a.accountID, b.accountID),
			cmp.Compare(a.groupID, b.groupID),
			cmp.Compare(a.messageID, b.messageID),
		)
	})
	now := time.Now().Unix()
	eligibleMsgSub := s.gdb(ctx).Session(&gorm.Session{NewDB: true}).
		Model(&models.Message{}).
		Select("1").
		Where("(messages.account_id, messages.group_id, messages.message_id) = (excluded.account_id, excluded.group_id, excluded.message_id) AND messages.is_deleted = 0 AND messages.recall_placeholder = 0 AND messages.alert_eligible = 1")
	const batchSize = 200
	insertedAny := false
	for start := 0; start < len(keys); start += batchSize {
		end := min(start+batchSize, len(keys))
		rows := make([]models.AlertEvent, 0, end-start)
		for _, k := range keys[start:end] {
			ev := byKey[k]
			rows = append(rows, models.AlertEvent{
				AccountID:   ev.AccountID,
				GroupID:     ev.GroupID,
				MessageID:   ev.MessageID,
				Source:      ev.Source,
				PayloadJSON: ev.PayloadJSON,
				Status:      "pending",
				Priority:    ev.Priority,
				CreatedAt:   now,
			})
		}
		res := s.gdb(ctx).Select("AccountID", "GroupID", "MessageID", "Source", "PayloadJSON", "Status", "Priority", "CreatedAt").Clauses(clause.OnConflict{
			Columns: []clause.Column{{Name: "account_id"}, {Name: "group_id"}, {Name: "message_id"}},
			DoUpdates: clause.Assignments(map[string]any{
				"source":       gorm.Expr("excluded.source"),
				"payload_json": gorm.Expr("excluded.payload_json"),
				"status":       "pending",
				"priority":     gorm.Expr("GREATEST(alert_events.priority, excluded.priority)"),
				"claimed_at":   nil,
				"processed_at": nil,
				"error":        nil,
			}),
			Where: clause.Where{Exprs: []clause.Expression{clause.Expr{
				SQL:  "alert_events.status = 'awaiting-original' AND EXISTS(?)",
				Vars: []any{eligibleMsgSub},
			}}},
		}).Create(&rows)
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected > 0 {
			insertedAny = true
		}
	}
	if insertedAny {
		pgnotify.Notify(ctx, s.gdb(ctx), pgnotify.ChannelAlertEvents)
	}
	return nil
}

// ── WebIM Inbox ──────────────────────────────────────────────────────────────

func canonicalJSONString(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

func (s *Store) StageWebIMInbox(ctx context.Context, accountID string, events []map[string]any) (int64, error) {
	type item struct {
		GID     string
		Payload string
		Digest  string
	}
	var items []item
	for _, ev := range events {
		info, _ := ev["info"].(map[string]any)
		if info == nil || !IsMessageID(info["gid"]) {
			continue
		}
		gid := asStr(info["gid"])
		payload := canonicalJSONString(ev)
		sum := sha256.Sum256([]byte(payload))
		items = append(items, item{GID: gid, Payload: payload, Digest: hex.EncodeToString(sum[:])})
	}
	if len(items) == 0 {
		return 0, nil
	}
	gidSet := make(map[string]struct{}, len(items))
	uniqueGIDs := make([]string, 0, len(items))
	for _, it := range items {
		if _, ok := gidSet[it.GID]; !ok {
			gidSet[it.GID] = struct{}{}
			uniqueGIDs = append(uniqueGIDs, it.GID)
		}
	}
	var trackedGIDs []string
	if err := s.gdb(ctx).Model(&models.Group{}).
		Where("account_id = ? AND tracked = 1 AND group_id IN ?", accountID, uniqueGIDs).
		Pluck("group_id", &trackedGIDs).Error; err != nil {
		return 0, err
	}
	if len(trackedGIDs) == 0 {
		return 0, nil
	}
	trackedMap := make(map[string]bool, len(trackedGIDs))
	for _, g := range trackedGIDs {
		trackedMap[g] = true
	}
	records := make([]models.WebIMInbox, 0, len(items))
	for _, it := range items {
		if !trackedMap[it.GID] {
			continue
		}
		records = append(records, models.WebIMInbox{
			AccountID: accountID,
			GroupID:   it.GID,
			Digest:    it.Digest,
			Payload:   it.Payload,
		})
	}
	if len(records) == 0 {
		return 0, nil
	}
	res := s.gdb(ctx).Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "account_id"}, {Name: "group_id"}, {Name: "digest"}},
		DoNothing: true,
	}).Select("AccountID", "GroupID", "Digest", "Payload").Create(&records)
	return res.RowsAffected, res.Error
}

func (s *Store) NextWebIMInbox(ctx context.Context, accountID string) (*WebIMInboxRow, error) {
	return s.NextWebIMInboxFiltered(ctx, accountID, nil, nil)
}

func (s *Store) NextWebIMInboxFiltered(ctx context.Context, accountID string, priorityGroupIDs []string, excludeInboxIDs []int64) (*WebIMInboxRow, error) {
	var picked struct {
		GroupID   string `gorm:"column:group_id"`
		GroupName string `gorm:"column:group_name"`
		InboxID   int64  `gorm:"column:inbox_id"`
		Retry     bool   `gorm:"column:retry"`
	}
	var row struct {
		ID           string `gorm:"column:id"`
		GroupID      string `gorm:"column:group_id"`
		Payload      string `gorm:"column:payload"`
		Attempts     int    `gorm:"column:attempts"`
		TargetMisses int    `gorm:"column:target_misses"`
	}
	var found bool
	err := s.withTx(ctx, func(tx *Store) error {
		inboxSub := tx.gdb(ctx).Session(&gorm.Session{NewDB: true}).
			Model(&models.WebIMInbox{}).
			Select("id").
			Where("account_id = groups.account_id AND group_id = groups.group_id AND (attempts > 0 OR target_misses > 0) = lane.retry AND attempts < ? AND next_at <= floor(extract(epoch from statement_timestamp()))::int", WebIMMaxAttempts)
		if len(excludeInboxIDs) > 0 {
			inboxSub = inboxSub.Where("id <> ALL(?::bigint[])", pq.Array(excludeInboxIDs))
		}
		inboxSub = inboxSub.Order("next_at, id").Limit(1)

		laneSub := tx.gdb(ctx).Session(&gorm.Session{NewDB: true}).
			Table("(VALUES (NOT groups.webim_served_retry), (groups.webim_served_retry)) AS lane(retry)").
			Joins("CROSS JOIN LATERAL (?) i", inboxSub).
			Select("i.id, lane.retry").
			Order("lane.retry = groups.webim_served_retry").
			Limit(1)

		q := tx.gdb(ctx).Model(&models.Group{}).
			Joins("CROSS JOIN LATERAL (?) head", laneSub).
			Where("groups.account_id = ? AND groups.tracked = 1", accountID).
			Select("groups.group_id, groups.name AS group_name, head.id AS inbox_id, head.retry")
		if len(priorityGroupIDs) > 0 {
			q = q.Clauses(clause.OrderBy{Expression: clause.Expr{
				SQL:  "CASE WHEN groups.group_id = ANY(?::text[]) THEN 0 ELSE 1 END, groups.webim_served_at NULLS FIRST, groups.group_id",
				Vars: []any{pq.Array(priorityGroupIDs)},
			}})
		} else {
			q = q.Order("groups.webim_served_at NULLS FIRST, groups.group_id")
		}
		err := q.Limit(1).Take(&picked).Error
		if models.IsNotFound(err) {
			return nil
		}
		if err != nil {
			return err
		}
		if err := tx.gdb(ctx).Model(&models.Group{}).
			Where("account_id = ? AND group_id = ?", accountID, picked.GroupID).
			Updates(map[string]any{
				"webim_served_at":    gorm.Expr("clock_timestamp()"),
				"webim_served_retry": picked.Retry,
			}).Error; err != nil {
			return err
		}
		if err := tx.gdb(ctx).Model(&models.WebIMInbox{}).
			Where("id = ?", picked.InboxID).
			Select("id::text AS id, group_id, payload, attempts, target_misses").
			Take(&row).Error; err != nil {
			return err
		}
		found = true
		return nil
	})
	if err != nil || !found {
		return nil, err
	}
	var payload map[string]any
	dec := json.NewDecoder(strings.NewReader(row.Payload))
	dec.UseNumber()
	if err := dec.Decode(&payload); err != nil {
		return nil, err
	}
	return &WebIMInboxRow{
		ID:           row.ID,
		GroupID:      row.GroupID,
		GroupName:    picked.GroupName,
		Payload:      payload,
		Attempts:     row.Attempts,
		TargetMisses: row.TargetMisses,
	}, nil
}

func (s *Store) AcknowledgeWebIMInbox(ctx context.Context, accountID, id string) error {
	return s.gdb(ctx).Where("account_id = ? AND id = ?::bigint", accountID, id).Delete(&models.WebIMInbox{}).Error
}

// DelayWebIMInbox postpones a webim_inbox row without incrementing attempts or
// target_misses (e.g. while the REST circuit breaker is cooling down).
func (s *Store) DelayWebIMInbox(ctx context.Context, accountID, id string, attempts, targetMisses, delaySec int) error {
	if delaySec < 1 {
		delaySec = 1
	}
	return s.gdb(ctx).Model(&models.WebIMInbox{}).
		Where("account_id = ? AND id = ?::bigint AND attempts = ? AND target_misses = ?", accountID, id, attempts, targetMisses).
		Update("next_at", gorm.Expr("ceil(extract(epoch from clock_timestamp()) + ?)::int", delaySec)).Error
}

func (s *Store) DeferWebIMInbox(ctx context.Context, accountID, id string, attempts int, targetMissing bool, targetMisses int) (bool, error) {
	failures := min(WebIMMaxAttempts, attempts+1)
	misses := targetMisses
	expStep := failures - 1
	if targetMissing {
		failures = 0
		misses = min(11, targetMisses+1)
		expStep = misses - 1
	}
	if expStep < 0 {
		expStep = 0
	}
	secs := int(math.Min(3600, math.Pow(2, float64(expStep))))
	res := s.gdb(ctx).Model(&models.WebIMInbox{}).
		Where("account_id = ? AND id = ?::bigint AND attempts = ? AND target_misses = ?", accountID, id, attempts, targetMisses).
		Updates(map[string]any{
			"attempts":      failures,
			"target_misses": misses,
			"next_at":       gorm.Expr("ceil(extract(epoch from clock_timestamp()) + ?)::int", secs),
		})
	if res.Error != nil {
		return false, res.Error
	}
	if res.RowsAffected == 0 {
		return false, nil
	}
	return failures >= WebIMMaxAttempts, nil
}

// ── Heartbeats ───────────────────────────────────────────────────────────────

func (s *Store) ConsumeExternalRequests(ctx context.Context, workerKey string) (int, error) {
	var cnt int
	err := s.withTx(ctx, func(tx *Store) error {
		var pending int
		err := tx.gdb(ctx).Model(&models.WorkerHeartbeat{}).
			Clauses(clause.Locking{Strength: "UPDATE"}).
			Where("worker_key = ?", workerKey).
			Select("external_requests_pending").
			Take(&pending).Error
		if models.IsNotFound(err) || pending <= 0 {
			return err
		}
		cnt = pending
		return tx.gdb(ctx).Model(&models.WorkerHeartbeat{}).
			Where("worker_key = ?", workerKey).
			Updates(map[string]any{
				"external_requests_pending": 0,
				"updated_at":                gorm.Expr("GREATEST(updated_at, " + nowEpochExpr + ")"),
			}).Error
	})
	if models.IsNotFound(err) {
		return 0, nil
	}
	return cnt, err
}

func (s *Store) UpsertHeartbeat(ctx context.Context, workerKey, owner, sessionStatus, breakerState string, touchRealtime bool, lastPollOkAt *int64, requestsLastMin int, counters any) error {
	cb, _ := json.Marshal(counters)
	now := time.Now().Unix()
	hb := models.WorkerHeartbeat{
		WorkerKey:       workerKey,
		Owner:           owner,
		SessionStatus:   sessionStatus,
		BreakerState:    breakerState,
		LastBeatAt:      now,
		LastPollOKAt:    lastPollOkAt,
		RequestsLastMin: requestsLastMin,
		CountersJSON:    string(cb),
		UpdatedAt:       now,
	}
	rtUpdateExpr := gorm.Expr("worker_heartbeats.last_realtime_at")
	if touchRealtime {
		hb.LastRealtimeAt = &now
		rtUpdateExpr = gorm.Expr(nowEpochExpr)
	}
	return s.gdb(ctx).Select(
		"WorkerKey", "Owner", "SessionStatus", "BreakerState", "LastBeatAt",
		"LastRealtimeAt", "LastPollOKAt", "RequestsLastMin", "CountersJSON", "UpdatedAt",
	).Clauses(clause.OnConflict{
		Columns: []clause.Column{{Name: "worker_key"}},
		DoUpdates: clause.Assignments(map[string]any{
			"owner":             gorm.Expr("excluded.owner"),
			"session_status":    gorm.Expr("excluded.session_status"),
			"breaker_state":     gorm.Expr("excluded.breaker_state"),
			"last_beat_at":      gorm.Expr(nowEpochExpr),
			"last_realtime_at":  rtUpdateExpr,
			"last_poll_ok_at":   gorm.Expr("COALESCE(excluded.last_poll_ok_at, worker_heartbeats.last_poll_ok_at)"),
			"requests_last_min": gorm.Expr("excluded.requests_last_min"),
			"counters_json":     gorm.Expr("excluded.counters_json"),
			"updated_at":        gorm.Expr(nowEpochExpr),
		}),
	}).Create(&hb).Error
}

// ── Members & User Profiles ──────────────────────────────────────────────────

func (s *Store) UpsertGroupMembers(ctx context.Context, accountID, groupID string, uids []string) error {
	if len(uids) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(uids))
	rows := make([]models.GroupMember, 0, len(uids))
	now := time.Now().Unix()
	for _, uid := range uids {
		if uid == "" {
			continue
		}
		if _, ok := seen[uid]; ok {
			continue
		}
		seen[uid] = struct{}{}
		rows = append(rows, models.GroupMember{
			AccountID:   accountID,
			GroupID:     groupID,
			UID:         uid,
			FirstSeenAt: now,
			LastSeenAt:  now,
		})
	}
	if len(rows) == 0 {
		return nil
	}
	return s.gdb(ctx).Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "account_id"}, {Name: "group_id"}, {Name: "uid"}},
		DoUpdates: clause.Assignments(map[string]any{"last_seen_at": gorm.Expr(nowEpochExpr)}),
	}).Select("AccountID", "GroupID", "UID", "FirstSeenAt", "LastSeenAt").Create(&rows).Error
}

type UserProfileSeed struct {
	UID        string
	ScreenName string
	WeiboLevel *int
	Verified   int
	AvatarURL  string
}

func (s *Store) SeedUserProfiles(ctx context.Context, seeds []UserProfileSeed) error {
	if len(seeds) == 0 {
		return nil
	}
	byUID := make(map[string]UserProfileSeed, len(seeds))
	uids := make([]string, 0, len(seeds))
	for _, seed := range seeds {
		if existing, ok := byUID[seed.UID]; ok {
			if existing.ScreenName == "" && seed.ScreenName != "" {
				existing.ScreenName = seed.ScreenName
			}
			if existing.WeiboLevel == nil && seed.WeiboLevel != nil {
				existing.WeiboLevel = seed.WeiboLevel
			}
			if existing.AvatarURL == "" && seed.AvatarURL != "" {
				existing.AvatarURL = seed.AvatarURL
			}
			if existing.Verified == 0 && seed.Verified != 0 {
				existing.Verified = seed.Verified
			}
			byUID[seed.UID] = existing
		} else {
			byUID[seed.UID] = seed
			uids = append(uids, seed.UID)
		}
	}
	sort.Strings(uids)
	now := time.Now().Unix()
	const batchSize = 200
	for start := 0; start < len(uids); start += batchSize {
		end := min(start+batchSize, len(uids))
		rows := make([]models.UserProfile, 0, end-start)
		for _, uid := range uids[start:end] {
			seed := byUID[uid]
			rows = append(rows, models.UserProfile{
				UID:        seed.UID,
				ScreenName: strPtrIfNonEmpty(seed.ScreenName),
				WeiboLevel: seed.WeiboLevel,
				Verified:   seed.Verified,
				AvatarURL:  strPtrIfNonEmpty(seed.AvatarURL),
				ScrapedAt:  0,
				UpdatedAt:  now,
			})
		}
		if err := s.gdb(ctx).Select("UID", "ScreenName", "WeiboLevel", "Verified", "AvatarURL", "ScrapedAt", "UpdatedAt").Clauses(clause.OnConflict{
			Columns: []clause.Column{{Name: "uid"}},
			DoUpdates: clause.Assignments(map[string]any{
				"screen_name": gorm.Expr("COALESCE(user_profiles.screen_name, excluded.screen_name)"),
				"weibo_level": gorm.Expr("COALESCE(user_profiles.weibo_level, excluded.weibo_level)"),
				"avatar_url":  gorm.Expr("COALESCE(user_profiles.avatar_url, excluded.avatar_url)"),
				"updated_at":  gorm.Expr(nowEpochExpr),
			}),
			Where: clause.Where{Exprs: []clause.Expression{clause.Expr{
				SQL: "user_profiles.screen_name IS NULL OR user_profiles.avatar_url IS NULL OR user_profiles.weibo_level IS NULL",
			}}},
		}).Create(&rows).Error; err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) ListUidsNeedingProfileScrape(ctx context.Context, accountID, groupID string, staleBeforeSec int64) ([]string, error) {
	var out []string
	err := s.gdb(ctx).Model(&models.GroupMember{}).
		Joins("LEFT JOIN user_profiles AS up ON up.uid = group_members.uid").
		Where("group_members.account_id = ? AND group_members.group_id = ? AND (up.uid IS NULL OR (up.scraped_at < ? AND COALESCE(up.raw_json->>'_weibo_error', '') <> 'banned_or_deleted'))",
			accountID, groupID, staleBeforeSec).
		Order("COALESCE(up.scraped_at, 0) ASC, group_members.uid ASC").
		Pluck("group_members.uid", &out).Error
	return out, err
}

type FullUserProfile struct {
	UID            string
	ScreenName     string
	Gender         string
	Location       string
	Description    string
	Birthday       string
	Education      string
	WorkExperience string
	SunshineCredit *int
	RegisteredAt   string
	StatusesCount  *int
	FriendsCount   *int
	FollowersCount *int
	ProfileURL     string
	AvatarURL      string
	AvatarHDURL    string
	WeiboLevel     *int
	MemberLevel    *int
	Verified       int
	VerifiedType   *int
	VerifiedReason string
	RawJSON        []byte
}

func (s *Store) UpsertUserProfile(ctx context.Context, p FullUserProfile) error {
	now := time.Now().Unix()
	var rawBytes []byte
	if len(p.RawJSON) > 0 {
		rawBytes = p.RawJSON
	}
	row := models.UserProfile{
		UID:            p.UID,
		ScreenName:     strPtrIfNonEmpty(p.ScreenName),
		Gender:         strPtrIfNonEmpty(p.Gender),
		Birthday:       strPtrIfNonEmpty(p.Birthday),
		Location:       strPtrIfNonEmpty(p.Location),
		Education:      strPtrIfNonEmpty(p.Education),
		WorkExperience: strPtrIfNonEmpty(p.WorkExperience),
		SunshineCredit: p.SunshineCredit,
		RegisteredAt:   strPtrIfNonEmpty(p.RegisteredAt),
		StatusesCount:  p.StatusesCount,
		FriendsCount:   p.FriendsCount,
		FollowersCount: p.FollowersCount,
		Description:    strPtrIfNonEmpty(p.Description),
		ProfileURL:     strPtrIfNonEmpty(p.ProfileURL),
		AvatarURL:      strPtrIfNonEmpty(p.AvatarURL),
		AvatarHDURL:    strPtrIfNonEmpty(p.AvatarHDURL),
		WeiboLevel:     p.WeiboLevel,
		MemberLevel:    p.MemberLevel,
		Verified:       p.Verified,
		VerifiedType:   p.VerifiedType,
		VerifiedReason: strPtrIfNonEmpty(p.VerifiedReason),
		RawJSON:        rawBytes,
		ScrapedAt:      now,
		UpdatedAt:      now,
	}
	return s.gdb(ctx).Select(
		"UID", "ScreenName", "Gender", "Birthday", "Location", "Education", "WorkExperience",
		"SunshineCredit", "RegisteredAt", "StatusesCount", "FriendsCount", "FollowersCount",
		"Description", "ProfileURL", "AvatarURL", "AvatarHDURL", "WeiboLevel", "MemberLevel",
		"Verified", "VerifiedType", "VerifiedReason", "RawJSON", "ScrapedAt", "UpdatedAt",
	).Clauses(clause.OnConflict{
		Columns: []clause.Column{{Name: "uid"}},
		DoUpdates: clause.Assignments(map[string]any{
			"screen_name":     gorm.Expr("COALESCE(excluded.screen_name, user_profiles.screen_name)"),
			"gender":          gorm.Expr("COALESCE(excluded.gender, user_profiles.gender)"),
			"birthday":        gorm.Expr("COALESCE(excluded.birthday, user_profiles.birthday)"),
			"location":        gorm.Expr("COALESCE(excluded.location, user_profiles.location)"),
			"education":       gorm.Expr("COALESCE(excluded.education, user_profiles.education)"),
			"work_experience": gorm.Expr("COALESCE(excluded.work_experience, user_profiles.work_experience)"),
			"sunshine_credit": gorm.Expr("COALESCE(excluded.sunshine_credit, user_profiles.sunshine_credit)"),
			"registered_at":   gorm.Expr("COALESCE(excluded.registered_at, user_profiles.registered_at)"),
			"statuses_count":  gorm.Expr("COALESCE(excluded.statuses_count, user_profiles.statuses_count)"),
			"friends_count":   gorm.Expr("COALESCE(excluded.friends_count, user_profiles.friends_count)"),
			"followers_count": gorm.Expr("COALESCE(excluded.followers_count, user_profiles.followers_count)"),
			"description":     gorm.Expr("COALESCE(excluded.description, user_profiles.description)"),
			"profile_url":     gorm.Expr("COALESCE(excluded.profile_url, user_profiles.profile_url)"),
			"avatar_url":      gorm.Expr("COALESCE(excluded.avatar_url, user_profiles.avatar_url)"),
			"avatar_hd_url":   gorm.Expr("COALESCE(excluded.avatar_hd_url, user_profiles.avatar_hd_url)"),
			"weibo_level":     gorm.Expr("COALESCE(excluded.weibo_level, user_profiles.weibo_level)"),
			"member_level":    gorm.Expr("COALESCE(excluded.member_level, user_profiles.member_level)"),
			"verified":        gorm.Expr("excluded.verified"),
			"verified_type":   gorm.Expr("COALESCE(excluded.verified_type, user_profiles.verified_type)"),
			"verified_reason": gorm.Expr("COALESCE(excluded.verified_reason, user_profiles.verified_reason)"),
			"raw_json":        gorm.Expr("excluded.raw_json"),
			"scraped_at":      gorm.Expr(nowEpochExpr),
			"updated_at":      gorm.Expr(nowEpochExpr),
		}),
	}).Create(&row).Error
}

// ── Crawl Commands & Post Reads ──────────────────────────────────────────────

func (s *Store) ExpireStaleCommands(ctx context.Context) error {
	return s.gdb(ctx).Model(&models.CrawlCommand{}).
		Where("status IN ('pending', 'running') AND expires_at <= " + nowEpochExpr).
		Updates(map[string]any{
			"status":     "expired",
			"error":      gorm.Expr("CASE WHEN status = 'running' THEN 'command expired before collector completed it' ELSE 'command expired before collector claimed it' END"),
			"updated_at": gorm.Expr(nowEpochExpr),
		}).Error
}

func (s *Store) ClaimDueCommand(ctx context.Context, accountID, owner string) (*CrawlCommandRecord, error) {
	if err := s.ExpireStaleCommands(ctx); err != nil {
		return nil, err
	}
	var c CrawlCommandRecord
	var claimed bool
	err := s.withTx(ctx, func(tx *Store) error {
		var id int64
		err := tx.gdb(ctx).Model(&models.CrawlCommand{}).
			Clauses(clause.Locking{Strength: "UPDATE", Options: "SKIP LOCKED"}).
			Where("account_id = ? AND status = 'pending' AND expires_at > "+nowEpochExpr, accountID).
			Order("created_at ASC, id ASC").
			Limit(1).
			Select("id").
			Take(&id).Error
		if models.IsNotFound(err) {
			return nil
		}
		if err != nil {
			return err
		}
		if err := tx.gdb(ctx).Model(&models.CrawlCommand{}).Where("id = ?", id).Updates(map[string]any{
			"status":     "running",
			"claimed_by": owner,
			"claimed_at": gorm.Expr(nowEpochExpr),
			"updated_at": gorm.Expr(nowEpochExpr),
		}).Error; err != nil {
			return err
		}
		if err := tx.gdb(ctx).Model(&models.CrawlCommand{}).
			Where("id = ?", id).
			Select("id, account_id, group_id, kind, payload_json, created_at").
			Take(&c).Error; err != nil {
			return err
		}
		claimed = true
		return nil
	})
	if err != nil || !claimed {
		return nil, err
	}
	return &c, nil
}

func (s *Store) CompleteCommand(ctx context.Context, id int64, owner string, result any) (string, error) {
	rb, _ := json.Marshal(result)
	var finalStatus string
	err := s.withTx(ctx, func(tx *Store) error {
		var exp int64
		err := tx.gdb(ctx).Model(&models.CrawlCommand{}).
			Clauses(clause.Locking{Strength: "UPDATE"}).
			Where("id = ? AND claimed_by = ? AND status = 'running'", id, owner).
			Select("expires_at").
			Take(&exp).Error
		if models.IsNotFound(err) {
			finalStatus = "failed"
			return nil
		}
		if err != nil {
			return err
		}
		res := tx.gdb(ctx).Model(&models.CrawlCommand{}).
			Where("id = ? AND claimed_by = ? AND status = 'running'", id, owner).
			Updates(map[string]any{
				"status":      gorm.Expr("CASE WHEN expires_at <= " + nowEpochExpr + " THEN 'expired' ELSE 'succeeded' END"),
				"result_json": gorm.Expr("CASE WHEN expires_at <= "+nowEpochExpr+" THEN NULL ELSE ?::jsonb END", string(rb)),
				"error":       gorm.Expr("CASE WHEN expires_at <= " + nowEpochExpr + " THEN 'command expired before collector completed it' ELSE NULL END"),
				"updated_at":  gorm.Expr(nowEpochExpr),
			})
		if res.Error != nil {
			return res.Error
		}
		return tx.gdb(ctx).Model(&models.CrawlCommand{}).Where("id = ?", id).Select("status").Take(&finalStatus).Error
	})
	return finalStatus, err
}

func (s *Store) FailCommand(ctx context.Context, id int64, owner, errMsg string) error {
	return s.gdb(ctx).Model(&models.CrawlCommand{}).
		Where("id = ? AND claimed_by = ? AND status = 'running'", id, owner).
		Updates(map[string]any{
			"status":      gorm.Expr("CASE WHEN expires_at <= " + nowEpochExpr + " THEN 'expired' ELSE 'failed' END"),
			"result_json": nil,
			"error":       gorm.Expr("CASE WHEN expires_at <= "+nowEpochExpr+" THEN 'command expired before collector completed it' ELSE ? END", errMsg),
			"updated_at":  gorm.Expr(nowEpochExpr),
		}).Error
}

func (s *Store) ClaimPostRead(ctx context.Context, accountID, ownerUserID string) (*PostReadJob, error) {
	var j PostReadJob
	var claimed bool
	err := s.withTx(ctx, func(tx *Store) error {
		var id string
		err := tx.gdb(ctx).Model(&models.PostRead{}).
			Joins("JOIN accounts AS a ON a.account_id = post_reads.account_id AND a.owner_user_id = post_reads.owner_user_id").
			Clauses(clause.Locking{Strength: "UPDATE", Table: clause.Table{Name: "post_reads"}, Options: "SKIP LOCKED"}).
			Where("post_reads.account_id = ? AND post_reads.owner_user_id = ? AND post_reads.status = 'pending' AND post_reads.expires_at > "+nowEpochExpr, accountID, ownerUserID).
			Order("post_reads.expires_at, post_reads.id").
			Limit(1).
			Select("post_reads.id").
			Take(&id).Error
		if models.IsNotFound(err) {
			return nil
		}
		if err != nil {
			return err
		}
		if err := tx.gdb(ctx).Model(&models.PostRead{}).Where("id = ?", id).Update("status", "running").Error; err != nil {
			return err
		}
		if err := tx.gdb(ctx).Model(&models.PostRead{}).
			Where("id = ?", id).
			Select("id, account_id, owner_user_id, url, expires_at, GREATEST(0, expires_at - " + nowEpochExpr + ")::int AS remaining_seconds").
			Take(&j).Error; err != nil {
			return err
		}
		claimed = true
		return nil
	})
	if err != nil || !claimed {
		return nil, err
	}
	return &j, nil
}

func (s *Store) FinishPostRead(ctx context.Context, id, ownerUserID string, value *PostReadResult, errCode string) error {
	var valJSON any
	if value != nil {
		b, _ := json.Marshal(value)
		valJSON = string(b)
	}
	return s.gdb(ctx).Model(&models.PostRead{}).
		Where("id = ? AND owner_user_id = ? AND status = 'running' AND expires_at > "+nowEpochExpr, id, ownerUserID).
		Updates(map[string]any{
			"status": "done",
			"result": valJSON,
			"error":  nullIfEmpty(errCode),
		}).Error
}

// ── QR Onboarding ────────────────────────────────────────────────────────────

func (s *Store) ExpireStaleOnboarding(ctx context.Context, maxAgeSeconds int) error {
	if maxAgeSeconds < 1 {
		maxAgeSeconds = 1
	}
	return s.gdb(ctx).Model(&models.AccountOnboardingSession{}).
		Where("status IN ('pending','launching','awaiting_scan','awaiting_confirm','awaiting_code','awaiting_verification') AND (updated_at < "+nowEpochExpr+" - ? OR created_at < "+nowEpochExpr+" - ?)",
			maxAgeSeconds, maxAgeSeconds).
		Updates(map[string]any{
			"status":        "expired",
			"qr_image":      nil,
			"qr_expires_at": nil,
			"error":         "onboarding timed out",
			"updated_at":    gorm.Expr(nowEpochExpr),
		}).Error
}

func (s *Store) ClaimNextPendingOnboarding(ctx context.Context) (*OnboardingSession, error) {
	var o OnboardingSession
	var claimed bool
	err := s.withTx(ctx, func(tx *Store) error {
		var id int64
		err := tx.gdb(ctx).Model(&models.AccountOnboardingSession{}).
			Clauses(clause.Locking{Strength: "UPDATE", Options: "SKIP LOCKED"}).
			Where("status = 'pending' AND mode = 'qr'").
			Order("created_at ASC").
			Limit(1).
			Select("id").
			Take(&id).Error
		if models.IsNotFound(err) {
			return nil
		}
		if err != nil {
			return err
		}
		if err := tx.gdb(ctx).Model(&models.AccountOnboardingSession{}).
			Where("id = ?", id).
			Updates(map[string]any{
				"status":     "launching",
				"claimed_at": gorm.Expr(nowEpochExpr),
				"updated_at": gorm.Expr(nowEpochExpr),
			}).Error; err != nil {
			return err
		}
		if err := tx.gdb(ctx).Model(&models.AccountOnboardingSession{}).
			Where("id = ?", id).
			Select("id, COALESCE(target_account_id, '') AS target_account_id, COALESCE(target_uid, '') AS target_uid, owner_user_id, label, mode, status").
			Take(&o).Error; err != nil {
			return err
		}
		claimed = true
		return nil
	})
	if err != nil || !claimed {
		return nil, err
	}
	return &o, nil
}

func (s *Store) GetOnboardingSessionStatus(ctx context.Context, id int64, ownerUserID string) (string, error) {
	var st string
	err := s.gdb(ctx).Model(&models.AccountOnboardingSession{}).
		Where("id = ? AND owner_user_id = ?", id, ownerUserID).
		Select("status").
		Take(&st).Error
	if models.IsNotFound(err) {
		return "", nil
	}
	return st, err
}

func (s *Store) UpdateOnboardingStatus(ctx context.Context, id int64, status string, qrImage *string, qrExpiresAt *int64, errCode *string) error {
	updates := map[string]any{
		"status":     status,
		"updated_at": gorm.Expr(nowEpochExpr),
	}
	if qrImage != nil {
		if *qrImage == "" {
			updates["qr_image"] = nil
		} else {
			updates["qr_image"] = *qrImage
		}
	}
	if qrExpiresAt != nil {
		updates["qr_expires_at"] = *qrExpiresAt
	}
	if errCode != nil {
		if *errCode == "" {
			updates["error"] = nil
		} else {
			updates["error"] = *errCode
		}
	}
	return s.gdb(ctx).Model(&models.AccountOnboardingSession{}).
		Where("id = ? AND status IN ('pending','launching','awaiting_scan','awaiting_confirm','awaiting_code','awaiting_verification')", id).
		Updates(updates).Error
}

func (s *Store) CompleteQROnboarding(
	ctx context.Context,
	id int64,
	ownerUserID, uid, label, profileDir, screenName, avatarURL string,
	primary any,
	cookiesJSON string,
) (bool, string, error) {
	var completed bool
	var outAccountID string
	err := s.withTx(ctx, func(tx *Store) error {
		if err := models.AdvisoryXactLockHash(tx.gdb(ctx), "weibogroup:onboarding:"+ownerUserID); err != nil {
			return err
		}
		var sessRow struct {
			TargetAccountID sql.NullString `gorm:"column:target_account_id"`
			TargetUID       sql.NullString `gorm:"column:target_uid"`
		}
		err := tx.gdb(ctx).Model(&models.AccountOnboardingSession{}).
			Clauses(clause.Locking{Strength: "UPDATE"}).
			Where("id = ? AND owner_user_id = ? AND status IN ('awaiting_scan', 'awaiting_confirm') AND qr_expires_at > "+nowEpochExpr, id, ownerUserID).
			Select("target_account_id, target_uid").
			Take(&sessRow).Error
		if models.IsNotFound(err) {
			completed = false
			return nil
		}
		if err != nil {
			return err
		}
		if !IsMessageID(uid) {
			return errors.New("UID_MISMATCH")
		}
		if sessRow.TargetAccountID.Valid && sessRow.TargetUID.String != uid {
			return errors.New("UID_MISMATCH")
		}
		if err := models.AdvisoryXactLockHash(tx.gdb(ctx), "weibogroup:weibo-uid:"+uid); err != nil {
			return err
		}
		existAcc, existOwner, hasExist, err := tx.AccountForVerifiedUID(ctx, uid)
		if err != nil {
			return err
		}
		if cookiesJSON == "" || cookiesJSON == "[]" {
			return errors.New("QR_UNAVAILABLE")
		}
		rawBytes, _ := json.Marshal(primary)
		accountID := uid
		if sessRow.TargetAccountID.Valid {
			if !hasExist || existAcc != sessRow.TargetAccountID.String || existOwner != ownerUserID {
				return errors.New("UID_MISMATCH")
			}
			accountID = existAcc
			res := tx.gdb(ctx).Model(&models.Account{}).
				Where("account_id = ? AND owner_user_id = ? AND COALESCE(NULLIF(uid, ''), account_id) = ?", accountID, ownerUserID, uid).
				Updates(map[string]any{
					"cookies_json":       cookiesJSON,
					"session_generation": gorm.Expr("session_generation + 1"),
					"session_status":     "active",
					"session_checked_at": gorm.Expr(nowEpochExpr),
					"updated_at":         gorm.Expr(nowEpochExpr),
					"screen_name":        gorm.Expr("COALESCE(?, screen_name)", nullIfEmpty(screenName)),
					"avatar_url":         gorm.Expr("COALESCE(?, avatar_url)", nullIfEmpty(avatarURL)),
					"raw_json":           string(rawBytes),
				})
			if res.Error != nil || res.RowsAffected == 0 {
				return errors.New("UID_MISMATCH")
			}
			var storedProfDir string
			_ = tx.gdb(ctx).Model(&models.Account{}).Where("account_id = ?", accountID).Select("profile_dir").Take(&storedProfDir).Error
			if storedProfDir != "" {
				profileDir = storedProfDir
			}
		} else {
			if hasExist {
				if existOwner == ownerUserID {
					return errors.New("USE_RESCAN")
				}
				return errors.New("UID_TAKEN")
			}
			leaseOwner := "qr-create:" + strconv.FormatInt(id, 10)
			okLease, err := tx.AcquireAccountLease(ctx, uid, leaseOwner, DefaultLeaseTTLSec)
			if err != nil {
				return err
			}
			if !okLease {
				return errors.New("ACCOUNT_BUSY")
			}
			now, err := tx.CurrentEpoch(ctx)
			if err != nil {
				return err
			}
			newAcc := models.Account{
				AccountID:        uid,
				OwnerUserID:      ownerUserID,
				Label:            strPtrIfNonEmpty(label),
				ProfileDir:       profileDir,
				UID:              &uid,
				ScreenName:       strPtrIfNonEmpty(screenName),
				AvatarURL:        strPtrIfNonEmpty(avatarURL),
				Enabled:          1,
				RawJSON:          rawBytes,
				CookiesJSON:      &cookiesJSON,
				SessionStatus:    "active",
				SessionCheckedAt: &now,
				UpdatedAt:        now,
			}
			ins := tx.gdb(ctx).Select(
				"AccountID", "OwnerUserID", "Label", "ProfileDir", "UID", "ScreenName",
				"AvatarURL", "Enabled", "RawJSON", "CookiesJSON", "SessionStatus", "SessionCheckedAt", "UpdatedAt",
			).Clauses(clause.OnConflict{
				Columns:   []clause.Column{{Name: "account_id"}},
				DoNothing: true,
			}).Create(&newAcc)
			if ins.Error != nil {
				return ins.Error
			}
			if ins.RowsAffected == 0 {
				return errors.New("UID_TAKEN")
			}
			_ = tx.ReleaseAccountLease(ctx, uid, leaseOwner)
		}

		fin := tx.gdb(ctx).Model(&models.AccountOnboardingSession{}).
			Where("id = ? AND qr_expires_at > "+nowEpochExpr, id).
			Updates(map[string]any{
				"status":        "success",
				"account_id":    accountID,
				"profile_dir":   profileDir,
				"qr_image":      nil,
				"qr_expires_at": nil,
				"error":         nil,
				"updated_at":    gorm.Expr(nowEpochExpr),
			})
		if fin.Error != nil {
			return fin.Error
		}
		if fin.RowsAffected == 0 {
			return errors.New("QR_EXPIRED")
		}
		completed = true
		outAccountID = accountID
		return nil
	})
	return completed, outAccountID, err
}
