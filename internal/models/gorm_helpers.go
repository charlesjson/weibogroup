package models

import (
	"database/sql"
	"errors"

	"github.com/lib/pq"
	"gorm.io/gorm"
)

// IsNotFound returns true for GORM record-not-found or database/sql no-rows errors.
func IsNotFound(err error) bool {
	return errors.Is(err, gorm.ErrRecordNotFound) || errors.Is(err, sql.ErrNoRows)
}

// IsUniqueViolation reports whether err is a PostgreSQL 23505 unique violation,
// optionally scoped to a specific constraint name when constraint is non-empty.
func IsUniqueViolation(err error, constraint string) bool {
	if constraint == "" && errors.Is(err, gorm.ErrDuplicatedKey) {
		return true
	}
	var pg *pq.Error
	return errors.As(err, &pg) && pg.Code == "23505" && (constraint == "" || pg.Constraint == constraint)
}

func advisoryLockQuery(tx *gorm.DB, expr string, args ...any) error {
	var ignored sql.NullString
	return tx.Table("pg_catalog.pg_database").Where("datname = current_database()").Select(expr, args...).Scan(&ignored).Error
}

// AdvisoryXactLockHash acquires a transaction-scoped advisory lock on hashtext(key).
func AdvisoryXactLockHash(tx *gorm.DB, key string) error {
	return advisoryLockQuery(tx, "pg_advisory_xact_lock(hashtext(?))", key)
}

// AdvisoryXactLockInt acquires a transaction-scoped advisory lock on an integer ID.
func AdvisoryXactLockInt(tx *gorm.DB, id int64) error {
	return advisoryLockQuery(tx, "pg_advisory_xact_lock(?)", id)
}

// AdvisoryXactLockHashInt acquires a transaction-scoped advisory lock on (hashtext(key), id).
func AdvisoryXactLockHashInt(tx *gorm.DB, key string, id int64) error {
	return advisoryLockQuery(tx, "pg_advisory_xact_lock(hashtext(?), ?::int)", key, id)
}

// AdvisoryXactLockHashExt acquires a transaction-scoped advisory lock on hashtextextended(key, seed).
func AdvisoryXactLockHashExt(tx *gorm.DB, key string, seed int64) error {
	return advisoryLockQuery(tx, "pg_advisory_xact_lock(hashtextextended(?, ?))", key, seed)
}

// AdvisoryXactLockShared acquires a shared transaction-scoped advisory lock using raw SQL expression expr.
func AdvisoryXactLockShared(tx *gorm.DB, keyExpr string) error {
	return advisoryLockQuery(tx, "pg_advisory_xact_lock_shared("+keyExpr+")")
}
