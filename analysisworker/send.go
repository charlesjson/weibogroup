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
	var raw, key string
	j := a.j
	err := a.w.db.QueryRowContext(ctx, `UPDATE ai_analysis_jobs j SET write_started_at=coalesce(write_started_at,extract(epoch from now())::int),updated_at=extract(epoch from now())::int FROM accounts a WHERE j.id=$1 AND j.claim_token=$2 AND j.status='running' AND j.kind='ask' AND j.allow_send=1 AND a.account_id=j.account_id AND a.owner_user_id=j.owner_user_id AND a.archived_at IS NULL RETURNING coalesce(a.cookies_json,''),coalesce(nullif(a.config_id,''),a.account_id)`, j.id, j.lease).Scan(&raw, &key)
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
		_, _ = a.w.db.ExecContext(ctx, `INSERT INTO worker_heartbeats(worker_key,owner,session_status,breaker_state,last_beat_at,requests_last_min,external_requests_pending,updated_at) VALUES($1,'external','unknown','closed',0,0,1,extract(epoch from now())::int) ON CONFLICT(worker_key) DO UPDATE SET external_requests_pending=worker_heartbeats.external_requests_pending+1,updated_at=excluded.updated_at`, key)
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
	_, _ = a.w.db.ExecContext(ctx, `INSERT INTO crawl_commands(account_id,group_id,kind,payload_json,status,expires_at,created_at,updated_at) VALUES($1,$2,'sync-latest','{"count":20}','pending',extract(epoch from now())::int+60,extract(epoch from now())::int,extract(epoch from now())::int) ON CONFLICT DO NOTHING`, j.account, j.group)
	ev := object{"type": "group-updated", "accountId": j.account, "groupId": j.group, "source": "viewer-send"}
	if mid := obj(v)["mid"]; mid != nil {
		ev["newestMessageId"] = strings.Trim(encode(mid), "\"")
	}
	return object{"ok": true, "event": ev}, nil
}
