package viewer

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/lib/pq"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/jsvalue"
	"weibogroup/internal/models"
)

const (
	fansGroupSenderUID      = "5394206608"
	fansGroupSenderName     = "粉丝群"
	maxMessageFilterRules   = 100
	maxFilterRuleGroupIDs   = 50
	maxFilterGroupIDLen     = 128
	maxFilterPatternLen     = 200
	maxSenderNamePatternLen = 100
	maxFilterNoteLen        = 120
	messageFilterCacheTTL   = 5 * time.Second
)

var filterSenderUIDPattern = regexp.MustCompile(`^[1-9][0-9]{0,29}$`)

type messageFilterRule struct {
	ID         string   `json:"id"`
	Enabled    bool     `json:"enabled"`
	MatchType  string   `json:"matchType"`
	Pattern    string   `json:"pattern"`
	SystemOnly bool     `json:"systemOnly"`
	GroupIDs   []string `json:"groupIds,omitempty"`
	Note       string   `json:"note"`
}

type messageFilterConfig struct {
	HideAllSystem        bool                `json:"hideAllSystem"`
	HideFansGroup        bool                `json:"hideFansGroup"`
	ExemptSpecialFollows bool                `json:"exemptSpecialFollows"`
	Rules                []messageFilterRule `json:"rules"`
	UpdatedAt            int64               `json:"updatedAt"`
	specialFollowUIDs    []string
	specialFollowsLoaded bool
}

type messageFilterStats struct {
	TotalBlocked       int64            `json:"totalBlocked"`
	HideAllSystemCount int64            `json:"hideAllSystemCount"`
	HideFansGroupCount int64            `json:"hideFansGroupCount"`
	RuleCounts         map[string]int64 `json:"ruleCounts"`
	ComputedAt         int64            `json:"computedAt"`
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
	for i, r := range c.Rules {
		if len(r.GroupIDs) > 0 {
			r.GroupIDs = slices.Clone(r.GroupIDs)
		}
		rules[i] = r
	}
	c.Rules = rules
	if len(c.specialFollowUIDs) > 0 {
		c.specialFollowUIDs = slices.Clone(c.specialFollowUIDs)
	}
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
		groupIDs := r.GroupIDs
		if groupIDs == nil {
			groupIDs = []string{}
		}
		rules = append(rules, object{
			"id":         r.ID,
			"enabled":    r.Enabled,
			"matchType":  r.MatchType,
			"pattern":    r.Pattern,
			"systemOnly": r.SystemOnly,
			"groupIds":   groupIDs,
			"note":       r.Note,
		})
	}
	return object{
		"hideAllSystem":        c.HideAllSystem,
		"hideFansGroup":        c.HideFansGroup,
		"exemptSpecialFollows": c.ExemptSpecialFollows,
		"rules":                rules,
		"updatedAt":            c.UpdatedAt,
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
	cfg := messageFilterConfig{
		HideAllSystem:        row.HideAllSystem,
		HideFansGroup:        row.HideFansGroup,
		ExemptSpecialFollows: row.ExemptSpecialFollows,
		Rules:                rules,
		UpdatedAt:            row.UpdatedAt,
	}
	if row.ExemptSpecialFollows {
		var uids []string
		if err := db.WithContext(ctx).
			Model(&models.SpecialFollow{}).
			Where(map[string]any{"owner_user_id": owner, "enabled": true}).
			Order("uid ASC").
			Pluck("uid", &uids).Error; err != nil {
			return defaultMessageFilterConfig(), err
		}
		cfg.specialFollowUIDs = uids
		cfg.specialFollowsLoaded = true
	}
	return cfg, nil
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
		groupScope string
	}
	seen := make(map[dedupKey]struct{}, len(rawList))
	seenIDs := make(map[string]struct{}, len(rawList))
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
		if _, dupID := seenIDs[id]; dupID {
			id = uuid.NewString()
		}
		seenIDs[id] = struct{}{}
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
				if err := probePostgresRegex(ctx, s.orm, pattern); err != nil {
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
		groupIDs, err := normalizeFilterRuleGroupIDs(m["groupIds"])
		if err != nil {
			return nil, err
		}
		k := dedupKey{
			matchType:  matchType,
			pattern:    normPat,
			systemOnly: systemOnly,
			groupScope: strings.Join(groupIDs, "\x00"),
		}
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
			GroupIDs:   groupIDs,
			Note:       note,
		})
	}
	return out, nil
}

func normalizeFilterRuleGroupIDs(raw any) ([]string, error) {
	if raw == nil {
		return nil, nil
	}
	items, ok := raw.([]any)
	if !ok {
		return nil, apiError{400, "INVALID_FILTER_RULE", "groupIds must be an array"}
	}
	if len(items) == 0 {
		return nil, nil
	}
	seen := make(map[string]struct{}, len(items))
	out := make([]string, 0, len(items))
	for _, entry := range items {
		gid := jsvalue.Trim(txt(entry))
		if gid == "" {
			continue
		}
		if containsControlChars(gid) || utf8.RuneCountInString(gid) > maxFilterGroupIDLen {
			return nil, apiError{400, "INVALID_FILTER_RULE", "groupId is invalid"}
		}
		if _, dup := seen[gid]; dup {
			continue
		}
		seen[gid] = struct{}{}
		out = append(out, gid)
	}
	if len(out) > maxFilterRuleGroupIDs {
		return nil, apiError{400, "INVALID_FILTER_RULE", "Too many groupIds in one rule"}
	}
	if len(out) == 0 {
		return nil, nil
	}
	slices.Sort(out)
	return out, nil
}

func (s *Server) getMessageFilters(r *request) (any, error) {
	cfg, err := s.fetchMessageFilterConfigDB(r.Context(), s.orm, r.owner)
	if err != nil {
		return nil, err
	}
	resp := object{"settings": cfg.toResponse()}
	stats, statsErr := s.computeMessageFilterStats(r.Context(), s.orm, r.owner, cfg)
	if statsErr != nil {
		if r.Context().Err() != nil {
			return nil, statsErr
		}
		log.Printf("viewer message filter stats failed: %v", statsErr)
		return resp, nil
	}
	resp["stats"] = stats
	return resp, nil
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
		if v, ok := r.body["exemptSpecialFollows"].(bool); ok {
			cur.ExemptSpecialFollows = v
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
			OwnerUserID:          r.owner,
			HideAllSystem:        cur.HideAllSystem,
			HideFansGroup:        cur.HideFansGroup,
			ExemptSpecialFollows: cur.ExemptSpecialFollows,
			RulesJSON:            string(rulesJSON),
			UpdatedAt:            now,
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
	resp := object{"settings": updated.toResponse()}
	if stats, statsErr := s.computeMessageFilterStats(r.Context(), s.orm, r.owner, updated); statsErr == nil {
		resp["stats"] = stats
	} else if r.Context().Err() == nil {
		log.Printf("viewer message filter stats after update failed: %v", statsErr)
	}
	return resp, nil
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

func fansGroupMatchClause(table string) clause.Expression {
	return clause.Or(
		clause.Eq{Column: clause.Column{Table: table, Name: "sender_uid"}, Value: fansGroupSenderUID},
		clause.Eq{Column: clause.Column{Table: table, Name: "sender_name"}, Value: fansGroupSenderName},
	)
}

func systemMatchClause(table string) clause.Expression {
	return clause.Or(
		clause.Eq{Column: clause.Column{Table: table, Name: "is_system"}, Value: 1},
		fansGroupMatchClause(table),
	)
}

func isExactBigramCandidate(s string) bool {
	if utf8.RuneCountInString(s) != 2 {
		return false
	}
	for _, r := range s {
		if r == '\\' || r == '%' || r == '_' || unicode.SimpleFold(r) != r {
			return false
		}
	}
	return true
}

func probePostgresRegex(ctx context.Context, db *gorm.DB, pattern string) error {
	var matched bool
	return db.WithContext(ctx).Session(&gorm.Session{NewDB: true}).
		Raw("SELECT ('' ~* ?)", pattern).
		Scan(&matched).Error
}

// messageFilterRuleMatchClauses returns two semantically equivalent match predicates
// for a filter rule: whereExpr (optimized for WHERE/index scans such as GIN bigrams)
// and filterExpr (lightweight predicate for SELECT COUNT(*) FILTER (WHERE ...),
// avoiding per-row SQL function invocations that cannot use indexes).
func messageFilterRuleMatchClauses(rule messageFilterRule, table string) (whereExpr, filterExpr clause.Expression, ok bool) {
	trimmed := jsvalue.Trim(rule.Pattern)
	if trimmed == "" {
		return nil, nil, false
	}
	switch rule.MatchType {
	case "sender_uid":
		cond := clause.Eq{Column: clause.Column{Table: table, Name: "sender_uid"}, Value: rule.Pattern}
		whereExpr, filterExpr = cond, cond
	case "sender_name":
		col := colSQL(table, "sender_name")
		cond := clause.Expr{SQL: "LOWER(" + col + ") = ?", Vars: []any{strings.ToLower(rule.Pattern)}}
		whereExpr, filterExpr = cond, cond
	case "keyword":
		col := colSQL(table, "content")
		pat := like(rule.Pattern)
		ilikeExpr := clause.Expr{SQL: col + " ILIKE ? ESCAPE '\\'", Vars: []any{pat}}
		filterExpr = ilikeExpr
		if isExactBigramCandidate(trimmed) {
			whereExpr = clause.And(
				clause.Expr{SQL: "weibogroup_text_bigrams(" + col + ") @> ARRAY[?]::text[]", Vars: []any{trimmed}},
				ilikeExpr,
			)
		} else {
			whereExpr = ilikeExpr
		}
	case "regex":
		re, err := regexp.Compile(rule.Pattern)
		if err != nil {
			return nil, nil, false
		}
		col := colSQL(table, "content")
		var cond clause.Expression
		if re.MatchString("") {
			cond = clause.Expr{SQL: "COALESCE(" + col + ", '') ~* ?", Vars: []any{rule.Pattern}}
		} else {
			cond = clause.Expr{SQL: col + " ~* ?", Vars: []any{rule.Pattern}}
		}
		whereExpr, filterExpr = cond, cond
	default:
		return nil, nil, false
	}
	if rule.SystemOnly {
		sys := systemMatchClause(table)
		whereExpr = clause.And(sys, whereExpr)
		filterExpr = clause.And(sys, filterExpr)
	}
	if len(rule.GroupIDs) > 0 {
		grp := clause.IN{Column: clause.Column{Table: table, Name: "group_id"}, Values: anySliceFromStrings(rule.GroupIDs)}
		whereExpr = clause.And(grp, whereExpr)
		filterExpr = clause.And(grp, filterExpr)
	}
	return whereExpr, filterExpr, true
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
		if !rule.Enabled || jsvalue.Trim(rule.Pattern) == "" {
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
		ruleExpr := cond
		if rule.SystemOnly {
			ruleExpr = clause.Or(notSystemClause(table), cond)
		}
		if len(rule.GroupIDs) > 0 {
			ruleExpr = clause.Or(
				clause.Not(clause.IN{Column: clause.Column{Table: table, Name: "group_id"}, Values: anySliceFromStrings(rule.GroupIDs)}),
				ruleExpr,
			)
		}
		exprs = append(exprs, ruleExpr)
	}
	if cfg.ExemptSpecialFollows && len(cfg.specialFollowUIDs) > 0 && len(exprs) > 0 {
		return []clause.Expression{
			clause.Or(
				clause.IN{Column: clause.Column{Table: table, Name: "sender_uid"}, Values: anySliceFromStrings(cfg.specialFollowUIDs)},
				clause.And(exprs...),
			),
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

type messageFilterStatsQueryMeta struct {
	hasTotalBlocked bool
	ruleIndices     []int
	regexIndices    []int
	omittedRuleIDs  []string
}

func emptyMessageFilterStats(cfg messageFilterConfig, now int64) messageFilterStats {
	counts := make(map[string]int64, len(cfg.Rules))
	for _, r := range cfg.Rules {
		if r.ID != "" {
			counts[r.ID] = 0
		}
	}
	return messageFilterStats{
		RuleCounts: counts,
		ComputedAt: now,
	}
}

func buildMessageFilterStatsQuery(db *gorm.DB, owner string, cfg messageFilterConfig, skipRegexIdx map[int]bool) (*gorm.DB, messageFilterStatsQueryMeta) {
	const tbl = "m"
	sysExpr := systemMatchClause(tbl)
	fansExpr := fansGroupMatchClause(tbl)

	var meta messageFilterStatsQueryMeta
	selectParts := []string{
		"COUNT(*) FILTER (WHERE ?) AS hide_all_system_count",
		"COUNT(*) FILTER (WHERE ?) AS hide_fans_group_count",
	}
	selectVars := []any{sysExpr, fansExpr}

	var activeExprs []clause.Expression
	if cfg.HideAllSystem {
		activeExprs = append(activeExprs, sysExpr)
	} else if cfg.HideFansGroup {
		activeExprs = append(activeExprs, fansExpr)
	}

	var whereUnion []clause.Expression
	whereUnion = append(whereUnion, sysExpr)

	type preparedRule struct {
		idx  int
		id   string
		expr clause.Expression
	}
	var prepared []preparedRule
	for i, rule := range cfg.Rules {
		if rule.MatchType == "regex" && skipRegexIdx[i] {
			if rule.ID != "" {
				meta.omittedRuleIDs = append(meta.omittedRuleIDs, rule.ID)
			}
			continue
		}
		whereExpr, filterExpr, ok := messageFilterRuleMatchClauses(rule, tbl)
		if !ok {
			if rule.ID != "" && jsvalue.Trim(rule.Pattern) != "" {
				meta.omittedRuleIDs = append(meta.omittedRuleIDs, rule.ID)
			}
			continue
		}
		if rule.MatchType == "regex" {
			meta.regexIndices = append(meta.regexIndices, i)
		}
		if rule.Enabled {
			if !(cfg.HideAllSystem && rule.SystemOnly) {
				activeExprs = append(activeExprs, filterExpr)
			}
		}
		whereUnion = append(whereUnion, whereExpr)
		if rule.ID != "" {
			prepared = append(prepared, preparedRule{idx: i, id: rule.ID, expr: filterExpr})
		}
	}

	if len(activeExprs) > 0 {
		meta.hasTotalBlocked = true
		selectParts = append(selectParts, "COUNT(*) FILTER (WHERE ?) AS total_blocked")
		if len(activeExprs) == 1 {
			selectVars = append(selectVars, activeExprs[0])
		} else {
			selectVars = append(selectVars, clause.Or(activeExprs...))
		}
	}

	for _, pr := range prepared {
		meta.ruleIndices = append(meta.ruleIndices, pr.idx)
		selectParts = append(selectParts, fmt.Sprintf("COUNT(*) FILTER (WHERE ?) AS r_%d", pr.idx))
		selectVars = append(selectVars, pr.expr)
	}

	q := db.Session(&gorm.Session{NewDB: true}).
		Table("messages AS m").
		Joins("JOIN accounts AS a ON a.account_id = m.account_id").
		Where(clause.Eq{Column: clause.Column{Raw: true, Name: "a.owner_user_id"}, Value: owner}).
		Where(clause.Eq{Column: clause.Column{Raw: true, Name: "m.is_deleted"}, Value: 0})

	if cfg.ExemptSpecialFollows && len(cfg.specialFollowUIDs) > 0 {
		q = q.Where(clause.Or(
			clause.Eq{Column: clause.Column{Table: tbl, Name: "sender_uid"}, Value: nil},
			clause.Not(clause.IN{Column: clause.Column{Table: tbl, Name: "sender_uid"}, Values: anySliceFromStrings(cfg.specialFollowUIDs)}),
		))
	}

	if len(whereUnion) == 1 {
		q = q.Where(whereUnion[0])
	} else {
		q = q.Where(clause.Or(whereUnion...))
	}

	q = q.Clauses(clause.Select{
		Expression: clause.Expr{
			SQL:  strings.Join(selectParts, ", "),
			Vars: selectVars,
		},
	})
	return q, meta
}

func isInvalidRegexError(err error) bool {
	if err == nil {
		return false
	}
	var pqErr *pq.Error
	if errors.As(err, &pqErr) && pqErr.Code == "2201B" {
		return true
	}
	return strings.Contains(strings.ToLower(err.Error()), "invalid regular expression")
}

func execMessageFilterStatsQuery(ctx context.Context, db *gorm.DB, owner string, cfg messageFilterConfig, skipRegexIdx map[int]bool) (messageFilterStats, messageFilterStatsQueryMeta, error) {
	now := time.Now().Unix()
	stats := emptyMessageFilterStats(cfg, now)
	q, meta := buildMessageFilterStatsQuery(db.WithContext(ctx), owner, cfg, skipRegexIdx)
	for _, omittedID := range meta.omittedRuleIDs {
		delete(stats.RuleCounts, omittedID)
	}
	rows, err := q.Rows()
	if err != nil {
		return stats, meta, err
	}
	defer rows.Close()

	colCount := 2 + len(meta.ruleIndices)
	if meta.hasTotalBlocked {
		colCount++
	}
	vals := make([]int64, colCount)
	dest := make([]any, colCount)
	for i := range vals {
		dest[i] = &vals[i]
	}
	if rows.Next() {
		if err := rows.Scan(dest...); err != nil {
			return stats, meta, err
		}
		stats.HideAllSystemCount = vals[0]
		stats.HideFansGroupCount = vals[1]
		offset := 2
		if meta.hasTotalBlocked {
			stats.TotalBlocked = vals[offset]
			offset++
		}
		for i, ruleIdx := range meta.ruleIndices {
			id := cfg.Rules[ruleIdx].ID
			if id != "" {
				stats.RuleCounts[id] = vals[offset+i]
			}
		}
	}
	if err := rows.Err(); err != nil {
		return stats, meta, err
	}
	return stats, meta, nil
}

func (s *Server) computeMessageFilterStats(ctx context.Context, db *gorm.DB, owner string, cfg messageFilterConfig) (messageFilterStats, error) {
	now := time.Now().Unix()
	if db == nil || owner == "" {
		return emptyMessageFilterStats(cfg, now), nil
	}
	if cfg.ExemptSpecialFollows && !cfg.specialFollowsLoaded {
		var uids []string
		if err := db.WithContext(ctx).
			Model(&models.SpecialFollow{}).
			Where(map[string]any{"owner_user_id": owner, "enabled": true}).
			Order("uid ASC").
			Pluck("uid", &uids).Error; err != nil {
			return emptyMessageFilterStats(cfg, now), err
		}
		cfg.specialFollowUIDs = uids
		cfg.specialFollowsLoaded = true
	}

	stats, meta, err := execMessageFilterStatsQuery(ctx, db, owner, cfg, nil)
	if err == nil || !isInvalidRegexError(err) || len(meta.regexIndices) == 0 {
		return stats, err
	}

	// Fallback if a legacy rule in rules_json fails PostgreSQL ARE compilation
	// despite passing Go regexp.Compile: probe each regex and skip invalid ones.
	skipRegexIdx := make(map[int]bool)
	for _, idx := range meta.regexIndices {
		if probeErr := probePostgresRegex(ctx, db, cfg.Rules[idx].Pattern); probeErr != nil {
			skipRegexIdx[idx] = true
		}
	}
	if len(skipRegexIdx) == 0 {
		return emptyMessageFilterStats(cfg, now), err
	}
	stats, _, err = execMessageFilterStatsQuery(ctx, db, owner, cfg, skipRegexIdx)
	return stats, err
}
