package archive

import (
	"context"
	"database/sql"

	"gorm.io/gorm"
	"weibogroup/internal/models"
)

// GroupState extends the viewer's durable PG poll signature with the visible
// tail's presentation fields. Only the one indexed tail row needs hashing.
// A missing group (including a foreign group) has Found=false. It is also a
// change when a previously visible group disappears.
type GroupState struct {
	Found           bool           `gorm:"column:found"`
	MessageCount    int64          `gorm:"column:message_count"`
	QuoteRevision   int64          `gorm:"column:quote_revision"`
	NewestMessageID sql.NullString `gorm:"column:newest_message_id"`
	TailRecalled    bool           `gorm:"column:tail_recalled"`
	TailSignature   string         `gorm:"column:tail_signature"`
	LastMessageTime sql.NullInt64  `gorm:"column:last_message_time"`
}

// ReadGroupState accepts the caller's GORM handle, including a transaction.
// Authorization, group counters and the message tail share one PG snapshot.
func ReadGroupState(ctx context.Context, db *gorm.DB, owner, account, group string) (GroupState, error) {
	var s GroupState
	tailSub := db.Session(&gorm.Session{NewDB: true}).
		Table("messages m").
		Select("m.message_id, m.message_time, m.is_recalled, md5(jsonb_build_array(m.content,m.message_kind,m.message_type,m.sub_type,m.media_type,m.sender_uid,m.sender_name,m.recall_status,m.is_recalled,m.is_system,m.quote)::text) AS signature").
		Where("m.account_id = g.account_id AND m.group_id = g.group_id AND m.is_deleted = 0").
		Order("coalesce(m.message_time,0) DESC, " + models.MessageIDOrder + " DESC, m.message_id DESC").
		Limit(1)
	err := db.WithContext(ctx).
		Table("groups g").
		Select(
			"true AS found, coalesce(c.message_count,0) AS message_count, g.quote_revision, tail.message_id AS newest_message_id, coalesce(tail.is_recalled=1,false) AS tail_recalled, coalesce(tail.signature,'') AS tail_signature, tail.message_time AS last_message_time",
		).
		Joins("JOIN accounts a ON a.account_id = g.account_id").
		Joins("LEFT JOIN group_message_counts c ON c.account_id = g.account_id AND c.group_id = g.group_id").
		Joins("LEFT JOIN LATERAL (?) tail ON true", tailSub).
		Where("a.owner_user_id = ? AND g.account_id = ? AND g.group_id = ?", owner, account, group).
		Scan(&s).Error
	return s, err
}
