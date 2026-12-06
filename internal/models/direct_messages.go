package models

type DirectMessageThread struct {
	AccountID       string  `gorm:"column:account_id;primaryKey"`
	PeerUID         string  `gorm:"column:peer_uid;primaryKey"`
	PeerScreenName  string  `gorm:"column:peer_screen_name"`
	PeerAvatarURL   string  `gorm:"column:peer_avatar_url"`
	PeerVerified    int     `gorm:"column:peer_verified"`
	PeerDescription string  `gorm:"column:peer_description"`
	LastMessageID   *string `gorm:"column:last_message_id"`
	LastMessageText string  `gorm:"column:last_message_text"`
	LastMessageTime int64   `gorm:"column:last_message_time"`
	UnreadCount     int     `gorm:"column:unread_count"`
	ReadMessageID   *string `gorm:"column:read_message_id"`
	Tracked         int     `gorm:"column:tracked"`
	IsUnfollowed    int     `gorm:"column:is_unfollowed"`
	MessageCount    int     `gorm:"column:message_count"`
	SyncedAt        int64   `gorm:"column:synced_at"`
	CreatedAt       int64   `gorm:"column:created_at"`
	UpdatedAt       int64   `gorm:"column:updated_at"`
}

func (DirectMessageThread) TableName() string { return "direct_message_threads" }

type DirectMessage struct {
	AccountID       string `gorm:"column:account_id;primaryKey"`
	PeerUID         string `gorm:"column:peer_uid;primaryKey"`
	MessageID       string `gorm:"column:message_id;primaryKey"`
	SenderUID       string `gorm:"column:sender_uid"`
	SenderName      string `gorm:"column:sender_name"`
	SenderAvatarURL string `gorm:"column:sender_avatar_url"`
	RecipientUID    string `gorm:"column:recipient_uid"`
	Content         string `gorm:"column:content"`
	MessageTime     int64  `gorm:"column:message_time"`
	MediaType       int    `gorm:"column:media_type"`
	AssetsJSON      []byte `gorm:"column:assets_json;type:jsonb"`
	RawJSON         []byte `gorm:"column:raw_json;type:jsonb"`
	CreatedAt       int64  `gorm:"column:created_at"`
	UpdatedAt       int64  `gorm:"column:updated_at"`
}

func (DirectMessage) TableName() string { return "direct_messages" }
