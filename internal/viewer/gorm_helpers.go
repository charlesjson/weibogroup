package viewer

import (
	"context"
	"encoding/json"
	"errors"

	"gorm.io/gorm"

	"weibogroup/internal/models"
)

func (s *Server) gdb(ctx context.Context) *gorm.DB {
	return s.orm.WithContext(ctx)
}

func (s *Server) txGorm(ctx context.Context, fn func(*gorm.DB) error) error {
	return s.orm.WithContext(ctx).Transaction(fn)
}

func advisoryXactLock(tx *gorm.DB, key string) error {
	return models.AdvisoryXactLockHash(tx, key)
}

func advisoryXactLockID(tx *gorm.DB, id int64) error {
	return models.AdvisoryXactLockInt(tx, id)
}

func advisoryXactLockPair(tx *gorm.DB, key string, id int64) error {
	return models.AdvisoryXactLockHashInt(tx, key, id)
}

func dbNowEpoch(ctx context.Context, db *gorm.DB) (int64, error) {
	var now int64
	err := db.WithContext(ctx).Session(&gorm.Session{NewDB: true}).Raw("SELECT extract(epoch from now())::bigint").Scan(&now).Error
	return now, err
}

func messageOrderExpr(colPrefix string) string {
	t := colPrefix + "message_time"
	id := colPrefix + "message_id"
	return "COALESCE(" + t + ", 0), " + models.MessageIDOrderFor(id) + ", " + id
}

func messageOrderDescExpr(colPrefix string) string {
	t := colPrefix + "message_time"
	id := colPrefix + "message_id"
	return "COALESCE(" + t + ", 0) DESC, " + models.MessageIDOrderFor(id) + " DESC, " + id + " DESC"
}

func groupVisibleMessagesSubq(db *gorm.DB, cfg messageFilterConfig) *gorm.DB {
	q := db.Session(&gorm.Session{NewDB: true}).
		Model(&models.Message{}).
		Where("messages.account_id = g.account_id AND messages.group_id = g.group_id AND messages.is_deleted = 0")
	return applyMessageFilterToGorm(q, cfg, "messages")
}

func groupUnreadMessagesSubq(db *gorm.DB, requirePosTime bool, cfg messageFilterConfig) *gorm.DB {
	q := groupVisibleMessagesSubq(db, cfg)
	if requirePosTime {
		q = q.Where("messages.message_time >= rp.message_time")
	}
	return q.Where(
		"(COALESCE(messages.message_time, 0), " + models.MessageIDOrderFor("messages.message_id") + ", messages.message_id) > (COALESCE(rp.message_time, -1), " + models.MessageIDOrderFor("rp.message_id") + ", rp.message_id)",
	)
}

func groupUnreadSelect(db *gorm.DB, cfg messageFilterConfig) (string, []any) {
	if cfg.hasActiveFilters() {
		sql := `CASE WHEN rp.message_id IS NULL THEN (?) WHEN rp.message_time > 0 THEN (?) ELSE (?) END AS unread_count,
			CASE WHEN rp.message_id IS NULL THEN (?) WHEN rp.message_time > 0 THEN (?) ELSE (?) END AS first_unread_message_id`
		args := []any{
			groupVisibleMessagesSubq(db, cfg).Select("COUNT(*)"),
			groupUnreadMessagesSubq(db, true, cfg).Select("COUNT(*)"),
			groupUnreadMessagesSubq(db, false, cfg).Select("COUNT(*)"),
			groupVisibleMessagesSubq(db, cfg).Select("messages.message_id").Order(messageOrderExpr("messages.")).Limit(1),
			groupUnreadMessagesSubq(db, true, cfg).Select("messages.message_id").Order(messageOrderExpr("messages.")).Limit(1),
			groupUnreadMessagesSubq(db, false, cfg).Select("messages.message_id").Order(messageOrderExpr("messages.")).Limit(1),
		}
		return sql, args
	}
	sql := `CASE WHEN rp.message_id IS NULL THEN COALESCE(c.message_count, 0) WHEN rp.message_time > 0 THEN (?) ELSE (?) END AS unread_count,
		CASE WHEN rp.message_id IS NULL THEN (?) WHEN rp.message_time > 0 THEN (?) ELSE (?) END AS first_unread_message_id`
	args := []any{
		groupUnreadMessagesSubq(db, true, cfg).Select("COUNT(*)"),
		groupUnreadMessagesSubq(db, false, cfg).Select("COUNT(*)"),
		groupVisibleMessagesSubq(db, cfg).Select("messages.message_id").Order(messageOrderExpr("messages.")).Limit(1),
		groupUnreadMessagesSubq(db, true, cfg).Select("messages.message_id").Order(messageOrderExpr("messages.")).Limit(1),
		groupUnreadMessagesSubq(db, false, cfg).Select("messages.message_id").Order(messageOrderExpr("messages.")).Limit(1),
	}
	return sql, args
}

func ownerAccountExistsSubq(db *gorm.DB, owner, accountCol string) *gorm.DB {
	return db.Session(&gorm.Session{NewDB: true}).
		Model(&models.Account{}).
		Select("1").
		Where("accounts.account_id = "+accountCol+" AND accounts.owner_user_id = ?", owner)
}

func isNotFound(err error) bool {
	return models.IsNotFound(err)
}

func (s *Server) pingDB(ctx context.Context) error {
	if s.orm == nil {
		return errors.New("database handle is nil")
	}
	sqlDB, err := s.orm.DB()
	if err != nil {
		return err
	}
	return sqlDB.PingContext(ctx)
}

// gormScanner scans GORM query results into dynamic map rows for endpoints returning flexible JSON projections.
func gormRows(db *gorm.DB, query *gorm.DB) ([]object, error) {
	var data []string
	if err := db.Table("(?) AS v", query).Select("row_to_json(v)::text").Find(&data).Error; err != nil {
		return nil, err
	}
	out := make([]object, 0, len(data))
	for _, raw := range data {
		var m object
		if err := json.Unmarshal([]byte(raw), &m); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, nil
}

func gormRow(db *gorm.DB, query *gorm.DB) (object, error) {
	var raw string
	tx := query.Limit(1).Session(&gorm.Session{})
	err := db.Table("(?) AS result", tx).Select("row_to_json(result)::text").Take(&raw).Error
	if err != nil {
		return nil, err
	}
	var m object
	if err := json.Unmarshal([]byte(raw), &m); err != nil {
		return nil, err
	}
	return m, nil
}
