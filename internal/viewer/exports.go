package viewer

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"

	"weibogroup/internal/exporter"
	"weibogroup/internal/jsvalue"
	"weibogroup/internal/realtime"
)

const (
	exportRetentionMS  int64 = 7 * 24 * 60 * 60 * 1000
	maxPendingExports        = 5
	maxExportsPerOwner       = 30
	maxSavedExports          = 200
	maxArtifactBytes   int64 = 512 * 1024 * 1024
)

var (
	exportControlChars  = regexp.MustCompile(`[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]`)
	exportSpacesPattern = regexp.MustCompile(`\s+`)
	exportUnsafeName    = regexp.MustCompile(`[^\p{L}\p{N}\-_.]`)
	exportUnsafeASCII   = regexp.MustCompile(`[^a-zA-Z0-9\-_.]`)
	exportUnsafePart    = regexp.MustCompile(`[^\w.-]`)
)

type fileReply struct {
	status  int
	headers map[string]string
	path    string
	size    int64
	modTime time.Time
	cleanup bool
}

type exportJobResult struct {
	MessageCount     int  `json:"messageCount"`
	Truncated        bool `json:"truncated"`
	RowLimit         *int `json:"rowLimit,omitempty"`
	AssetCount       *int `json:"assetCount,omitempty"`
	FailedAssetCount *int `json:"failedAssetCount,omitempty"`
}

type exportJobParams struct {
	From      string `json:"from,omitempty"`
	To        string `json:"to,omitempty"`
	SenderUID string `json:"senderUid,omitempty"`
	Keyword   string `json:"keyword,omitempty"`
	Order     string `json:"order,omitempty"`
	Limit     int    `json:"limit,omitempty"`
	Locale    string `json:"locale,omitempty"`
	GroupName string `json:"groupName,omitempty"`
}

type exportTransition struct {
	Status string `json:"status"`
	At     int64  `json:"at"`
}

type storedExportJob struct {
	ID                  string             `json:"id"`
	Kind                string             `json:"kind"`
	AccountID           string             `json:"accountId"`
	GroupID             string             `json:"groupId"`
	Format              string             `json:"format"`
	Status              string             `json:"status"`
	CreatedAt           int64              `json:"createdAt"`
	StartedAt           *int64             `json:"startedAt,omitempty"`
	FinishedAt          *int64             `json:"finishedAt"`
	ExpiresAt           *int64             `json:"expiresAt"`
	Filename            *string            `json:"filename"`
	ContentType         *string            `json:"contentType"`
	Size                *int64             `json:"size"`
	ErrorCode           *string            `json:"errorCode"`
	ErrorMessage        *string            `json:"errorMessage,omitempty"`
	Progress            *exporter.Progress `json:"progress,omitempty"`
	Params              *exportJobParams   `json:"params,omitempty"`
	Result              *exportJobResult   `json:"result,omitempty"`
	OwnerUserID         string             `json:"ownerUserId"`
	RealtimeTransitions []exportTransition `json:"realtimeTransitions,omitempty"`
}

type publicExportJob struct {
	ID           string             `json:"id"`
	Kind         string             `json:"kind"`
	AccountID    string             `json:"accountId"`
	GroupID      string             `json:"groupId"`
	Format       string             `json:"format"`
	Status       string             `json:"status"`
	CreatedAt    int64              `json:"createdAt"`
	StartedAt    *int64             `json:"startedAt,omitempty"`
	FinishedAt   *int64             `json:"finishedAt"`
	ExpiresAt    *int64             `json:"expiresAt"`
	Filename     *string            `json:"filename"`
	ContentType  *string            `json:"contentType"`
	Size         *int64             `json:"size"`
	ErrorCode    *string            `json:"errorCode"`
	ErrorMessage *string            `json:"errorMessage,omitempty"`
	Progress     *exporter.Progress `json:"progress,omitempty"`
	Params       *exportJobParams   `json:"params,omitempty"`
	Result       *exportJobResult   `json:"result,omitempty"`
}

func cloneProgress(p *exporter.Progress) *exporter.Progress {
	if p == nil {
		return nil
	}
	cp := *p
	if p.Total != nil {
		v := *p.Total
		cp.Total = &v
	}
	if p.Percent != nil {
		v := *p.Percent
		cp.Percent = &v
	}
	return &cp
}

func cloneJobParams(p *exportJobParams) *exportJobParams {
	if p == nil {
		return nil
	}
	cp := *p
	return &cp
}

func cloneJobResult(r *exportJobResult) *exportJobResult {
	if r == nil {
		return nil
	}
	cp := *r
	if r.RowLimit != nil {
		v := *r.RowLimit
		cp.RowLimit = &v
	}
	if r.AssetCount != nil {
		v := *r.AssetCount
		cp.AssetCount = &v
	}
	if r.FailedAssetCount != nil {
		v := *r.FailedAssetCount
		cp.FailedAssetCount = &v
	}
	return &cp
}

func (j *storedExportJob) public() publicExportJob {
	return publicExportJob{
		ID:           j.ID,
		Kind:         j.Kind,
		AccountID:    j.AccountID,
		GroupID:      j.GroupID,
		Format:       j.Format,
		Status:       j.Status,
		CreatedAt:    j.CreatedAt,
		StartedAt:    j.StartedAt,
		FinishedAt:   j.FinishedAt,
		ExpiresAt:    j.ExpiresAt,
		Filename:     j.Filename,
		ContentType:  j.ContentType,
		Size:         j.Size,
		ErrorCode:    j.ErrorCode,
		ErrorMessage: j.ErrorMessage,
		Progress:     cloneProgress(j.Progress),
		Params:       cloneJobParams(j.Params),
		Result:       cloneJobResult(j.Result),
	}
}

type exportArtifactSpec struct {
	filename    string
	contentType string
	size        int64
	result      exportJobResult
}

type exportRunnerFunc func(context.Context, string, func(exporter.Progress)) (exportArtifactSpec, error)

type exportJobManager struct {
	server *Server
	dir    string

	mu          sync.Mutex
	jobs        map[string]*storedExportJob
	pending     []string
	runners     map[string]exportRunnerFunc
	canceled    map[string]bool
	deleted     map[string]bool
	running     bool
	stopped     bool
	activeJobID string
	activeCtx   context.Context
	activeStop  context.CancelFunc
	drainWG     sync.WaitGroup
	cleanupStop context.CancelFunc
	cleanupDone chan struct{}

	slotCh  chan struct{}
	version atomic.Uint64
}

func newExportJobManager(s *Server, dir string) (*exportJobManager, error) {
	if strings.TrimSpace(dir) == "" {
		dir = "data/exports"
	}
	absDir, err := filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(absDir, 0o700); err != nil {
		return nil, err
	}
	m := &exportJobManager{
		server:   s,
		dir:      absDir,
		jobs:     map[string]*storedExportJob{},
		runners:  map[string]exportRunnerFunc{},
		canceled: map[string]bool{},
		deleted:  map[string]bool{},
		slotCh:   make(chan struct{}, 1),
	}
	if err := m.load(); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	m.cleanupStop = cancel
	m.cleanupDone = make(chan struct{})
	go func() {
		defer close(m.cleanupDone)
		ticker := time.NewTicker(10 * time.Minute)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				m.cleanup(time.Now().UnixMilli())
			}
		}
	}()
	return m, nil
}

func (m *exportJobManager) metadataPath(id string) string {
	return filepath.Join(m.dir, id+".json")
}

func (m *exportJobManager) artifactPath(id string) string {
	return filepath.Join(m.dir, id+".bin")
}

func (m *exportJobManager) prepareSaveLocked(job *storedExportJob) ([]exportTransition, []byte, error) {
	transitions := job.RealtimeTransitions
	if len(transitions) > 31 {
		transitions = append([]exportTransition(nil), transitions[len(transitions)-31:]...)
	} else {
		transitions = append([]exportTransition(nil), transitions...)
	}
	if len(transitions) == 0 || transitions[len(transitions)-1].Status != job.Status {
		transitions = append(transitions, exportTransition{Status: job.Status, At: time.Now().UnixMilli()})
	}
	copyJob := *job
	copyJob.RealtimeTransitions = transitions
	// Do not persist transient live progress snapshots to disk on status transitions.
	copyJob.Progress = nil
	raw, err := json.Marshal(copyJob)
	if err != nil {
		return nil, nil, err
	}
	return transitions, raw, nil
}

func (m *exportJobManager) currentVersion() uint64 {
	return m.version.Load()
}

func (m *exportJobManager) bumpVersion() {
	m.version.Add(1)
}

func (m *exportJobManager) snapshotForOwner(ownerUserID string) (uint64, []storedExportJob) {
	now := time.Now().UnixMilli()
	m.mu.Lock()
	ver := m.version.Load()
	out := make([]storedExportJob, 0)
	for _, job := range m.jobs {
		if job.OwnerUserID != ownerUserID {
			continue
		}
		if job.ExpiresAt != nil && *job.ExpiresAt <= now {
			continue
		}
		cp := *job
		cp.Progress = cloneProgress(job.Progress)
		cp.Params = cloneJobParams(job.Params)
		cp.Result = cloneJobResult(job.Result)
		if len(job.RealtimeTransitions) > 0 {
			cp.RealtimeTransitions = append([]exportTransition(nil), job.RealtimeTransitions...)
		}
		out = append(out, cp)
	}
	m.mu.Unlock()
	return ver, out
}

func (m *exportJobManager) writeMetadata(jobID string, raw []byte) error {
	tmpPath := filepath.Join(m.dir, jobID+"."+uuid.NewString()+".tmp")
	if err := os.WriteFile(tmpPath, raw, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, m.metadataPath(jobID)); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}

func (m *exportJobManager) saveUnlocked(job *storedExportJob) error {
	transitions, raw, err := m.prepareSaveLocked(job)
	if err != nil {
		return err
	}
	if err := m.writeMetadata(job.ID, raw); err != nil {
		return err
	}
	job.RealtimeTransitions = transitions
	m.notifyRealtime(job.OwnerUserID)
	return nil
}

func (m *exportJobManager) notifyRealtime(owner string) {
	if m.server == nil || m.server.realtime == nil {
		return
	}
	h := m.server.realtime
	h.mu.Lock()
	for p := range h.peers {
		if p.owner == owner && p.taskSubscription {
			select {
			case p.hints <- realtime.Event{Type: "export-updated"}:
			default:
			}
		}
	}
	h.mu.Unlock()
}

var exportMetadataName = regexp.MustCompile(`^[0-9a-f-]{36}\.json$`)

func (m *exportJobManager) load() error {
	entries, err := os.ReadDir(m.dir)
	if err != nil {
		return err
	}
	now := time.Now().UnixMilli()
	for _, entry := range entries {
		name := entry.Name()
		if !exportMetadataName.MatchString(name) || !entry.Type().IsRegular() {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(m.dir, name))
		if err != nil {
			log.Printf("viewer could not read export job %s: %v", name, err)
			continue
		}
		var job storedExportJob
		if err := json.Unmarshal(raw, &job); err != nil || job.ID+".json" != name || job.OwnerUserID == "" {
			continue
		}
		if job.Status == "queued" || job.Status == "running" {
			errCode := "EXPORT_INTERRUPTED"
			finished := now
			expires := finished + exportRetentionMS
			job.Status = "failed"
			job.ErrorCode = &errCode
			job.FinishedAt = &finished
			job.ExpiresAt = &expires
			if err := m.saveUnlocked(&job); err != nil {
				log.Printf("viewer failed updating interrupted export %s: %v", job.ID, err)
			}
		} else if job.Status == "ready" {
			if _, err := os.Stat(m.artifactPath(job.ID)); err != nil {
				errCode := "EXPORT_FILE_MISSING"
				job.Status = "failed"
				job.ErrorCode = &errCode
				if err := m.saveUnlocked(&job); err != nil {
					log.Printf("viewer failed updating missing export %s: %v", job.ID, err)
				}
			}
		}
		m.jobs[job.ID] = &job
	}
	m.cleanup(now)
	return nil
}

func (m *exportJobManager) cleanup(nowMS int64) {
	m.mu.Lock()
	var expiredIDs []string
	for id, job := range m.jobs {
		if job.ExpiresAt != nil && *job.ExpiresAt <= nowMS {
			delete(m.jobs, id)
			expiredIDs = append(expiredIDs, id)
		}
	}
	activeIDs := make(map[string]bool, len(m.jobs))
	for id := range m.jobs {
		activeIDs[id] = true
	}
	m.mu.Unlock()

	if len(expiredIDs) > 0 {
		m.bumpVersion()
	}
	for _, id := range expiredIDs {
		_ = os.Remove(m.metadataPath(id))
		_ = os.Remove(m.artifactPath(id))
	}
	entries, err := os.ReadDir(m.dir)
	if err != nil {
		return
	}
	staleCutoff := time.UnixMilli(nowMS).Add(-time.Hour)
	for _, entry := range entries {
		name := entry.Name()
		isTmp := strings.HasSuffix(name, ".tmp")
		isOrphanBin := strings.HasSuffix(name, ".bin") && !activeIDs[strings.TrimSuffix(name, ".bin")]
		if !isTmp && !isOrphanBin {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			continue
		}
		if info.ModTime().Before(staleCutoff) {
			_ = os.Remove(filepath.Join(m.dir, name))
		}
	}
}

func (m *exportJobManager) submit(
	ownerUserID, kind, accountID, groupID, format string,
	runner func(context.Context, string) (exportArtifactSpec, error),
) (publicExportJob, error) {
	var wrapped exportRunnerFunc
	if runner != nil {
		wrapped = func(ctx context.Context, outPath string, _ func(exporter.Progress)) (exportArtifactSpec, error) {
			return runner(ctx, outPath)
		}
	}
	return m.submitWithParams(ownerUserID, kind, accountID, groupID, format, nil, wrapped)
}

func (m *exportJobManager) submitWithParams(
	ownerUserID, kind, accountID, groupID, format string,
	params *exportJobParams,
	runner exportRunnerFunc,
) (publicExportJob, error) {
	now := time.Now().UnixMilli()
	m.mu.Lock()
	if m.stopped {
		m.mu.Unlock()
		return publicExportJob{}, apiError{429, "EXPORT_QUEUE_FULL", "Export service is stopping"}
	}
	activeCount, ownerCount, liveTotal := 0, 0, 0
	for _, j := range m.jobs {
		if j.ExpiresAt != nil && *j.ExpiresAt <= now {
			continue
		}
		liveTotal++
		if j.Status == "queued" || j.Status == "running" {
			activeCount++
		}
		if j.OwnerUserID == ownerUserID {
			ownerCount++
		}
	}
	if activeCount >= maxPendingExports+1 || liveTotal >= maxSavedExports || ownerCount >= maxExportsPerOwner {
		m.mu.Unlock()
		return publicExportJob{}, apiError{429, "EXPORT_QUEUE_FULL", "Export queue is full"}
	}
	job := &storedExportJob{
		ID:          uuid.NewString(),
		Kind:        kind,
		AccountID:   accountID,
		GroupID:     groupID,
		Format:      format,
		Status:      "queued",
		CreatedAt:   now,
		Progress:    &exporter.Progress{Stage: "queued", Processed: 0, UpdatedAt: now},
		Params:      cloneJobParams(params),
		OwnerUserID: ownerUserID,
	}
	transitions, raw, err := m.prepareSaveLocked(job)
	if err != nil {
		m.mu.Unlock()
		return publicExportJob{}, err
	}
	m.jobs[job.ID] = job
	m.mu.Unlock()

	if err := m.writeMetadata(job.ID, raw); err != nil {
		m.mu.Lock()
		delete(m.jobs, job.ID)
		m.mu.Unlock()
		return publicExportJob{}, err
	}

	m.mu.Lock()
	job.RealtimeTransitions = transitions
	m.pending = append(m.pending, job.ID)
	m.runners[job.ID] = runner
	if !m.running && !m.stopped {
		m.running = true
		m.drainWG.Add(1)
		go m.drain()
	}
	pub := job.public()
	m.mu.Unlock()
	m.bumpVersion()
	m.notifyRealtime(ownerUserID)
	return pub, nil
}

func (m *exportJobManager) updateProgress(id string, p exporter.Progress) {
	if p.UpdatedAt == 0 {
		p.UpdatedAt = time.Now().UnixMilli()
	}
	m.mu.Lock()
	job, ok := m.jobs[id]
	if !ok || job.Status != "running" {
		m.mu.Unlock()
		return
	}
	job.Progress = cloneProgress(&p)
	owner := job.OwnerUserID
	m.mu.Unlock()
	m.bumpVersion()
	m.notifyRealtime(owner)
}

func (m *exportJobManager) cancel(id, ownerUserID string) (publicExportJob, error) {
	now := time.Now().UnixMilli()
	m.mu.Lock()
	job, ok := m.jobs[id]
	if !ok || job.OwnerUserID != ownerUserID || (job.ExpiresAt != nil && *job.ExpiresAt <= now) {
		m.mu.Unlock()
		return publicExportJob{}, apiError{404, "EXPORT_NOT_FOUND", "Export not found or expired"}
	}
	if job.Status == "canceled" {
		pub := job.public()
		m.mu.Unlock()
		return pub, nil
	}
	if job.Status != "queued" && job.Status != "running" {
		m.mu.Unlock()
		return publicExportJob{}, apiError{409, "EXPORT_NOT_CANCELABLE", "Only queued or running exports can be canceled"}
	}

	var stop context.CancelFunc
	if job.Status == "queued" {
		for i, pid := range m.pending {
			if pid == id {
				m.pending = append(m.pending[:i], m.pending[i+1:]...)
				break
			}
		}
		delete(m.runners, id)
	} else if job.Status == "running" {
		m.canceled[id] = true
		if m.activeJobID == id {
			stop = m.activeStop
		}
	}

	code := "EXPORT_CANCELED"
	msg := "Export canceled by user"
	finished := now
	expires := finished + exportRetentionMS
	job.Status = "canceled"
	job.ErrorCode = &code
	job.ErrorMessage = &msg
	job.Progress = nil
	job.FinishedAt = &finished
	job.ExpiresAt = &expires
	transitions, raw, prepErr := m.prepareSaveLocked(job)
	if prepErr == nil {
		job.RealtimeTransitions = transitions
	}
	pub := job.public()
	owner := job.OwnerUserID
	m.mu.Unlock()

	if stop != nil {
		stop()
	}
	if prepErr == nil {
		_ = m.writeMetadataIfActive(id, raw)
	}
	m.bumpVersion()
	m.notifyRealtime(owner)
	return pub, nil
}

func (m *exportJobManager) writeMetadataIfActive(jobID string, raw []byte) error {
	m.mu.Lock()
	_, exists := m.jobs[jobID]
	deleted := m.deleted[jobID]
	m.mu.Unlock()
	if !exists || deleted {
		return nil
	}
	if err := m.writeMetadata(jobID, raw); err != nil {
		return err
	}
	m.mu.Lock()
	_, stillExists := m.jobs[jobID]
	stillDeleted := m.deleted[jobID]
	m.mu.Unlock()
	if !stillExists || stillDeleted {
		_ = os.Remove(m.metadataPath(jobID))
		return nil
	}
	return nil
}

func (m *exportJobManager) deleteJob(id, ownerUserID string) error {
	m.mu.Lock()
	job, ok := m.jobs[id]
	if !ok || job.OwnerUserID != ownerUserID {
		m.mu.Unlock()
		return apiError{404, "EXPORT_NOT_FOUND", "Export not found or expired"}
	}
	for i, pid := range m.pending {
		if pid == id {
			m.pending = append(m.pending[:i], m.pending[i+1:]...)
			break
		}
	}
	delete(m.runners, id)
	var stop context.CancelFunc
	if m.activeJobID == id {
		m.canceled[id] = true
		m.deleted[id] = true
		stop = m.activeStop
	}
	delete(m.jobs, id)
	owner := job.OwnerUserID
	m.mu.Unlock()

	if stop != nil {
		stop()
	}
	_ = os.Remove(m.metadataPath(id))
	_ = os.Remove(m.artifactPath(id))
	_ = os.Remove(m.artifactPath(id) + ".tmp")
	m.bumpVersion()
	m.notifyRealtime(owner)
	return nil
}

func (m *exportJobManager) acquireBackgroundSlot(ctx context.Context) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case m.slotCh <- struct{}{}:
		return nil
	}
}

func (m *exportJobManager) tryAcquireDirectSlot() bool {
	select {
	case m.slotCh <- struct{}{}:
		return true
	default:
		return false
	}
}

func (m *exportJobManager) releaseSlot() {
	select {
	case <-m.slotCh:
	default:
	}
}

func classifyExportError(err error, wasCanceled, stopping bool) (status, code, msg string) {
	if wasCanceled {
		return "canceled", "EXPORT_CANCELED", "Export canceled by user"
	}
	if errors.Is(err, exporter.ErrNoMessages) || err.Error() == "NO_MESSAGES" {
		return "failed", "NO_MESSAGES", "No matching messages found"
	}
	if errors.Is(err, exporter.ErrExportTooLarge) {
		return "failed", "EXPORT_TOO_LARGE", "Export artifact exceeded maximum size limit"
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "failed", "EXPORT_TIMEOUT", "Export timed out"
	}
	if errors.Is(err, context.Canceled) {
		if stopping {
			return "failed", "EXPORT_INTERRUPTED", "Export interrupted by server shutdown"
		}
		return "canceled", "EXPORT_CANCELED", "Export canceled"
	}
	return "failed", "EXPORT_FAILED", "Export failed"
}

func (m *exportJobManager) executeRunner(ctx context.Context, cancel context.CancelFunc, id, targetPath string, runner exportRunnerFunc) (exportArtifactSpec, error) {
	defer cancel()
	if err := m.acquireBackgroundSlot(ctx); err != nil {
		return exportArtifactSpec{}, err
	}
	defer m.releaseSlot()
	spec, err := runner(ctx, targetPath, func(p exporter.Progress) {
		m.updateProgress(id, p)
	})
	if err == nil && ctx.Err() != nil {
		err = ctx.Err()
	}
	if err == nil {
		info, statErr := os.Stat(targetPath)
		if statErr != nil {
			err = statErr
		} else if info.Size() > maxArtifactBytes {
			err = exporter.ErrExportTooLarge
		} else {
			spec.size = info.Size()
		}
	}
	return spec, err
}

func (m *exportJobManager) drain() {
	defer m.drainWG.Done()
	for {
		m.mu.Lock()
		if m.stopped || len(m.pending) == 0 {
			m.running = false
			m.mu.Unlock()
			return
		}
		id := m.pending[0]
		m.pending = m.pending[1:]
		job := m.jobs[id]
		runner := m.runners[id]
		delete(m.runners, id)
		if job == nil || runner == nil || job.Status != "queued" {
			m.mu.Unlock()
			continue
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
		m.activeJobID = id
		m.activeCtx = ctx
		m.activeStop = cancel
		started := time.Now().UnixMilli()
		job.Status = "running"
		job.StartedAt = &started
		job.Progress = &exporter.Progress{Stage: "querying", Processed: 0, UpdatedAt: started}
		owner := job.OwnerUserID
		transitions, raw, prepErr := m.prepareSaveLocked(job)
		if prepErr == nil {
			job.RealtimeTransitions = transitions
		}
		m.mu.Unlock()
		m.bumpVersion()
		if prepErr == nil && m.writeMetadataIfActive(id, raw) == nil {
			m.notifyRealtime(owner)
		}

		targetPath := m.artifactPath(id)
		spec, err := m.executeRunner(ctx, cancel, id, targetPath, runner)

		m.mu.Lock()
		m.activeJobID = ""
		m.activeCtx = nil
		m.activeStop = nil
		wasCanceled := m.canceled[id]
		wasDeleted := m.deleted[id] || m.jobs[id] == nil
		delete(m.canceled, id)
		delete(m.deleted, id)
		stopping := m.stopped
		if wasDeleted {
			m.mu.Unlock()
			_ = os.Remove(m.metadataPath(id))
			_ = os.Remove(targetPath)
			_ = os.Remove(targetPath + ".tmp")
			continue
		}
		if wasCanceled || err != nil {
			_ = os.Remove(targetPath)
			_ = os.Remove(targetPath + ".tmp")
			if err == nil {
				err = context.Canceled
			}
			status, code, msg := classifyExportError(err, wasCanceled, stopping)
			job.Status = status
			job.ErrorCode = &code
			job.ErrorMessage = &msg
			job.Progress = nil
			if status == "failed" {
				log.Printf("viewer export job %s failed (%s): %v", id, code, err)
			}
		} else {
			job.Filename = &spec.filename
			job.ContentType = &spec.contentType
			job.Size = &spec.size
			resCopy := spec.result
			job.Result = &resCopy
			job.Status = "ready"
			job.ErrorCode = nil
			job.ErrorMessage = nil
			job.Progress = nil
		}
		finished := time.Now().UnixMilli()
		expires := finished + exportRetentionMS
		job.FinishedAt = &finished
		job.ExpiresAt = &expires
		transitions, raw, prepErr = m.prepareSaveLocked(job)
		if prepErr == nil {
			job.RealtimeTransitions = transitions
		}
		m.mu.Unlock()
		m.bumpVersion()
		if prepErr == nil && m.writeMetadataIfActive(id, raw) == nil {
			m.notifyRealtime(owner)
		}
	}
}

func (m *exportJobManager) list(ownerUserID string) []publicExportJob {
	now := time.Now().UnixMilli()
	m.mu.Lock()
	out := make([]publicExportJob, 0)
	for _, job := range m.jobs {
		if job.OwnerUserID == ownerUserID && (job.ExpiresAt == nil || *job.ExpiresAt > now) {
			out = append(out, job.public())
		}
	}
	m.mu.Unlock()
	sort.Slice(out, func(i, j int) bool {
		if out[i].CreatedAt != out[j].CreatedAt {
			return out[i].CreatedAt > out[j].CreatedAt
		}
		return out[i].ID > out[j].ID
	})
	return out
}

func (m *exportJobManager) get(id, ownerUserID string) (publicExportJob, bool) {
	now := time.Now().UnixMilli()
	m.mu.Lock()
	defer m.mu.Unlock()
	job, ok := m.jobs[id]
	if !ok || job.OwnerUserID != ownerUserID || (job.ExpiresAt != nil && *job.ExpiresAt <= now) {
		return publicExportJob{}, false
	}
	return job.public(), true
}

func (m *exportJobManager) Close() {
	if m == nil {
		return
	}
	if m.cleanupStop != nil {
		m.cleanupStop()
		<-m.cleanupDone
	}
	m.mu.Lock()
	m.stopped = true
	stop := m.activeStop
	m.mu.Unlock()
	if stop != nil {
		stop()
	}
	m.drainWG.Wait()
}

func (s *Server) registerExports() {
	if !s.groups["exports"] {
		return
	}
	s.route("exports", "POST", "/api/v1/exports/messages", s.createMessageExportJob)
	s.route("exports", "POST", "/api/v1/exports/user", s.createUserExportJob)
	s.route("exports", "GET", "/api/v1/exports", s.listExportJobs)
	s.route("exports", "GET", "/api/v1/exports/{id}", s.getExportJob)
	s.route("exports", "GET", "/api/v1/exports/{id}/download", s.downloadExportFile)

	s.route("exports", "POST", "/api/admin/export/estimate", s.estimateExport)
	s.route("exports", "POST", "/api/admin/export/jobs/messages", s.createMessageExportJob)
	s.route("exports", "POST", "/api/admin/export/jobs/user", s.createUserExportJob)
	s.route("exports", "GET", "/api/admin/export/jobs", s.listExportJobs)
	s.route("exports", "POST", "/api/admin/export/jobs/{id}/cancel", s.cancelAdminExportJob)
	s.route("exports", "POST", "/api/admin/export/jobs/{id}/retry", s.retryAdminExportJob)
	s.route("exports", "DELETE", "/api/admin/export/jobs/{id}", s.deleteAdminExportJob)
	s.route("exports", "GET", "/api/admin/export/jobs/{id}/download", s.downloadAdminExportJob)
	s.route("exports", "GET", "/api/admin/export", s.directExportMessages)
	s.route("exports", "GET", "/api/admin/export/user", s.directExportUser)
}

func parseCalendarDayRange(from, to string, loc *time.Location) (*int64, *int64, error) {
	if loc == nil {
		loc = time.UTC
	}
	var bounds [2]*int64
	for i, raw := range []string{from, to} {
		if raw == "" {
			continue
		}
		d, err := time.Parse("2006-01-02", raw)
		if err != nil {
			return nil, nil, apiError{400, "INVALID_DATE", "from and to must be valid calendar dates in YYYY-MM-DD format"}
		}
		if d.Year() < 100 {
			d = d.AddDate(1900, 0, 0)
		}
		if i == 1 {
			d = d.Add(24*time.Hour - time.Second)
		}
		_, off := d.In(loc).Zone()
		_, off = d.Add(-time.Duration(off) * time.Second).In(loc).Zone()
		epoch := d.Unix() - int64(off)
		bounds[i] = &epoch
	}
	if bounds[0] != nil && bounds[1] != nil && *bounds[0] > *bounds[1] {
		return nil, nil, apiError{400, "INVALID_RANGE", "from must be earlier than or equal to to"}
	}
	return bounds[0], bounds[1], nil
}

func resolveMessageExportParams(params map[string]any, loc *time.Location) (fromTs, toTs *int64, keyword string, err error) {
	fromStr := txt(params["from"])
	toStr := txt(params["to"])
	fromTs, toTs, err = parseCalendarDayRange(fromStr, toStr, loc)
	if err != nil {
		return nil, nil, "", err
	}
	if rawKW, hasKW := params["keyword"]; hasKW && rawKW != nil {
		kw := txt(rawKW)
		if exportControlChars.MatchString(kw) {
			return nil, nil, "", apiError{400, "INVALID_KEYWORD", "keyword contains unsupported control characters"}
		}
		if len(exporter.ParseKeywords(kw)) == 0 {
			return nil, nil, "", apiError{400, "INVALID_KEYWORD", "keyword must not be blank"}
		}
		keyword = jsvalue.Trim(kw)
	}
	return fromTs, toTs, keyword, nil
}

func messageExportContentType(format string) string {
	switch format {
	case "xlsx":
		return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
	case "json":
		return "application/json; charset=utf-8"
	default:
		return "text/csv; charset=utf-8"
	}
}

func clipRunes(s string, maxLen int) string {
	n := 0
	for i := range s {
		if n == maxLen {
			return s[:i]
		}
		n++
	}
	return s
}

func exportFilenameBase(groupID, from, to, keyword string) string {
	keywordPart := ""
	if trimmed := jsvalue.Trim(keyword); trimmed != "" {
		normalized := exportSpacesPattern.ReplaceAllString(trimmed, "_")
		keywordPart = "_keyword_" + clipRunes(normalized, 80)
	}
	fromLabel := from
	if fromLabel == "" {
		fromLabel = "all"
	}
	toLabel := to
	if toLabel == "" {
		toLabel = "now"
	}
	stem := fmt.Sprintf("messages_%s%s_%s_%s", groupID, keywordPart, fromLabel, toLabel)
	return exportUnsafeName.ReplaceAllString(stem, "_")
}

func userExportStem(groupID, senderUID, from, to string) string {
	safeSender := clipRunes(exportUnsafePart.ReplaceAllString(senderUID, "_"), 64)
	safeGroup := clipRunes(exportUnsafePart.ReplaceAllString(groupID, "_"), 64)
	fromLabel := from
	if fromLabel == "" {
		fromLabel = "all"
	}
	toLabel := to
	if toLabel == "" {
		toLabel = "now"
	}
	stem := fmt.Sprintf("user_%s_%s_%s_%s", safeSender, safeGroup, fromLabel, toLabel)
	return exportUnsafeName.ReplaceAllString(stem, "_")
}

func asciiFallbackFilename(filename string) string {
	ext := filepath.Ext(filename)
	base := strings.TrimSuffix(filename, ext)
	cleanBase := strings.Trim(exportUnsafeASCII.ReplaceAllString(base, "_"), "_")
	if cleanBase == "" {
		cleanBase = "export"
	}
	cleanExt := exportUnsafeASCII.ReplaceAllString(ext, "")
	return cleanBase + cleanExt
}

func exportDownloadHeaders(filename, contentType string, extra map[string]string) map[string]string {
	fallback := asciiFallbackFilename(filename)
	headers := map[string]string{
		"Content-Type":           contentType,
		"Content-Disposition":    fmt.Sprintf(`attachment; filename="%s"; filename*=UTF-8''%s`, fallback, url.PathEscape(filename)),
		"Cache-Control":          "private, no-store",
		"X-Content-Type-Options": "nosniff",
	}
	for k, v := range extra {
		headers[k] = v
	}
	return headers
}

func (s *Server) requireOwnedGroupName(ctx context.Context, owner, accountID, groupID string) (string, error) {
	var name string
	err := s.gdb(ctx).
		Table("groups AS g").
		Joins("JOIN accounts AS a ON a.account_id = g.account_id").
		Where("g.account_id = ? AND g.group_id = ? AND a.owner_user_id = ?", accountID, groupID, owner).
		Select("COALESCE(NULLIF(g.name, ''), g.group_id)").
		Take(&name).Error
	if isNotFound(err) {
		return "", apiError{404, "GROUP_NOT_FOUND", "Group not found"}
	}
	return name, err
}

func (s *Server) runMessagesExport(ctx context.Context, req exporter.MessagesRequest) (exporter.MessagesResponse, error) {
	if req.MaxBytes <= 0 {
		req.MaxBytes = maxArtifactBytes
	}
	if s.workerRPC != nil && s.workerRPC.Available() {
		if req.OnProgress != nil {
			req.OnProgress(exporter.Progress{Stage: "formatting", Processed: 0, UpdatedAt: time.Now().UnixMilli()})
		}
		res, err := s.workerRPC.ExportMessages(ctx, req)
		if err == nil || !errors.Is(err, errWorkerRPCUnavailable) {
			return res, err
		}
	}
	return exporter.ExportMessages(ctx, s.gdb(ctx), req)
}

func (s *Server) runUserExport(ctx context.Context, req exporter.UserRequest) (exporter.UserResponse, error) {
	if req.MaxBytes <= 0 {
		req.MaxBytes = maxArtifactBytes
	}
	var res exporter.UserResponse
	var err error
	usedRPC := false
	if s.workerRPC != nil && s.workerRPC.Available() {
		if req.OnProgress != nil {
			req.OnProgress(exporter.Progress{Stage: "packaging", Processed: 0, UpdatedAt: time.Now().UnixMilli()})
		}
		res, err = s.workerRPC.ExportUser(ctx, req)
		if err == nil || !errors.Is(err, errWorkerRPCUnavailable) {
			usedRPC = true
		}
	}
	if !usedRPC {
		res, err = exporter.ExportUser(ctx, s.gdb(ctx), req)
	}
	if err != nil {
		return exporter.UserResponse{}, err
	}
	if res.RowCount == 0 {
		_ = os.Remove(req.OutputPath)
		return exporter.UserResponse{}, exporter.ErrNoMessages
	}
	return res, nil
}

func (s *Server) submitMessageExportJob(
	ctx context.Context,
	owner, accountID, groupID, format string,
	params *exportJobParams,
	fromTs, toTs *int64,
) (publicExportJob, error) {
	if _, err := s.requireOwnedGroupName(ctx, owner, accountID, groupID); err != nil {
		return publicExportJob{}, err
	}
	filenameBase := exportFilenameBase(groupID, params.From, params.To, params.Keyword)
	if params.SenderUID != "" {
		filenameBase += "_sender_" + clipRunes(exportUnsafePart.ReplaceAllString(params.SenderUID, "_"), 64)
	}
	req := exporter.MessagesRequest{
		OwnerUserID: owner,
		AccountID:   accountID,
		GroupID:     groupID,
		FromTs:      fromTs,
		ToTs:        toTs,
		SenderUID:   params.SenderUID,
		Keyword:     params.Keyword,
		Order:       params.Order,
		Format:      format,
		Locale:      params.Locale,
		TimeZone:    s.location.String(),
		MaxRows:     params.Limit,
		MaxBytes:    maxArtifactBytes,
	}
	return s.exports.submitWithParams(owner, "messages", accountID, groupID, format, params, func(ctx context.Context, outputPath string, onProgress func(exporter.Progress)) (exportArtifactSpec, error) {
		rCopy := req
		rCopy.OutputPath = outputPath
		rCopy.OnProgress = onProgress
		res, err := s.runMessagesExport(ctx, rCopy)
		if err != nil {
			return exportArtifactSpec{}, err
		}
		limit := res.Limit
		return exportArtifactSpec{
			filename:    filenameBase + "." + format,
			contentType: messageExportContentType(format),
			size:        res.Size,
			result: exportJobResult{
				MessageCount: res.RowCount,
				Truncated:    res.Truncated,
				RowLimit:     &limit,
			},
		}, nil
	})
}

func (s *Server) submitUserExportJob(
	ctx context.Context,
	owner, accountID, groupID, format string,
	params *exportJobParams,
	fromTs, toTs *int64,
) (publicExportJob, error) {
	groupName, err := s.requireOwnedGroupName(ctx, owner, accountID, groupID)
	if err != nil {
		return publicExportJob{}, err
	}
	paramsCopy := *params
	paramsCopy.GroupName = groupName
	stem := userExportStem(groupID, paramsCopy.SenderUID, paramsCopy.From, paramsCopy.To)
	req := exporter.UserRequest{
		OwnerUserID: owner,
		AccountID:   accountID,
		GroupID:     groupID,
		SenderUID:   paramsCopy.SenderUID,
		GroupName:   groupName,
		From:        paramsCopy.From,
		To:          paramsCopy.To,
		FromTs:      fromTs,
		ToTs:        toTs,
		Locale:      paramsCopy.Locale,
		TimeZone:    s.location.String(),
		Stem:        stem,
		MaxBytes:    maxArtifactBytes,
	}
	return s.exports.submitWithParams(owner, "user", accountID, groupID, format, &paramsCopy, func(ctx context.Context, outputPath string, onProgress func(exporter.Progress)) (exportArtifactSpec, error) {
		rCopy := req
		rCopy.OutputPath = outputPath
		rCopy.OnProgress = onProgress
		res, err := s.runUserExport(ctx, rCopy)
		if err != nil {
			return exportArtifactSpec{}, err
		}
		downloaded := res.Assets.Downloaded
		failed := res.Assets.Failed
		return exportArtifactSpec{
			filename:    stem + ".zip",
			contentType: "application/zip",
			size:        res.Size,
			result: exportJobResult{
				MessageCount:     res.RowCount,
				Truncated:        res.Truncated,
				AssetCount:       &downloaded,
				FailedAssetCount: &failed,
			},
		}, nil
	})
}

func (s *Server) createMessageExportJob(r *request) (any, error) {
	fromTs, toTs, keyword, err := resolveMessageExportParams(r.body, s.location)
	if err != nil {
		return nil, err
	}
	accountID := txt(r.body["accountId"])
	groupID := txt(r.body["groupId"])
	format := strings.ToLower(txt(r.body["format"]))
	if format == "" {
		format = "csv"
	}
	locale := txt(r.body["locale"])
	if locale == "" {
		locale = "zh-CN"
	}
	var maxRows int
	if v, ok := r.body["limit"].(float64); ok {
		maxRows = int(v)
	}
	params := &exportJobParams{
		From:      txt(r.body["from"]),
		To:        txt(r.body["to"]),
		SenderUID: txt(r.body["senderUid"]),
		Keyword:   keyword,
		Order:     txt(r.body["order"]),
		Limit:     maxRows,
		Locale:    locale,
	}
	job, err := s.submitMessageExportJob(r.Context(), r.owner, accountID, groupID, format, params, fromTs, toTs)
	if err != nil {
		return nil, err
	}
	r.status = 202
	return object{"job": job}, nil
}

func (s *Server) createUserExportJob(r *request) (any, error) {
	fromStr := txt(r.body["from"])
	toStr := txt(r.body["to"])
	fromTs, toTs, err := parseCalendarDayRange(fromStr, toStr, s.location)
	if err != nil {
		return nil, err
	}
	accountID := txt(r.body["accountId"])
	groupID := txt(r.body["groupId"])
	format := strings.ToLower(txt(r.body["format"]))
	if format == "" {
		format = "zip"
	}
	locale := txt(r.body["locale"])
	if locale == "" {
		locale = "zh-CN"
	}
	params := &exportJobParams{
		From:      fromStr,
		To:        toStr,
		SenderUID: txt(r.body["senderUid"]),
		Locale:    locale,
	}
	job, err := s.submitUserExportJob(r.Context(), r.owner, accountID, groupID, format, params, fromTs, toTs)
	if err != nil {
		return nil, err
	}
	r.status = 202
	return object{"job": job}, nil
}

func (s *Server) estimateExport(r *request) (any, error) {
	kind := strings.ToLower(strings.TrimSpace(txt(r.body["kind"])))
	if kind == "" {
		kind = "messages"
	}
	accountID := txt(r.body["accountId"])
	groupID := txt(r.body["groupId"])
	senderUID := txt(r.body["senderUid"])
	var maxRows int
	if v, ok := r.body["limit"].(float64); ok {
		maxRows = int(v)
	}
	if _, err := s.requireOwnedGroupName(r.Context(), r.owner, accountID, groupID); err != nil {
		return nil, err
	}
	if kind == "user" {
		if strings.TrimSpace(senderUID) == "" {
			return nil, invalid("body/senderUid is required for user export estimate")
		}
		fromTs, toTs, err := parseCalendarDayRange(txt(r.body["from"]), txt(r.body["to"]), s.location)
		if err != nil {
			return nil, err
		}
		return exporter.EstimateUser(r.Context(), s.gdb(r.Context()), exporter.EstimateRequest{
			OwnerUserID: r.owner,
			AccountID:   accountID,
			GroupID:     groupID,
			FromTs:      fromTs,
			ToTs:        toTs,
			SenderUID:   senderUID,
			MaxRows:     maxRows,
		})
	}
	fromTs, toTs, keyword, err := resolveMessageExportParams(r.body, s.location)
	if err != nil {
		return nil, err
	}
	return exporter.EstimateMessages(r.Context(), s.gdb(r.Context()), exporter.EstimateRequest{
		OwnerUserID: r.owner,
		AccountID:   accountID,
		GroupID:     groupID,
		FromTs:      fromTs,
		ToTs:        toTs,
		SenderUID:   senderUID,
		Keyword:     keyword,
		MaxRows:     maxRows,
	})
}

func (s *Server) cancelAdminExportJob(r *request) (any, error) {
	job, err := s.exports.cancel(r.PathValue("id"), r.owner)
	if err != nil {
		return nil, err
	}
	return object{"job": job}, nil
}

func (s *Server) deleteAdminExportJob(r *request) (any, error) {
	id := r.PathValue("id")
	if err := s.exports.deleteJob(id, r.owner); err != nil {
		return nil, err
	}
	return object{"ok": true, "id": id}, nil
}

func (s *Server) retryAdminExportJob(r *request) (any, error) {
	id := r.PathValue("id")
	job, ok := s.exports.get(id, r.owner)
	if !ok {
		return nil, apiError{404, "EXPORT_NOT_FOUND", "Export not found or expired"}
	}
	if job.Status != "failed" && job.Status != "canceled" {
		return nil, apiError{409, "EXPORT_NOT_RETRYABLE", "Only failed or canceled exports can be retried"}
	}
	if job.Params == nil {
		return nil, apiError{400, "EXPORT_PARAMS_MISSING", "Original export parameters are unavailable for retry"}
	}
	fromTs, toTs, err := parseCalendarDayRange(job.Params.From, job.Params.To, s.location)
	if err != nil {
		return nil, err
	}
	var newJob publicExportJob
	if job.Kind == "user" {
		format := job.Format
		if format == "" {
			format = "zip"
		}
		newJob, err = s.submitUserExportJob(r.Context(), r.owner, job.AccountID, job.GroupID, format, job.Params, fromTs, toTs)
	} else {
		format := job.Format
		if format == "" {
			format = "csv"
		}
		newJob, err = s.submitMessageExportJob(r.Context(), r.owner, job.AccountID, job.GroupID, format, job.Params, fromTs, toTs)
	}
	if err != nil {
		return nil, err
	}
	r.status = 202
	return object{"job": newJob}, nil
}

func (s *Server) listExportJobs(r *request) (any, error) {
	r.w.Header().Set("Cache-Control", "no-store")
	return object{"jobs": s.exports.list(r.owner)}, nil
}

func (s *Server) getExportJob(r *request) (any, error) {
	r.w.Header().Set("Cache-Control", "no-store")
	job, ok := s.exports.get(r.PathValue("id"), r.owner)
	if !ok {
		return nil, apiError{404, "EXPORT_NOT_FOUND", "Export not found or expired"}
	}
	return object{"job": job}, nil
}

func (s *Server) downloadExportFile(r *request) (any, error) {
	id := r.PathValue("id")
	job, ok := s.exports.get(id, r.owner)
	if !ok {
		return nil, apiError{404, "EXPORT_NOT_FOUND", "Export not found or expired"}
	}
	if job.Status != "ready" {
		return nil, apiError{409, "EXPORT_NOT_READY", "The export file is not ready"}
	}
	path := s.exports.artifactPath(id)
	info, err := os.Stat(path)
	if err != nil || job.Filename == nil || job.ContentType == nil {
		return nil, apiError{404, "EXPORT_NOT_FOUND", "Export file is unavailable"}
	}
	return fileReply{
		status: 200,
		headers: exportDownloadHeaders(*job.Filename, *job.ContentType, map[string]string{
			"ETag": fmt.Sprintf(`"%s-%d"`, id, info.Size()),
		}),
		path:    path,
		size:    info.Size(),
		modTime: info.ModTime(),
	}, nil
}

func (s *Server) downloadAdminExportJob(r *request) (any, error) {
	id := r.PathValue("id")
	job, ok := s.exports.get(id, r.owner)
	if !ok || job.Status != "ready" || job.Filename == nil || job.ContentType == nil {
		return nil, apiError{404, "NOT_FOUND", "Export not found or unavailable"}
	}
	path := s.exports.artifactPath(id)
	info, err := os.Stat(path)
	if err != nil {
		return nil, apiError{404, "NOT_FOUND", "Export not found or unavailable"}
	}
	return fileReply{
		status: 200,
		headers: exportDownloadHeaders(*job.Filename, *job.ContentType, map[string]string{
			"ETag": fmt.Sprintf(`"%s-%d"`, id, info.Size()),
		}),
		path:    path,
		size:    info.Size(),
		modTime: info.ModTime(),
	}, nil
}

func (s *Server) directExportMessages(r *request) (any, error) {
	if !s.exports.tryAcquireDirectSlot() {
		r.w.Header().Set("Retry-After", "5")
		return nil, apiError{503, "EXPORT_BUSY", "An export is already running. Please retry shortly."}
	}
	defer s.exports.releaseSlot()

	params := map[string]any{}
	for _, key := range []string{"accountId", "groupId", "senderUid", "from", "to", "keyword", "order", "format", "limit", "locale"} {
		if r.q.Has(key) {
			params[key] = r.q.Get(key)
		}
	}
	fromTs, toTs, keyword, err := resolveMessageExportParams(params, s.location)
	if err != nil {
		return nil, err
	}
	accountID := r.q.Get("accountId")
	groupID := r.q.Get("groupId")
	senderUID := r.q.Get("senderUid")
	format := strings.ToLower(r.q.Get("format"))
	if format == "" {
		format = "csv"
	}
	locale := r.q.Get("locale")
	if locale == "" {
		locale = "zh-CN"
	}
	var maxRows int
	if r.q.Has("limit") {
		maxRows, _ = strconv.Atoi(r.q.Get("limit"))
	}
	tmpPath := filepath.Join(s.exports.dir, "direct-"+uuid.NewString()+".tmp")
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Minute)
	defer cancel()
	res, err := s.runMessagesExport(ctx, exporter.MessagesRequest{
		OwnerUserID: r.owner,
		AccountID:   accountID,
		GroupID:     groupID,
		FromTs:      fromTs,
		ToTs:        toTs,
		SenderUID:   senderUID,
		Keyword:     keyword,
		Order:       r.q.Get("order"),
		Format:      format,
		Locale:      locale,
		TimeZone:    s.location.String(),
		MaxRows:     maxRows,
		OutputPath:  tmpPath,
	})
	if err != nil {
		_ = os.Remove(tmpPath)
		return nil, err
	}
	filenameBase := exportFilenameBase(groupID, r.q.Get("from"), r.q.Get("to"), keyword)
	if senderUID != "" {
		filenameBase += "_sender_" + clipRunes(exportUnsafePart.ReplaceAllString(senderUID, "_"), 64)
	}
	return fileReply{
		status: 200,
		headers: exportDownloadHeaders(filenameBase+"."+format, messageExportContentType(format), map[string]string{
			"X-Result-Count":     strconv.Itoa(res.RowCount),
			"X-Result-Limit":     strconv.Itoa(res.Limit),
			"X-Result-Truncated": strconv.FormatBool(res.Truncated),
		}),
		path:    tmpPath,
		size:    res.Size,
		cleanup: true,
	}, nil
}

func (s *Server) directExportUser(r *request) (any, error) {
	if !s.exports.tryAcquireDirectSlot() {
		r.w.Header().Set("Retry-After", "5")
		return nil, apiError{503, "EXPORT_BUSY", "An export is already running. Please retry shortly."}
	}
	defer s.exports.releaseSlot()

	fromStr := r.q.Get("from")
	toStr := r.q.Get("to")
	fromTs, toTs, err := parseCalendarDayRange(fromStr, toStr, s.location)
	if err != nil {
		return nil, err
	}
	accountID := r.q.Get("accountId")
	groupID := r.q.Get("groupId")
	senderUID := r.q.Get("senderUid")
	locale := r.q.Get("locale")
	if locale == "" {
		locale = "zh-CN"
	}
	var groupName string
	if gName, gErr := s.requireOwnedGroupName(r.Context(), r.owner, accountID, groupID); gErr == nil {
		groupName = gName
	} else {
		groupName = groupID
	}
	stem := userExportStem(groupID, senderUID, fromStr, toStr)
	tmpPath := filepath.Join(s.exports.dir, "direct-"+uuid.NewString()+".tmp")
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Minute)
	defer cancel()
	res, err := s.runUserExport(ctx, exporter.UserRequest{
		OwnerUserID: r.owner,
		AccountID:   accountID,
		GroupID:     groupID,
		SenderUID:   senderUID,
		GroupName:   groupName,
		From:        fromStr,
		To:          toStr,
		FromTs:      fromTs,
		ToTs:        toTs,
		Locale:      locale,
		TimeZone:    s.location.String(),
		Stem:        stem,
		OutputPath:  tmpPath,
	})
	if err != nil {
		_ = os.Remove(tmpPath)
		if errors.Is(err, exporter.ErrNoMessages) || err.Error() == "NO_MESSAGES" || err.Error() == "account not found" {
			return nil, apiError{404, "NO_MESSAGES", "No messages found for this sender in the selected scope"}
		}
		return nil, err
	}
	return fileReply{
		status: 200,
		headers: exportDownloadHeaders(stem+".zip", "application/zip", map[string]string{
			"X-Result-Count":         strconv.Itoa(res.RowCount),
			"X-Result-Truncated":     strconv.FormatBool(res.Truncated),
			"X-Export-Assets":        strconv.Itoa(res.Assets.Downloaded),
			"X-Export-Failed-Assets": strconv.Itoa(res.Assets.Failed),
		}),
		path:    tmpPath,
		size:    res.Size,
		cleanup: true,
	}, nil
}
