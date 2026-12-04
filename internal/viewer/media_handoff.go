package viewer

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/redis/go-redis/v9"
	"weibogroup/internal/workerconfig"
)

const mediaGenerationLock = `hashtextextended(current_database()||':'||current_schema()||':viewer-media-generation',739032)`

func mediaScope(ctx context.Context, db *sql.DB) (string, error) {
	var scope string
	err := db.QueryRowContext(ctx, `select current_database()||':'||current_schema()`).Scan(&scope)
	return "proxy_cache_generation:" + digest(scope), err
}

const openMediaGeneration = `
local current=redis.call('GET',KEYS[1])
if not current or string.sub(current,1,7)=='legacy:' or string.sub(current,1,9)=='retiring:' then
 current=ARGV[1];redis.call('SET',KEYS[1],current)
end
return current`
const beginMediaRetirement = `
local raw=redis.call('GET',KEYS[2])
if raw then
 local prior=cjson.decode(raw)
 if prior.operation==ARGV[1] and (redis.call('GET',KEYS[1])==prior.generation or (prior.complete and redis.call('GET',KEYS[1])==prior.legacy)) then
  if prior.complete then
   prior.generation=ARGV[2];prior.complete=false;prior.phase='verify';redis.call('SET',KEYS[1],ARGV[2])
  end
  if prior.phase=='verify' then prior.cursor=cjson.null;prior.count=0 end
  prior.attempt=ARGV[4];raw=cjson.encode(prior);redis.call('SET',KEYS[2],raw)
  return raw
 end
end
local state=cjson.encode({operation=ARGV[1],generation=ARGV[2],legacy=ARGV[3],cursor=cjson.null,count=0,complete=false,phase="seal",attempt=ARGV[4]})
redis.call('SET',KEYS[1],ARGV[2]);redis.call('SET',KEYS[2],state);return state`
const sealMediaBatch = `
if redis.call('GET',KEYS[1])~=ARGV[1] or redis.call('GET',KEYS[2])~=ARGV[2] then return 0 end
for i=3,#KEYS,2 do
 if redis.call('GET',KEYS[i])~=ARGV[3] then redis.call('SET',KEYS[i],ARGV[3]);redis.call('DEL',KEYS[i+1]) end
end
redis.call('SET',KEYS[2],ARGV[4]);return 1`
const finishMediaRetirement = `
if redis.call('GET',KEYS[1])~=ARGV[1] or redis.call('GET',KEYS[2])~=ARGV[2] then return 0 end
redis.call('SET',KEYS[1],ARGV[3]);redis.call('SET',KEYS[2],ARGV[4]);return 1`

type mediaRetirement struct {
	Attempt    string  `json:"attempt"`
	Phase      string  `json:"phase"`
	Operation  string  `json:"operation"`
	Generation string  `json:"generation"`
	Legacy     string  `json:"legacy"`
	Cursor     *string `json:"cursor"`
	Count      int     `json:"count"`
	Complete   bool    `json:"complete"`
}

// A separate one-connection pool holds the process lease without consuming the
// application pool. Handoff takes the exclusive counterpart after HTTP drain.
func (m *mediaProxy) joinGeneration(cfg workerconfig.Application) error {
	if m.cache == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	db, err := workerconfig.OpenDB(cfg.DatabaseURL, "viewer-media-lease")
	if err != nil {
		return err
	}
	db.SetMaxOpenConns(1)
	m.lease = db
	m.generationKey, err = mediaScope(ctx, db)
	if err != nil {
		return err
	}
	m.leaseConn, err = db.Conn(ctx)
	if err != nil {
		return err
	}
	var acquired bool
	if err = m.leaseConn.QueryRowContext(ctx, `select pg_try_advisory_lock_shared(`+mediaGenerationLock+`)`).Scan(&acquired); err != nil || !acquired {
		return errors.New("media handoff is in progress")
	}
	deadline, stop := context.WithTimeout(ctx, m.cacheTimeout)
	defer stop()
	m.generation, err = m.cache.Eval(deadline, openMediaGeneration, []string{m.generationKey}, "native:"+uuid.NewString()).Text()
	if err != nil || !strings.HasPrefix(m.generation, "native:") {
		return errors.New("media generation cannot be opened")
	}
	return nil
}

// Called by the candidate container before admission stops (checkOnly), and
// again after all original HTTP writers have drained (exclusive retirement).
// It never applies a migration or starts a listener/provider request.
func CheckMediaHandoff(ctx context.Context, cfg workerconfig.Application, checkOnly bool, operation string) error {
	control, stopControl := context.WithTimeout(ctx, 10*time.Second)
	defer stopControl()
	if cfg.RedisURL == "" {
		fmt.Println("media handoff: Redis disabled")
		return nil
	}
	db, err := workerconfig.OpenDB(cfg.DatabaseURL, "viewer-media-handoff")
	if err != nil {
		return err
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	m := newMediaProxy()
	if err = m.configureCache(cfg); err != nil {
		return err
	}
	defer m.cache.Close()
	key, err := mediaScope(control, db)
	if err != nil {
		return errors.New("media handoff database scope unavailable")
	}
	if err = m.cache.Ping(control).Err(); err != nil {
		return errors.New("media handoff Redis unavailable")
	}
	policy, err := m.cache.ConfigGet(control, "maxmemory-policy").Result()
	if err != nil || policy["maxmemory-policy"] != "noeviction" {
		return errors.New("media handoff requires verified Redis noeviction policy")
	}
	if checkOnly {
		fmt.Println("media handoff: scope verified " + key)
		return nil
	}
	lease, err := db.Conn(control)
	if err != nil {
		return err
	}
	defer lease.Close()
	var acquired bool
	if err = lease.QueryRowContext(control, `select pg_try_advisory_lock(`+mediaGenerationLock+`)`).Scan(&acquired); err != nil || !acquired {
		return errors.New("media writers are still active; legacy refresh must remain closed")
	}
	// PG-only producers (e.g. collector avatar prefetch) do not own the Go
	// media lease. Freeze their writes during each attempt as well.
	tx, err := lease.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(control, `lock table proxy_cache in share mode`); err != nil {
		return errors.New("media archive cannot be stabilized")
	}
	if operation == "" {
		operation = uuid.NewString()
	}
	nonce := uuid.NewString()
	checkpoint := key + ":retirement"
	step, cancel := context.WithTimeout(ctx, 10*time.Second)
	raw, err := m.cache.Eval(step, beginMediaRetirement, []string{key, checkpoint}, operation, "retiring:"+nonce, "legacy:"+nonce, uuid.NewString()).Text()
	cancel()
	if err != nil {
		return errors.New("media retirement checkpoint unavailable")
	}
	var state mediaRetirement
	if json.Unmarshal([]byte(raw), &state) != nil {
		return errors.New("invalid media retirement checkpoint")
	}
	if state.Phase == "" {
		state.Phase = "seal"
	}
	// One bounded SQL page and one atomic Redis batch per step. The checkpoint
	// advances with its fences, so a lost response replays no destructive work.
	for !state.Complete {
		step, cancel = context.WithTimeout(ctx, 10*time.Second)
		rows, err := tx.QueryContext(step, `select cache_key from proxy_cache where ($1::text is null or cache_key>$1) order by cache_key limit 128`, state.Cursor)
		if err != nil {
			cancel()
			return errors.New("media retirement page unavailable")
		}
		keys := []string{key, checkpoint}
		last := ""
		count := 0
		size := 0
		for rows.Next() {
			var cacheKey string
			if err = rows.Scan(&cacheKey); err != nil {
				break
			}
			keys = append(keys, "proxy_cache_fence:"+cacheKey, "proxy_cache:"+cacheKey)
			last = cacheKey
			count++
			size += len(cacheKey) * 2
			if size >= 256*1024 {
				break
			}
		}
		if err == nil {
			err = rows.Err()
		}
		rows.Close()
		if err != nil {
			cancel()
			return errors.New("media retirement page unreadable")
		}
		next := state
		script := sealMediaBatch
		if count == 0 {
			if state.Phase == "seal" {
				// Recovery may have added keys before the saved cursor. A
				// complete, idempotent verification pass covers the locked
				// current archive before publishing legacy admission.
				next.Phase = "verify"
				next.Cursor = nil
				next.Count = 0
			} else {
				next.Complete = true
				script = finishMediaRetirement
			}
		} else {
			next.Cursor = &last
			next.Count += count
		}
		saved := string(jsonBytes(next))
		applied, err := m.cache.Eval(step, script, keys, state.Generation, raw, state.Legacy, saved).Int()
		cancel()
		if err != nil || applied != 1 {
			return errors.New("media retirement interrupted; retry the same stopped handoff to resume")
		}
		raw = saved
		state = next
	}
	fmt.Printf("media handoff: retired generation=%s sealed_keys=%d scope=%s operation=%s complete=true\n", state.Legacy, state.Count, key, state.Operation)
	return nil
}

// A legacy public entry must retain the verified generation. Bare overlay
// startup or lost Redis metadata is not proof of a completed handoff.
func (s *Server) SetLegacyMediaGuard(cfg workerconfig.Application) error {
	if cfg.RedisURL == "" {
		return nil
	}
	m := newMediaProxy()
	s.legacyMedia = m
	if err := m.configureCache(cfg); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	var err error
	m.lease, err = workerconfig.OpenDB(cfg.DatabaseURL, "viewer-legacy-media-lease")
	if err != nil {
		return err
	}
	m.lease.SetMaxOpenConns(1)
	m.generationKey, err = mediaScope(ctx, m.lease)
	if err != nil {
		return err
	}
	m.leaseConn, err = m.lease.Conn(ctx)
	if err != nil {
		return err
	}
	var acquired bool
	if err = m.leaseConn.QueryRowContext(ctx, `select pg_try_advisory_lock(`+mediaGenerationLock+`)`).Scan(&acquired); err != nil || !acquired {
		return errors.New("active media writers prevent legacy entry")
	}
	m.generation, err = m.cache.Get(ctx, m.generationKey).Result()
	if errors.Is(err, redis.Nil) {
		m.generation = ""
		return nil
	}
	if err != nil {
		return errors.New("legacy media generation unavailable")
	}
	if !strings.HasPrefix(m.generation, "legacy:") {
		m.generation = ""
	}
	return nil
}

func (s *Server) guardLegacyMedia(w http.ResponseWriter, r *http.Request) bool {
	if s.legacyMedia == nil {
		return false
	}
	switch r.URL.Path {
	case "/api/ui/assets/proxy", "/api/v1/messages/image":
	default:
		return false
	}
	m := s.legacyMedia
	ctx, cancel := context.WithTimeout(r.Context(), m.cacheTimeout)
	defer cancel()
	current, err := m.cache.Get(ctx, m.generationKey).Result()
	if err != nil || m.generation == "" || current != m.generation || m.leaseConn.PingContext(ctx) != nil {
		send(w, 503, object{"code": "MEDIA_HANDOFF_UNCONFIRMED", "error": "Shared media cache handoff is not confirmed"})
		return true
	}
	req := &request{Request: r, routeMethod: "GET", q: viewerQuery(r.URL), w: w}
	_, err = s.authorize(req)
	var keys []string
	if err == nil {
		c, ok := s.schemas["GET "+r.URL.Path]
		if !ok {
			err = errors.New("missing media guard schema")
		} else {
			err = c.validate(req)
		}
	}
	if err == nil && r.URL.Path == "/api/ui/assets/proxy" {
		var owned bool
		err = s.db.QueryRowContext(ctx, `select exists(select 1 from accounts where account_id=$1 and owner_user_id=$2)`, req.q.Get("accountId"), req.owner).Scan(&owned)
		if err == nil && !owned {
			err = accountMissing
		}
		if err == nil {
			if _, err = mediaURL(req.q.Get("url")); err == nil {
				keys = append(keys, cacheKey(req.q.Get("url"), req.q.Get("accountId")))
			}
		}
	} else if err == nil {
		binding := object{}
		for _, name := range []string{"accountId", "groupId", "messageId", "assetType", "assetKey"} {
			binding[name] = req.q.Get(name)
		}
		var assets []object
		assets, err = s.assets(req, []object{binding}, true)
		if err == nil && len(assets) > 0 {
			for _, source := range archivedImages(assets[0]) {
				keys = append(keys, cacheKey(source.url, req.q.Get("accountId")))
			}
		}
	}
	if err != nil {
		ae := apiError{503, "MEDIA_HANDOFF_UNCONFIRMED", "Media cache key cannot be verified"}
		errors.As(err, &ae)
		send(w, ae.status, object{"code": ae.code, "error": ae.message})
		return true
	}
	for _, key := range keys {
		// Cover a first invalidation which timed out before its fence/PG row
		// existed at retirement. Only the first request in this generation
		// invalidates L1; subsequent legacy cache hits retain their hot value.
		sealed, err := m.cache.Eval(ctx, `if redis.call('GET',KEYS[1])~=ARGV[1] then return 0 end
if redis.call('GET',KEYS[2])~=ARGV[1] then redis.call('SET',KEYS[2],ARGV[1]);redis.call('DEL',KEYS[3]) end
return 1`, []string{m.generationKey, "proxy_cache_fence:" + key, "proxy_cache:" + key}, m.generation).Int()
		if err != nil || sealed != 1 {
			send(w, 503, object{"code": "MEDIA_HANDOFF_UNCONFIRMED", "error": "Media cache barrier is unavailable"})
			return true
		}
	}
	return false
}
