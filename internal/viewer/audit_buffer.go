package viewer

import (
	"context"
	"sort"
	"sync"
	"time"

	"weibogroup/internal/models"

	"gorm.io/gorm"
)

const (
	auditQueueCapacity = 16384
	auditBatchSize     = 128
)

type auditRequest struct {
	entry models.APITokenAuditLog
	done  chan error
}

type tokenAuditBuffer struct {
	orm     *gorm.DB
	ch      chan auditRequest
	flushCh chan chan error
	stopCh  chan struct{}
	doneCh  chan struct{}
	once    sync.Once
}

func newTokenAuditBuffer(orm *gorm.DB) *tokenAuditBuffer {
	b := &tokenAuditBuffer{
		orm:     orm,
		ch:      make(chan auditRequest, auditQueueCapacity),
		flushCh: make(chan chan error, 16),
		stopCh:  make(chan struct{}),
		doneCh:  make(chan struct{}),
	}
	go b.run()
	return b
}

func (b *tokenAuditBuffer) record(ctx context.Context, entry models.APITokenAuditLog) error {
	if b == nil {
		return nil
	}
	req := auditRequest{
		entry: entry,
		done:  make(chan error, 1),
	}
	select {
	case b.ch <- req:
	case <-b.stopCh:
		return writeAuditBatch(ctx, b.orm, []models.APITokenAuditLog{entry})
	case <-ctx.Done():
		return ctx.Err()
	}
	select {
	case err := <-req.done:
		return err
	case <-b.doneCh:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (b *tokenAuditBuffer) flush(ctx context.Context) error {
	if b == nil {
		return nil
	}
	ack := make(chan error, 1)
	select {
	case b.flushCh <- ack:
	case <-b.doneCh:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
	select {
	case err := <-ack:
		return err
	case <-b.doneCh:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (b *tokenAuditBuffer) close() {
	if b == nil {
		return
	}
	b.once.Do(func() {
		close(b.stopCh)
	})
	<-b.doneCh
}

func (b *tokenAuditBuffer) commitGroup(reqs []auditRequest) error {
	if len(reqs) == 0 {
		return nil
	}
	items := make([]models.APITokenAuditLog, len(reqs))
	for i := range reqs {
		items[i] = reqs[i].entry
	}
	err := b.writeBatch(items)
	for _, req := range reqs {
		req.done <- err
	}
	return err
}

func (b *tokenAuditBuffer) run() {
	defer close(b.doneCh)

	reqs := make([]auditRequest, 0, auditBatchSize)
	drainBatch := func(first *auditRequest) error {
		reqs = reqs[:0]
		if first != nil {
			reqs = append(reqs, *first)
		}
		for len(reqs) < auditBatchSize {
			select {
			case req := <-b.ch:
				reqs = append(reqs, req)
			default:
				return b.commitGroup(reqs)
			}
		}
		return b.commitGroup(reqs)
	}
	drainAll := func() error {
		var firstErr error
		for {
			if err := drainBatch(nil); err != nil && firstErr == nil {
				firstErr = err
			}
			if len(reqs) == 0 {
				return firstErr
			}
		}
	}

	for {
		select {
		case req := <-b.ch:
			_ = drainBatch(&req)
		case ack := <-b.flushCh:
			ack <- drainAll()
		case <-b.stopCh:
			_ = drainAll()
			return
		}
	}
}

type tokenAuditAggregate struct {
	count         int64
	errors        int64
	totalDuration int64
	lastStatus    int
	lastUsed      int64
}

func (b *tokenAuditBuffer) writeBatch(items []models.APITokenAuditLog) error {
	return writeAuditBatch(context.Background(), b.orm, items)
}

func writeAuditBatch(ctx context.Context, orm *gorm.DB, items []models.APITokenAuditLog) error {
	if orm == nil || len(items) == 0 {
		return nil
	}
	wctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	byToken := make(map[int]*tokenAuditAggregate)
	for i := range items {
		item := items[i]
		agg, ok := byToken[item.TokenID]
		if !ok {
			agg = &tokenAuditAggregate{}
			byToken[item.TokenID] = agg
		}
		agg.count++
		if item.StatusCode >= 400 {
			agg.errors++
		}
		agg.totalDuration += item.DurationMS
		agg.lastStatus = item.StatusCode
		if item.CreatedAt >= agg.lastUsed {
			agg.lastUsed = item.CreatedAt
		}
	}
	tokenIDs := make([]int, 0, len(byToken))
	for tokenID := range byToken {
		tokenIDs = append(tokenIDs, tokenID)
	}
	sort.Ints(tokenIDs)

	return orm.WithContext(wctx).Transaction(func(tx *gorm.DB) error {
		if err := tx.Omit("id").CreateInBatches(items, auditBatchSize).Error; err != nil {
			return err
		}
		for _, tokenID := range tokenIDs {
			agg := byToken[tokenID]
			if err := tx.Model(&models.APIToken{}).
				Where("id = ?", tokenID).
				Updates(map[string]any{
					"request_count":     gorm.Expr("request_count + ?", agg.count),
					"error_count":       gorm.Expr("error_count + ?", agg.errors),
					"total_duration_ms": gorm.Expr("total_duration_ms + ?", agg.totalDuration),
					"last_status_code":  agg.lastStatus,
					"last_used_at":      agg.lastUsed,
				}).Error; err != nil {
				return err
			}
		}
		return nil
	})
}

func (s *Server) flushAudit(ctx context.Context) error {
	if s.auditor == nil {
		return nil
	}
	return s.auditor.flush(ctx)
}
