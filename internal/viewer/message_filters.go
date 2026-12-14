package viewer

import (
	"context"
	"encoding/json"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/jsvalue"
	"weibogroup/internal/models"
)

const (
	fansGroupSenderUID      = "5394206608"
	fansGroupSenderName     = "粉丝群"
	maxMessageFilterRules   = 100
	maxFilterPatternLen     = 200
	maxSenderNamePatternLen = 100
	maxFilterNoteLen        = 120
	messageFilterCacheTTL   = 5 * time.Second
)

var filterSenderUIDPattern = regexp.MustCompile(`^[1-9][0-9]{0,29}$`)

type messageFilterRule struct {
	ID         string `json:"id"`
	Enabled    bool   `json:"enabled"`
	MatchType  string `json:"matchType"`
	Pattern    string `json:"pattern"`
	SystemOnly bool   `json:"systemOnly"`
	Note       string `json:"note"`
}

type messageFilterConfig struct {
	HideAllSystem bool                `json:"hideAllSystem"`
	HideFansGroup bool                `json:"hideFansGroup"`
	Rules         []messageFilterRule `json:"rules"`
	UpdatedAt     int64               `json:"updatedAt"`
}

type cachedMessageFilter struct {
	cfg       messageFilterConfig
	fetchedAt time.Time
}

func defaultMessageFilterConfig() messageFilterConfig {
	return messageFilterConfig{Rules: []messageFilterRule{}}
}

func (c messageFilterConfig) clone() messageFilterConfig {
	rules := make([]messageFilterRule, len(c.Rules))
	copy(rules, c.Rules)
	c.Rules = rules
	return c
}

func (c messageFilterConfig) hasActiveFilters() bool {
	if c.HideAllSystem || c.HideFansGroup {
		return true
	}
	for _, r := range c.Rules {
		if r.Enabled && r.Pattern != "" {
			return true
		}
	}
	return false
}

func (c messageFilterConfig) toResponse() object {
	rules := make([]object, 0, len(c.Rules))
	for _, r := range c.Rules {
		rules = append(rules, object{
			"id":         r.ID,
			"enabled":    r.Enabled,
			"matchType":  r.MatchType,
			"pattern":    r.Pattern,
			"systemOnly": r.SystemOnly,
			"note":       r.Note,
		})
	}
	return object{
		"hideAllSystem": c.HideAllSystem,
		"hideFansGroup": c.HideFansGroup,
		"rules":         rules,
		"updatedAt":     c.UpdatedAt,
	}
}

func (s *Server) invalidateMessageFilterCache(owner string) {
	s.msgFilterMu.Lock()
	if s.msgFilterCache != nil {
		delete(s.msgFilterCache, owner)
	}
	s.msgFilterMu.Unlock()
}

func (s *Server) fetchMessageFilterConfigDB(ctx context.Context, db *gorm.DB, owner string) (messageFilterConfig, error) {
	if db == nil || owner == "" {
		return defaultMessageFilterConfig(), nil
	}
	var row models.MessageFilterSetting
	err := db.WithContext(ctx).Model(&models.MessageFilterSetting{}).
		Where(map[string]any{"owner_user_id": owner}).
		Take(&row).Error
	if isNotFound(err) {
		return defaultMessageFilterConfig(), nil
	}
	if err != nil {
		return defaultMessageFilterConfig(), err
	}
	var rules []messageFilterRule
	if strings.TrimSpace(row.RulesJSON) != "" {
		if err := json.Unmarshal([]byte(row.RulesJSON), &rules); err != nil {
			rules = []messageFilterRule{}
		}
	}
	if rules == nil {
		rules = []messageFilterRule{}
	}
	return messageFilterConfig{
		HideAllSystem: row.HideAllSystem,
		HideFansGroup: row.HideFansGroup,
		Rules:         rules,
		UpdatedAt:     row.UpdatedAt,
	}, nil
}

func (s *Server) loadMessageFilterConfig(ctx context.Context, owner string) messageFilterConfig {
	if s == nil || s.orm == nil || owner == "" {
		return defaultMessageFilterConfig()
	}
	now := time.Now()
	s.msgFilterMu.RLock()
	if s.msgFilterCache != nil {
		if entry, ok := s.msgFilterCache[owner]; ok && now.Sub(entry.fetchedAt) < messageFilterCacheTTL {
			cfg := entry.cfg.clone()
			s.msgFilterMu.RUnlock()
			return cfg
		}
	}
	s.msgFilterMu.RUnlock()

	cfg, err := s.fetchMessageFilterConfigDB(ctx, s.orm, owner)
	if err != nil {
		return defaultMessageFilterConfig()
	}
	s.msgFilterMu.Lock()
	if s.msgFilterCache == nil {
		s.msgFilterCache = map[string]cachedMessageFilter{}
	}
	s.msgFilterCache[owner] = cachedMessageFilter{cfg: cfg.clone(), fetchedAt: now}
	s.msgFilterMu.Unlock()
	return cfg
}

func containsControlChars(s string) bool {
	return strings.ContainsAny(s, "\r\n\x00")
}

func (s *Server) normalizeAndValidateMessageFilterRules(ctx context.Context, rawList []any) ([]messageFilterRule, error) {
	if len(rawList) > maxMessageFilterRules {
		return nil, apiError{400, "TOO_MANY_RULES", "At most 100 custom filter rules are allowed"}
	}
	type dedupKey struct {
		matchType  string
		pattern    string
		systemOnly bool
	}
	seen := make(map[dedupKey]struct{}, len(rawList))
	out := make([]messageFilterRule, 0, len(rawList))
	for _, entry := range rawList {
		m := obj(entry)
		if m == nil {
			return nil, apiError{400, "INVALID_FILTER_RULE", "Filter rule must be a JSON object"}
		}
		matchType := jsvalue.Trim(txt(m["matchType"]))
		pattern := jsvalue.Trim(txt(m["pattern"]))
		note := jsvalue.Trim(txt(m["note"]))
		id := jsvalue.Trim(txt(m["id"]))
		if id == "" || utf8.RuneCountInString(id) > 64 {
			id = uuid.NewString()
		}
		enabled := true
		if rawEnabled, ok := m["enabled"].(bool); ok {
			enabled = rawEnabled
		}
		systemOnly := true
		if rawSystemOnly, ok := m["systemOnly"].(bool); ok {
			systemOnly = rawSystemOnly
		}

		if pattern == "" || containsControlChars(pattern) {
			return nil, apiError{400, "INVALID_FILTER_RULE", "Filter pattern must be non-empty and single-line"}
		}
		if containsControlChars(note) || utf8.RuneCountInString(note) > maxFilterNoteLen {
			return nil, apiError{400, "INVALID_FILTER_NOTE", "Rule note must be single-line and at most 120 characters"}
		}

		switch matchType {
		case "keyword":
			if utf8.RuneCountInString(pattern) > maxFilterPatternLen {
				return nil, apiError{400, "INVALID_FILTER_RULE", "Keyword pattern must be at most 200 characters"}
			}
		case "regex":
			if utf8.RuneCountInString(pattern) > maxFilterPatternLen {
				return nil, apiError{400, "INVALID_FILTER_REGEX", "Regex pattern must be at most 200 characters"}
			}
			if _, err := regexp.Compile(pattern); err != nil {
				return nil, apiError{400, "INVALID_FILTER_REGEX", "Invalid regular expression: " + err.Error()}
			}
			if s != nil && s.orm != nil {
				var probe []models.MessageFilterSetting
				if err := s.gdb(ctx).Model(&models.MessageFilterSetting{}).Where("'' ~* ?", pattern).Limit(0).Find(&probe).Error; err != nil {
					return nil, apiError{400, "INVALID_FILTER_REGEX", "Regular expression is not valid for PostgreSQL"}
				}
			}
		case "sender_uid":
			if !filterSenderUIDPattern.MatchString(pattern) {
				return nil, apiError{400, "INVALID_SENDER_UID", "Sender UID must be a positive integer string"}
			}
		case "sender_name":
			if utf8.RuneCountInString(pattern) > maxSenderNamePatternLen {
				return nil, apiError{400, "INVALID_FILTER_RULE", "Sender name must be at most 100 characters"}
			}
		default:
			return nil, apiError{400, "INVALID_FILTER_MATCH_TYPE", "Unsupported matchType: must be keyword, regex, sender_uid, or sender_name"}
		}

		normPat := pattern
		if matchType == "keyword" || matchType == "sender_name" {
			normPat = strings.ToLower(pattern)
		}
		k := dedupKey{matchType: matchType, pattern: normPat, systemOnly: systemOnly}
		if _, dup := seen[k]; dup {
			return nil, apiError{400, "DUPLICATE_FILTER_RULE", "Duplicate filter rule: " + pattern}
		}
		seen[k] = struct{}{}

		out = append(out, messageFilterRule{
			ID:         id,
			Enabled:    enabled,
			MatchType:  matchType,
			Pattern:    pattern,
			SystemOnly: systemOnly,
			Note:       note,
		})
	}
	return out, nil
}

func (s *Server) getMessageFilters(r *request) (any, error) {
	cfg, err := s.fetchMessageFilterConfigDB(r.Context(), s.orm, r.owner)
	if err != nil {
		return nil, err
	}
	return object{"settings": cfg.toResponse()}, nil
}

func (s *Server) updateMessageFilters(r *request) (any, error) {
	if s.orm == nil {
		return nil, apiError{503, "DATABASE_UNAVAILABLE", "Database unavailable"}
	}
	var updated messageFilterConfig
	err := s.txGorm(r.Context(), func(tx *gorm.DB) error {
		cur, err := s.fetchMessageFilterConfigDB(r.Context(), tx, r.owner)
		if err != nil {
			return err
		}
		if v, ok := r.body["hideAllSystem"].(bool); ok {
			cur.HideAllSystem = v
		}
		if v, ok := r.body["hideFansGroup"].(bool); ok {
			cur.HideFansGroup = v
		}
		if rawRules, exists := r.body["rules"]; exists {
			rawSlice, ok := rawRules.([]any)
			if !ok {
				return apiError{400, "INVALID_FILTER_RULE", "rules must be an array"}
			}
			validated, err := s.normalizeAndValidateMessageFilterRules(r.Context(), rawSlice)
			if err != nil {
				return err
			}
			cur.Rules = validated
		}
		if cur.Rules == nil {
			cur.Rules = []messageFilterRule{}
		}
		rulesJSON, err := json.Marshal(cur.Rules)
		if err != nil {
			return err
		}
		now := time.Now().Unix()
		cur.UpdatedAt = now
		row := models.MessageFilterSetting{
			OwnerUserID:   r.owner,
			HideAllSystem: cur.HideAllSystem,
			HideFansGroup: cur.HideFansGroup,
			RulesJSON:     string(rulesJSON),
			UpdatedAt:     now,
		}
		if err := tx.Clauses(clause.OnConflict{
			Columns:   []clause.Column{{Name: "owner_user_id"}},
			UpdateAll: true,
		}).Create(&row).Error; err != nil {
			return err
		}
		updated = cur
		return nil
	})
	if err != nil {
		return nil, err
	}
	s.invalidateMessageFilterCache(r.owner)
	s.unread.invalidateOwner(r.owner)
	return object{"settings": updated.toResponse()}, nil
}

func colSQL(table, col string) string {
	if table != "" {
		return table + "." + col
	}
	return col
}

func notEqCol(table, col string, val any) clause.Expression {
	c := clause.Column{Table: table, Name: col}
	return clause.Or(clause.Eq{Column: c, Value: nil}, clause.Neq{Column: c, Value: val})
}

func notFansGroupClause(table string) clause.Expression {
	return clause.And(
		notEqCol(table, "sender_uid", fansGroupSenderUID),
		notEqCol(table, "sender_name", fansGroupSenderName),
	)
}

func notSystemClause(table string) clause.Expression {
	return clause.And(
		notEqCol(table, "is_system", 1),
		notFansGroupClause(table),
	)
}

func messageFilterGormExprs(cfg messageFilterConfig, table string) []clause.Expression {
	if !cfg.hasActiveFilters() {
		return nil
	}
	var exprs []clause.Expression
	if cfg.HideAllSystem {
		exprs = append(exprs, notSystemClause(table))
	} else if cfg.HideFansGroup {
		exprs = append(exprs, notFansGroupClause(table))
	}
	for _, rule := range cfg.Rules {
		if !rule.Enabled || rule.Pattern == "" {
			continue
		}
		if cfg.HideAllSystem && rule.SystemOnly {
			continue
		}
		var cond clause.Expression
		switch rule.MatchType {
		case "sender_uid":
			cond = notEqCol(table, "sender_uid", rule.Pattern)
		case "sender_name":
			col := colSQL(table, "sender_name")
			cond = clause.Expr{SQL: "(" + col + " IS NULL OR LOWER(" + col + ") <> ?)", Vars: []any{strings.ToLower(rule.Pattern)}}
		case "keyword":
			col := colSQL(table, "content")
			cond = clause.Expr{SQL: "COALESCE(" + col + ", '') NOT ILIKE ? ESCAPE '\\'", Vars: []any{like(rule.Pattern)}}
		case "regex":
			col := colSQL(table, "content")
			cond = clause.Expr{SQL: "COALESCE(" + col + ", '') !~* ?", Vars: []any{rule.Pattern}}
		default:
			continue
		}
		if rule.SystemOnly {
			exprs = append(exprs, clause.Or(notSystemClause(table), cond))
		} else {
			exprs = append(exprs, cond)
		}
	}
	return exprs
}

func applyMessageFilterToGorm(q *gorm.DB, cfg messageFilterConfig, table string) *gorm.DB {
	exprs := messageFilterGormExprs(cfg, table)
	if len(exprs) == 0 {
		return q
	}
	return q.Clauses(clause.Where{Exprs: exprs})
}
