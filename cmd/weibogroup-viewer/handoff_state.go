package main

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"gorm.io/gorm"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"time"
	"weibogroup/internal/models"
	"weibogroup/internal/viewer"
	"weibogroup/internal/workerconfig"
)

const handoffDir = "/tmp/weibogroup-viewer-handoff"

// One statement uses one actual application connection, including its role and
// search_path. Table OIDs disambiguate schemas even when their names look alike.
// Implicit pg_temp namespaces are connection-local migration residue; exclude
// them from the schema list. Resolved table OIDs still detect temporary shadows.
const handoffQuery = viewer.ApprovedStoreQuery

type handoffReport struct {
	Redis         *viewer.RedisBinding `json:"redis"`
	Version       int                  `json:"version"`
	Instance      string               `json:"instance"`
	Mode          string               `json:"mode"`
	Phase         string               `json:"phase"`
	Target        json.RawMessage      `json:"target"`
	Unsettled     int64                `json:"unsettled"`
	SendUnsettled int64                `json:"sendUnsettled"`
}

type handoffState struct {
	cfg      workerconfig.Application
	redis    *viewer.RedisBinding
	dir      string
	pool     *sql.DB
	orm      *gorm.DB
	instance string
	mode     string
	control  *http.Server
}

func queryHandoffTarget(ctx context.Context, orm *gorm.DB) (json.RawMessage, int64, error) {
	dbOidSub := orm.Session(&gorm.Session{NewDB: true}).
		Table("pg_database").
		Select("oid").
		Where("datname = current_database()")
	unsettledSub := orm.Session(&gorm.Session{NewDB: true}).
		Model(&models.ViewerAccountPurge{}).
		Select("count(*)").
		Where("NOT settled")
	var row struct {
		Target    json.RawMessage `gorm:"column:target"`
		Unsettled int64           `gorm:"column:unsettled"`
	}
	err := orm.WithContext(ctx).
		Table("pg_class c").
		Joins("JOIN pg_namespace n ON n.oid = c.relnamespace").
		Where("c.oid = 'viewer_account_purges'::regclass").
		Select(
			"jsonb_build_array(inet_server_addr()::text, inet_server_port(), current_database(), (?), session_user, current_user, current_setting('search_path'), current_schemas(false), 'accounts'::regclass::oid, 'viewer_account_instances'::regclass::oid, c.oid, n.nspname) AS target, (?) AS unsettled",
			dbOidSub, unsettledSub,
		).
		Take(&row).Error
	if err != nil {
		return nil, 0, err
	}
	return row.Target, row.Unsettled, nil
}

func (s *handoffState) report(phase string) (handoffReport, error) {
	r := handoffReport{Version: 1, Instance: s.instance, Mode: s.mode, Phase: phase}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	current, err := viewer.InspectRedisBinding(ctx, s.cfg)
	if err != nil || s.redis == nil || *current != *s.redis {
		return r, errors.New("original Redis binding is unavailable or changed; restore the protected native entry")
	}
	r.Redis = current
	r.Target, r.Unsettled, err = queryHandoffTarget(ctx, s.orm)
	if err != nil {
		return r, errors.New("handoff database check failed (connection details withheld)")
	}
	// The previous application can read the additive schema, but cannot settle
	// accepted/uncertain sends. Keep the existing preflight/final gate closed
	// until their provider outcome has been reconciled. Older 0089 databases
	// remain readable by this guard without running a migration in legacy mode.
	var receipts sql.NullString
	if err := s.orm.WithContext(ctx).Table("(SELECT 1) AS _").Select("to_regclass('viewer_send_receipts')::text").Scan(&receipts).Error; err != nil {
		return r, errors.New("handoff send receipt check failed")
	}
	if receipts.Valid {
		if err := s.orm.WithContext(ctx).Model(&models.ViewerSendReceipt{}).Where("state IN ?", []string{"accepted", "unknown"}).Count(&r.SendUnsettled).Error; err != nil {
			return r, errors.New("handoff send receipt check failed")
		}
		r.Unsettled += r.SendUnsettled
	}
	return r, nil
}

func startHandoffState(dir, mode string, pool *sql.DB, cfg workerconfig.Application) (*handoffState, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, errors.New("cannot create private handoff directory")
	}
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() || info.Mode().Perm() != 0700 {
		return nil, errors.New("handoff directory must be private (0700)")
	}
	// A restarted container must not reuse a previous run's final proof.
	for _, name := range []string{"final.json", "control.sock"} {
		if err := os.Remove(filepath.Join(dir, name)); err != nil && !os.IsNotExist(err) {
			return nil, errors.New("cannot clear previous handoff state")
		}
	}
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return nil, err
	}
	probeCtx, stop := context.WithTimeout(context.Background(), 10*time.Second)
	binding, _ := viewer.InspectRedisBinding(probeCtx, cfg)
	stop()
	orm, err := workerconfig.OpenGorm(pool)
	if err != nil {
		return nil, errors.New("cannot open handoff ORM")
	}
	s := &handoffState{cfg: cfg, redis: binding, dir: dir, pool: pool, orm: orm, instance: hex.EncodeToString(nonce[:]), mode: mode}
	listener, err := net.Listen("unix", filepath.Join(dir, "control.sock"))
	if err != nil {
		return nil, errors.New("cannot open private handoff control socket")
	}
	s.control = &http.Server{ReadHeaderTimeout: 5 * time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/status" {
			http.NotFound(w, r)
			return
		}
		state, err := s.report("serving")
		if err != nil {
			http.Error(w, "handoff database check failed", http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(state)
	})}
	go s.control.Serve(listener)
	return s, nil
}

// Called only after the public HTTP server has stopped accepting and all its
// handlers have finished writing responses. No new original writer can enter
// between this query and process exit.
func (s *handoffState) finish() error {
	if err := s.control.Shutdown(context.Background()); err != nil {
		return err
	}
	r, err := s.report("drained")
	if err != nil {
		return err
	}
	data, err := json.Marshal(r)
	if err != nil {
		return err
	}
	f, err := os.OpenFile(filepath.Join(s.dir, "final.tmp"), os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0600)
	if err != nil {
		return errors.New("cannot write final handoff state")
	}
	_, err = f.Write(data)
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err == nil {
		err = closeErr
	}
	if err != nil {
		return errors.New("cannot persist final handoff state")
	}
	return os.Rename(filepath.Join(s.dir, "final.tmp"), filepath.Join(s.dir, "final.json"))
}

func readHandoffState(dir string) error {
	transport := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", filepath.Join(dir, "control.sock"))
	}}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, Timeout: 12 * time.Second}
	r, err := client.Get("http://local/status")
	if err != nil {
		return errors.New("running Viewer has no usable handoff control socket")
	}
	defer r.Body.Close()
	if r.StatusCode != http.StatusOK {
		return errors.New("running Viewer could not check its effective database")
	}
	_, err = io.Copy(os.Stdout, io.LimitReader(r.Body, 16384))
	return err
}
