package archive

import (
	"context"
	"database/sql"

	"gorm.io/gorm"
	"weibogroup/internal/models"
)

// GroupState is the durable signature used by the existing viewer's PG poll.
// A missing group (including a foreign group) has Found=false. It is also a
// change when a previously visible group disappears.
type GroupState struct {
	Found           bool
	MessageCount    int64
	QuoteRevision   int64
	NewestMessageID sql.NullString
	LastMessageTime sql.NullInt64
}

// ReadGroupState accepts the caller's GORM handle, including a transaction.
// Authorization, group counters and the message tail share one PG snapshot.
func ReadGroupState(ctx context.Context, db *gorm.DB, owner, account, group string) (GroupState, error) {
	var s GroupState
	err := db.WithContext(ctx).Raw(`SELECT true AS found,coalesce(c.message_count,0) AS message_count,g.quote_revision,
		(SELECT m.message_id FROM messages m WHERE m.account_id=g.account_id AND m.group_id=g.group_id AND m.is_deleted=0
		 ORDER BY coalesce(m.message_time,0) DESC,`+models.MessageIDOrder+` DESC,m.message_id DESC LIMIT 1) AS newest_message_id,
		(SELECT max(m.message_time) FROM messages m WHERE m.account_id=g.account_id AND m.group_id=g.group_id AND m.is_deleted=0) AS last_message_time
		FROM groups g JOIN accounts a ON a.account_id=g.account_id
		LEFT JOIN group_message_counts c ON c.account_id=g.account_id AND c.group_id=g.group_id
		WHERE a.owner_user_id=? AND g.account_id=? AND g.group_id=?`, owner, account, group).Scan(&s).Error
	return s, err
}
