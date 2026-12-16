package semantic

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf16"

	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/models"
)

const (
	embeddingMaxChunkChars = 120000
	embeddingLeaseSeconds  = 300
)

// Config configures OpenAI-compatible embedding requests and batch indexing.
type Config struct {
	Enabled            bool
	BaseURL            string
	APIKey             string
	Model              string
	Dimensions         int
	BatchSize          int
	ReconcileLimit     int
	PollIntervalMs     int
	RequestTimeoutMs   int
	MaxInputCharacters int
}

// Status describes semantic indexer health and configuration.
type Status struct {
	Enabled          bool    `json:"enabled"`
	Configured       bool    `json:"configured"`
	Model            string  `json:"model"`
	Dimensions       int     `json:"dimensions"`
	LastRunAt        *int64  `json:"lastRunAt"`
	LastIndexedCount int     `json:"lastIndexedCount"`
	LastError        *string `json:"lastError"`
}

// EmbeddingProvider generates dense vector embeddings for text inputs.
type EmbeddingProvider interface {
	Embed(ctx context.Context, inputs []string) ([][]float64, error)
}

// OpenAIEmbeddingClient calls an OpenAI-compatible /embeddings endpoint.
type OpenAIEmbeddingClient struct {
	baseURL            string
	apiKey             string
	model              string
	dimensions         int
	maxInputCharacters int
	httpClient         *http.Client
}

// NewOpenAIEmbeddingClient builds an OpenAI-compatible embedding client.
func NewOpenAIEmbeddingClient(cfg Config) *OpenAIEmbeddingClient {
	timeout := time.Duration(cfg.RequestTimeoutMs) * time.Millisecond
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	return &OpenAIEmbeddingClient{
		baseURL:            strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/"),
		apiKey:             strings.TrimSpace(cfg.APIKey),
		model:              strings.TrimSpace(cfg.Model),
		dimensions:         cfg.Dimensions,
		maxInputCharacters: cfg.MaxInputCharacters,
		httpClient:         &http.Client{Timeout: timeout},
	}
}

func normalizeEmbeddingInput(raw string, maxChars int) string {
	s := strings.Join(strings.Fields(raw), " ")
	if maxChars <= 0 {
		return s
	}
	return clipUTF16(s, maxChars)
}

func clipUTF16(s string, maxChars int) string {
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

// Embed normalizes, chunks, and requests vector embeddings for inputs.
func (c *OpenAIEmbeddingClient) Embed(ctx context.Context, inputs []string) ([][]float64, error) {
	if len(inputs) == 0 {
		return nil, nil
	}
	if c.apiKey == "" {
		return nil, errors.New("EMBEDDING_API_KEY is not configured")
	}
	if c.baseURL == "" {
		return nil, errors.New("EMBEDDING_BASE_URL is not configured")
	}
	normalized := make([]string, len(inputs))
	for i, text := range inputs {
		n := normalizeEmbeddingInput(text, c.maxInputCharacters)
		if n == "" {
			n = " "
		}
		normalized[i] = n
	}

	out := make([][]float64, 0, len(normalized))
	for start := 0; start < len(normalized); {
		chunkChars := 0
		end := start
		for end < len(normalized) {
			nextLen := len([]rune(normalized[end]))
			if end > start && chunkChars+nextLen > embeddingMaxChunkChars {
				break
			}
			chunkChars += nextLen
			end++
		}
		vecs, err := c.embedChunk(ctx, normalized[start:end])
		if err != nil {
			return nil, err
		}
		out = append(out, vecs...)
		start = end
	}
	return out, nil
}

func (c *OpenAIEmbeddingClient) embedChunk(ctx context.Context, chunk []string) ([][]float64, error) {
	body := map[string]any{
		"model":           c.model,
		"input":           chunk,
		"encoding_format": "float",
	}
	if c.dimensions > 0 {
		body["dimensions"] = c.dimensions
	}
	encoded, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+"/embeddings", bytes.NewReader(encoded))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+c.apiKey)
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("embedding request failed: %w", err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 32<<20))
	if err != nil {
		return nil, fmt.Errorf("embedding response read failed: %w", err)
	}
	if resp.StatusCode/100 != 2 {
		snippet := strings.TrimSpace(string(raw))
		if len(snippet) > 300 {
			snippet = snippet[:300]
		}
		return nil, fmt.Errorf("embedding API returned HTTP %d: %s", resp.StatusCode, snippet)
	}
	var parsed struct {
		Data []struct {
			Index     int       `json:"index"`
			Embedding []float64 `json:"embedding"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, fmt.Errorf("embedding response invalid JSON: %w", err)
	}
	if len(parsed.Data) != len(chunk) {
		return nil, fmt.Errorf("embedding response count mismatch: got %d, want %d", len(parsed.Data), len(chunk))
	}
	sort.Slice(parsed.Data, func(i, j int) bool { return parsed.Data[i].Index < parsed.Data[j].Index })
	vectors := make([][]float64, len(chunk))
	for i, item := range parsed.Data {
		if item.Index != i {
			return nil, fmt.Errorf("embedding response index mismatch at %d (got %d)", i, item.Index)
		}
		if _, err := ValidateEmbedding(item.Embedding, c.dimensions); err != nil {
			return nil, err
		}
		vectors[i] = item.Embedding
	}
	return vectors, nil
}

// ValidateEmbedding validates dimension, finiteness, and non-zero norm of vec.
func ValidateEmbedding(vec []float64, expectedDims int) ([]float64, error) {
	if expectedDims > 0 && len(vec) != expectedDims {
		return nil, fmt.Errorf("embedding dimension mismatch: got %d, want %d", len(vec), expectedDims)
	}
	if len(vec) == 0 {
		return nil, errors.New("embedding vector is empty")
	}
	normSq := 0.0
	for _, v := range vec {
		if math.IsNaN(v) || math.IsInf(v, 0) {
			return nil, errors.New("embedding contains non-finite value")
		}
		normSq += v * v
	}
	if normSq == 0 {
		return nil, errors.New("embedding vector is all zeros")
	}
	return vec, nil
}

// VectorLiteral formats a float64 slice as a pgvector literal string.
func VectorLiteral(vec []float64) string {
	var b strings.Builder
	b.Grow(len(vec)*12 + 2)
	b.WriteByte('[')
	for i, v := range vec {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(strconv.FormatFloat(v, 'g', -1, 64))
	}
	b.WriteByte(']')
	return b.String()
}

// RetryDelay computes bounded exponential backoff seconds for failed embedding attempts.
func RetryDelay(attemptCount int) int {
	shift := attemptCount - 1
	if shift < 0 {
		shift = 0
	}
	if shift > 10 {
		shift = 10
	}
	delay := 5 * (1 << shift)
	if delay > 3600 {
		return 3600
	}
	return delay
}

type claimedEmbedding struct {
	AccountID      string `gorm:"column:account_id"`
	GroupID        string `gorm:"column:group_id"`
	MessageID      string `gorm:"column:message_id"`
	SourceRevision int64  `gorm:"column:source_revision"`
	AttemptCount   int    `gorm:"column:attempt_count"`
	Content        string `gorm:"column:content"`
}

// Indexer reconciles and embeds message contents into message_embeddings.
type Indexer struct {
	db       *gorm.DB
	cfg      Config
	provider EmbeddingProvider
	owner    string

	runMu                  sync.Mutex
	lastReconcileWatermark int64
	lastFullReconcileAt    time.Time
	stateMu                sync.RWMutex
	lastRunAt        *int64
	lastIndexedCount int
	lastError        *string
}

// NewIndexer builds a semantic embedding indexer. If provider is nil, an OpenAI client is created from cfg.
func NewIndexer(gdb *gorm.DB, cfg Config, provider EmbeddingProvider) *Indexer {
	if provider == nil {
		provider = NewOpenAIEmbeddingClient(cfg)
	}
	return &Indexer{
		db:       gdb,
		cfg:      cfg,
		provider: provider,
		owner:    "go-semantic-" + uuid.NewString(),
	}
}

// IsActive reports whether semantic indexing is both enabled and has an API key configured.
func (idx *Indexer) IsActive() bool {
	return idx.cfg.Enabled && strings.TrimSpace(idx.cfg.APIKey) != ""
}

// Status returns a snapshot of the indexer's configuration and most recent batch result.
func (idx *Indexer) Status() Status {
	idx.stateMu.RLock()
	defer idx.stateMu.RUnlock()
	var runAt *int64
	if idx.lastRunAt != nil {
		v := *idx.lastRunAt
		runAt = &v
	}
	var lastErr *string
	if idx.lastError != nil {
		v := *idx.lastError
		lastErr = &v
	}
	return Status{
		Enabled:          idx.cfg.Enabled,
		Configured:       idx.IsActive(),
		Model:            idx.cfg.Model,
		Dimensions:       idx.cfg.Dimensions,
		LastRunAt:        runAt,
		LastIndexedCount: idx.lastIndexedCount,
		LastError:        lastErr,
	}
}

func (idx *Indexer) setResult(indexed int, err error) {
	now := time.Now().Unix()
	idx.stateMu.Lock()
	defer idx.stateMu.Unlock()
	idx.lastRunAt = &now
	idx.lastIndexedCount = indexed
	if err != nil {
		msg := clipUTF16(err.Error(), 500)
		idx.lastError = &msg
	} else {
		idx.lastError = nil
	}
}

// RunLoop periodically runs indexing batches until ctx is canceled.
func (idx *Indexer) RunLoop(ctx context.Context) {
	if !idx.IsActive() {
		slog.Info("semantic embedding indexer disabled or unconfigured")
		return
	}
	slog.Info("semantic embedding indexer started", "model", idx.cfg.Model, "batchSize", idx.cfg.BatchSize)
	interval := time.Duration(idx.cfg.PollIntervalMs) * time.Millisecond
	if interval < 500*time.Millisecond {
		interval = 5 * time.Second
	}
	maxReconcileInterval := max(interval*6, 60*time.Second)
	reconcileDelay := interval
	var nextReconcileAt time.Time
	for ctx.Err() == nil {
		doReconcile := nextReconcileAt.IsZero() || !time.Now().Before(nextReconcileAt)
		reconciled, n, err := idx.runBatch(ctx, doReconcile)
		if err != nil && ctx.Err() == nil {
			slog.Warn("semantic embedding batch failed", "error", err)
			reconcileDelay = interval
			nextReconcileAt = time.Time{}
		} else if doReconcile {
			if reconciled > 0 || n > 0 {
				reconcileDelay = interval
				nextReconcileAt = time.Time{}
			} else {
				nextReconcileAt = time.Now().Add(reconcileDelay)
				reconcileDelay = min(reconcileDelay*2, maxReconcileInterval)
			}
		} else if n > 0 {
			reconcileDelay = interval
			nextReconcileAt = time.Time{}
		}
		wait := interval
		if err == nil && n >= idx.cfg.BatchSize {
			wait = 200 * time.Millisecond
		}
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}

// RunBatch reconciles pending rows, claims a batch, embeds, and persists vectors.
func (idx *Indexer) RunBatch(ctx context.Context) (int, error) {
	_, completed, err := idx.runBatch(ctx, true)
	return completed, err
}

func (idx *Indexer) runBatch(ctx context.Context, reconcile bool) (int64, int, error) {
	if !idx.IsActive() {
		return 0, 0, nil
	}
	idx.runMu.Lock()
	defer idx.runMu.Unlock()

	var reconciled int64
	if reconcile {
		var err error
		reconciled, err = idx.reconcilePending(ctx)
		if err != nil {
			idx.setResult(0, err)
			return 0, 0, err
		}
	}
	claimed, err := idx.claimBatch(ctx)
	if err != nil {
		idx.setResult(0, err)
		return reconciled, 0, err
	}
	if len(claimed) == 0 {
		idx.setResult(0, nil)
		return reconciled, 0, nil
	}

	inputs := make([]string, len(claimed))
	for i, c := range claimed {
		inputs[i] = c.Content
	}
	vectors, err := idx.provider.Embed(ctx, inputs)
	if err != nil {
		if ctx.Err() == nil {
			_ = idx.failBatch(context.WithoutCancel(ctx), claimed, err.Error())
		}
		idx.setResult(0, err)
		return reconciled, 0, err
	}
	completed, err := idx.completeBatch(context.WithoutCancel(ctx), claimed, vectors)
	if err != nil {
		idx.setResult(0, err)
		return reconciled, 0, err
	}
	idx.setResult(completed, nil)
	return reconciled, completed, nil
}

// Reset deletes all stored message embeddings and re-queues active messages when enabled.
func (idx *Indexer) Reset(ctx context.Context) (int64, error) {
	idx.runMu.Lock()
	defer idx.runMu.Unlock()

	res := idx.db.WithContext(ctx).Session(&gorm.Session{AllowGlobalUpdate: true}).Delete(&models.MessageEmbedding{})
	if res.Error != nil {
		return 0, res.Error
	}
	deleted := res.RowsAffected
	idx.lastReconcileWatermark = 0
	idx.lastFullReconcileAt = time.Time{}
	if idx.IsActive() {
		if _, err := idx.reconcilePending(ctx); err != nil {
			return deleted, err
		}
	}
	idx.stateMu.Lock()
	idx.lastError = nil
	idx.lastIndexedCount = 0
	idx.stateMu.Unlock()
	return deleted, nil
}

func (idx *Indexer) reconcilePending(ctx context.Context) (int64, error) {
	type candidate struct {
		AccountID      string `gorm:"column:account_id"`
		GroupID        string `gorm:"column:group_id"`
		MessageID      string `gorm:"column:message_id"`
		SourceRevision int64  `gorm:"column:source_revision"`
	}
	scanStarted := time.Now()
	windowed := !idx.lastFullReconcileAt.IsZero() && idx.lastReconcileWatermark > 0 && scanStarted.Sub(idx.lastFullReconcileAt) < time.Hour
	var candidates []candidate
	q := idx.db.WithContext(ctx).Table("messages AS m").
		Select("m.account_id, m.group_id, m.message_id, m.embedding_revision AS source_revision").
		Joins("LEFT JOIN message_embeddings AS me ON me.account_id = m.account_id AND me.group_id = m.group_id AND me.message_id = m.message_id").
		Where("m.is_deleted = 0 AND length(btrim(coalesce(m.content, ''))) > 0").
		Where("me.message_id IS NULL OR me.model <> ? OR me.source_revision <> m.embedding_revision", idx.cfg.Model)
	if windowed {
		q = q.Where("m.updated_at >= ?", idx.lastReconcileWatermark)
	}
	if err := q.Order("m.updated_at DESC, m.account_id DESC, m.group_id DESC, m.message_id DESC").
		Limit(idx.cfg.ReconcileLimit).
		Scan(&candidates).Error; err != nil {
		return 0, err
	}
	if len(candidates) == 0 {
		if !windowed {
			idx.lastFullReconcileAt = scanStarted
		}
		idx.lastReconcileWatermark = scanStarted.Unix() - 60
		return 0, nil
	}
	if windowed {
		if idx.cfg.ReconcileLimit > 0 && len(candidates) >= idx.cfg.ReconcileLimit {
			idx.lastReconcileWatermark = 0
		} else {
			idx.lastReconcileWatermark = scanStarted.Unix() - 60
		}
	}
	now := time.Now().Unix()
	records := make([]models.MessageEmbedding, len(candidates))
	for i, c := range candidates {
		records[i] = models.MessageEmbedding{
			AccountID:      c.AccountID,
			GroupID:        c.GroupID,
			MessageID:      c.MessageID,
			Model:          idx.cfg.Model,
			SourceRevision: c.SourceRevision,
			Status:         "pending",
			AttemptCount:   0,
			NextRetryAt:    0,
			UpdatedAt:      now,
		}
	}
	res := idx.db.WithContext(ctx).Clauses(clause.OnConflict{
		Columns: []clause.Column{{Name: "account_id"}, {Name: "group_id"}, {Name: "message_id"}},
		Where: clause.Where{Exprs: []clause.Expression{
			gorm.Expr("message_embeddings.model <> excluded.model OR message_embeddings.source_revision <> excluded.source_revision"),
		}},
		DoUpdates: clause.Assignments(map[string]any{
			"model":           gorm.Expr("excluded.model"),
			"source_revision": gorm.Expr("excluded.source_revision"),
			"embedding":       nil,
			"status":          "pending",
			"attempt_count":   0,
			"next_retry_at":   0,
			"claimed_at":      nil,
			"claim_owner":     nil,
			"last_error":      nil,
			"embedded_at":     nil,
			"updated_at":      models.NowEpochExpr(),
		}),
	}).CreateInBatches(&records, 250)
	return res.RowsAffected, res.Error
}

func (idx *Indexer) claimBatch(ctx context.Context) ([]claimedEmbedding, error) {
	var list []claimedEmbedding
	err := idx.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var rows []claimedEmbedding
		if err := tx.Table("message_embeddings AS me").
			Select("me.account_id, me.group_id, me.message_id, me.source_revision, me.attempt_count, coalesce(m.content, '') AS content").
			Joins("JOIN messages AS m ON m.account_id = me.account_id AND m.group_id = me.group_id AND m.message_id = me.message_id").
			Clauses(clause.Locking{Strength: "UPDATE", Table: clause.Table{Name: "me"}, Options: "SKIP LOCKED"}).
			Where("me.model = ? AND me.source_revision = m.embedding_revision AND m.is_deleted = 0 AND length(btrim(coalesce(m.content, ''))) > 0", idx.cfg.Model).
			Where("(me.status IN (?, ?) AND me.next_retry_at <= extract(epoch from now())::int) OR (me.status = ? AND (me.claimed_at IS NULL OR me.claimed_at <= extract(epoch from now())::int - ?))",
				"pending", "failed", "processing", embeddingLeaseSeconds).
			Order("me.next_retry_at ASC, me.updated_at ASC, me.message_id ASC").
			Limit(idx.cfg.BatchSize).
			Scan(&rows).Error; err != nil {
			return err
		}
		if len(rows) == 0 {
			return nil
		}
		tuples := make([][]any, len(rows))
		for i := range rows {
			tuples[i] = []any{rows[i].AccountID, rows[i].GroupID, rows[i].MessageID}
		}
		if err := tx.Model(&models.MessageEmbedding{}).
			Where("(account_id, group_id, message_id) IN ?", tuples).
			Updates(map[string]any{
				"status":      "processing",
				"claimed_at":  models.NowEpochExpr(),
				"claim_owner": idx.owner,
				"updated_at":  models.NowEpochExpr(),
			}).Error; err != nil {
			return err
		}
		sort.Slice(rows, func(i, j int) bool { return rows[i].MessageID < rows[j].MessageID })
		list = rows
		return nil
	})
	return list, err
}

func (idx *Indexer) completeBatch(ctx context.Context, claimed []claimedEmbedding, vectors [][]float64) (int, error) {
	if len(claimed) == 0 {
		return 0, nil
	}
	completed := 0
	err := idx.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		stmt := tx.Session(&gorm.Session{PrepareStmt: true})
		for i, c := range claimed {
			res := stmt.Model(&models.MessageEmbedding{}).
				Where("account_id = ? AND group_id = ? AND message_id = ? AND source_revision = ? AND claim_owner = ? AND model = ? AND status = ?",
					c.AccountID, c.GroupID, c.MessageID, c.SourceRevision, idx.owner, idx.cfg.Model, "processing").
				Updates(map[string]any{
					"embedding":     gorm.Expr("?::vector", VectorLiteral(vectors[i])),
					"status":        "ready",
					"attempt_count": 0,
					"claimed_at":    nil,
					"claim_owner":   nil,
					"last_error":    nil,
					"next_retry_at": 0,
					"embedded_at":   models.NowEpochExpr(),
					"updated_at":    models.NowEpochExpr(),
				})
			if res.Error != nil {
				return res.Error
			}
			completed += int(res.RowsAffected)
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	return completed, nil
}

func (idx *Indexer) failBatch(ctx context.Context, claimed []claimedEmbedding, errMsg string) error {
	if len(claimed) == 0 {
		return nil
	}
	msg := clipUTF16(errMsg, 500)
	return idx.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		stmt := tx.Session(&gorm.Session{PrepareStmt: true})
		for _, c := range claimed {
			nextAttempt := c.AttemptCount + 1
			delay := RetryDelay(nextAttempt)
			if err := stmt.Model(&models.MessageEmbedding{}).
				Where("account_id = ? AND group_id = ? AND message_id = ? AND source_revision = ? AND claim_owner = ? AND model = ? AND status = ?",
					c.AccountID, c.GroupID, c.MessageID, c.SourceRevision, idx.owner, idx.cfg.Model, "processing").
				Updates(map[string]any{
					"embedding":     nil,
					"status":        "failed",
					"attempt_count": nextAttempt,
					"claimed_at":    nil,
					"claim_owner":   nil,
					"last_error":    msg,
					"next_retry_at": gorm.Expr("extract(epoch from now())::int + ?", delay),
					"updated_at":    models.NowEpochExpr(),
				}).Error; err != nil {
				return err
			}
		}
		return nil
	})
}
