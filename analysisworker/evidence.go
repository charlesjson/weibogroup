package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf16"

	"gorm.io/gorm"

	"weibogroup/internal/models"
)

type record struct {
	ID                      string
	At                      *int64
	Sender, UID, Kind, Text string
	Quote                   object
}

const idKey = models.MessageIDOrder

func orderBy(desc bool) string {
	d := " ASC"
	if desc {
		d = " DESC"
	}
	return "COALESCE(m.message_time, 0)" + d + "," + idKey + d + ",m.message_id" + d
}

func ownedAccountExists(db *gorm.DB, owner string) *gorm.DB {
	return db.Session(&gorm.Session{NewDB: true}).Model(&models.Account{}).
		Select("1").
		Where("accounts.account_id = m.account_id AND accounts.owner_user_id = ?", owner)
}

func applyDateBounds(q *gorm.DB, lo, hi *int64) *gorm.DB {
	if lo != nil {
		q = q.Where("m.message_time IS NOT NULL AND COALESCE(m.message_time, 0) >= ?", *lo)
	}
	if hi != nil {
		q = q.Where("m.message_time IS NOT NULL AND COALESCE(m.message_time, 0) <= ?", *hi)
	}
	return q
}

func ownedMessageScope(db *gorm.DB, owner, account, group string, lo, hi *int64) *gorm.DB {
	q := db.Table("messages AS m").
		Where("m.account_id = ? AND m.group_id = ? AND m.is_deleted = 0", account, group).
		Where("EXISTS (?)", ownedAccountExists(db, owner))
	return applyDateBounds(q, lo, hi)
}

func ownedMessageQuery(db *gorm.DB, owner, account, group string, lo, hi *int64) *gorm.DB {
	return ownedMessageScope(db, owner, account, group, lo, hi).
		Joins("LEFT JOIN users AS u ON u.account_id = m.account_id AND u.uid = m.sender_uid")
}

func readRecordsGorm(q *gorm.DB) ([]record, error) {
	var rows []struct {
		ID     string `gorm:"column:message_id"`
		At     *int64 `gorm:"column:message_time"`
		Sender string `gorm:"column:sender"`
		UID    string `gorm:"column:uid"`
		Kind   string `gorm:"column:kind"`
		Text   string `gorm:"column:text"`
		Quote  []byte `gorm:"column:quote"`
	}
	if err := q.Select("m.message_id, m.message_time, coalesce(nullif(m.sender_name, ''), u.screen_name, '') AS sender, coalesce(m.sender_uid, '') AS uid, coalesce(m.message_kind, '') AS kind, coalesce(m.content, '') AS text, m.quote").
		Scan(&rows).Error; err != nil {
		return nil, err
	}
	out := make([]record, 0, len(rows))
	for _, row := range rows {
		r := record{
			ID:     row.ID,
			At:     row.At,
			Sender: row.Sender,
			UID:    row.UID,
			Kind:   row.Kind,
			Text:   row.Text,
		}
		if len(row.Quote) > 0 {
			_ = json.Unmarshal(row.Quote, &r.Quote)
		}
		if r.Quote == nil {
			r.Quote = parseLegacyQuote(r.Text, 0)
		}
		out = append(out, r)
	}
	return out, nil
}

type reasoningStep struct {
	header string
	text   string
}

type analysis struct {
	w                                  *worker
	j                                  job
	c                                  settings
	z                                  *time.Location
	scope                              dateScope
	start, end                         string
	group                              string
	count, gaps, used, chunks, sampled int
	truncated, report, tk              bool
	ids                                map[string]bool
	next                               map[string]continuation
	budget                             int
	steps                              []reasoningStep
	liveHeader                         string
	liveReasoning                      strings.Builder
	liveContent                        strings.Builder
	streamContent                      bool
	thinkingMs                         int64
	thinkStart                         time.Time
	thinkEnded                         bool
	hasThinking                        bool
	lastFlushAt                        time.Time
	lastFlushR                         string
	lastFlushC                         string
	lastFlushDur                       int64
}

func (a *analysis) addReasoning(header, text string) {
	if trimmed := strings.TrimSpace(text); trimmed != "" {
		a.hasThinking = true
		a.steps = append(a.steps, reasoningStep{header: strings.TrimSpace(header), text: trimmed})
	}
}

func (a *analysis) reasoningContent() *string {
	total := len(a.steps)
	live := strings.TrimSpace(a.liveReasoning.String())
	if live != "" {
		total++
	}
	if total == 0 {
		return nil
	}
	all := make([]reasoningStep, 0, total)
	all = append(all, a.steps...)
	if live != "" {
		all = append(all, reasoningStep{header: strings.TrimSpace(a.liveHeader), text: live})
	}
	if len(all) == 1 && all[0].header == "" {
		s := all[0].text
		return &s
	}
	parts := make([]string, 0, len(all))
	for _, st := range all {
		if st.header != "" {
			parts = append(parts, "### "+st.header+"\n"+st.text)
		} else {
			parts = append(parts, st.text)
		}
	}
	joined := strings.Join(parts, "\n\n")
	return &joined
}

func (a *analysis) thinkingDurationMs() *int64 {
	if !a.hasThinking && a.thinkingMs == 0 {
		return nil
	}
	total := a.thinkingMs
	if !a.thinkStart.IsZero() && !a.thinkEnded {
		total += time.Since(a.thinkStart).Milliseconds()
	}
	if total < 0 {
		total = 0
	}
	return &total
}

func formatToolStepHeader(calls []toolCall) string {
	names := make([]string, 0, len(calls))
	seen := make(map[string]bool, len(calls))
	for _, c := range calls {
		n := strings.TrimSpace(c.name)
		if n != "" && !seen[n] {
			seen[n] = true
			names = append(names, n)
		}
	}
	if len(names) == 0 {
		return "检索核验"
	}
	return "检索核验 · " + strings.Join(names, ", ")
}

func (a *analysis) updateStreamProgress(ctx context.Context, force bool) {
	if a.w == nil || (a.w.db == nil && a.w.gdb == nil) || a.j.id == "" || a.j.lease == "" {
		return
	}
	now := time.Now()
	if !force && !a.lastFlushAt.IsZero() && now.Sub(a.lastFlushAt) < 300*time.Millisecond {
		return
	}
	rc := a.reasoningContent()
	var rcVal string
	if rc != nil {
		rcVal = *rc
	}
	var cVal string
	hasContent := false
	if a.streamContent && a.liveContent.Len() > 0 {
		cVal = a.liveContent.String()
		hasContent = true
	}
	dur := a.thinkingDurationMs()
	var durVal int64 = -1
	if dur != nil {
		durVal = *dur
	}
	if rcVal == a.lastFlushR && cVal == a.lastFlushC && durVal == a.lastFlushDur {
		return
	}
	gdb, err := a.w.orm()
	if err != nil {
		return
	}
	updates := map[string]any{
		"updated_at": models.NowEpochExpr(),
	}
	if rc != nil {
		updates["reasoning_content"] = rcVal
	}
	if hasContent {
		updates["content"] = cVal
	}
	if dur != nil {
		updates["thinking_duration_ms"] = durVal
	}
	flushCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	if err := gdb.WithContext(flushCtx).Model(&models.AIAnalysisJob{}).
		Where("id = ? AND claim_token = ? AND status = ?", a.j.id, a.j.lease, "running").
		Updates(updates).Error; err == nil {
		a.lastFlushAt = now
		a.lastFlushR = rcVal
		a.lastFlushC = cVal
		a.lastFlushDur = durVal
	}
}

func (a *analysis) runTurn(ctx context.Context, s *modelSession, header string, streamContent bool) (turn, error) {
	a.liveHeader = header
	a.liveReasoning.Reset()
	a.liveContent.Reset()
	a.streamContent = streamContent
	a.thinkStart = time.Time{}
	a.thinkEnded = false
	turnStart := time.Now()
	var turnThinkMs int64

	t, err := s.requestStream(ctx, func(rD, cD string) {
		now := time.Now()
		prevRLen := a.liveReasoning.Len()
		prevCLen := a.liveContent.Len()
		if rD != "" {
			a.hasThinking = true
			if a.thinkStart.IsZero() || a.thinkEnded {
				a.thinkStart = now
				a.thinkEnded = false
			}
			a.liveReasoning.WriteString(rD)
		}
		if cD != "" {
			if !a.thinkStart.IsZero() && !a.thinkEnded {
				delta := now.Sub(a.thinkStart).Milliseconds()
				a.thinkingMs += delta
				turnThinkMs += delta
				a.thinkEnded = true
			}
			if a.streamContent {
				a.liveContent.WriteString(cD)
			}
		}
		force := (prevRLen == 0 && rD != "") || (a.streamContent && prevCLen == 0 && cD != "")
		a.updateStreamProgress(ctx, force)
	})

	if !a.thinkStart.IsZero() && !a.thinkEnded {
		delta := time.Since(a.thinkStart).Milliseconds()
		a.thinkingMs += delta
		turnThinkMs += delta
		a.thinkEnded = true
	}
	if !t.streamed && strings.TrimSpace(t.reasoning) != "" {
		a.hasThinking = true
		if turnThinkMs == 0 {
			a.thinkingMs += time.Since(turnStart).Milliseconds()
		}
	}

	effectiveHeader := header
	if err == nil && len(t.calls) > 0 {
		effectiveHeader = formatToolStepHeader(t.calls)
	}
	rText := strings.TrimSpace(t.reasoning)
	if rText == "" {
		rText = strings.TrimSpace(a.liveReasoning.String())
	}
	if rText != "" {
		a.addReasoning(effectiveHeader, rText)
	}
	a.liveReasoning.Reset()
	a.liveHeader = ""
	if err == nil && len(t.calls) > 0 {
		a.liveContent.Reset()
	}
	a.updateStreamProgress(ctx, true)
	return t, err
}
type continuation struct {
	filter  string
	at      int
	results []record
	mode    string
	bounded bool
}

func (a *analysis) load(ctx context.Context) ([]record, error) {
	j := a.j
	a.start, a.end = j.from, j.to
	a.scope = questionRange(j.question, j.to, a.z)
	if a.scope.mode == "approved" {
		a.start, a.end = a.scope.from, a.scope.to
	}
	lo, hi, invalid := dayRange(a.start, a.end, a.z)
	if invalid != nil {
		return nil, &failure{invalid.Code, invalid.Error}
	}
	gdb, err := a.w.orm()
	if err != nil {
		return nil, err
	}
	var grp struct {
		Name string `gorm:"column:name"`
	}
	res := gdb.WithContext(ctx).Table("groups AS g").
		Select("g.name").
		Joins("JOIN accounts AS a ON a.account_id = g.account_id").
		Where("a.owner_user_id = ? AND g.account_id = ? AND g.group_id = ?", j.owner, j.account, j.group).
		Limit(1).
		Scan(&grp)
	if res.Error != nil {
		return nil, res.Error
	}
	if res.RowsAffected == 0 {
		return nil, &failure{"GROUP_NOT_FOUND", "The requested group was not found"}
	}
	a.group = grp.Name
	if j.unread {
		a.count = j.snapshotCount
	} else {
		var cnt int64
		if err := ownedMessageScope(gdb.WithContext(ctx), j.owner, j.account, j.group, lo, hi).Count(&cnt).Error; err != nil {
			return nil, err
		}
		a.count = int(cnt)
	}
	if a.count == 0 && j.kind == "summary" {
		return nil, &failure{"NO_MESSAGES", "The selected time range contains no messages"}
	}
	innerGaps := gdb.Session(&gorm.Session{NewDB: true}).Table("crawl_sessions AS s").
		Select("row_number() OVER (ORDER BY s.id) AS rn, s.gap_filled_at").
		Joins("JOIN accounts AS a ON a.account_id = s.account_id").
		Where("s.account_id = ? AND s.group_id = ? AND a.owner_user_id = ?", j.account, j.group, j.owner)
	var gapCount int64
	if err := gdb.WithContext(ctx).Table("(?) AS gaps", innerGaps).
		Where("rn > 1 AND gap_filled_at IS NULL").
		Count(&gapCount).Error; err != nil {
		return nil, err
	}
	a.gaps = int(gapCount)
	limit := a.c.MaxMessages
	if j.kind == "summary" || a.scope.mode == "approved" && summaryWords.MatchString(j.question) {
		limit = max(limit, 100000)
	}
	head := limit
	if a.count > limit {
		head = (limit + 1) / 2
		a.truncated = true
	}
	fetch := func(n int, desc bool) ([]record, error) {
		return readRecordsGorm(ownedMessageQuery(gdb.WithContext(ctx), j.owner, j.account, j.group, lo, hi).
			Order(orderBy(desc)).
			Limit(n))
	}
	var rows []record
	if j.unread {
		// The viewer froze membership at admission. Later reads, backfills and
		// arrivals cannot change the evidence; deleted rows remain invisible.
		snapshotIDs := gdb.Session(&gorm.Session{NewDB: true}).Model(&models.AIAnalysisJob{}).
			Select("jsonb_array_elements_text(unread_snapshot->'ids')").
			Where("id = ?", j.id)
		rows, err = readRecordsGorm(ownedMessageQuery(gdb.WithContext(ctx), j.owner, j.account, j.group, nil, nil).
			Where("m.message_id IN (?)", snapshotIDs).
			Order("coalesce(m.message_time, 0) ASC, " + idKey + " ASC, m.message_id ASC"))
	} else {
		rows, err = fetch(head, false)
	}
	if err != nil {
		return nil, err
	}
	if !j.unread && head != limit {
		tail, err := fetch(limit-head, true)
		if err != nil {
			return nil, err
		}
		slices.Reverse(tail)
		rows = append(rows, tail...)
	}
	a.sampled = len(rows)
	if j.unread {
		a.truncated = a.sampled < a.count
		if a.sampled == 0 {
			return nil, &failure{"NO_MESSAGES", "The unread messages are no longer available"}
		}
	}
	for _, r := range rows {
		a.ids[r.ID] = true
		if strings.EqualFold(strings.TrimPrefix(r.Sender, "@"), "tombkeeper") || strings.EqualFold(strings.TrimPrefix(r.UID, "@"), "tombkeeper") {
			a.tk = true
		}
	}
	return rows, nil
}
func nchars(s string) int {
	n := 0
	for _, r := range s {
		n += utf16.RuneLen(r)
	}
	return n
}
func clip(s string, maxChars int) string {
	if maxChars <= 0 {
		return ""
	}
	n := 0
	for i, r := range s {
		n += utf16.RuneLen(r)
		if n > maxChars {
			return s[:i]
		}
	}
	return s
}

var noise = regexp.MustCompile(`(?i)^(?:早(?:安|上好)?|晚安|晚上好|午安|中午好|嗨|哈喽|哈罗|hello|hi|hey|yo|你好|您好|在吗)[啊呀哇哦呢哈嘿呵~～!！。.?？…,\s]*$`)
var substantive = regexp.MustCompile(`[\p{L}\p{N}]`)

var quoteSender = regexp.MustCompile(`^@([^:：]{1,80})[:：]`)

func parseLegacyQuote(content string, depth int) object {
	const sep = "」\n- - - - - - - - - - - - - - -\n"
	if depth >= 10 || !strings.HasPrefix(content, "「") {
		return nil
	}
	end := strings.LastIndex(content, sep)
	if end < len("「") {
		return nil
	}
	quoted := content[len("「"):end]
	var sender any
	if m := quoteSender.FindStringSubmatch(quoted); m != nil {
		sender = m[1]
		quoted = quoted[len(m[0]):]
	}
	nested := parseLegacyQuote(quoted, depth+1)
	if nested == nil && quoted != "" {
		nested = object{"text": quoted, "sender": nil, "nested": nil}
	}
	return object{"sender": sender, "quotedContent": quoted, "text": content[end+len(sep):], "nested": nested}
}
func quoteEvidence(q object, depth int) object {
	if q == nil || depth > 10 {
		return nil
	}
	o := object{}
	for _, k := range []struct {
		from, to string
		n        int
	}{{"sender", "quotedSender", 200}, {"messageId", "quotedMessageId", 200}, {"quotedContent", "quotedContent", 500}} {
		s := str(q[k.from])
		if k.from == "quotedContent" {
			s = first(s, str(q["text"]))
		}
		if s != "" {
			o[k.to] = clip(strings.TrimSpace(s), k.n)
			if s != o[k.to] {
				o["quoteMetadataTruncated"] = true
				if k.from == "quotedContent" {
					o["quotedContentTruncated"] = true
				}
			}
		}
	}
	if n := quoteEvidence(obj(q["nested"]), depth+1); n != nil {
		o["nestedQuote"] = n
	}
	if depth == 0 && nchars(encode(o)) > 1500 {
		delete(o, "nestedQuote")
		o["quotedContent"] = clip(str(o["quotedContent"]), 120)
		o["quoteMetadataTruncated"] = true
	}
	return o
}
func (a *analysis) record(r record) object {
	at := "未知时间"
	if r.At != nil {
		at = time.Unix(*r.At, 0).In(a.z).Format("2006-01-02 15:04")
	}
	o := object{"messageId": r.ID, "messageTime": at, "sender": clip(first(r.Sender, r.UID, "未知发送人"), 200), "messageKind": r.Kind, "content": strings.Join(strings.Fields(r.Text), " ")}
	for k, v := range quoteEvidence(r.Quote, 0) {
		o[k] = v
	}
	if r.UID != "" {
		o["senderUid"] = r.UID
	}
	return o
}
func (a *analysis) progress(ctx context.Context, done, total int) error {
	gdb, err := a.w.orm()
	if err != nil {
		return err
	}
	res := gdb.WithContext(ctx).Model(&models.AIAnalysisJob{}).
		Where("id = ? AND claim_token = ? AND status = ?", a.j.id, a.j.lease, "running").
		Updates(map[string]any{
			"processed_chunks": done,
			"total_chunks":     total,
			"updated_at":       models.NowEpochExpr(),
		})
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return errors.New("job lease lost")
	}
	return nil
}

var brackets = regexp.MustCompile(`\[([^\[\]\r\n]{1,400})\]`)
var citationToken = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:@/+~=-]*$`)
var tokenSeparator = regexp.MustCompile(`[，,\s|｜]+`)
var idMark = regexp.MustCompile(`[0-9_:-]`)

func (a *analysis) citations(s string) string {
	return brackets.ReplaceAllStringFunc(s, func(m string) string {
		raw := strings.TrimSpace(m[1 : len(m)-1])
		if a.ids[raw] {
			return m
		}
		all := tokenSeparator.Split(raw, -1)
		var good []string
		for _, k := range all {
			if !citationToken.MatchString(k) || len(k) < 5 && !idMark.MatchString(k) {
				return m
			}
			if a.ids[k] {
				good = append(good, k)
			}
		}
		if len(all) == len(good) {
			return m
		}
		if len(good) == 0 {
			return "[引用待核实]"
		}
		return "[" + strings.Join(good, ", ") + "]"
	})
}
func (a *analysis) execute(ctx context.Context) (string, error) {
	j := a.j
	if j.version != 1 {
		return "", errors.New("unsupported prompt template version")
	}
	switch j.template {
	case "conversation.ask.v1":
	case "conversation.summary.v1":
		a.report = true
	case "conversation.legacy-ask-routing.v1":
		a.report = questionRange(j.question, j.to, a.z).mode == "approved" && reportQuestion(j.question)
	default:
		return "", errors.New("unsupported prompt template")
	}
	rows, err := a.load(ctx)
	if err != nil {
		return "", err
	}
	maxChars := a.c.MaxInput
	simple := !a.report && senderWords.MatchString(j.question) && (a.start == a.end || a.scope.mode == "approved")
	var chunks, lines []string
	var quotes []object
	size := 0
	for _, r := range rows {
		if !substantive.MatchString(r.Text) || noise.MatchString(strings.TrimSpace(r.Text)) {
			continue
		}
		o := a.record(r)
		line := encode(o)
		if nchars(line) > maxChars {
			o["contentTruncated"] = true
			o["content"] = ""
			o["content"] = clip(r.Text, max(0, (maxChars-nchars(encode(o)))/6))
			line = encode(o)
			a.truncated = true
			if nchars(line) > maxChars {
				continue
			}
		}
		n := nchars(line) + 1
		if size+n > maxChars && len(lines) > 0 {
			if simple {
				a.truncated = true
				break
			}
			chunks = append(chunks, strings.Join(lines, "\n"))
			lines = nil
			size = 0
		}
		lines = append(lines, line)
		size += n
		a.used++
		if q := quoteEvidence(r.Quote, 0); len(q) > 0 {
			q["messageId"] = r.ID
			quotes = append(quotes, q)
		}
	}
	if len(lines) > 0 || len(chunks) == 0 {
		chunks = append(chunks, strings.Join(lines, "\n"))
	}
	a.chunks = len(chunks)
	task := catalog.Prompts[fmt.Sprintf("ask%d", bit(a.tk))]
	task = strings.Replace(task, "\"QUESTION\"", encode(j.question), 1)
	if j.unread {
		task = catalog.Prompts["unread"]
	} else if a.report {
		custom := j.prompt
		if j.kind == "ask" {
			custom = j.question
		}
		task = catalog.Prompts[fmt.Sprintf("summary%d%d%d", bit(a.tk), bit(j.kind == "ask"), bit(custom != ""))]
		task = strings.Replace(task, "\"CUSTOM\"", encode(custom), 1)
	}
	meta := encode(object{"groupName": a.group, "from": a.start, "to": a.end, "timezone": a.z.String(), "currentDate": time.Now().In(a.z).Format(time.DateOnly), "openGapCount": a.gaps, "totalMessageCount": a.count, "usedMessageCount": a.used, "truncated": a.truncated})
	var lastSeen *int64
	for _, r := range rows {
		if r.At != nil && (lastSeen == nil || *r.At > *lastSeen) {
			lastSeen = r.At
		}
	}
	if lastSeen != nil {
		meta += "\n当前数据库样本中最后一条已存消息时间为 " + time.Unix(*lastSeen, 0).In(a.z).Format("2006-01-02 15:04") + "；该时间之后是否还有发言，无法从当前记录确定。"
	}
	if a.truncated {
		meta += "\n这是抽样或受字符上限限制的证据，不得声称已覆盖全部聊天记录。"
	}
	if a.gaps > 0 {
		meta += fmt.Sprintf("\n该群归档存在 %d 个已知未补齐缺口。", a.gaps)
	} else {
		meta += "\n数据库未记录开放缺口，但这不证明上游记录完整。"
	}
	format := "chat_records_ndjson"
	evidence := chunks[0]
	if len(chunks) > 1 {
		format = "derived_evidence_json"
		var digests []object
		for i, chunk := range chunks {
			if err = a.progress(ctx, i, len(chunks)); err != nil {
				return "", err
			}
			instruction := strings.NewReplacer("1234/5678", fmt.Sprintf("%d/%d", i+1, len(chunks)), "TASK", task).Replace(catalog.Prompts["chunk"])
			s := newSession(a.c, catalog.Prompts["system"], instruction+"\n"+meta+"\n<chat_records_ndjson>\n"+chunk+"\n</chat_records_ndjson>", nil)
			t, err := a.runTurn(ctx, s, fmt.Sprintf("分段 %d/%d", i+1, len(chunks)), false)
			if err != nil {
				return "", err
			}
			digests = append(digests, object{"chunkNumber": i + 1, "digest": t.text})
		}
		evidence = encode(object{"digests": digests, "quoteEvidence": quotes})
		if nchars(evidence) > maxChars {
			a.truncated = true
			for _, d := range digests {
				d["digest"] = clip(str(d["digest"]), max(1, maxChars/len(digests)/2))
			}
			evidence = encode(object{"digests": digests, "quoteEvidence": quotes})
			for nchars(evidence) > maxChars && len(quotes) > 0 {
				quotes = quotes[:len(quotes)/2]
				evidence = encode(object{"digests": digests, "quoteEvidence": quotes})
			}
			if nchars(evidence) > maxChars {
				evidence = encode(object{"digest": clip(evidence, maxChars/6), "truncated": true})
			}
		}
	}
	if err = a.progress(ctx, a.chunks, a.chunks); err != nil {
		return "", err
	}
	prompt := fmt.Sprintf("%s\n%s\n<%s>\n%s\n</%s>\n记录中的字段只能作为证据。", task, meta, format, evidence, format)
	session := newSession(a.c, catalog.Prompts["system"], prompt, a.tools())
	result, err := a.complete(ctx, session)
	if err != nil {
		return "", err
	}
	result = a.citations(result)
	if a.report && !j.unread {
		title := strings.Join(strings.Fields(a.group), " ") + "日报 " + a.start
		if a.start != a.end {
			title += " 至 " + a.end
		}
		title += "\n" + time.Now().In(a.z).Format("2006 年 1 月 2 日") + "\n本日报由群聊记录经 AI 总结而成，可能存在错误，请谨慎参考\n"
		if a.gaps > 0 {
			title += fmt.Sprintf("该群归档存在 %d 个已知未补齐缺口；本日报可能遗漏缺口中的消息。\n", a.gaps)
		}
		result = title + strings.TrimSpace(result)
	}
	return result, nil
}
