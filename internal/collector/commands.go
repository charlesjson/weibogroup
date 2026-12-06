package collector

import (
	"context"
	"encoding/json"
	"errors"
	"html"
	"log/slog"
	"net/url"
	"regexp"
	"strings"
	"time"

	"weibogroup/internal/realtime"
	"weibogroup/internal/weiboclient"
)

type CommandQuantumContext struct {
	Store        *Store
	Client       *WeiboClient
	Bus          *realtime.Bus
	Account      RuntimeAccount
	FIDQueue     *FidWorkQueue
	Owner        string
	Log          *slog.Logger
	DefaultCount int
}

func payloadCount(payload []byte, fallback int) int {
	if len(payload) == 0 {
		return ClampQueryMessagesCount(fallback, 20)
	}
	var m map[string]any
	if json.Unmarshal(payload, &m) == nil && m != nil {
		if c := asIntPtr(m["count"]); c != nil {
			return ClampQueryMessagesCount(*c, fallback)
		}
	}
	return ClampQueryMessagesCount(fallback, 20)
}

func RunCommandQuantum(ctx context.Context, cctx CommandQuantumContext) (string, error) {
	cmd, err := cctx.Store.ClaimDueCommand(ctx, cctx.Account.ID, cctx.Owner)
	if err != nil || cmd == nil {
		return "idle", err
	}
	started := time.Now()
	cctx.Log.Info("command.claimed", "commandId", cmd.ID, "kind", cmd.Kind, "groupId", cmd.GroupID)
	defer func() {
		if cctx.Client.Governor != nil {
			cctx.Client.Governor.RecordCommandFinished(time.Since(started).Milliseconds())
		}
	}()

	group := ResolvedGroup{AccountID: cmd.AccountID, ID: cmd.GroupID, Name: cmd.GroupID}
	if row, _ := cctx.Store.GetGroup(ctx, cmd.AccountID, cmd.GroupID); row != nil {
		group = *row
	}

	fail := func(runErr error) (string, error) {
		_ = cctx.Store.FailCommand(ctx, cmd.ID, cctx.Owner, runErr.Error())
		cctx.Log.Warn("crawl command failed", "commandId", cmd.ID, "kind", cmd.Kind, "err", runErr.Error())
		return "processed", nil
	}

	switch cmd.Kind {
	case "repair-fids":
		queued, rerr := cctx.FIDQueue.EnqueueMissingRepairs(ctx, cmd.AccountID, cmd.GroupID)
		if rerr != nil {
			return fail(rerr)
		}
		_, _ = cctx.Store.CompleteCommand(ctx, cmd.ID, cctx.Owner, map[string]any{"queued": queued})
		return "processed", nil

	case "sync-latest":
		cnt := payloadCount(cmd.PayloadJSON, cctx.DefaultCount)
		msgs, qerr := cctx.Client.QueryMessages(ctx, ClassCommand, group.ID, "0", cnt, false)
		if qerr != nil {
			return fail(qerr)
		}
		res, perr := PersistMessagesAtomically(ctx, cctx.Store, group, msgs, cctx.FIDQueue, "viewer-sync", nil, IngestOptions{})
		if perr != nil {
			return fail(perr)
		}
		if cctx.Client.Governor != nil {
			cctx.Client.Governor.RecordPagePersisted(res.Saved)
		}
		if res.Saved > 0 {
			PublishGroupUpdated(ctx, cctx.Bus, group, res.NewestMID, res.LastMessageTime, "viewer-sync")
		}
		_, _ = cctx.Store.CompleteCommand(ctx, cmd.ID, cctx.Owner, map[string]any{
			"newestMessageId": res.NewestMID,
			"lastMessageTime": res.LastMessageTime,
		})
		return "processed", nil

	case "fetch-older":
		cnt := payloadCount(cmd.PayloadJSON, cctx.DefaultCount)
		cursor, cerr := cctx.Store.HistoryCursor(ctx, group.AccountID, group.ID)
		if cerr != nil {
			return fail(cerr)
		}
		msgs, qerr := cctx.Client.QueryMessages(ctx, ClassCommand, group.ID, cursor, cnt, false)
		if qerr != nil {
			return fail(qerr)
		}
		if len(msgs) == 0 {
			_, _ = cctx.Store.CompleteCommand(ctx, cmd.ID, cctx.Owner, map[string]any{
				"fetched":   0,
				"oldestMid": cursor,
				"exhausted": true,
			})
			return "processed", nil
		}
		res, perr := PersistMessagesAtomically(ctx, cctx.Store, group, msgs, cctx.FIDQueue, "viewer-older", func(tx *Store, p *PersistBatchResult) error {
			if p.OldestMID != "" && p.OldestMID != cursor && p.NewestMID != "" {
				return tx.RecordHistoryPage(ctx, group.AccountID, group.ID, cursor, p.NewestMID, p.OldestMID, cnt)
			}
			return nil
		}, IngestOptions{})
		if perr != nil {
			return fail(perr)
		}
		if res.OldestMID == "" || res.OldestMID == cursor {
			return fail(errors.New("history cursor did not advance; completeness is unknown"))
		}
		if cctx.Client.Governor != nil {
			cctx.Client.Governor.RecordPagePersisted(res.Saved)
		}
		_, _ = cctx.Store.CompleteCommand(ctx, cmd.ID, cctx.Owner, map[string]any{
			"fetched":   len(msgs),
			"oldestMid": res.OldestMID,
			"exhausted": false,
		})
		return "processed", nil

	default:
		return fail(errors.New("unsupported crawl command kind: " + cmd.Kind))
	}
}

// ── Live Post Reader ─────────────────────────────────────────────────────────

func RunPostRead(ctx context.Context, store *Store, client *WeiboClient, accountID, ownerUserID string) (string, error) {
	job, err := store.ClaimPostRead(ctx, accountID, ownerUserID)
	if err != nil || job == nil {
		return "idle", err
	}
	budget := time.Duration(max(1, int(job.RemainingSeconds)))*time.Second - 500*time.Millisecond
	if budget <= 0 {
		_ = store.FinishPostRead(ctx, job.ID, ownerUserID, nil, "POST_READ_TIMEOUT")
		return "processed", nil
	}
	readCtx, cancel := context.WithTimeout(ctx, budget)
	defer cancel()

	res, code := readLivePost(readCtx, client, job.URL)
	_ = store.FinishPostRead(ctx, job.ID, ownerUserID, res, code)
	return "processed", nil
}

func readLivePost(ctx context.Context, client *WeiboClient, rawInput string) (*PostReadResult, string) {
	mid, _, shortURL, ok := PostTarget(rawInput)
	if !ok {
		return nil, "UNSUPPORTED_POST_URL"
	}
	curShort := shortURL
	for hop := 0; hop < 5 && mid == "" && curShort != ""; hop++ {
		if ctx.Err() != nil {
			return nil, "POST_READ_TIMEOUT"
		}
		var assetObj map[string]any
		err := client.Governor.Execute(ctx, ClassCommand, func() error {
			v, e := client.Session.Asset(ctx, curShort, 1, false)
			if e != nil {
				return e
			}
			assetObj = weiboclient.Object(v)
			return nil
		}, true)
		if err != nil {
			break
		}
		loc, _ := assetObj["location"].(string)
		if loc == "" {
			break
		}
		resolved := resolveShortlinkLocation(curShort, loc)
		m2, _, s2, ok2 := PostTarget(resolved)
		if !ok2 {
			return nil, "UNSUPPORTED_POST_URL"
		}
		mid = m2
		curShort = s2
	}
	if mid == "" {
		return nil, "UNSUPPORTED_POST_URL"
	}

	var direct any
	err := client.Governor.Execute(ctx, ClassCommand, func() error {
		v, e := client.getRaw(ctx, StatusShowURL(PostBID(mid)))
		if e != nil {
			return e
		}
		direct = v
		return nil
	}, true)
	if err != nil {
		if ctx.Err() != nil {
			return nil, "POST_READ_TIMEOUT"
		}
		return nil, "POST_UNAVAILABLE"
	}
	rawMap := weiboclient.Object(direct)
	if rawMap == nil {
		return nil, "POST_UNAVAILABLE"
	}
	expandLongText(ctx, client, rawMap, 0)
	body := buildPostBody(rawMap, mid, 0)
	if body == nil {
		return nil, "POST_UNAVAILABLE"
	}
	code := ""
	if !body.Complete {
		code = "POST_PARTIAL"
	}
	return &PostReadResult{
		Post:     *body,
		Source:   "api",
		ReadAt:   time.Now().UTC().Format(time.RFC3339Nano),
		Complete: body.Complete,
		Reason:   code,
	}, ""
}

func resolveShortlinkLocation(baseRaw, loc string) string {
	base, err := url.Parse(baseRaw)
	if err != nil {
		return loc
	}
	next, err := url.Parse(loc)
	if err != nil {
		return loc
	}
	abs := base.ResolveReference(next)
	if strings.EqualFold(abs.Hostname(), "weibo.cn") && abs.Path == "/sinaurl" {
		if wrapped := abs.Query().Get("u"); wrapped != "" {
			return wrapped
		}
	}
	return abs.String()
}

func expandLongText(ctx context.Context, client *WeiboClient, raw map[string]any, depth int) {
	if raw == nil || depth > 3 {
		return
	}
	mid := coalesceNonEmpty(asStr(raw["idstr"]), asStr(raw["mid"]), asStr(raw["id"]))
	lt := weiboclient.Object(raw["longText"])
	if IsMessageID(mid) && (raw["isLongText"] == true || raw["is_long_text"] == true || raw["truncated"] == true) && (lt == nil || asStr(lt["longTextContent"]) == "") {
		var ltResp any
		_ = client.Governor.Execute(ctx, ClassCommand, func() error {
			v, e := client.getRaw(ctx, StatusLongTextURL(mid))
			if e != nil {
				return e
			}
			ltResp = v
			return nil
		}, true)
		if m := weiboclient.Object(ltResp); m != nil {
			if data := weiboclient.Object(m["data"]); data != nil && asStr(data["longTextContent"]) != "" {
				raw["longText"] = data
			}
		}
	}
	if rt := weiboclient.Object(raw["retweeted_status"]); rt != nil {
		expandLongText(ctx, client, rt, depth+1)
	}
}

var expandSuffixRE = regexp.MustCompile(`展开全文\s*$`)

func buildPostBody(raw map[string]any, expected string, depth int) *PostBody {
	if raw == nil || depth > 3 {
		return nil
	}
	id := coalesceNonEmpty(asStr(raw["idstr"]), asStr(raw["mid"]), asStr(raw["id"]))
	if !IsMessageID(id) || (expected != "" && id != expected) {
		return nil
	}
	var full string
	if lt := weiboclient.Object(raw["longText"]); lt != nil {
		full = cleanWeiboHTML(asStr(lt["longTextContent"]))
	}
	if full == "" {
		full = cleanWeiboHTML(coalesceNonEmpty(asStr(raw["long_text_content"]), asStr(raw["long_text"])))
	}
	text := full
	if text == "" {
		if rawPlain, ok := raw["text_raw"].(string); ok && strings.TrimSpace(rawPlain) != "" {
			text = strings.TrimSpace(rawPlain)
		} else {
			text = cleanWeiboHTML(coalesceNonEmpty(asStr(raw["text"]), asStr(raw["content"])))
		}
	}
	deleted := raw["deleted"] != nil && raw["deleted"] != false && raw["deleted"] != "0" && raw["deleted"] != float64(0)
	complete := text != "" && !deleted && (full != "" || (raw["isLongText"] != true && raw["is_long_text"] != true && raw["truncated"] != true && !expandSuffixRE.MatchString(text)))

	var quoted *PostBody
	if qRaw := coalesceMap(weiboclient.Object(raw["retweeted_status"]), weiboclient.Object(raw["retweet"])); qRaw != nil && depth < 3 {
		quoted = buildPostBody(qRaw, "", depth+1)
		if quoted == nil || !quoted.Complete {
			complete = false
		}
	}
	var authorPtr *string
	if u := weiboclient.Object(raw["user"]); u != nil {
		if sn := asStr(u["screen_name"]); sn != "" {
			authorPtr = &sn
		}
	}
	var pubPtr *string
	if ca := asStr(raw["created_at"]); ca != "" {
		pubPtr = &ca
	}
	return &PostBody{
		ID:          id,
		URL:         "https://weibo.com/detail/" + id,
		Author:      authorPtr,
		PublishedAt: pubPtr,
		Text:        text,
		Complete:    complete,
		QuotedPost:  quoted,
	}
}

func cleanWeiboHTML(s string) string {
	if s == "" {
		return ""
	}
	s = strings.ReplaceAll(s, "<br/>", "\n")
	s = strings.ReplaceAll(s, "<br />", "\n")
	s = strings.ReplaceAll(s, "<br>", "\n")
	s = htmlTagRE.ReplaceAllString(s, "")
	return strings.TrimSpace(html.UnescapeString(s))
}

func coalesceMap(a, b map[string]any) map[string]any {
	if a != nil {
		return a
	}
	return b
}
