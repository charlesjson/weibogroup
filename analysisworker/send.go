package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/models"
	"weibogroup/src/weibo/certs"
)

const handshakeURL = "https://web.im.weibo.com/im/handshake"
const sendURL = "https://api.weibo.com/webim/groupchat/send_message.json"

type savedCookie struct {
	Name, Value, Domain string
	Expires             float64
}

func webRequest(ctx context.Context, client *http.Client, target, typ, body string, cookies []savedCookie) (any, error) {
	req, err := http.NewRequestWithContext(ctx, "POST", target, strings.NewReader(body))
	if err != nil {
		return nil, err
	}
	for _, c := range cookies {
		domain := strings.TrimPrefix(c.Domain, ".")
		host := req.URL.Hostname()
		if domain != "" && (domain == host || strings.HasSuffix(host, "."+domain)) && (c.Expires <= 0 || c.Expires > float64(time.Now().Unix())) {
			req.AddCookie(&http.Cookie{Name: c.Name, Value: c.Value})
		}
	}
	if req.Header.Get("Cookie") == "" {
		return nil, errors.New("no saved cookies for account")
	}
	req.Header.Set("Content-Type", typ)
	req.Header.Set("Referer", "https://api.weibo.com/chat")
	req.Header.Set("Origin", "https://api.weibo.com")
	req.Header.Set("Accept-Language", "zh-CN,zh;q=0.9")
	req.Header.Set("User-Agent", "Mozilla/5.0")
	resp, err := client.Do(req)
	if err != nil {
		return nil, errors.New("Weibo request failed")
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		return nil, errors.New("Weibo rejected request")
	}
	var v any
	dec := json.NewDecoder(io.LimitReader(resp.Body, 2<<20))
	dec.UseNumber()
	err = dec.Decode(&v)
	return v, err
}
func (a *analysis) send(ctx context.Context, content string) (object, error) {
	// Never start an external write without atomically checking the lease, scope
	// and permission. A crash from this point on must suppress automatic replay.
	gdb, err := a.w.orm()
	if err != nil {
		return nil, &failure{"AI_JOB_LEASE_LOST", "The job no longer owns the write lease or account"}
	}
	var raw, key string
	j := a.j
	err = gdb.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var acct struct {
			CookiesJSON string `gorm:"column:cookies_json"`
			Key         string `gorm:"column:key"`
		}
		res := tx.Table("ai_analysis_jobs AS j").
			Select("coalesce(a.cookies_json, '') AS cookies_json, coalesce(nullif(a.config_id, ''), a.account_id) AS key").
			Joins("JOIN accounts AS a ON a.account_id = j.account_id AND a.owner_user_id = j.owner_user_id").
			Clauses(clause.Locking{Strength: "UPDATE", Table: clause.Table{Name: "j"}}).
			Where("j.id = ? AND j.claim_token = ? AND j.status = ? AND j.kind = ? AND j.allow_send = 1 AND a.archived_at IS NULL",
				j.id, j.lease, "running", "ask").
			Limit(1).
			Scan(&acct)
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected == 0 {
			return gorm.ErrRecordNotFound
		}
		if err := tx.Model(&models.AIAnalysisJob{}).
			Where("id = ? AND claim_token = ? AND status = ?", j.id, j.lease, "running").
			Updates(map[string]any{
				"write_started_at": gorm.Expr("coalesce(write_started_at, extract(epoch from now())::int)"),
				"updated_at":       models.NowEpochExpr(),
			}).Error; err != nil {
			return err
		}
		raw, key = acct.CookiesJSON, acct.Key
		return nil
	})
	if err != nil {
		return nil, &failure{"AI_JOB_LEASE_LOST", "The job no longer owns the write lease or account"}
	}
	var cookies []savedCookie
	if json.Unmarshal([]byte(raw), &cookies) != nil {
		return nil, &failure{"AI_WRITE_RESULT_UNCERTAIN", uncertain}
	}
	roots, err := x509.SystemCertPool()
	if err != nil || roots == nil {
		roots = x509.NewCertPool()
	}
	roots.AppendCertsFromPEM(certs.WebIM)
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.TLSClientConfig = &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: roots}
	defer tr.CloseIdleConnections()
	client := &http.Client{Transport: tr, Timeout: 60 * time.Second, CheckRedirect: providerHTTP.CheckRedirect}
	touch := func() {
		now := time.Now().Unix()
		hb := models.WorkerHeartbeat{
			WorkerKey:               key,
			Owner:                   "external",
			SessionStatus:           "unknown",
			BreakerState:            "closed",
			LastBeatAt:              0,
			RequestsLastMin:         0,
			ExternalRequestsPending: 1,
			CountersJSON:            "{}",
			UpdatedAt:               now,
		}
		_ = gdb.WithContext(ctx).Clauses(clause.OnConflict{
			Columns: []clause.Column{{Name: "worker_key"}},
			DoUpdates: clause.Assignments(map[string]any{
				"external_requests_pending": gorm.Expr("worker_heartbeats.external_requests_pending + 1"),
				"updated_at":                models.NowEpochExpr(),
			}),
		}).Create(&hb).Error
	}
	touch()
	v, err := webRequest(ctx, client, handshakeURL, "application/json;charset=UTF-8", `[{"id":"1","version":"1.0","minimumVersion":"1.0","channel":"/meta/handshake","supportedConnectionTypes":["long-polling","callback-polling"],"advice":{"timeout":60000,"interval":0}}]`, cookies)
	hs := array(v)
	if err != nil || len(hs) == 0 || obj(hs[0])["successful"] != true || str(obj(hs[0])["clientId"]) == "" {
		return nil, &failure{"AI_WRITE_RESULT_UNCERTAIN", uncertain}
	}
	form := url.Values{"setTimeout": {"50"}, "content": {content}, "id": {j.group}, "media_type": {"0"}, "annotations": {encode(object{"webchat": 1, "clientid": obj(hs[0])["clientId"]})}, "is_encoded": {"0"}, "source": {"209678993"}}
	touch()
	v, err = webRequest(ctx, client, sendURL, "application/x-www-form-urlencoded", form.Encode(), cookies)
	if err != nil || obj(v) == nil || obj(v)["error"] != nil {
		return nil, &failure{"AI_WRITE_RESULT_UNCERTAIN", uncertain}
	}
	now := time.Now().Unix()
	_ = gdb.WithContext(ctx).Clauses(clause.OnConflict{DoNothing: true}).Create(&models.CrawlCommand{
		AccountID:   j.account,
		GroupID:     j.group,
		Kind:        "sync-latest",
		PayloadJSON: `{"count":20}`,
		Status:      "pending",
		ExpiresAt:   now + 60,
		CreatedAt:   now,
		UpdatedAt:   now,
	}).Error
	ev := object{"type": "group-updated", "accountId": j.account, "groupId": j.group, "source": "viewer-send"}
	if mid := obj(v)["mid"]; mid != nil {
		ev["newestMessageId"] = strings.Trim(encode(mid), "\"")
	}
	return object{"ok": true, "event": ev}, nil
}
