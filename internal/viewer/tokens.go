package viewer

import (
	"encoding/json"
	"math"
	"strconv"
	"time"

	"gorm.io/gorm"

	"weibogroup/internal/jsvalue"
	"weibogroup/internal/models"
)

func normalizeTokenScopes(raw []byte) []string {
	var parsed []string
	_ = json.Unmarshal(raw, &parsed)
	out := make([]string, 0, 2)
	seen := make(map[string]bool, 2)
	for _, s := range parsed {
		if (s == "api:read" || s == "api:write") && !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	return out
}

func tokenRecord(t models.APIToken, now int64) object {
	status := "active"
	if t.RevokedAt != nil {
		status = "revoked"
	} else if t.ExpiresAt != nil && *t.ExpiresAt <= now {
		status = "expired"
	}
	errorRate := 0.0
	var avgDuration any
	if t.RequestCount > 0 {
		errorRate = float64(t.ErrorCount) / float64(t.RequestCount)
		avgDuration = math.Round(float64(t.TotalDurationMS)/float64(t.RequestCount)*100) / 100
	}
	return object{
		"id":                t.ID,
		"name":              t.Name,
		"prefix":            t.Prefix,
		"scopes":            normalizeTokenScopes(t.Scopes),
		"expiresAt":         t.ExpiresAt,
		"lastUsedAt":        t.LastUsedAt,
		"revokedAt":         t.RevokedAt,
		"status":            status,
		"requestCount":      t.RequestCount,
		"errorCount":        t.ErrorCount,
		"errorRate":         errorRate,
		"averageDurationMs": avgDuration,
		"lastStatusCode":    t.LastStatusCode,
		"createdAt":         t.CreatedAt,
	}
}

func (s *Server) tokens(r *request) (any, error) {
	ctx := r.Context()
	db := s.gdb(ctx)
	id := r.PathValue("id")
	absent := apiError{404, "API_TOKEN_NOT_FOUND", "API token not found"}
	if id == "" {
		if r.routeMethod == "GET" {
			_ = s.flushAudit(ctx)
			var rows []models.APIToken
			if err := db.Where("owner_user_id = ?", r.owner).Order("created_at DESC, id DESC").Find(&rows).Error; err != nil {
				return nil, err
			}
			now := time.Now().Unix()
			list := make([]object, 0, len(rows))
			for _, t := range rows {
				list = append(list, tokenRecord(t, now))
			}
			return object{"tokens": list}, nil
		}
		name := jsvalue.Trim(txt(r.body["name"]))
		if name == "" {
			return nil, apiError{400, "INVALID_TOKEN_NAME", "name must not be blank"}
		}
		var expiresAt *int64
		if expires, ok := r.body["expiresAt"].(float64); ok {
			if expires <= float64(time.Now().Unix()) {
				return nil, apiError{400, "INVALID_TOKEN_EXPIRY", "expiresAt must be in the future"}
			}
			exp := int64(expires)
			expiresAt = &exp
		}
		now, err := dbNowEpoch(ctx, db)
		if err != nil {
			return nil, err
		}
		token := "wg_ai_" + randomToken(32)
		rec := models.APIToken{
			OwnerUserID: r.owner,
			Name:        name,
			Prefix:      token[:14],
			TokenHash:   digest(token),
			Scopes:      jsonBytes(r.body["scopes"]),
			ExpiresAt:   expiresAt,
			CreatedAt:   now,
		}
		if err := db.Omit("id").Create(&rec).Error; err != nil {
			return nil, err
		}
		r.status = 201
		return object{"token": token, "record": tokenRecord(rec, now)}, nil
	}
	n, err := strconv.ParseInt(id, 10, 32)
	if err != nil || n < 1 {
		return nil, absent
	}
	if r.routeMethod == "DELETE" {
		res := db.Where("id = ? AND owner_user_id = ?", n, r.owner).Delete(&models.APIToken{})
		if res.Error != nil {
			return nil, res.Error
		}
		if res.RowsAffected == 0 {
			return nil, absent
		}
		r.status = 204
		return nil, nil
	}
	if r.routeMethod == "POST" {
		_ = s.flushAudit(ctx)
		now, err := dbNowEpoch(ctx, db)
		if err != nil {
			return nil, err
		}
		res := db.Model(&models.APIToken{}).
			Where("id = ? AND owner_user_id = ? AND revoked_at IS NULL", n, r.owner).
			Update("revoked_at", now)
		if res.Error != nil {
			return nil, res.Error
		}
		var rec models.APIToken
		if err := db.Where("id = ? AND owner_user_id = ?", n, r.owner).Take(&rec).Error; err != nil {
			if isNotFound(err) {
				return nil, absent
			}
			return nil, err
		}
		return tokenRecord(rec, now), nil
	}
	from, to := r.q.Get("from"), r.q.Get("to")
	if from != "" && to != "" && r.num("from", 0) > r.num("to", 0) {
		return nil, apiError{400, "INVALID_AUDIT_RANGE", "from must be earlier than or equal to to"}
	}
	_ = s.flushAudit(ctx)
	var rec models.APIToken
	if err := db.Where("id = ? AND owner_user_id = ?", n, r.owner).Take(&rec).Error; err != nil {
		if isNotFound(err) {
			return nil, absent
		}
		return nil, err
	}
	filterQ := func(base *gorm.DB) *gorm.DB {
		q := base.Table("api_token_audit_logs AS l").
			Joins("JOIN api_tokens AS t ON t.id = l.token_id").
			Where("t.owner_user_id = ? AND t.id = ?", r.owner, n)
		if from != "" {
			q = q.Where("l.created_at >= ?", r.num("from", 0))
		}
		if to != "" {
			q = q.Where("l.created_at <= ?", r.num("to", 0))
		}
		switch r.q.Get("outcome") {
		case "error":
			q = q.Where("l.status_code >= 400")
		case "success":
			q = q.Where("l.status_code < 400")
		}
		return q
	}
	var count int64
	if err := filterQ(db).Count(&count).Error; err != nil {
		return nil, err
	}
	var rows []models.APITokenAuditLog
	if err := filterQ(db).
		Select("l.*").
		Order("l.created_at DESC, l.id DESC").
		Limit(r.num("limit", 50)).
		Offset(r.num("offset", 0)).
		Find(&rows).Error; err != nil {
		return nil, err
	}
	logs := make([]object, 0, len(rows))
	for _, l := range rows {
		item := object{
			"id":         l.ID,
			"tokenId":    l.TokenID,
			"requestId":  l.RequestID,
			"method":     l.Method,
			"route":      l.Route,
			"statusCode": l.StatusCode,
			"durationMs": l.DurationMS,
			"createdAt":  l.CreatedAt,
		}
		if l.OperationID != nil {
			item["operationId"] = *l.OperationID
		}
		if l.AccountID != nil {
			item["accountId"] = *l.AccountID
		}
		if l.GroupID != nil {
			item["groupId"] = *l.GroupID
		}
		if l.ErrorCode != nil {
			item["errorCode"] = *l.ErrorCode
		}
		logs = append(logs, item)
	}
	return object{"token": tokenRecord(rec, time.Now().Unix()), "logs": logs, "total": count}, nil
}
