package models

// Note: All JSONB text/slice fields use matching GORM column tags.

type AccountLease struct {
	AccountID  string `gorm:"column:account_id;primaryKey"`
	Owner      string `gorm:"column:owner"`
	ExpiresAt  int64  `gorm:"column:expires_at"`
	AcquiredAt int64  `gorm:"column:acquired_at"`
	UpdatedAt  int64  `gorm:"column:updated_at"`
}

func (AccountLease) TableName() string { return "account_leases" }

type AccountOnboardingSession struct {
	ID                      int64   `gorm:"column:id;primaryKey"`
	Label                   string  `gorm:"column:label;default:''"`
	Mode                    string  `gorm:"column:mode;default:'qr'"`
	Status                  string  `gorm:"column:status;default:'pending'"`
	Phone                   *string `gorm:"column:phone"`
	CodeInput               *string `gorm:"column:code_input"`
	CodeRequestedAt         *int64  `gorm:"column:code_requested_at"`
	QRImage                 *string `gorm:"column:qr_image"`
	QRExpiresAt             *int64  `gorm:"column:qr_expires_at"`
	AccountID               *string `gorm:"column:account_id"`
	ProfileDir              *string `gorm:"column:profile_dir"`
	Error                   *string `gorm:"column:error"`
	ClaimedAt               *int64  `gorm:"column:claimed_at"`
	CreatedAt               int64   `gorm:"column:created_at"`
	UpdatedAt               int64   `gorm:"column:updated_at"`
	SMSResendRequestedAt    *int64  `gorm:"column:sms_resend_requested_at"`
	VerificationImage       *string `gorm:"column:verification_image"`
	VerificationPrompt      *string `gorm:"column:verification_prompt"`
	VerificationInput       *string `gorm:"column:verification_input"`
	VerificationRequestedAt *int64  `gorm:"column:verification_requested_at"`
	OwnerUserID             string  `gorm:"column:owner_user_id"`
	TargetAccountID         *string `gorm:"column:target_account_id"`
	TargetUID               *string `gorm:"column:target_uid"`
}

func (AccountOnboardingSession) TableName() string { return "account_onboarding_sessions" }

type APIToken struct {
	ID              int    `gorm:"column:id;primaryKey"`
	OwnerUserID     string `gorm:"column:owner_user_id"`
	Name            string `gorm:"column:name"`
	TokenHash       string `gorm:"column:token_hash"`
	Prefix          string `gorm:"column:prefix"`
	Scopes          []byte `gorm:"column:scopes;type:jsonb"`
	ExpiresAt       *int64 `gorm:"column:expires_at"`
	LastUsedAt      *int64 `gorm:"column:last_used_at"`
	RevokedAt       *int64 `gorm:"column:revoked_at"`
	CreatedAt       int64  `gorm:"column:created_at"`
	RequestCount    int64  `gorm:"column:request_count;default:0"`
	ErrorCount      int64  `gorm:"column:error_count;default:0"`
	TotalDurationMS int64  `gorm:"column:total_duration_ms;default:0"`
	LastStatusCode  *int   `gorm:"column:last_status_code"`
}

func (APIToken) TableName() string { return "api_tokens" }

type APITokenAuditLog struct {
	ID          int64   `gorm:"column:id;primaryKey"`
	TokenID     int     `gorm:"column:token_id"`
	RequestID   string  `gorm:"column:request_id"`
	Method      string  `gorm:"column:method"`
	Route       string  `gorm:"column:route"`
	OperationID *string `gorm:"column:operation_id"`
	AccountID   *string `gorm:"column:account_id"`
	GroupID     *string `gorm:"column:group_id"`
	StatusCode  int     `gorm:"column:status_code"`
	DurationMS  int64   `gorm:"column:duration_ms"`
	ErrorCode   *string `gorm:"column:error_code"`
	CreatedAt   int64   `gorm:"column:created_at"`
}

func (APITokenAuditLog) TableName() string { return "api_token_audit_logs" }

type AppUser struct {
	ID           string  `gorm:"column:id;primaryKey"`
	Username     string  `gorm:"column:username"`
	PasswordHash *string `gorm:"column:password_hash"`
	Role         string  `gorm:"column:role;default:'user'"`
	Status       string  `gorm:"column:status;default:'pending'"`
	LastLoginAt  *int64  `gorm:"column:last_login_at"`
	CreatedAt    int64   `gorm:"column:created_at"`
	UpdatedAt    int64   `gorm:"column:updated_at"`
}

func (AppUser) TableName() string { return "app_users" }

type ExternalIdentity struct {
	Issuer    string `gorm:"column:issuer;primaryKey"`
	Subject   string `gorm:"column:subject;primaryKey"`
	UserID    string `gorm:"column:user_id"`
	CreatedAt int64  `gorm:"column:created_at"`
}

func (ExternalIdentity) TableName() string { return "external_identities" }

type GroupMember struct {
	AccountID   string `gorm:"column:account_id;primaryKey"`
	GroupID     string `gorm:"column:group_id;primaryKey"`
	UID         string `gorm:"column:uid;primaryKey"`
	FirstSeenAt int64  `gorm:"column:first_seen_at"`
	LastSeenAt  int64  `gorm:"column:last_seen_at"`
}

func (GroupMember) TableName() string { return "group_members" }

type GroupReadPosition struct {
	OwnerUserID string `gorm:"column:owner_user_id;primaryKey"`
	AccountID   string `gorm:"column:account_id;primaryKey"`
	GroupID     string `gorm:"column:group_id;primaryKey"`
	MessageID   string `gorm:"column:message_id"`
	MessageTime int64  `gorm:"column:message_time"`
}

func (GroupReadPosition) TableName() string { return "group_read_positions" }

type HistoryJob struct {
	ID               int64   `gorm:"column:id;primaryKey"`
	AccountID        string  `gorm:"column:account_id"`
	GroupID          string  `gorm:"column:group_id"`
	Status           string  `gorm:"column:status;default:'queued'"`
	JobKind          string  `gorm:"column:job_kind;default:'manual'"`
	RequestCount     int     `gorm:"column:request_count;default:20"`
	RequestedPages   int     `gorm:"column:requested_pages;default:1"`
	FetchedCount     int     `gorm:"column:fetched_count;default:0"`
	SavedCount       int     `gorm:"column:saved_count;default:0"`
	Exhausted        int     `gorm:"column:exhausted;default:0"`
	CursorMID        *string `gorm:"column:cursor_mid"`
	TargetMID        *string `gorm:"column:target_mid"`
	SessionID        *int    `gorm:"column:session_id"`
	Error            *string `gorm:"column:error"`
	IntervalSeconds  int     `gorm:"column:interval_seconds;default:0"`
	DurationSeconds  *int    `gorm:"column:duration_seconds"`
	LeaseOwner       *string `gorm:"column:lease_owner"`
	LeaseExpiresAt   *int64  `gorm:"column:lease_expires_at"`
	NextRunAt        int64   `gorm:"column:next_run_at;default:0"`
	Attempts         int     `gorm:"column:attempts;default:0"`
	PagesDone        int     `gorm:"column:pages_done;default:0"`
	CompletionReason *string `gorm:"column:completion_reason"`
	PayloadJSON      []byte  `gorm:"column:payload_json;type:jsonb"`
	ClaimGeneration  int     `gorm:"column:claim_generation;default:0"`
	RetryOfJobID     *int64  `gorm:"column:retry_of_job_id"`
	PausedAt         *int64  `gorm:"column:paused_at"`
	StartedAt        *int64  `gorm:"column:started_at"`
	FinishedAt       *int64  `gorm:"column:finished_at"`
	CreatedAt        int64   `gorm:"column:created_at"`
	UpdatedAt        int64   `gorm:"column:updated_at"`
}

func (HistoryJob) TableName() string { return "history_jobs" }

type LLMSavedProfile struct {
	ID         string  `gorm:"column:id;primaryKey"`
	Name       string  `gorm:"column:name"`
	Provider   string  `gorm:"column:provider"`
	TemplateID *string `gorm:"column:template_id"`
	Enabled    int     `gorm:"column:enabled;default:1"`
	BaseURL    string  `gorm:"column:base_url"`
	Model      string  `gorm:"column:model"`
	ModelsJSON []byte  `gorm:"column:models_json;type:jsonb;default:'[]'"`
	APIKey     string  `gorm:"column:api_key"`
	Protocol   string  `gorm:"column:protocol;default:'responses'"`
	CreatedAt  int64   `gorm:"column:created_at"`
	UpdatedAt  int64   `gorm:"column:updated_at"`
}

func (LLMSavedProfile) TableName() string { return "llm_saved_profiles" }

type MessageRecall struct {
	AccountID string `gorm:"column:account_id;primaryKey"`
	GroupID   string `gorm:"column:group_id;primaryKey"`
	MessageID string `gorm:"column:message_id;primaryKey"`
}

func (MessageRecall) TableName() string { return "message_recalls" }

type PostRead struct {
	ID          string  `gorm:"column:id;primaryKey"`
	AccountID   string  `gorm:"column:account_id"`
	OwnerUserID string  `gorm:"column:owner_user_id"`
	URL         string  `gorm:"column:url"`
	Status      string  `gorm:"column:status"`
	ExpiresAt   int64   `gorm:"column:expires_at"`
	Result      []byte  `gorm:"column:result;type:jsonb"`
	Error       *string `gorm:"column:error"`
}

func (PostRead) TableName() string { return "post_reads" }

type QuoteRepairJob struct {
	ID        int64  `gorm:"column:id;primaryKey"`
	AccountID string `gorm:"column:account_id"`
	GroupID   string `gorm:"column:group_id"`
	MessageID string `gorm:"column:message_id"`
	Revision  int    `gorm:"column:revision;default:0"`
	Attempts  int    `gorm:"column:attempts;default:0"`
	NextRunAt int64  `gorm:"column:next_run_at;default:0"`
}

func (QuoteRepairJob) TableName() string { return "quote_repair_jobs" }

type SecurityAuditEvent struct {
	ID           int64   `gorm:"column:id;primaryKey"`
	ActorUserID  *string `gorm:"column:actor_user_id"`
	TargetUserID *string `gorm:"column:target_user_id"`
	Action       string  `gorm:"column:action"`
	Outcome      string  `gorm:"column:outcome"`
	IPAddress    *string `gorm:"column:ip_address"`
	UserAgent    *string `gorm:"column:user_agent"`
	DetailJSON   []byte  `gorm:"column:detail_json;type:jsonb"`
	CreatedAt    int64   `gorm:"column:created_at"`
}

func (SecurityAuditEvent) TableName() string { return "security_audit_events" }

type UserSession struct {
	ID         int64   `gorm:"column:id;primaryKey"`
	UserID     string  `gorm:"column:user_id"`
	TokenHash  string  `gorm:"column:token_hash"`
	ExpiresAt  int64   `gorm:"column:expires_at"`
	LastSeenAt int64   `gorm:"column:last_seen_at"`
	RevokedAt  *int64  `gorm:"column:revoked_at"`
	UserAgent  *string `gorm:"column:user_agent"`
	CreatedAt  int64   `gorm:"column:created_at"`
}

func (UserSession) TableName() string { return "user_sessions" }

type ViewerAccountPurge struct {
	OperationID string  `gorm:"column:operation_id;primaryKey"`
	InstanceID  *string `gorm:"column:instance_id"`
	OwnerUserID string  `gorm:"column:owner_user_id"`
	AccountID   string  `gorm:"column:account_id"`
	ProfileDir  string  `gorm:"column:profile_dir"`
	Stamp       int64   `gorm:"column:stamp"`
	Result      []byte  `gorm:"column:result;type:jsonb"`
	Settled     bool    `gorm:"column:settled;default:false"`
}

func (ViewerAccountPurge) TableName() string { return "viewer_account_purges" }

type ViewerSendReceipt struct {
	OwnerUserID string `gorm:"column:owner_user_id;primaryKey"`
	RequestKey  string `gorm:"column:request_key;primaryKey"`
	AccountID   string `gorm:"column:account_id"`
	GroupID     string `gorm:"column:group_id"`
	RequestHash string `gorm:"column:request_hash"`
	Operation   string `gorm:"column:operation"`
	State       string `gorm:"column:state"`
	Result      []byte `gorm:"column:result;type:jsonb"`
	StatusCode  *int   `gorm:"column:status_code"`
	CreatedAt   int64  `gorm:"column:created_at"`
	UpdatedAt   int64  `gorm:"column:updated_at"`
}

func (ViewerSendReceipt) TableName() string { return "viewer_send_receipts" }

type WebIMInbox struct {
	ID           int64  `gorm:"column:id;primaryKey"`
	AccountID    string `gorm:"column:account_id"`
	GroupID      string `gorm:"column:group_id"`
	Digest       string `gorm:"column:digest"`
	Payload      string `gorm:"column:payload"`
	Attempts     int    `gorm:"column:attempts;default:0"`
	NextAt       int64  `gorm:"column:next_at;default:0"`
	TargetMisses int    `gorm:"column:target_misses;default:0"`
}

func (WebIMInbox) TableName() string { return "webim_inbox" }

type WeiboEmojiAsset struct {
	Filename    string `gorm:"column:filename;primaryKey"`
	SourceURL   string `gorm:"column:source_url"`
	ContentType string `gorm:"column:content_type"`
	Data        []byte `gorm:"column:data"`
	FetchedAt   int64  `gorm:"column:fetched_at"`
}

func (WeiboEmojiAsset) TableName() string { return "weibo_emoji_assets" }

// MessageFilterSetting stores per-owner admin system/noise message filter preferences and custom rules.
type MessageFilterSetting struct {
	OwnerUserID          string `gorm:"column:owner_user_id;primaryKey;type:text"`
	HideAllSystem        bool   `gorm:"column:hide_all_system;not null;default:false"`
	HideFansGroup        bool   `gorm:"column:hide_fans_group;not null;default:false"`
	ExemptSpecialFollows bool   `gorm:"column:exempt_special_follows;not null;default:false"`
	RulesJSON            string `gorm:"column:rules_json;type:text;not null;default:'[]'"`
	UpdatedAt            int64  `gorm:"column:updated_at;not null;default:0"`
}

func (MessageFilterSetting) TableName() string { return "message_filter_settings" }

// SpecialFollow stores per-owner specially followed Weibo UIDs for unread highlights and quick-jump in Viewer.
type SpecialFollow struct {
	OwnerUserID string `gorm:"column:owner_user_id;primaryKey;type:text"`
	UID         string `gorm:"column:uid;primaryKey;type:text"`
	Alias       string `gorm:"column:alias;type:text;not null;default:''"`
	Enabled     bool   `gorm:"column:enabled;not null;default:true"`
	CreatedAt   int64  `gorm:"column:created_at;not null;default:0"`
	UpdatedAt   int64  `gorm:"column:updated_at;not null;default:0"`
}

func (SpecialFollow) TableName() string { return "special_follows" }

type SpecialFollowRead struct {
	OwnerUserID string `gorm:"column:owner_user_id;primaryKey"`
	AccountID   string `gorm:"column:account_id;primaryKey"`
	GroupID     string `gorm:"column:group_id;primaryKey"`
	MessageID   string `gorm:"column:message_id;primaryKey"`
}

func (SpecialFollowRead) TableName() string { return "special_follow_reads" }
