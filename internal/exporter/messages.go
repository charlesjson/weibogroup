package exporter

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"gorm.io/gorm"

	"weibogroup/internal/models"
)

const DefaultMaxRows = 100000

// MessagesRequest defines parameters for streaming message exports.
type MessagesRequest struct {
	OwnerUserID string `json:"ownerUserId"`
	AccountID   string `json:"accountId"`
	GroupID     string `json:"groupId"`
	FromTs      *int64 `json:"fromTs"`
	ToTs        *int64 `json:"toTs"`
	SenderUID   string `json:"senderUid"`
	Keyword     string `json:"keyword"`
	Order       string `json:"order"`
	Format      string `json:"format"`
	Locale      string `json:"locale"`
	TimeZone    string `json:"timeZone"`
	MaxRows     int    `json:"maxRows"`
	OutputPath  string `json:"outputPath"`
}

// MessagesResponse summarizes the completed message export file.
type MessagesResponse struct {
	RowCount  int   `json:"rowCount"`
	Truncated bool  `json:"truncated"`
	Limit     int   `json:"limit"`
	Size      int64 `json:"size"`
}

type exportedMessageRow struct {
	MessageID   string  `json:"messageId"`
	MessageTime *int64  `json:"messageTime"`
	SenderUID   *string `json:"senderUid"`
	SenderName  *string `json:"senderName"`
	Content     *string `json:"content"`
	MessageKind string  `json:"messageKind"`
}

var csvFormulaPrefix = regexp.MustCompile(`^[=+\-@\t]`)
var csvLineBreak = regexp.MustCompile(`\r\n|\r|\n`)

// CSVEscapeCell neutralizes spreadsheet formula prefixes and escapes RFC 4180 delimiters.
func CSVEscapeCell(val string) string {
	s := csvLineBreak.ReplaceAllString(val, " ")
	if csvFormulaPrefix.MatchString(s) {
		s = "'" + s
	}
	if strings.ContainsAny(s, ",\"\n\r") {
		return `"` + strings.ReplaceAll(s, `"`, `""`) + `"`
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

// ParseKeywords splits comma/whitespace-delimited export filter keywords (max 10 unique).
func ParseKeywords(raw string) []string {
	parts := strings.FieldsFunc(raw, func(r rune) bool {
		return r == ',' || r == '，' || r == ' ' || r == '\t' || r == '\n' || r == '\r'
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

	q := gdb.WithContext(ctx).Table("messages AS m").
		Select("m.message_id, m.message_time, m.sender_uid, coalesce(nullif(m.sender_name, ''), nullif(u.screen_name, '')) AS sender_name, m.content, coalesce(m.message_kind, 'user_message') AS message_kind").
		Joins("JOIN accounts AS a ON a.account_id = m.account_id").
		Joins("LEFT JOIN users AS u ON u.account_id = m.account_id AND u.uid = m.sender_uid").
		Where("a.owner_user_id = ? AND m.is_deleted = 0", req.OwnerUserID)

	if req.AccountID != "" {
		q = q.Where("m.account_id = ?", req.AccountID)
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
	if req.SenderUID != "" {
		q = q.Where("m.sender_uid = ?", req.SenderUID)
	}
	keywords := ParseKeywords(req.Keyword)
	if len(keywords) == 1 {
		q = q.Where(`m.content LIKE ? ESCAPE '\'`, EscapeLikePattern(keywords[0]))
	} else if len(keywords) > 1 {
		orConds := make([]string, len(keywords))
		orArgs := make([]any, len(keywords))
		for i, kw := range keywords {
			orConds[i] = `m.content LIKE ? ESCAPE '\'`
			orArgs[i] = EscapeLikePattern(kw)
		}
		q = q.Where("("+strings.Join(orConds, " OR ")+")", orArgs...)
	}
	dir := "ASC"
	if strings.EqualFold(req.Order, "desc") {
		dir = "DESC"
	}
	q = q.Order("coalesce(m.message_time, 0) " + dir + ", " + models.MessageIDOrder + " " + dir + ", m.message_id " + dir + ", m.account_id " + dir + ", m.group_id " + dir).
		Limit(limit + 1)

	sqlRows, err := q.Rows()
	if err != nil {
		return MessagesResponse{}, err
	}
	defer sqlRows.Close()

	if err := os.MkdirAll(filepath.Dir(outPath), 0755); err != nil {
		return MessagesResponse{}, err
	}
	tmpPath := outPath + ".tmp"
	f, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0600)
	if err != nil {
		return MessagesResponse{}, err
	}
	cleanup := true
	defer func() {
		_ = f.Close()
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	var rowCount int
	var truncated bool

	switch format {
	case "csv":
		bw := bufio.NewWriterSize(f, 64*1024)
		headers, _ := exportHeaders(req.Locale)
		if _, err := bw.WriteString("\xEF\xBB\xBF" + strings.Join(headers, ",") + "\n"); err != nil {
			return MessagesResponse{}, err
		}
		for sqlRows.Next() {
			if rowCount%256 == 0 && ctx.Err() != nil {
				return MessagesResponse{}, ctx.Err()
			}
			var r exportedMessageRow
			if err := sqlRows.Scan(&r.MessageID, &r.MessageTime, &r.SenderUID, &r.SenderName, &r.Content, &r.MessageKind); err != nil {
				return MessagesResponse{}, err
			}
			if rowCount >= limit {
				truncated = true
				break
			}
			rowCount++
			cells := []string{
				CSVEscapeCell(r.MessageID),
				CSVEscapeCell(formatExportTime(r.MessageTime, zone)),
				CSVEscapeCell(derefStr(r.SenderUID)),
				CSVEscapeCell(derefStr(r.SenderName)),
				CSVEscapeCell(r.MessageKind),
				CSVEscapeCell(derefStr(r.Content)),
			}
			if _, err := bw.WriteString(strings.Join(cells, ",") + "\n"); err != nil {
				return MessagesResponse{}, err
			}
		}
		if err := sqlRows.Err(); err != nil {
			return MessagesResponse{}, err
		}
		if err := bw.Flush(); err != nil {
			return MessagesResponse{}, err
		}

	case "json":
		bw := bufio.NewWriterSize(f, 64*1024)
		if err := bw.WriteByte('['); err != nil {
			return MessagesResponse{}, err
		}
		for sqlRows.Next() {
			if rowCount%256 == 0 && ctx.Err() != nil {
				return MessagesResponse{}, ctx.Err()
			}
			var r exportedMessageRow
			if err := sqlRows.Scan(&r.MessageID, &r.MessageTime, &r.SenderUID, &r.SenderName, &r.Content, &r.MessageKind); err != nil {
				return MessagesResponse{}, err
			}
			if rowCount >= limit {
				truncated = true
				break
			}
			if rowCount > 0 {
				if err := bw.WriteByte(','); err != nil {
					return MessagesResponse{}, err
				}
			}
			rowCount++
			encoded, err := json.Marshal(r)
			if err != nil {
				return MessagesResponse{}, err
			}
			if _, err := bw.Write(encoded); err != nil {
				return MessagesResponse{}, err
			}
		}
		if err := sqlRows.Err(); err != nil {
			return MessagesResponse{}, err
		}
		if err := bw.WriteByte(']'); err != nil {
			return MessagesResponse{}, err
		}
		if err := bw.Flush(); err != nil {
			return MessagesResponse{}, err
		}

	case "xlsx":
		headers, sheetName := exportHeaders(req.Locale)
		xw, err := NewStreamingXLSX(f, sheetName, []int{12, 20, 16, 16, 14, 60})
		if err != nil {
			return MessagesResponse{}, err
		}
		if err := xw.WriteRow(headers); err != nil {
			return MessagesResponse{}, err
		}
		for sqlRows.Next() {
			if rowCount%256 == 0 && ctx.Err() != nil {
				return MessagesResponse{}, ctx.Err()
			}
			var r exportedMessageRow
			if err := sqlRows.Scan(&r.MessageID, &r.MessageTime, &r.SenderUID, &r.SenderName, &r.Content, &r.MessageKind); err != nil {
				return MessagesResponse{}, err
			}
			if rowCount >= limit {
				truncated = true
				break
			}
			rowCount++
			if err := xw.WriteRow([]string{
				r.MessageID,
				formatExportTime(r.MessageTime, zone),
				derefStr(r.SenderUID),
				derefStr(r.SenderName),
				r.MessageKind,
				derefStr(r.Content),
			}); err != nil {
				return MessagesResponse{}, err
			}
		}
		if err := sqlRows.Err(); err != nil {
			return MessagesResponse{}, err
		}
		if err := xw.Close(); err != nil {
			return MessagesResponse{}, err
		}
	}

	if err := f.Close(); err != nil {
		return MessagesResponse{}, err
	}
	st, err := os.Stat(tmpPath)
	if err != nil {
		return MessagesResponse{}, err
	}
	if err := os.Rename(tmpPath, outPath); err != nil {
		return MessagesResponse{}, err
	}
	cleanup = false
	return MessagesResponse{
		RowCount:  rowCount,
		Truncated: truncated,
		Limit:     limit,
		Size:      st.Size(),
	}, nil
}
