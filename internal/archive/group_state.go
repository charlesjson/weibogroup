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
		Model(&models.Message{}).
		Select("messages.message_id, messages.message_time, messages.is_recalled, md5(jsonb_build_array(messages.content,messages.message_kind,messages.message_type,messages.sub_type,messages.media_type,messages.sender_uid,messages.sender_name,messages.recall_status,messages.is_recalled,messages.is_system,messages.quote)::text) AS signature").
		Where("messages.account_id = groups.account_id AND messages.group_id = groups.group_id AND messages.is_deleted = 0").
		Order("coalesce(messages.message_time,0) DESC, " + models.MessageIDOrderFor("messages.message_id") + " DESC, messages.message_id DESC").
		Limit(1)
	err := db.WithContext(ctx).
		Model(&models.Group{}).
		Select(
			"true AS found, coalesce(c.message_count,0) AS message_count, groups.quote_revision, tail.message_id AS newest_message_id, coalesce(tail.is_recalled=1,false) AS tail_recalled, coalesce(tail.signature,'') AS tail_signature, tail.message_time AS last_message_time",
		).
		Joins("JOIN accounts AS a ON a.account_id = groups.account_id").
		Joins("LEFT JOIN group_message_counts AS c ON c.account_id = groups.account_id AND c.group_id = groups.group_id").
		Joins("LEFT JOIN LATERAL (?) tail ON true", tailSub).
		Where("a.owner_user_id = ? AND groups.account_id = ? AND groups.group_id = ?", owner, account, group).
		Scan(&s).Error
	return s, err
}
