package viewer

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"weibogroup/internal/exporter"
)

func TestWorkerRPCExportsAndUnavailableFallback(t *testing.T) {
	dir := t.TempDir()
	analysisSock := filepath.Join(dir, "analysis.sock")
	workerSock := filepath.Join(dir, "worker.sock")

	// 1. Missing socket returns errWorkerRPCUnavailable.
	client := newWorkerRPCClient(analysisSock)
	if client.Available() {
		t.Fatal("expected workerRPCClient to report unavailable when socket missing")
	}
	_, err := client.ExportMessages(context.Background(), exporter.MessagesRequest{OwnerUserID: "u1", Format: "csv", OutputPath: filepath.Join(dir, "m.csv")})
	if !errors.Is(err, errWorkerRPCUnavailable) {
		t.Fatalf("expected errWorkerRPCUnavailable, got %v", err)
	}

	// 2. Active worker.sock serves /exports/messages and /exports/user.
	ln, err := net.Listen("unix", workerSock)
	if err != nil {
		t.Fatalf("listen unix failed: %v", err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /exports/messages", func(w http.ResponseWriter, r *http.Request) {
		var req exporter.MessagesRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
		_ = os.WriteFile(req.OutputPath, []byte("id,text\n1,hi\n"), 0o600)
		_ = json.NewEncoder(w).Encode(exporter.MessagesResponse{RowCount: 1, Limit: 100, Size: 13})
	})
	mux.HandleFunc("POST /exports/user", func(w http.ResponseWriter, r *http.Request) {
		var req exporter.UserRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
		_ = os.WriteFile(req.OutputPath, []byte("PKzipstub"), 0o600)
		_ = json.NewEncoder(w).Encode(exporter.UserResponse{RowCount: 2, Limit: 100, Size: 9, Assets: exporter.UserAssetsSummary{Total: 1, Downloaded: 1}})
	})
	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })

	if !client.Available() {
		t.Fatal("expected workerRPCClient to report available")
	}
	mResp, err := client.ExportMessages(context.Background(), exporter.MessagesRequest{OwnerUserID: "u1", Format: "csv", OutputPath: filepath.Join(dir, "out.csv")})
	if err != nil || mResp.RowCount != 1 {
		t.Fatalf("ExportMessages RPC failed: resp=%+v err=%v", mResp, err)
	}
	uResp, err := client.ExportUser(context.Background(), exporter.UserRequest{OwnerUserID: "u1", AccountID: "a1", GroupID: "g1", SenderUID: "s1", OutputPath: filepath.Join(dir, "out.zip")})
	if err != nil || uResp.RowCount != 2 || uResp.Assets.Downloaded != 1 {
		t.Fatalf("ExportUser RPC failed: resp=%+v err=%v", uResp, err)
	}
}

func TestExportJobManagerLifecycleIsolationAndQueueLimit(t *testing.T) {
	dir := t.TempDir()
	mgr, err := newExportJobManager(&Server{}, dir)
	if err != nil {
		t.Fatalf("newExportJobManager failed: %v", err)
	}
	defer mgr.Close()

	gate := make(chan struct{})
	runningJob, err := mgr.submit("owner-a", "messages", "acct1", "grp1", "csv", func(ctx context.Context, outPath string) (exportArtifactSpec, error) {
		select {
		case <-gate:
		case <-ctx.Done():
			return exportArtifactSpec{}, ctx.Err()
		}
		if err := os.WriteFile(outPath, []byte("hello,world\n"), 0o600); err != nil {
			return exportArtifactSpec{}, err
		}
		return exportArtifactSpec{
			filename:    "export.csv",
			contentType: "text/csv; charset=utf-8",
			result:      exportJobResult{MessageCount: 1},
		}, nil
	})
	if err != nil {
		t.Fatalf("submit failed: %v", err)
	}

	// Not ready -> 409 EXPORT_NOT_READY.
	s := &Server{exports: mgr, location: time.UTC}
	rec := httptest.NewRecorder()
	req := &request{Request: httptest.NewRequest("GET", "/api/v1/exports/"+runningJob.ID+"/file", nil), owner: "owner-a", w: rec}
	req.SetPathValue("id", runningJob.ID)
	_, err = s.downloadExportFile(req)
	var ae apiError
	if !errors.As(err, &ae) || ae.status != 409 || ae.code != "EXPORT_NOT_READY" {
		t.Fatalf("expected 409 EXPORT_NOT_READY, got %v", err)
	}

	// Owner isolation -> 404 EXPORT_NOT_FOUND for owner-b.
	recOther := httptest.NewRecorder()
	reqOther := &request{Request: httptest.NewRequest("GET", "/api/v1/exports/"+runningJob.ID, nil), owner: "owner-b", w: recOther}
	reqOther.SetPathValue("id", runningJob.ID)
	_, err = s.getExportJob(reqOther)
	if !errors.As(err, &ae) || ae.status != 404 || ae.code != "EXPORT_NOT_FOUND" {
		t.Fatalf("expected 404 EXPORT_NOT_FOUND, got %v", err)
	}

	// Fill remaining queue slots up to maxPendingExports+1, then next submit -> 429 EXPORT_QUEUE_FULL.
	for i := 0; i < maxPendingExports; i++ {
		if _, err := mgr.submit("owner-b", "messages", "acct1", "grp1", "csv", func(ctx context.Context, outPath string) (exportArtifactSpec, error) {
			_ = os.WriteFile(outPath, []byte("ok"), 0o600)
			return exportArtifactSpec{filename: "f.csv", contentType: "text/csv"}, nil
		}); err != nil {
			t.Fatalf("queued submit %d failed: %v", i, err)
		}
	}
	_, err = mgr.submit("owner-c", "messages", "acct1", "grp1", "csv", nil)
	if !errors.As(err, &ae) || ae.status != 429 || ae.code != "EXPORT_QUEUE_FULL" {
		t.Fatalf("expected 429 EXPORT_QUEUE_FULL, got %v", err)
	}

	// Unblock jobs and wait for owner-a's job to finish.
	close(gate)
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		j, ok := mgr.get(runningJob.ID, "owner-a")
		if ok && j.Status == "ready" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	j, ok := mgr.get(runningJob.ID, "owner-a")
	if !ok || j.Status != "ready" || j.Size == nil || *j.Size != 12 {
		t.Fatalf("job did not reach ready state: ok=%v job=%+v", ok, j)
	}
	if _, err := os.Stat(filepath.Join(dir, runningJob.ID+".json")); err != nil {
		t.Fatalf("missing persisted metadata json: %v", err)
	}
	replyAny, err := s.downloadExportFile(req)
	if err != nil {
		t.Fatalf("downloadExportFile failed: %v", err)
	}
	reply, ok := replyAny.(fileReply)
	if !ok || reply.status != 200 || reply.size != 12 {
		t.Fatalf("unexpected fileReply: %#v", replyAny)
	}
	if !strings.Contains(reply.headers["Content-Disposition"], "export.csv") {
		t.Fatalf("unexpected Content-Disposition: %q", reply.headers["Content-Disposition"])
	}
}

func TestExportJobManagerRecoveryAndCleanup(t *testing.T) {
	dir := t.TempDir()
	now := time.Now().UnixMilli()
	expired := now - 1000

	interruptedID := "11111111-1111-4111-8111-111111111111"
	expiredID := "22222222-2222-4222-8222-222222222222"
	orphanID := "33333333-3333-4333-8333-333333333333"

	writeJSON := func(j storedExportJob) {
		data, _ := json.Marshal(j)
		if err := os.WriteFile(filepath.Join(dir, j.ID+".json"), data, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	writeJSON(storedExportJob{
		ID:          interruptedID,
		Kind:        "messages",
		AccountID:   "a1",
		GroupID:     "g1",
		Format:      "csv",
		Status:      "running",
		CreatedAt:   now - 5000,
		OwnerUserID: "u1",
	})
	writeJSON(storedExportJob{
		ID:          expiredID,
		Kind:        "messages",
		AccountID:   "a1",
		GroupID:     "g1",
		Format:      "csv",
		Status:      "ready",
		CreatedAt:   now - 900000000,
		ExpiresAt:   &expired,
		OwnerUserID: "u1",
	})
	_ = os.WriteFile(filepath.Join(dir, expiredID+".bin"), []byte("stale"), 0o600)
	_ = os.WriteFile(filepath.Join(dir, orphanID+".bin"), []byte("orphan"), 0o600)
	_ = os.WriteFile(filepath.Join(dir, "leftover.tmp"), []byte("tmp"), 0o600)
	oldTime := time.Now().Add(-2 * time.Hour)
	_ = os.Chtimes(filepath.Join(dir, orphanID+".bin"), oldTime, oldTime)
	_ = os.Chtimes(filepath.Join(dir, "leftover.tmp"), oldTime, oldTime)

	mgr, err := newExportJobManager(&Server{}, dir)
	if err != nil {
		t.Fatalf("newExportJobManager failed: %v", err)
	}
	defer mgr.Close()

	recovered, ok := mgr.get(interruptedID, "u1")
	if !ok || recovered.Status != "failed" || recovered.ErrorCode == nil || *recovered.ErrorCode != "EXPORT_INTERRUPTED" {
		t.Fatalf("expected failed/EXPORT_INTERRUPTED recovery, got ok=%v job=%+v", ok, recovered)
	}
	for _, gone := range []string{expiredID + ".json", expiredID + ".bin", orphanID + ".bin", "leftover.tmp"} {
		if _, err := os.Stat(filepath.Join(dir, gone)); !os.IsNotExist(err) {
			t.Errorf("expected %s to be cleaned up, stat err=%v", gone, err)
		}
	}
}

func TestDirectExportSlotContentionAndFilenameHelpers(t *testing.T) {
	dir := t.TempDir()
	mgr, err := newExportJobManager(&Server{}, dir)
	if err != nil {
		t.Fatal(err)
	}
	defer mgr.Close()

	s := &Server{exports: mgr, location: time.UTC}
	if !mgr.tryAcquireDirectSlot() {
		t.Fatal("expected initial direct slot acquisition to succeed")
	}
	defer mgr.releaseSlot()

	for _, fn := range []endpoint{s.directExportMessages, s.directExportUser} {
		rec := httptest.NewRecorder()
		req := &request{Request: httptest.NewRequest("GET", "/api/admin/export", nil), owner: "u1", w: rec}
		_, err := fn(req)
		var ae apiError
		if !errors.As(err, &ae) || ae.status != 503 || ae.code != "EXPORT_BUSY" {
			t.Fatalf("expected 503 EXPORT_BUSY, got %v", err)
		}
		if rec.Header().Get("Retry-After") != "5" {
			t.Fatalf("expected Retry-After: 5 header, got %q", rec.Header().Get("Retry-After"))
		}
	}

	shanghai, _ := time.LoadLocation("Asia/Shanghai")
	fromTs, toTs, err := parseCalendarDayRange("2026-01-01", "2026-01-02", shanghai)
	if err != nil || fromTs == nil || toTs == nil || *toTs <= *fromTs {
		t.Fatalf("unexpected parseCalendarDayRange result: %v %v %v", fromTs, toTs, err)
	}
	if _, _, err := parseCalendarDayRange("2026-02-30", "", time.UTC); err == nil {
		t.Fatal("expected invalid calendar date error")
	}
	if _, _, err := parseCalendarDayRange("2026-01-05", "2026-01-01", time.UTC); err == nil {
		t.Fatal("expected from > to error")
	}

	if base := exportFilenameBase("grp-1", "2026-01-01", "2026-01-02", "hello world"); base != "messages_grp-1_keyword_hello_world_2026-01-01_2026-01-02" {
		t.Fatalf("unexpected exportFilenameBase: %q", base)
	}
	if stem := userExportStem("grp/1", "12345", "2026-01-01", ""); stem != "user_12345_grp_1_2026-01-01_now" {
		t.Fatalf("unexpected userExportStem: %q", stem)
	}
	hdrs := exportDownloadHeaders("报告 name.csv", "text/csv; charset=utf-8", map[string]string{"X-Result-Count": "5"})
	if !strings.Contains(hdrs["Content-Disposition"], "filename*=UTF-8''") || !strings.Contains(hdrs["Content-Disposition"], `filename="name.csv"`) || hdrs["X-Result-Count"] != "5" {
		t.Fatalf("unexpected exportDownloadHeaders: %+v", hdrs)
	}
	if uniBase := exportFilenameBase("grp-1", "2026-01-01", "2026-01-02", "测试 报告"); uniBase != "messages_grp-1_keyword_测试_报告_2026-01-01_2026-01-02" {
		t.Fatalf("expected Unicode keyword preserved in exportFilenameBase, got %q", uniBase)
	}
	if fb := asciiFallbackFilename("报告.csv"); fb != "export.csv" {
		t.Fatalf("asciiFallbackFilename = %q, want export.csv", fb)
	}
}

func TestExportJobProgressCancelDeleteAndStructuredErrors(t *testing.T) {
	dir := t.TempDir()
	mgr, err := newExportJobManager(&Server{}, dir)
	if err != nil {
		t.Fatalf("newExportJobManager failed: %v", err)
	}
	defer mgr.Close()

	s := &Server{exports: mgr, location: time.UTC}
	started := make(chan struct{})
	canceledObserved := make(chan struct{})
	params := &exportJobParams{From: "2026-01-01", To: "2026-01-31", Keyword: "test", Locale: "zh-CN"}

	runningJob, err := mgr.submitWithParams("owner-a", "messages", "acct1", "grp1", "csv", params, func(ctx context.Context, outPath string, onProgress func(exporter.Progress)) (exportArtifactSpec, error) {
		pct := 42
		total := 100
		onProgress(exporter.Progress{Stage: "formatting", Processed: 42, Total: &total, BytesWritten: 2048, Percent: &pct})
		close(started)
		<-ctx.Done()
		close(canceledObserved)
		return exportArtifactSpec{}, ctx.Err()
	})
	if err != nil {
		t.Fatalf("submitWithParams failed: %v", err)
	}
	<-started

	// Live progress and params are exposed on get().
	live, ok := mgr.get(runningJob.ID, "owner-a")
	if !ok || live.Status != "running" || live.StartedAt == nil || live.Progress == nil || live.Progress.Stage != "formatting" || live.Progress.Processed != 42 || live.Params == nil || live.Params.Keyword != "test" {
		t.Fatalf("unexpected live progress snapshot: ok=%v job=%+v", ok, live)
	}

	// Queue a second job and cancel it while queued.
	queuedJob, err := mgr.submitWithParams("owner-a", "messages", "acct1", "grp1", "json", params, func(ctx context.Context, outPath string, _ func(exporter.Progress)) (exportArtifactSpec, error) {
		t.Error("canceled queued job should never execute")
		return exportArtifactSpec{}, nil
	})
	if err != nil {
		t.Fatalf("queued submit failed: %v", err)
	}
	cancelQueuedReq := &request{Request: httptest.NewRequest("POST", "/api/admin/export/jobs/"+queuedJob.ID+"/cancel", nil), owner: "owner-a", w: httptest.NewRecorder()}
	cancelQueuedReq.SetPathValue("id", queuedJob.ID)
	cancelQueuedRes, err := s.cancelAdminExportJob(cancelQueuedReq)
	if err != nil {
		t.Fatalf("cancel queued job failed: %v", err)
	}
	cqJob := cancelQueuedRes.(object)["job"].(publicExportJob)
	if cqJob.Status != "canceled" || cqJob.ErrorCode == nil || *cqJob.ErrorCode != "EXPORT_CANCELED" {
		t.Fatalf("expected canceled queued job, got %+v", cqJob)
	}

	// Cancel running job; runner ctx must cancel immediately.
	cancelRunReq := &request{Request: httptest.NewRequest("POST", "/api/admin/export/jobs/"+runningJob.ID+"/cancel", nil), owner: "owner-a", w: httptest.NewRecorder()}
	cancelRunReq.SetPathValue("id", runningJob.ID)
	cancelRunRes, err := s.cancelAdminExportJob(cancelRunReq)
	if err != nil {
		t.Fatalf("cancel running job failed: %v", err)
	}
	if crJob := cancelRunRes.(object)["job"].(publicExportJob); crJob.Status != "canceled" {
		t.Fatalf("expected running job cancel response status=canceled, got %+v", crJob)
	}
	select {
	case <-canceledObserved:
	case <-time.After(2 * time.Second):
		t.Fatal("running export runner did not observe context cancellation")
	}

	// Idempotent cancel on already canceled job returns 200.
	if _, err := s.cancelAdminExportJob(cancelRunReq); err != nil {
		t.Fatalf("expected idempotent cancel to succeed, got %v", err)
	}

	// Owner isolation on delete -> 404.
	delOtherReq := &request{Request: httptest.NewRequest("DELETE", "/api/admin/export/jobs/"+queuedJob.ID, nil), owner: "owner-b", w: httptest.NewRecorder()}
	delOtherReq.SetPathValue("id", queuedJob.ID)
	var ae apiError
	if _, err := s.deleteAdminExportJob(delOtherReq); !errors.As(err, &ae) || ae.status != 404 {
		t.Fatalf("expected 404 deleting other owner's job, got %v", err)
	}

	// Delete own job removes metadata from memory and disk.
	delReq := &request{Request: httptest.NewRequest("DELETE", "/api/admin/export/jobs/"+queuedJob.ID, nil), owner: "owner-a", w: httptest.NewRecorder()}
	delReq.SetPathValue("id", queuedJob.ID)
	delRes, err := s.deleteAdminExportJob(delReq)
	if err != nil {
		t.Fatalf("deleteAdminExportJob failed: %v", err)
	}
	if delMap := delRes.(object); delMap["ok"] != true || delMap["id"] != queuedJob.ID {
		t.Fatalf("unexpected delete response: %+v", delRes)
	}
	if _, ok := mgr.get(queuedJob.ID, "owner-a"); ok {
		t.Fatal("deleted job still returned by mgr.get")
	}
	if _, err := os.Stat(filepath.Join(dir, queuedJob.ID+".json")); !os.IsNotExist(err) {
		t.Fatalf("deleted job metadata file still exists: %v", err)
	}

	// Structured error classification for too-large / timeout / no-messages.
	errCases := []struct {
		err        error
		wantStatus string
		wantCode   string
	}{
		{exporter.ErrExportTooLarge, "failed", "EXPORT_TOO_LARGE"},
		{context.DeadlineExceeded, "failed", "EXPORT_TIMEOUT"},
		{exporter.ErrNoMessages, "failed", "NO_MESSAGES"},
		{errors.New("boom"), "failed", "EXPORT_FAILED"},
	}
	for _, tc := range errCases {
		j, err := mgr.submit("owner-err", "messages", "acct1", "grp1", "csv", func(ctx context.Context, outPath string) (exportArtifactSpec, error) {
			return exportArtifactSpec{}, tc.err
		})
		if err != nil {
			t.Fatalf("submit errCase failed: %v", err)
		}
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			cur, ok := mgr.get(j.ID, "owner-err")
			if ok && cur.Status == tc.wantStatus {
				if cur.ErrorCode == nil || *cur.ErrorCode != tc.wantCode || cur.ErrorMessage == nil || *cur.ErrorMessage == "" {
					t.Fatalf("err=%v got code=%v msg=%v, want %s", tc.err, cur.ErrorCode, cur.ErrorMessage, tc.wantCode)
				}
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
}

func TestExportDownloadRangeETagAndContextCanceledGuard(t *testing.T) {
	dir := t.TempDir()
	mgr, err := newExportJobManager(&Server{}, dir)
	if err != nil {
		t.Fatal(err)
	}
	defer mgr.Close()

	job, err := mgr.submit("owner-a", "messages", "acct1", "grp1", "csv", func(ctx context.Context, outPath string) (exportArtifactSpec, error) {
		if err := os.WriteFile(outPath, []byte("0123456789abcdef"), 0o600); err != nil {
			return exportArtifactSpec{}, err
		}
		return exportArtifactSpec{
			filename:    "报告.csv",
			contentType: "text/csv; charset=utf-8",
			result:      exportJobResult{MessageCount: 1},
		}, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if j, ok := mgr.get(job.ID, "owner-a"); ok && j.Status == "ready" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	s := &Server{exports: mgr, location: time.UTC}
	req := &request{Request: httptest.NewRequest("GET", "/api/admin/export/jobs/"+job.ID+"/download", nil), owner: "owner-a", w: httptest.NewRecorder()}
	req.SetPathValue("id", job.ID)
	replyAny, err := s.downloadAdminExportJob(req)
	if err != nil {
		t.Fatalf("downloadAdminExportJob failed: %v", err)
	}
	reply := replyAny.(fileReply)
	etag := reply.headers["ETag"]
	if etag == "" || reply.modTime.IsZero() {
		t.Fatalf("expected ETag and modTime on ready download fileReply: %+v", reply)
	}

	// Serve via http.ServeContent (same path as server.go) and verify Range + 304 ETag.
	serveFile := func(httpReq *http.Request) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		f, openErr := os.Open(reply.path)
		if openErr != nil {
			t.Fatal(openErr)
		}
		defer f.Close()
		for k, v := range reply.headers {
			rec.Header().Set(k, v)
		}
		http.ServeContent(rec, httpReq, "", reply.modTime, f)
		return rec
	}

	rangeReq := httptest.NewRequest("GET", "/download", nil)
	rangeReq.Header.Set("Range", "bytes=0-4")
	rangeRec := serveFile(rangeReq)
	if rangeRec.Code != http.StatusPartialContent || rangeRec.Body.String() != "01234" {
		t.Fatalf("expected 206 Partial Content '01234', got status=%d body=%q", rangeRec.Code, rangeRec.Body.String())
	}

	condReq := httptest.NewRequest("GET", "/download", nil)
	condReq.Header.Set("If-None-Match", etag)
	condRec := serveFile(condReq)
	if condRec.Code != http.StatusNotModified {
		t.Fatalf("expected 304 Not Modified for matching ETag, got %d", condRec.Code)
	}

	// Verify in-memory versioned snapshot reflects jobs without disk scan.
	v1, snap := mgr.snapshotForOwner("owner-a")
	if v1 == 0 || len(snap) != 1 || snap[0].ID != job.ID {
		t.Fatalf("unexpected snapshotForOwner: ver=%d snap=%+v", v1, snap)
	}

	// Retry guards: ready job -> 409, legacy failed job without params -> 400.
	retryReq := &request{Request: httptest.NewRequest("POST", "/api/admin/export/jobs/"+job.ID+"/retry", nil), owner: "owner-a", w: httptest.NewRecorder()}
	retryReq.SetPathValue("id", job.ID)
	var ae apiError
	if _, err := s.retryAdminExportJob(retryReq); !errors.As(err, &ae) || ae.status != 409 || ae.code != "EXPORT_NOT_RETRYABLE" {
		t.Fatalf("expected 409 EXPORT_NOT_RETRYABLE for ready job, got %v", err)
	}

	failedJob, err := mgr.submit("owner-a", "messages", "acct1", "grp1", "csv", func(ctx context.Context, outPath string) (exportArtifactSpec, error) {
		return exportArtifactSpec{}, errors.New("boom")
	})
	if err != nil {
		t.Fatal(err)
	}
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if j, ok := mgr.get(failedJob.ID, "owner-a"); ok && j.Status == "failed" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	retryFailedReq := &request{Request: httptest.NewRequest("POST", "/api/admin/export/jobs/"+failedJob.ID+"/retry", nil), owner: "owner-a", w: httptest.NewRecorder()}
	retryFailedReq.SetPathValue("id", failedJob.ID)
	if _, err := s.retryAdminExportJob(retryFailedReq); !errors.As(err, &ae) || ae.status != 400 || ae.code != "EXPORT_PARAMS_MISSING" {
		t.Fatalf("expected 400 EXPORT_PARAMS_MISSING for legacy job without params, got %v", err)
	}

	// Expired jobs must not block maxExportsPerOwner quota before background cleanup runs.
	past := time.Now().UnixMilli() - 1000
	mgr.mu.Lock()
	for i := 0; i < maxExportsPerOwner; i++ {
		id := "expired-" + strings.Repeat("0", 3) + string(rune('a'+i%26)) + string(rune('0'+i/26))
		mgr.jobs[id] = &storedExportJob{
			ID:          id,
			Kind:        "messages",
			AccountID:   "acct1",
			GroupID:     "grp1",
			Format:      "csv",
			Status:      "ready",
			CreatedAt:   past - 5000,
			ExpiresAt:   &past,
			OwnerUserID: "owner-expired",
		}
	}
	mgr.mu.Unlock()
	if _, err := mgr.submit("owner-expired", "messages", "acct1", "grp1", "csv", func(ctx context.Context, outPath string) (exportArtifactSpec, error) {
		_ = os.WriteFile(outPath, []byte("ok"), 0o600)
		return exportArtifactSpec{filename: "ok.csv", contentType: "text/csv"}, nil
	}); err != nil {
		t.Fatalf("expired jobs should not block new submit, got %v", err)
	}
}

func TestCancelThenDeleteActiveJobDoesNotResurrectMetadataAndPanicReleasesSlot(t *testing.T) {
	dir := t.TempDir()
	mgr, err := newExportJobManager(&Server{}, dir)
	if err != nil {
		t.Fatal(err)
	}
	defer mgr.Close()

	entered := make(chan struct{})
	release := make(chan struct{})
	exited := make(chan struct{})
	job, err := mgr.submit("owner-a", "messages", "acct1", "grp1", "csv", func(ctx context.Context, outPath string) (exportArtifactSpec, error) {
		close(entered)
		<-release
		close(exited)
		return exportArtifactSpec{}, ctx.Err()
	})
	if err != nil {
		t.Fatal(err)
	}
	<-entered

	// Cancel running job (status -> canceled while drain is still inside runner), then immediately delete it.
	if _, err := mgr.cancel(job.ID, "owner-a"); err != nil {
		t.Fatalf("cancel failed: %v", err)
	}
	if err := mgr.deleteJob(job.ID, "owner-a"); err != nil {
		t.Fatalf("deleteJob failed: %v", err)
	}
	close(release)
	<-exited

	// Wait for drain to finish unwinding and verify <id>.json and <id>.bin were NOT resurrected.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		mgr.mu.Lock()
		active := mgr.activeJobID
		mgr.mu.Unlock()
		if active == "" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if _, err := os.Stat(mgr.metadataPath(job.ID)); !os.IsNotExist(err) {
		t.Fatalf("deleted job metadata was resurrected on disk: stat err=%v", err)
	}
	if _, err := os.Stat(mgr.artifactPath(job.ID)); !os.IsNotExist(err) {
		t.Fatalf("deleted job artifact still exists on disk: stat err=%v", err)
	}

	// Verify executeRunner releases slotCh even if runner panics.
	func() {
		defer func() {
			if r := recover(); r == nil {
				t.Fatal("expected panic from runner")
			}
		}()
		ctx, cancel := context.WithCancel(context.Background())
		_, _ = mgr.executeRunner(ctx, cancel, "panic-id", filepath.Join(dir, "panic.bin"), func(context.Context, string, func(exporter.Progress)) (exportArtifactSpec, error) {
			panic("runner boom")
		})
	}()
	if !mgr.tryAcquireDirectSlot() {
		t.Fatal("slotCh leaked after runner panic")
	}
	mgr.releaseSlot()
}
