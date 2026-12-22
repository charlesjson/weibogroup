// Package collector implements the pure-Go Weibo group chat collector runtime,
// including session supervision, CometD realtime ingestion, cookie refresh,
// REST polling/history backfill, quote repair, FID/avatar caching, and QR onboarding.
package collector

import (
	"time"

	"weibogroup/internal/weiboclient"
)

const (
	WeiboSource             = weiboclient.WeiboSource
	QueryMessagesMax        = 50
	WebIMMaxAttempts        = 12
	DefaultLeaseTTLSec      = 120
	WatchdogInterval        = 30 * time.Second
	HistoryLeaseSec         = 120
	HistoryMaxAttempts      = 10
	SessionFailureCD        = 600
	GapRequeueMaxDelay      = 6 * 3600
	GapRequeueBaseDelay     = 30
	ProfileSyncInterval     = 24 * 3600
	StaleProfileAgeSec      = 7 * 24 * 3600
	AudioFIDMarker          = "__weibo_audio__"
	AccountStatusUnknown    = "unknown"
	AccountStatusActive     = "active"
	AccountStatusDegraded   = "degraded"
	AccountStatusNeedsLogin = "needs-login"
)

type RuntimeAccount struct {
	ID                string `gorm:"column:id"`
	OwnerUserID       string `gorm:"column:owner_user_id"`
	ConfigID          string `gorm:"column:config_id"`
	SessionGeneration int    `gorm:"column:session_generation"`
	Label             string `gorm:"column:label"`
	ScreenName        string `gorm:"column:screen_name"`
	ProfileDir        string `gorm:"column:profile_dir"`
	UID               string `gorm:"column:uid"`
	CookiesJSON       string `gorm:"column:cookies_json"`
	SessionStatus     string `gorm:"column:session_status"`
	Enabled           bool   `gorm:"column:enabled"`
}

type ResolvedGroup struct {
	AccountID string `gorm:"column:account_id"`
	ID        string `gorm:"column:id"`
	Name      string `gorm:"column:name"`
}

type CollectionGroupState struct {
	Tracked bool
	Name    string
}

type StoredUser struct {
	AccountID  string
	UID        string
	ScreenName string
	ProfileURL string
	AvatarURL  string
	RawJSON    []byte
}

type ParsedQuote struct {
	Sender        *string      `json:"sender"`
	SenderUID     *string      `json:"senderUid,omitempty"`
	MessageID     *string      `json:"messageId,omitempty"`
	Text          string       `json:"text"`
	Nested        *ParsedQuote `json:"nested"`
	QuotedContent string       `json:"quotedContent,omitempty"`
}

type StoredMessage struct {
	AccountID         string
	GroupID           string
	MessageID         string
	MessageTime       *int64
	SenderUID         string
	SenderName        string
	Content           *string
	MessageType       *int
	SubType           *int
	MediaType         *int
	RecallStatus      *int
	IsSystem          bool
	MessageKind       string
	IsRecalled        bool
	RecallPlaceholder bool
	Source            string
	AlertEligible     bool
	RawJSON           []byte
	RawObj            map[string]any
	Quote             *ParsedQuote
}

type PendingAlertEvent struct {
	AccountID   string
	GroupID     string
	MessageID   string
	Source      string
	PayloadJSON string
	Priority    int16
}

type StoredAsset struct {
	AccountID string
	GroupID   string
	MessageID string
	AssetType string
	AssetKey  string
	URL       string
	Title     string
	RawJSON   []byte
}

type NormalizedMessage struct {
	User    *StoredUser
	Message StoredMessage
	Assets  []StoredAsset
	FIDs    []string
}

type IngestOptions struct {
	PushOnly          bool
	InsertOnly        bool
	RecallPlaceholder *bool
	SilentBulk        bool
}

type PersistBatchResult struct {
	Saved           int
	SavedMessageIDs map[string]struct{}
	OldestMID       string
	NewestMID       string
	LastMessageTime *int64
	HasUrgentAlert  bool
	FIDOwners       map[string]map[string]struct{}
	EmojiFilenames  []string
}

type AlertEventPayload struct {
	Content     string `json:"content"`
	SenderUID   string `json:"senderUid"`
	SenderName  string `json:"senderName"`
	MessageTime *int64 `json:"messageTime"`
	GroupName   string `json:"groupName"`
}

type PublicationState struct {
	MediaType *int
	HasImage  bool
}

type CrawlSessionRecord struct {
	ID            int64  `gorm:"column:id"`
	AccountID     string `gorm:"column:account_id"`
	GroupID       string `gorm:"column:group_id"`
	SessionNewest string `gorm:"column:session_newest"`
	SessionOldest string `gorm:"column:session_oldest"`
	GapFilledAt   *int64 `gorm:"column:gap_filled_at"`
	LastPollAt    *int64 `gorm:"column:last_poll_at"`
	LastHistoryAt *int64 `gorm:"column:last_history_at"`
}

type GapRecord struct {
	SessionID int64
	CursorMID string
	TargetMID string
}

type HistoryJobRecord struct {
	ID               int64  `gorm:"column:id"`
	AccountID        string `gorm:"column:account_id"`
	GroupID          string `gorm:"column:group_id"`
	Status           string `gorm:"column:status"`
	JobKind          string `gorm:"column:job_kind"`
	RequestCount     int    `gorm:"column:request_count"`
	RequestedPages   int    `gorm:"column:requested_pages"`
	IntervalSeconds  int    `gorm:"column:interval_seconds"`
	DurationSeconds  int    `gorm:"column:duration_seconds"`
	FetchedCount     int    `gorm:"column:fetched_count"`
	SavedCount       int    `gorm:"column:saved_count"`
	PagesDone        int    `gorm:"column:pages_done"`
	Attempts         int    `gorm:"column:attempts"`
	Exhausted        bool   `gorm:"column:exhausted"`
	CursorMID        string `gorm:"column:cursor_mid"`
	TargetMID        string `gorm:"column:target_mid"`
	SessionID        *int64 `gorm:"column:session_id"`
	PayloadJSON      []byte `gorm:"column:payload_json"`
	ClaimGeneration  int    `gorm:"column:claim_generation"`
	StartedAt        *int64 `gorm:"column:started_at"`
	UpdatedAt        int64  `gorm:"column:updated_at"`
	CreatedAt        int64  `gorm:"column:created_at"`
	NextRunAt        int64  `gorm:"column:next_run_at"`
	CompletionReason string `gorm:"column:completion_reason"`
	Error            string `gorm:"column:error"`
}

type CrawlCommandRecord struct {
	ID          int64  `gorm:"column:id"`
	AccountID   string `gorm:"column:account_id"`
	GroupID     string `gorm:"column:group_id"`
	Kind        string `gorm:"column:kind"`
	PayloadJSON []byte `gorm:"column:payload_json"`
	CreatedAt   int64  `gorm:"column:created_at"`
}

type PostReadJob struct {
	ID               string `gorm:"column:id"`
	AccountID        string `gorm:"column:account_id"`
	OwnerUserID      string `gorm:"column:owner_user_id"`
	URL              string `gorm:"column:url"`
	ExpiresAt        int64  `gorm:"column:expires_at"`
	RemainingSeconds int64  `gorm:"column:remaining_seconds"`
}

type PostBody struct {
	ID          string    `json:"id"`
	URL         string    `json:"url"`
	Author      *string   `json:"author"`
	PublishedAt *string   `json:"publishedAt"`
	Text        string    `json:"text"`
	Complete    bool      `json:"complete"`
	QuotedPost  *PostBody `json:"quotedPost,omitempty"`
}

type PostReadResult struct {
	Post       PostBody `json:"post"`
	Source     string   `json:"source"`
	ReadAt     string   `json:"readAt"`
	ArchivedAt string   `json:"archivedAt,omitempty"`
	Complete   bool     `json:"complete"`
	Reason     string   `json:"reason,omitempty"`
}

type WebIMInboxRow struct {
	ID           string
	GroupID      string
	GroupName    string
	Payload      map[string]any
	Attempts     int
	TargetMisses int
}

type OnboardingSession struct {
	ID              int64  `gorm:"column:id"`
	TargetAccountID string `gorm:"column:target_account_id"`
	TargetUID       string `gorm:"column:target_uid"`
	OwnerUserID     string `gorm:"column:owner_user_id"`
	Label           string `gorm:"column:label"`
	Mode            string `gorm:"column:mode"`
	Status          string `gorm:"column:status"`
}

type BrokenFIDAsset struct {
	GroupID   string `gorm:"column:group_id"`
	MessageID string `gorm:"column:message_id"`
	AssetKey  string `gorm:"column:asset_key"`
}

type AccountRunOutcome string

const (
	OutcomeCollected         AccountRunOutcome = "collected"
	OutcomeLeased            AccountRunOutcome = "leased"
	OutcomeNeedsLogin        AccountRunOutcome = "needs-login"
	OutcomeAlreadyNeedsLogin AccountRunOutcome = "already-needs-login"
	OutcomeAccountChanged    AccountRunOutcome = "account-changed"
	OutcomeInterrupted       AccountRunOutcome = "interrupted"
	OutcomeNoGroups          AccountRunOutcome = "no-groups"
	OutcomeFailed            AccountRunOutcome = "failed"
)

type OneShotResult struct {
	AccountID string
	Outcome   AccountRunOutcome
}

// OneShotExitCode preserves the exact exit code contract of the collector CLI:
// 1 on any failed/needs-login account, 2 on empty or incomplete non-failure
// outcomes, and 0 when every enabled account completed collection.
func OneShotExitCode(results []OneShotResult) int {
	for _, r := range results {
		if r.Outcome == OutcomeFailed || r.Outcome == OutcomeNeedsLogin {
			return 1
		}
	}
	if len(results) == 0 {
		return 2
	}
	for _, r := range results {
		if r.Outcome != OutcomeCollected {
			return 2
		}
	}
	return 0
}
