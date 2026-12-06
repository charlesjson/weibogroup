package viewer

import (
	"context"
	"encoding/json"
	"errors"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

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
	err := db.WithContext(ctx).Table("(SELECT 1) AS _").Select("extract(epoch from now())::bigint").Scan(&now).Error
	return now, err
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

// gormExecExpr updates a column with an expression or skips if unneeded; keep clause package used.
var _ = clause.OnConflict{}
