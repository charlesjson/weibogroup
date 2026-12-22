package models

import (
	"github.com/lib/pq"
	"gorm.io/gorm"

	"weibogroup/internal/msgtype"
)

// NowEpochExpr returns the PostgreSQL expression for the current Unix timestamp in seconds.
func NowEpochExpr() any {
	return gorm.Expr("extract(epoch from now())::int")
}

// Priority tiers for alert_events and push_jobs scheduling.
const (
	PriorityBackfill int16 = -10
	PriorityNormal   int16 = 0
	PriorityUrgent   int16 = 100
)

type NotificationChannel struct {
	Platform        string `gorm:"column:platform;primaryKey"`
	ChannelConfigID int    `gorm:"column:channel_config_id;primaryKey"`
	OwnerUserID     string `gorm:"column:owner_user_id"`
	Enabled         int    `gorm:"column:enabled"`
	Locale          string `gorm:"column:locale"`
	DeletedAt       *int64 `gorm:"column:deleted_at"`
	CreatedAt       int64  `gorm:"column:created_at"`
	UpdatedAt       int64  `gorm:"column:updated_at"`
}

func (NotificationChannel) TableName() string { return "notification_channels" }

type TelegramBot struct {
	ID            int    `gorm:"column:id;primaryKey"`
	OwnerUserID   string `gorm:"column:owner_user_id"`
	Label         string `gorm:"column:label"`
	BotToken      string `gorm:"column:bot_token"`
	APIRoot       string `gorm:"column:api_root"`
	ProxyType     string `gorm:"column:proxy_type"`
	ProxyHost     string `gorm:"column:proxy_host"`
	ProxyPort     int    `gorm:"column:proxy_port"`
	ProxyUsername string `gorm:"column:proxy_username"`
	ProxyPassword string `gorm:"column:proxy_password"`
	DefaultTarget string `gorm:"column:default_target"`
	Enabled       int    `gorm:"column:enabled"`
	CreatedAt     int64  `gorm:"column:created_at"`
	UpdatedAt     int64  `gorm:"column:updated_at"`
}

func (TelegramBot) TableName() string { return "telegram_bots" }

type DiscordConfig struct {
	ID            int    `gorm:"column:id;primaryKey"`
	OwnerUserID   string `gorm:"column:owner_user_id"`
	Label         string `gorm:"column:label"`
	BotToken      string `gorm:"column:bot_token"`
	ApplicationID string `gorm:"column:application_id"`
	APIBase       string `gorm:"column:api_base"`
	ProxyType     string `gorm:"column:proxy_type"`
	ProxyHost     string `gorm:"column:proxy_host"`
	ProxyPort     int    `gorm:"column:proxy_port"`
	ProxyUsername string `gorm:"column:proxy_username"`
	ProxyPassword string `gorm:"column:proxy_password"`
	DefaultTarget string `gorm:"column:default_target"`
	Enabled       int    `gorm:"column:enabled"`
	CreatedAt     int64  `gorm:"column:created_at"`
	UpdatedAt     int64  `gorm:"column:updated_at"`
}

func (DiscordConfig) TableName() string { return "discord_configs" }

type PushTarget struct {
	ID              int    `gorm:"column:id;primaryKey"`
	OwnerUserID     string `gorm:"column:owner_user_id"`
	Platform        string `gorm:"column:platform"`
	ChannelConfigID int    `gorm:"column:channel_config_id"`
	ChatID          string `gorm:"column:chat_id"`
	ChatType        string `gorm:"column:chat_type"`
	DisplayName     string `gorm:"column:display_name"`
	Username        string `gorm:"column:username"`
	Source          string `gorm:"column:source"`
	Enabled         int    `gorm:"column:enabled"`
	CreatedAt       int64  `gorm:"column:created_at"`
	UpdatedAt       int64  `gorm:"column:updated_at"`
}

func (PushTarget) TableName() string { return "push_targets" }

type PushJob struct {
	ID              int64   `gorm:"column:id;primaryKey"`
	OwnerUserID     string  `gorm:"column:owner_user_id"`
	RuleID          *int    `gorm:"column:rule_id"`
	DestinationID   *int    `gorm:"column:destination_id"`
	AlertEventID    *int    `gorm:"column:alert_event_id"`
	Platform        string  `gorm:"column:platform"`
	ChannelConfigID int     `gorm:"column:channel_config_id"`
	TargetChat      string  `gorm:"column:target_chat"`
	AlertJSON       string  `gorm:"column:alert_json"`
	Template        *string `gorm:"column:template"`
	Status          string  `gorm:"column:status"`
	Priority        int16   `gorm:"column:priority;not null;default:0"`
	Attempts        int     `gorm:"column:attempts"`
	ClaimToken      *string `gorm:"column:claim_token"`
	ClaimedAt       *int64  `gorm:"column:claimed_at"`
	NextRetryAt     *int64  `gorm:"column:next_retry_at"`
	LastError       *string `gorm:"column:last_error"`
	SentAt          *int64  `gorm:"column:sent_at"`
	RecallRepair    []byte  `gorm:"column:recall_repair;type:jsonb"`
	CreatedAt       int64   `gorm:"column:created_at"`
	UpdatedAt       int64   `gorm:"column:updated_at"`
}

func (PushJob) TableName() string { return "push_jobs" }

type AIJobPublication struct {
	ID               int64   `gorm:"column:id;primaryKey"`
	JobID            string  `gorm:"column:job_id"`
	OwnerUserID      string  `gorm:"column:owner_user_id"`
	Platform         string  `gorm:"column:platform"`
	ChannelConfigID  int     `gorm:"column:channel_config_id"`
	TargetChat       string  `gorm:"column:target_chat"`
	ReplyToMessageID *string `gorm:"column:reply_to_message_id"`
	Status           string  `gorm:"column:status"`
	Attempts         int     `gorm:"column:attempts"`
	NextChunkIndex   int     `gorm:"column:next_chunk_index"`
	ClaimToken       *string `gorm:"column:claim_token"`
	ClaimedAt        *int64  `gorm:"column:claimed_at"`
	NextRetryAt      *int64  `gorm:"column:next_retry_at"`
	LastError        *string `gorm:"column:last_error"`
	SentAt           *int64  `gorm:"column:sent_at"`
	CreatedAt        int64   `gorm:"column:created_at"`
	UpdatedAt        int64   `gorm:"column:updated_at"`
}

func (AIJobPublication) TableName() string { return "ai_job_publications" }

type AIAnalysisJob struct {
	ID                    string  `gorm:"column:id;primaryKey"`
	OwnerUserID           string  `gorm:"column:owner_user_id"`
	AccountID             string  `gorm:"column:account_id"`
	GroupID               string  `gorm:"column:group_id"`
	FromDate              string  `gorm:"column:from_date"`
	ToDate                string  `gorm:"column:to_date"`
	Kind                  string  `gorm:"column:kind"`
	Question              *string `gorm:"column:question"`
	SummaryPrompt         *string `gorm:"column:summary_prompt"`
	UnreadSnapshot        []byte  `gorm:"column:unread_snapshot"`
	PromptTemplateID      string  `gorm:"column:prompt_template_id"`
	PromptTemplateVersion int     `gorm:"column:prompt_template_version"`
	PromptProfileID       *string `gorm:"column:prompt_profile_id"`
	PromptProfileVersion  *int    `gorm:"column:prompt_profile_version"`
	PromptProfileName     *string `gorm:"column:prompt_profile_name"`
	TimeZone              *string `gorm:"column:time_zone"`
	AllowSend             int     `gorm:"column:allow_send"`
	Status                string  `gorm:"column:status"`
	ClaimToken            *string `gorm:"column:claim_token"`
	RunAttempts           int     `gorm:"column:run_attempts"`
	WriteStartedAt        *int64  `gorm:"column:write_started_at"`
	ScheduleRunID         *string `gorm:"column:schedule_run_id"`
	MessageCount          int     `gorm:"column:message_count"`
	SampledMessageCount   int     `gorm:"column:sampled_message_count"`
	ProcessedChunks       int     `gorm:"column:processed_chunks"`
	TotalChunks           int     `gorm:"column:total_chunks"`
	UsedMessageCount      int     `gorm:"column:used_message_count"`
	Truncated             int     `gorm:"column:truncated"`
	ProfileID             *string `gorm:"column:profile_id"`
	Model                 *string `gorm:"column:model"`
	ReasoningEffort       *string `gorm:"column:reasoning_effort"`
	ReasoningContent      *string `gorm:"column:reasoning_content"`
	ParamsJSON            []byte  `gorm:"column:params_json;type:jsonb"`
	ThinkingDurationMS    *int64  `gorm:"column:thinking_duration_ms"`
	Content               *string `gorm:"column:content"`
	ErrorCode             *string `gorm:"column:error_code"`
	Error                 *string `gorm:"column:error"`
	CreatedAt             int64   `gorm:"column:created_at"`
	StartedAt             *int64  `gorm:"column:started_at"`
	FinishedAt            *int64  `gorm:"column:finished_at"`
	UpdatedAt             int64   `gorm:"column:updated_at"`
}

func (AIAnalysisJob) TableName() string { return "ai_analysis_jobs" }

type AISummarySchedule struct {
	ID              string  `gorm:"column:id;primaryKey"`
	OwnerUserID     string  `gorm:"column:owner_user_id"`
	AccountID       string  `gorm:"column:account_id"`
	GroupID         string  `gorm:"column:group_id"`
	Enabled         int     `gorm:"column:enabled"`
	TimeZone        string  `gorm:"column:time_zone"`
	ScheduledTime   string  `gorm:"column:scheduled_time"`
	Prompt          *string `gorm:"column:prompt"`
	NextRunDate     string  `gorm:"column:next_run_date"`
	PromptProfileID *string `gorm:"column:prompt_profile_id"`
	CreatedAt       int64   `gorm:"column:created_at"`
	UpdatedAt       int64   `gorm:"column:updated_at"`
}

func (AISummarySchedule) TableName() string { return "ai_summary_schedules" }

type AISummaryScheduleRun struct {
	ID            string  `gorm:"column:id;primaryKey"`
	ScheduleID    string  `gorm:"column:schedule_id"`
	RunDate       string  `gorm:"column:run_date"`
	SummaryDate   string  `gorm:"column:summary_date"`
	Status        string  `gorm:"column:status"`
	JobID         *string `gorm:"column:job_id"`
	Attempts      int     `gorm:"column:attempts;default:0"`
	NextAttemptAt int64   `gorm:"column:next_attempt_at"`
	Error         *string `gorm:"column:error"`
	CreatedAt     int64   `gorm:"column:created_at"`
	UpdatedAt     int64   `gorm:"column:updated_at"`
}

func (AISummaryScheduleRun) TableName() string { return "ai_summary_schedule_runs" }

type CrawlSession struct {
	ID            int    `gorm:"column:id;primaryKey"`
	AccountID     string `gorm:"column:account_id"`
	GroupID       string `gorm:"column:group_id"`
	SessionNewest string `gorm:"column:session_newest"`
	SessionOldest string `gorm:"column:session_oldest"`
	GapFilledAt   *int64 `gorm:"column:gap_filled_at"`
	LastPollAt    *int64 `gorm:"column:last_poll_at"`
	LastHistoryAt *int64 `gorm:"column:last_history_at"`
	CreatedAt     int64  `gorm:"column:created_at"`
	UpdatedAt     int64  `gorm:"column:updated_at"`
}

func (CrawlSession) TableName() string { return "crawl_sessions" }

type WhitelistGrant struct {
	ID              int    `gorm:"column:id;primaryKey"`
	OwnerUserID     string `gorm:"column:owner_user_id"`
	Platform        string `gorm:"column:platform"`
	ChannelConfigID int    `gorm:"column:channel_config_id"`
	ChatID          string `gorm:"column:chat_id"`
	ChatType        string `gorm:"column:chat_type"`
	DisplayName     string `gorm:"column:display_name"`
	UserID          string `gorm:"column:user_id"`
	UserName        string `gorm:"column:user_name"`
	Level           string `gorm:"column:level"`
	Source          string `gorm:"column:source"`
	AuthCodeID      *int   `gorm:"column:auth_code_id"`
	Enabled         int    `gorm:"column:enabled"`
	VerifiedAt      int64  `gorm:"column:verified_at"`
	CreatedAt       int64  `gorm:"column:created_at"`
	UpdatedAt       int64  `gorm:"column:updated_at"`
}

func (WhitelistGrant) TableName() string { return "whitelist_grants" }

type AuthCode struct {
	ID          int    `gorm:"column:id;primaryKey"`
	OwnerUserID string `gorm:"column:owner_user_id"`
	Code        string `gorm:"column:code"`
	Level       string `gorm:"column:level"`
	UsedCount   int    `gorm:"column:used_count"`
	MaxUses     int    `gorm:"column:max_uses"`
	ExpiresAt   int64  `gorm:"column:expires_at"`
}

func (AuthCode) TableName() string { return "auth_codes" }

type MonitorRule struct {
	ID                int    `gorm:"column:id;primaryKey"`
	OwnerUserID       string `gorm:"column:owner_user_id"`
	Platform          string `gorm:"column:platform"`
	Name              string `gorm:"column:name"`
	Keywords          string `gorm:"column:keywords"`
	MatchType         string `gorm:"column:match_type;default:contains"`
	MessageTypes      string `gorm:"column:message_types;default:[]"`
	SourceAccounts    string `gorm:"column:source_accounts;default:[]"`
	SourceGroups      string `gorm:"column:source_groups;default:[]"`
	SourceSenderUIDs  string `gorm:"column:source_sender_uids;default:[]"`
	SourceSenderNames string `gorm:"column:source_sender_names;default:[]"`
	IngestSources     string `gorm:"column:ingest_sources;default:[\"realtime\",\"latest-poll\"]"`
	Enabled           int    `gorm:"column:enabled"`
	CreatedBy         string `gorm:"column:created_by"`
	CreatedAt         int64  `gorm:"column:created_at"`
	UpdatedAt         int64  `gorm:"column:updated_at"`
}

func (MonitorRule) TableName() string { return "monitor_rules" }

type MonitorRuleDestination struct {
	ID               int    `gorm:"column:id;primaryKey"`
	OwnerUserID      string `gorm:"column:owner_user_id"`
	Platform         string `gorm:"column:platform"`
	RuleID           int    `gorm:"column:rule_id"`
	TargetID         int    `gorm:"column:target_id"`
	Template         string `gorm:"column:template"`
	PushStrategyJSON string `gorm:"column:push_strategy;default:{}"`
	Enabled          int    `gorm:"column:enabled"`
	CreatedAt        int64  `gorm:"column:created_at"`
	UpdatedAt        int64  `gorm:"column:updated_at"`
}

func (MonitorRuleDestination) TableName() string { return "monitor_rule_destinations" }

type ActivityLog struct {
	ID              int64  `gorm:"column:id;primaryKey"`
	OwnerUserID     string `gorm:"column:owner_user_id"`
	Kind            string `gorm:"column:kind"`
	Platform        string `gorm:"column:platform"`
	ChannelConfigID int    `gorm:"column:channel_config_id"`
	ChatID          string `gorm:"column:chat_id"`
	UserID          string `gorm:"column:user_id"`
	Action          string `gorm:"column:action"`
	DetailJSON      string `gorm:"column:detail_json"`
	CreatedAt       int64  `gorm:"column:created_at"`
}

func (ActivityLog) TableName() string { return "activity_logs" }

type WorkerHeartbeat struct {
	WorkerKey               string `gorm:"column:worker_key;primaryKey"`
	Owner                   string `gorm:"column:owner"`
	SessionStatus           string `gorm:"column:session_status"`
	BreakerState            string `gorm:"column:breaker_state"`
	LastBeatAt              int64  `gorm:"column:last_beat_at"`
	LastRealtimeAt          *int64 `gorm:"column:last_realtime_at"`
	LastPollOKAt            *int64 `gorm:"column:last_poll_ok_at"`
	RequestsLastMin         int    `gorm:"column:requests_last_min"`
	ExternalRequestsPending int    `gorm:"column:external_requests_pending"`
	CountersJSON            string `gorm:"column:counters_json;default:'{}'"`
	UpdatedAt               int64  `gorm:"column:updated_at"`
}

func (WorkerHeartbeat) TableName() string { return "worker_heartbeats" }

type Account struct {
	AccountID         string  `gorm:"column:account_id;primaryKey"`
	OwnerUserID       string  `gorm:"column:owner_user_id"`
	Label             *string `gorm:"column:label"`
	ProfileDir        string  `gorm:"column:profile_dir"`
	UID               *string `gorm:"column:uid"`
	ScreenName        *string `gorm:"column:screen_name"`
	AvatarURL         *string `gorm:"column:avatar_url"`
	Enabled           int     `gorm:"column:enabled"`
	RawJSON           []byte  `gorm:"column:raw_json;type:jsonb"`
	CookiesJSON       *string `gorm:"column:cookies_json"`
	ConfigID          *string `gorm:"column:config_id"`
	SessionStatus     string  `gorm:"column:session_status;default:unknown"`
	SessionCheckedAt  *int64  `gorm:"column:session_checked_at"`
	ArchivedAt        *int64  `gorm:"column:archived_at"`
	DisplayOrder      *int    `gorm:"column:display_order"`
	SessionGeneration int     `gorm:"column:session_generation;default:0"`
	UpdatedAt         int64   `gorm:"column:updated_at"`
}

func (Account) TableName() string { return "accounts" }

type Group struct {
	AccountID        string  `gorm:"column:account_id;primaryKey"`
	GroupID          string  `gorm:"column:group_id;primaryKey"`
	Name             string  `gorm:"column:name"`
	Tracked          int     `gorm:"column:tracked"`
	RawJSON          []byte  `gorm:"column:raw_json;type:jsonb"`
	DisplayOrder     *int    `gorm:"column:display_order"`
	QuoteRevision    int64   `gorm:"column:quote_revision;default:0"`
	LastPollAt       *int64  `gorm:"column:last_poll_at"`
	WebIMServedAt    *string `gorm:"column:webim_served_at"`
	WebIMServedRetry bool    `gorm:"column:webim_served_retry;default:false"`
	UpdatedAt        int64   `gorm:"column:updated_at"`
}

func (Group) TableName() string { return "groups" }

type User struct {
	AccountID  string  `gorm:"column:account_id;primaryKey"`
	UID        string  `gorm:"column:uid;primaryKey"`
	ScreenName string  `gorm:"column:screen_name"`
	ProfileURL *string `gorm:"column:profile_url"`
	AvatarURL  *string `gorm:"column:avatar_url"`
	RawJSON    []byte  `gorm:"column:raw_json;type:jsonb"`
	UpdatedAt  int64   `gorm:"column:updated_at"`
}

func (User) TableName() string { return "users" }

type UserProfile struct {
	UID            string  `gorm:"column:uid;primaryKey"`
	ScreenName     *string `gorm:"column:screen_name"`
	Gender         *string `gorm:"column:gender"`
	Birthday       *string `gorm:"column:birthday"`
	Location       *string `gorm:"column:location"`
	Education      *string `gorm:"column:education"`
	WorkExperience *string `gorm:"column:work_experience"`
	SunshineCredit *int    `gorm:"column:sunshine_credit"`
	RegisteredAt   *string `gorm:"column:registered_at"`
	Description    *string `gorm:"column:description"`
	ProfileURL     *string `gorm:"column:profile_url"`
	AvatarURL      *string `gorm:"column:avatar_url"`
	AvatarHDURL    *string `gorm:"column:avatar_hd_url"`
	StatusesCount  *int    `gorm:"column:statuses_count"`
	FriendsCount   *int    `gorm:"column:friends_count"`
	FollowersCount *int    `gorm:"column:followers_count"`
	WeiboLevel     *int    `gorm:"column:weibo_level"`
	MemberLevel    *int    `gorm:"column:member_level"`
	Verified       int     `gorm:"column:verified;default:0"`
	VerifiedType   *int    `gorm:"column:verified_type"`
	VerifiedReason *string `gorm:"column:verified_reason"`
	RawJSON        []byte  `gorm:"column:raw_json;type:jsonb"`
	ScrapedAt      int64   `gorm:"column:scraped_at"`
	UpdatedAt      int64   `gorm:"column:updated_at"`
}

func (UserProfile) TableName() string { return "user_profiles" }

type Message struct {
	AccountID         string  `gorm:"column:account_id;primaryKey"`
	GroupID           string  `gorm:"column:group_id;primaryKey"`
	MessageID         string  `gorm:"column:message_id;primaryKey"`
	MessageTime       *int64  `gorm:"column:message_time"`
	SenderUID         *string `gorm:"column:sender_uid"`
	SenderName        *string `gorm:"column:sender_name"`
	Content           *string `gorm:"column:content"`
	MessageType       *int    `gorm:"column:message_type"`
	SubType           *int    `gorm:"column:sub_type"`
	MediaType         *int    `gorm:"column:media_type"`
	RecallStatus      *int    `gorm:"column:recall_status"`
	MessageKind       string         `gorm:"column:message_kind;default:user_message"`
	MessageTypes      pq.StringArray `gorm:"column:message_types;type:text[]"`
	RawJSON           []byte         `gorm:"column:raw_json;type:jsonb"`
	Source            string  `gorm:"column:source;default:unknown"`
	AlertEligible     int     `gorm:"column:alert_eligible;default:0"`
	RecallPlaceholder int     `gorm:"column:recall_placeholder;default:0"`
	IsSystem          int     `gorm:"column:is_system;default:0"`
	IsRecalled        int     `gorm:"column:is_recalled;default:0"`
	IsDeleted         int     `gorm:"column:is_deleted;default:0"`
	DeletedAt         *int64  `gorm:"column:deleted_at"`
	Quote             []byte  `gorm:"column:quote;type:jsonb"`
	EmbeddingRevision int64   `gorm:"column:embedding_revision;default:1"`
	InsertedAt        int64   `gorm:"column:inserted_at"`
	UpdatedAt         int64   `gorm:"column:updated_at"`
}

func (Message) TableName() string { return "messages" }

func (m *Message) BeforeCreate(_ *gorm.DB) error {
	if len(m.MessageTypes) == 0 {
		content := ""
		if m.Content != nil {
			content = *m.Content
		}
		m.MessageTypes = pq.StringArray(msgtype.ClassifyFromRawBytes(
			m.MediaType,
			m.MessageType,
			m.SubType,
			m.IsSystem,
			m.IsRecalled,
			m.MessageKind,
			content,
			m.RawJSON,
			false,
		))
	}
	return nil
}

type LLMSettings struct {
	ID              int     `gorm:"column:id;primaryKey"`
	Enabled         int     `gorm:"column:enabled"`
	Provider        string  `gorm:"column:provider"`
	ProfilesJSON    string  `gorm:"column:profiles_json"`
	ActiveProfileID *string `gorm:"column:active_profile_id"`
	UpdatedAt       int64   `gorm:"column:updated_at"`
}

func (LLMSettings) TableName() string { return "llm_settings" }

type CrawlCommand struct {
	ID          int64  `gorm:"column:id;primaryKey"`
	AccountID   string `gorm:"column:account_id"`
	GroupID     string `gorm:"column:group_id"`
	Kind        string `gorm:"column:kind"`
	PayloadJSON string `gorm:"column:payload_json"`
	Status      string `gorm:"column:status"`
	ExpiresAt   int64  `gorm:"column:expires_at"`
	CreatedAt   int64  `gorm:"column:created_at"`
	UpdatedAt   int64  `gorm:"column:updated_at"`
}

func (CrawlCommand) TableName() string { return "crawl_commands" }

type AlertEvent struct {
	ID          int     `gorm:"column:id;primaryKey"`
	AccountID   string  `gorm:"column:account_id"`
	GroupID     string  `gorm:"column:group_id"`
	MessageID   string  `gorm:"column:message_id"`
	Source      string  `gorm:"column:source"`
	PayloadJSON string  `gorm:"column:payload_json"`
	Status      string  `gorm:"column:status"`
	Priority    int16   `gorm:"column:priority;not null;default:0"`
	ClaimedAt   *int64  `gorm:"column:claimed_at"`
	ProcessedAt *int64  `gorm:"column:processed_at"`
	Error       *string `gorm:"column:error"`
	CreatedAt   int64   `gorm:"column:created_at"`
}

func (AlertEvent) TableName() string { return "alert_events" }

type MatcherBackfillState struct {
	StateKey        string `gorm:"column:state_key;primaryKey"`
	FullSweepDone   bool   `gorm:"column:full_sweep_done;not null;default:false"`
	FullSweepDoneAt *int64 `gorm:"column:full_sweep_done_at"`
	CursorAccountID string `gorm:"column:cursor_account_id;not null;default:''"`
	CursorGroupID   string `gorm:"column:cursor_group_id;not null;default:''"`
	CursorMessageID string `gorm:"column:cursor_message_id;not null;default:''"`
	CursorID        int64  `gorm:"column:cursor_id;not null;default:0"`
	LastWindowAt    *int64 `gorm:"column:last_window_at"`
	UpdatedAt       int64  `gorm:"column:updated_at;not null;default:0"`
}

func (MatcherBackfillState) TableName() string { return "matcher_backfill_state" }

type RuleHit struct {
	ID             int64   `gorm:"column:id;primaryKey"`
	RuleID         int     `gorm:"column:rule_id"`
	AccountID      string  `gorm:"column:account_id"`
	GroupID        string  `gorm:"column:group_id"`
	MessageID      string  `gorm:"column:message_id"`
	MatchedKeyword string  `gorm:"column:matched_keyword"`
	MessageTime    *int64  `gorm:"column:message_time"`
	SenderUID      *string `gorm:"column:sender_uid"`
	SenderName     *string `gorm:"column:sender_name"`
	CreatedAt      int64   `gorm:"column:created_at"`
}

func (RuleHit) TableName() string { return "rule_hits" }

type MessageAsset struct {
	ID        int     `gorm:"column:id;primaryKey"`
	AccountID string  `gorm:"column:account_id"`
	GroupID   string  `gorm:"column:group_id"`
	MessageID string  `gorm:"column:message_id"`
	AssetType string  `gorm:"column:asset_type"`
	AssetKey  string  `gorm:"column:asset_key"`
	URL       *string `gorm:"column:url"`
	Title     *string `gorm:"column:title"`
	RawJSON   []byte  `gorm:"column:raw_json"`
	UpdatedAt int64   `gorm:"column:updated_at"`
}

func (MessageAsset) TableName() string { return "message_assets" }

type MessageEmbedding struct {
	AccountID      string  `gorm:"column:account_id;primaryKey"`
	GroupID        string  `gorm:"column:group_id;primaryKey"`
	MessageID      string  `gorm:"column:message_id;primaryKey"`
	Model          string  `gorm:"column:model"`
	SourceRevision int64   `gorm:"column:source_revision"`
	Status         string  `gorm:"column:status"`
	AttemptCount   int     `gorm:"column:attempt_count"`
	NextRetryAt    int64   `gorm:"column:next_retry_at"`
	ClaimedAt      *int64  `gorm:"column:claimed_at"`
	ClaimOwner     *string `gorm:"column:claim_owner"`
	LastError      *string `gorm:"column:last_error"`
	EmbeddedAt     *int64  `gorm:"column:embedded_at"`
	UpdatedAt      int64   `gorm:"column:updated_at"`
}

func (MessageEmbedding) TableName() string { return "message_embeddings" }

type ProxyCache struct {
	CacheKey    string `gorm:"column:cache_key;primaryKey"`
	ContentType string `gorm:"column:content_type"`
	Data        []byte `gorm:"column:data"`
	ExpiresAt   *int64 `gorm:"column:expires_at"`
}

func (ProxyCache) TableName() string { return "proxy_cache" }

type TelegramAIScope struct {
	ID              int     `gorm:"column:id;primaryKey"`
	OwnerUserID     string  `gorm:"column:owner_user_id"`
	ChannelConfigID int     `gorm:"column:channel_config_id"`
	TelegramChatID  string  `gorm:"column:telegram_chat_id"`
	AccountID       string  `gorm:"column:account_id"`
	GroupID         string  `gorm:"column:group_id"`
	PromptProfileID *string `gorm:"column:prompt_profile_id"`
	CreatedAt       int64   `gorm:"column:created_at"`
	UpdatedAt       int64   `gorm:"column:updated_at"`
}

func (TelegramAIScope) TableName() string { return "telegram_ai_scopes" }

type AIPromptProfile struct {
	ID            string `gorm:"column:id;primaryKey"`
	OwnerUserID   string `gorm:"column:owner_user_id"`
	Name          string `gorm:"column:name"`
	PromptOverlay string `gorm:"column:prompt_overlay"`
	Version       int    `gorm:"column:version"`
	IsDefault     int    `gorm:"column:is_default"`
	CreatedAt     int64  `gorm:"column:created_at"`
	UpdatedAt     int64  `gorm:"column:updated_at"`
}

func (AIPromptProfile) TableName() string { return "ai_prompt_profiles" }
