package exporter

import (
	"bufio"
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"gorm.io/gorm"

	"weibogroup/internal/models"
)

const DefaultMaxRows = 100000

// ErrExportTooLarge is returned when an export exceeds its configured byte limit.
var ErrExportTooLarge = errors.New("EXPORT_TOO_LARGE")

// Progress reports incremental multi-stage export progress.
type Progress struct {
	Stage        string `json:"stage"`
	Processed    int    `json:"processed"`
	Total        *int   `json:"total,omitempty"`
	AssetsDone   int    `json:"assetsDone,omitempty"`
	AssetsTotal  int    `json:"assetsTotal,omitempty"`
	BytesWritten int64  `json:"bytesWritten,omitempty"`
	Percent      *int   `json:"percent,omitempty"`
	UpdatedAt    int64  `json:"updatedAt"`
}

// MessagesRequest defines parameters for streaming message exports.
type MessagesRequest struct {
	OwnerUserID string         `json:"ownerUserId"`
	AccountID   string         `json:"accountId"`
	GroupID     string         `json:"groupId"`
	FromTs      *int64         `json:"fromTs"`
	ToTs        *int64         `json:"toTs"`
	SenderUID   string         `json:"senderUid"`
	Keyword     string         `json:"keyword"`
	Order       string         `json:"order"`
	Format      string         `json:"format"`
	Locale      string         `json:"locale"`
	TimeZone    string         `json:"timeZone"`
	MaxRows     int            `json:"maxRows"`
	OutputPath  string         `json:"outputPath"`
	MaxBytes    int64          `json:"-"`
	OnProgress  func(Progress) `json:"-"`
}

// MessagesResponse summarizes the completed message export file.
type MessagesResponse struct {
	RowCount  int   `json:"rowCount"`
	Truncated bool  `json:"truncated"`
	Limit     int   `json:"limit"`
	Size      int64 `json:"size"`
}

// EstimateRequest defines parameters for a fast bounded pre-export row/asset estimate.
type EstimateRequest struct {
	OwnerUserID string
	AccountID   string
	GroupID     string
	FromTs      *int64
	ToTs        *int64
	SenderUID   string
	Keyword     string
	MaxRows     int
}

// EstimateResponse summarizes a bounded pre-export count check.
type EstimateResponse struct {
	EstimatedRows   int   `json:"estimatedRows"`
	Truncated       bool  `json:"truncated"`
	Limit           int   `json:"limit"`
	EstimatedImages *int  `json:"estimatedImages,omitempty"`
	DurationMs      int64 `json:"durationMs"`
}

type exportedMessageRow struct {
	MessageID   string  `json:"messageId"`
	MessageTime *int64  `json:"messageTime"`
	SenderUID   *string `json:"senderUid"`
	SenderName  *string `json:"senderName"`
	Content     *string `json:"content"`
	MessageKind string  `json:"messageKind"`
}

type limitedCountingWriter struct {
	w        io.Writer
	maxBytes int64
	written  atomic.Int64
}

func (lw *limitedCountingWriter) Write(p []byte) (int, error) {
	if lw.maxBytes > 0 && lw.written.Load()+int64(len(p)) > lw.maxBytes {
		return 0, ErrExportTooLarge
	}
	n, err := lw.w.Write(p)
	if n > 0 {
		if lw.written.Add(int64(n)) > lw.maxBytes && lw.maxBytes > 0 {
			return n, ErrExportTooLarge
		}
	}
	return n, err
}

func (lw *limitedCountingWriter) Bytes() int64 {
	return lw.written.Load()
}

type progressThrottle struct {
	mu        sync.Mutex
	fn        func(Progress)
	lastEmit  time.Time
	lastStage string
	minGap    time.Duration
}

func newProgressThrottle(fn func(Progress)) *progressThrottle {
	if fn == nil {
		return nil
	}
	return &progressThrottle{fn: fn, minGap: 250 * time.Millisecond}
}

func (pt *progressThrottle) emit(p Progress, force bool) {
	if pt == nil || pt.fn == nil {
		return
	}
	pt.mu.Lock()
	now := time.Now()
	if !force && p.Stage == pt.lastStage && !pt.lastEmit.IsZero() && now.Sub(pt.lastEmit) < pt.minGap {
		pt.mu.Unlock()
		return
	}
	pt.lastEmit = now
	pt.lastStage = p.Stage
	if p.UpdatedAt == 0 {
		p.UpdatedAt = now.UnixMilli()
	}
	fn := pt.fn
	pt.mu.Unlock()
	fn(p)
}

func intPtr(v int) *int { return &v }

// CSVEscapeCell neutralizes spreadsheet formula prefixes and escapes RFC 4180 delimiters.
func CSVEscapeCell(val string) string {
	if val == "" {
		return ""
	}
	hasBreak := false
	needsQuote := false
	for i := 0; i < len(val); i++ {
		switch val[i] {
		case '\r', '\n':
			hasBreak = true
		case ',', '"':
			needsQuote = true
		}
	}
	s := val
	if hasBreak {
		var b strings.Builder
		b.Grow(len(val))
		for i := 0; i < len(val); i++ {
			if val[i] == '\r' {
				if i+1 < len(val) && val[i+1] == '\n' {
					i++
				}
				b.WriteByte(' ')
				continue
			}
			if val[i] == '\n' {
				b.WriteByte(' ')
				continue
			}
			b.WriteByte(val[i])
		}
		s = b.String()
	}
	if len(s) > 0 {
		switch s[0] {
		case '=', '+', '-', '@', '\t':
			s = "'" + s
		}
	}
	if needsQuote {
		var b strings.Builder
		b.Grow(len(s) + 4)
		b.WriteByte('"')
		for i := 0; i < len(s); i++ {
			if s[i] == '"' {
				b.WriteString(`""`)
			} else {
				b.WriteByte(s[i])
			}
		}
		b.WriteByte('"')
		return b.String()
	}
	return s
}

func formatExportTime(ts *int64, zone *time.Location) string {
	if ts == nil {
		return ""
	}
	return time.Unix(*ts, 0).In(zone).Format("2006-01-02 15:04:05")
}

func exportHeaders(locale string) ([]string, string) {
	if strings.HasPrefix(strings.ToLower(locale), "en") {
		return []string{"Message ID", "Time", "Sender UID", "Sender name", "Message type", "Content"}, "Messages"
	}
	return []string{"消息ID", "时间", "发送者UID", "发送者昵称", "消息类型", "内容"}, "消息"
}

// ParseKeywords splits comma/semicolon/whitespace-delimited export filter keywords (max 10 unique).
func ParseKeywords(raw string) []string {
	parts := strings.FieldsFunc(raw, func(r rune) bool {
		return r == ',' || r == '，' || r == ';' || r == '；' || r == ' ' || r == '\t' || r == '\n' || r == '\r'
	})
	seen := map[string]bool{}
	out := make([]string, 0, min(len(parts), 10))
	for _, p := range parts {
		p = strings.TrimSpace(p)
		if p == "" || seen[p] {
			continue
		}
		seen[p] = true
		out = append(out, p)
		if len(out) >= 10 {
			break
		}
	}
	return out
}

// EscapeLikePattern escapes \, %, and _ for PostgreSQL LIKE ... ESCAPE '\'.
func EscapeLikePattern(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return "%" + r.Replace(s) + "%"
}

func derefStr(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func resolveExportZone(name string) *time.Location {
	if strings.TrimSpace(name) != "" {
		if loc, err := time.LoadLocation(strings.TrimSpace(name)); err == nil {
			return loc
		}
	}
	return time.UTC
}

func applySenderUIDFilter(q *gorm.DB, senderUID string) *gorm.DB {
	if senderUID == "" {
		return q
	}
	if utf8.RuneCountInString(senderUID) <= 128 {
		return q.Where("m.sender_uid = ? AND char_length(m.sender_uid) <= 128", senderUID)
	}
	return q.Where("m.sender_uid = ? AND char_length(m.sender_uid) > 128", senderUID)
}

func keywordLikeCondition(kw string) (string, []any) {
	pat := EscapeLikePattern(kw)
	if utf8.RuneCountInString(kw) == 2 {
		return `(weibogroup_text_bigrams(m.content) @> ARRAY[?]::text[] AND m.content LIKE ? ESCAPE '\')`, []any{kw, pat}
	}
	return `m.content LIKE ? ESCAPE '\'`, []any{pat}
}

func applyKeywordFilter(q *gorm.DB, keywords []string) *gorm.DB {
	if len(keywords) == 0 {
		return q
	}
	if len(keywords) == 1 {
		cond, args := keywordLikeCondition(keywords[0])
		return q.Where(cond, args...)
	}
	orQ := q.Session(&gorm.Session{NewDB: true})
	for i, kw := range keywords {
		cond, args := keywordLikeCondition(kw)
		if i == 0 {
			orQ = orQ.Where(cond, args...)
		} else {
			orQ = orQ.Or(cond, args...)
		}
	}
	return q.Where(orQ)
}

func checkOwnedAccount(ctx context.Context, gdb *gorm.DB, accountID, ownerUserID string) (bool, error) {
	var exists int
	err := gdb.WithContext(ctx).Model(&models.Account{}).
		Select("1").
		Where("account_id = ? AND owner_user_id = ?", accountID, ownerUserID).
		Limit(1).
		Take(&exists).Error
	if models.IsNotFound(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return true, nil
}

func lookupUserScreenName(ctx context.Context, gdb *gorm.DB, accountID, uid string) (string, error) {
	var name string
	err := gdb.WithContext(ctx).Model(&models.User{}).
		Select("COALESCE(screen_name, '')").
		Where("account_id = ? AND uid = ?", accountID, uid).
		Limit(1).
		Scan(&name).Error
	return name, err
}

func writeFileAtomically(outPath string, writeFn func(f *os.File) error) (int64, error) {
	if err := os.MkdirAll(filepath.Dir(outPath), 0755); err != nil {
		return 0, err
	}
	tmpPath := outPath + ".tmp"
	f, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0600)
	if err != nil {
		return 0, err
	}
	cleanup := true
	defer func() {
		_ = f.Close()
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if err := writeFn(f); err != nil {
		return 0, err
	}
	if err := f.Close(); err != nil {
		return 0, err
	}
	st, err := os.Stat(tmpPath)
	if err != nil {
		return 0, err
	}
	if err := os.Rename(tmpPath, outPath); err != nil {
		return 0, err
	}
	cleanup = false
	return st.Size(), nil
}

func streamMessageRows(ctx context.Context, sqlRows *sql.Rows, limit int, fallbackSenderName string, onRow func(exportedMessageRow, int) error) (int, bool, error) {
	if sqlRows == nil {
		return 0, false, nil
	}
	rowCount := 0
	for sqlRows.Next() {
		if rowCount%256 == 0 && ctx.Err() != nil {
			return 0, false, ctx.Err()
		}
		var r exportedMessageRow
		if err := sqlRows.Scan(&r.MessageID, &r.MessageTime, &r.SenderUID, &r.SenderName, &r.Content, &r.MessageKind); err != nil {
			return 0, false, err
		}
		if rowCount >= limit {
			return rowCount, true, nil
		}
		if fallbackSenderName != "" && (r.SenderName == nil || *r.SenderName == "") {
			name := fallbackSenderName
			r.SenderName = &name
		}
		if err := onRow(r, rowCount); err != nil {
			return 0, false, err
		}
		rowCount++
	}
	if err := sqlRows.Err(); err != nil {
		return 0, false, err
	}
	return rowCount, false, nil
}

func writeCSVLine(bw *bufio.Writer, cols [6]string) error {
	for i, c := range cols {
		if i > 0 {
			if err := bw.WriteByte(','); err != nil {
				return err
			}
		}
		if _, err := bw.WriteString(CSVEscapeCell(c)); err != nil {
			return err
		}
	}
	return bw.WriteByte('\n')
}

// EstimateMessages runs a fast bounded count query matching ExportMessages filters.
func EstimateMessages(ctx context.Context, gdb *gorm.DB, req EstimateRequest) (EstimateResponse, error) {
	start := time.Now()
	if gdb == nil {
		return EstimateResponse{}, errors.New("database is not initialized")
	}
	if strings.TrimSpace(req.OwnerUserID) == "" {
		return EstimateResponse{}, errors.New("ownerUserId is required")
	}
	limit := req.MaxRows
	if limit <= 0 || limit > DefaultMaxRows {
		limit = DefaultMaxRows
	}
	q := gdb.WithContext(ctx).Table("messages AS m").Select("1").Where("m.is_deleted = 0")
	if req.AccountID != "" {
		owned, err := checkOwnedAccount(ctx, gdb, req.AccountID, req.OwnerUserID)
		if err != nil {
			return EstimateResponse{}, err
		}
		if !owned {
			return EstimateResponse{Limit: limit, DurationMs: time.Since(start).Milliseconds()}, nil
		}
		q = q.Where("m.account_id = ?", req.AccountID)
	} else {
		q = q.Joins("JOIN accounts AS a ON a.account_id = m.account_id").Where("a.owner_user_id = ?", req.OwnerUserID)
	}
	if req.GroupID != "" {
		q = q.Where("m.group_id = ?", req.GroupID)
	}
	if req.FromTs != nil {
		q = q.Where("m.message_time >= ?", *req.FromTs)
	}
	if req.ToTs != nil {
		q = q.Where("m.message_time <= ?", *req.ToTs)
	}
	q = applySenderUIDFilter(q, req.SenderUID)
	q = applyKeywordFilter(q, ParseKeywords(req.Keyword))
	q = q.Limit(limit + 1)

	var count int64
	if err := gdb.WithContext(ctx).Table("(?) AS bounded", q).Count(&count).Error; err != nil {
		return EstimateResponse{}, err
	}
	truncated := int(count) > limit
	rows := int(count)
	if truncated {
		rows = limit
	}
	return EstimateResponse{
		EstimatedRows: rows,
		Truncated:     truncated,
		Limit:         limit,
		DurationMs:    time.Since(start).Milliseconds(),
	}, nil
}

// ExportMessages streams matching messages to req.OutputPath in csv, json, or xlsx format.
func ExportMessages(ctx context.Context, gdb *gorm.DB, req MessagesRequest) (MessagesResponse, error) {
	if gdb == nil {
		return MessagesResponse{}, errors.New("database is not initialized")
	}
	if strings.TrimSpace(req.OwnerUserID) == "" {
		return MessagesResponse{}, errors.New("ownerUserId is required")
	}
	if strings.TrimSpace(req.OutputPath) == "" {
		return MessagesResponse{}, errors.New("outputPath is required")
	}
	format := strings.ToLower(strings.TrimSpace(req.Format))
	if format != "csv" && format != "json" && format != "xlsx" {
		return MessagesResponse{}, fmt.Errorf("unsupported format: %s", req.Format)
	}
	limit := req.MaxRows
	if limit <= 0 || limit > DefaultMaxRows {
		limit = DefaultMaxRows
	}
	outPath := filepath.Clean(req.OutputPath)
	zone := resolveExportZone(req.TimeZone)
	pt := newProgressThrottle(req.OnProgress)
	pt.emit(Progress{Stage: "querying", Processed: 0}, true)

	var sqlRows *sql.Rows
	var fallbackSenderName string
	skipQuery := false

	if req.AccountID != "" {
		owned, err := checkOwnedAccount(ctx, gdb, req.AccountID, req.OwnerUserID)
		if err != nil {
			return MessagesResponse{}, err
		}
		if !owned {
			skipQuery = true
		}
	}

	if !skipQuery {
		singleSender := req.AccountID != "" && req.SenderUID != ""
		q := gdb.WithContext(ctx).Table("messages AS m")
		if singleSender {
			if name, err := lookupUserScreenName(ctx, gdb, req.AccountID, req.SenderUID); err == nil {
				fallbackSenderName = strings.TrimSpace(name)
			}
			q = q.Select("m.message_id, m.message_time, m.sender_uid, nullif(m.sender_name, '') AS sender_name, m.content, coalesce(m.message_kind, 'user_message') AS message_kind")
		} else {
			q = q.Select("m.message_id, m.message_time, m.sender_uid, coalesce(nullif(m.sender_name, ''), nullif(u.screen_name, '')) AS sender_name, m.content, coalesce(m.message_kind, 'user_message') AS message_kind").
				Joins("LEFT JOIN users AS u ON u.account_id = m.account_id AND u.uid = m.sender_uid")
		}
		if req.AccountID != "" {
			q = q.Where("m.account_id = ? AND m.is_deleted = 0", req.AccountID)
		} else {
			q = q.Joins("JOIN accounts AS a ON a.account_id = m.account_id").
				Where("a.owner_user_id = ? AND m.is_deleted = 0", req.OwnerUserID)
		}
		if req.GroupID != "" {
			q = q.Where("m.group_id = ?", req.GroupID)
		}
		if req.FromTs != nil {
			q = q.Where("m.message_time IS NOT NULL AND COALESCE(m.message_time, 0) >= ?", *req.FromTs)
		}
		if req.ToTs != nil {
			q = q.Where("m.message_time IS NOT NULL AND COALESCE(m.message_time, 0) <= ?", *req.ToTs)
		}
		q = applySenderUIDFilter(q, req.SenderUID)
		q = applyKeywordFilter(q, ParseKeywords(req.Keyword))

		dir := "ASC"
		if strings.EqualFold(req.Order, "desc") {
			dir = "DESC"
		}
		orderExpr := "coalesce(m.message_time, 0) " + dir + ", " + models.MessageIDOrder + " " + dir + ", m.message_id " + dir
		if req.AccountID == "" || req.GroupID == "" {
			orderExpr += ", m.account_id " + dir + ", m.group_id " + dir
		}
		q = q.Order(orderExpr).Limit(limit + 1)

		var err error
		sqlRows, err = q.Rows()
		if err != nil {
			return MessagesResponse{}, err
		}
		defer sqlRows.Close()
	}

	pt.emit(Progress{Stage: "formatting", Processed: 0}, true)

	var rowCount int
	var truncated bool
	size, err := writeFileAtomically(outPath, func(f *os.File) error {
		cw := &limitedCountingWriter{w: f, maxBytes: req.MaxBytes}
		emitRowProgress := func(idx int) {
			if idx > 0 && idx%250 == 0 {
				pt.emit(Progress{
					Stage:        "formatting",
					Processed:    idx,
					BytesWritten: cw.Bytes(),
				}, false)
			}
		}
		switch format {
		case "csv":
			bw := bufio.NewWriterSize(cw, 64*1024)
			headers, _ := exportHeaders(req.Locale)
			if _, err := bw.WriteString("\xEF\xBB\xBF" + strings.Join(headers, ",") + "\n"); err != nil {
				return err
			}
			var serr error
			rowCount, truncated, serr = streamMessageRows(ctx, sqlRows, limit, fallbackSenderName, func(r exportedMessageRow, idx int) error {
				emitRowProgress(idx)
				return writeCSVLine(bw, [6]string{
					r.MessageID,
					formatExportTime(r.MessageTime, zone),
					derefStr(r.SenderUID),
					derefStr(r.SenderName),
					r.MessageKind,
					derefStr(r.Content),
				})
			})
			if serr != nil {
				return serr
			}
			if err := bw.Flush(); err != nil {
				return err
			}

		case "json":
			bw := bufio.NewWriterSize(cw, 64*1024)
			if err := bw.WriteByte('['); err != nil {
				return err
			}
			var jsonBuf bytes.Buffer
			jsonBuf.Grow(512)
			enc := json.NewEncoder(&jsonBuf)
			var serr error
			rowCount, truncated, serr = streamMessageRows(ctx, sqlRows, limit, fallbackSenderName, func(r exportedMessageRow, idx int) error {
				emitRowProgress(idx)
				if idx > 0 {
					if err := bw.WriteByte(','); err != nil {
						return err
					}
				}
				jsonBuf.Reset()
				if err := enc.Encode(r); err != nil {
					return err
				}
				encoded := bytes.TrimSuffix(jsonBuf.Bytes(), []byte{'\n'})
				_, err := bw.Write(encoded)
				return err
			})
			if serr != nil {
				return serr
			}
			if err := bw.WriteByte(']'); err != nil {
				return err
			}
			if err := bw.Flush(); err != nil {
				return err
			}

		case "xlsx":
			headers, sheetName := exportHeaders(req.Locale)
			xw, err := NewStreamingXLSX(cw, sheetName, []int{12, 20, 16, 16, 14, 60})
			if err != nil {
				return err
			}
			if err := xw.WriteRow(headers); err != nil {
				return err
			}
			rowCells := make([]string, 6)
			var serr error
			rowCount, truncated, serr = streamMessageRows(ctx, sqlRows, limit, fallbackSenderName, func(r exportedMessageRow, idx int) error {
				emitRowProgress(idx)
				rowCells[0] = r.MessageID
				rowCells[1] = formatExportTime(r.MessageTime, zone)
				rowCells[2] = derefStr(r.SenderUID)
				rowCells[3] = derefStr(r.SenderName)
				rowCells[4] = r.MessageKind
				rowCells[5] = derefStr(r.Content)
				return xw.WriteRow(rowCells)
			})
			if serr != nil {
				return serr
			}
			if err := xw.Close(); err != nil {
				return err
			}
		}
		pt.emit(Progress{
			Stage:        "finalizing",
			Processed:    rowCount,
			Total:        intPtr(rowCount),
			BytesWritten: cw.Bytes(),
			Percent:      intPtr(100),
		}, true)
		return nil
	})
	if err != nil {
		return MessagesResponse{}, err
	}
	return MessagesResponse{
		RowCount:  rowCount,
		Truncated: truncated,
		Limit:     limit,
		Size:      size,
	}, nil
}
