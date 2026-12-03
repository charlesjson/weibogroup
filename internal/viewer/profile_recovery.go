package viewer

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/lib/pq"
)

// A marker is synced before the old profile is renamed. Its sibling tombstone
// keeps the released Viewer's naming convention. No credentials are journaled.
const markerPrefix = ".wg-purge-"

type removal struct {
	ID          string
	XID         string
	DatabaseOID uint32
	RowVersion  string
	Account     string
	Owner       string
	Path        string // relative to profilesRootDir
	Stamp       int64
}

func markerFilename(name string) bool {
	name = strings.TrimSuffix(name, ".tmp")
	id, ok := strings.CutPrefix(name, markerPrefix)
	if !ok {
		return false
	}
	id, ok = strings.CutSuffix(id, ".json")
	return ok && len(id) == 36 && uuid.Validate(id) == nil
}
func isRecoveryPath(name string) bool {
	if markerFilename(name) {
		return true
	}
	i := strings.LastIndex(name, ".deleting-")
	if i < 0 {
		return false
	}
	stamp, id, ok := strings.Cut(name[i+len(".deleting-"):], "-")
	_, err := strconv.ParseInt(stamp, 10, 64)
	return ok && err == nil && uuid.Validate(id) == nil
}

func (m removal) marker() string { return markerPrefix + m.ID + ".json" }
func (m removal) hidden() string {
	return m.Path + ".deleting-" + strconv.FormatInt(m.Stamp, 10) + "-" + m.ID
}
func (m removal) valid(filename string) bool {
	xid, err := strconv.ParseUint(m.XID, 10, 64)
	_, verErr := strconv.ParseUint(m.RowVersion, 10, 32)
	return uuid.Validate(m.ID) == nil && m.marker() == filename && err == nil && xid != 0 && m.DatabaseOID != 0 && verErr == nil && m.Stamp > 0 && m.Owner != "" && m.Account != "" && filepath.IsLocal(m.Path) && m.Path != "." && filepath.Clean(m.Path) == m.Path
}
func syncDir(root *os.Root, dir string) error {
	f, err := root.Open(dir)
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Sync()
}
func (m removal) save(root *os.Root) error {
	tmp := m.marker() + ".tmp"
	f, err := root.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	defer root.Remove(tmp)
	err = json.NewEncoder(f).Encode(m)
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	if err = root.Rename(tmp, m.marker()); err != nil {
		return err
	}
	return syncDir(root, ".")
}

type purgeOutcome string

const (
	uncertain purgeOutcome = ""
	aborted   purgeOutcome = "aborted"
	committed purgeOutcome = "committed"
)

var pendingProfile = apiError{503, "PROFILE_RECOVERY_PENDING", "Profile recovery is pending; retry the account operation"}

func commitOutcome(err error) purgeOutcome {
	if err == nil {
		return committed
	}
	var pg *pq.Error
	if errors.Is(err, pq.ErrInFailedTransaction) || errors.As(err, &pg) && pg.Severity == "ERROR" && pg.Code.Class() != "08" && pg.Code != "40003" {
		return aborted
	}
	return uncertain
}

// Never touch the live name for a committed delete. An aborted delete may
// restore only to an absent name for the original locked account row. xmin
// prevents attaching a previous owner's data to a replacement row even when
// account ID, owner and profile path are all reused.
func (s *Server) settleRemoval(ctx context.Context, root *os.Root, m removal, outcome purgeOutcome) (purgeOutcome, error) {
	if outcome == committed {
		return outcome, m.finish(root, true)
	}
	err := transaction(ctx, s.db, func(tx *sql.Tx) error {
		if outcome == uncertain {
			var status sql.NullString
			if err := tx.QueryRowContext(ctx, "select pg_xact_status($1::xid8) from pg_database where datname=current_database() and oid=$2", m.XID, m.DatabaseOID).Scan(&status); err != nil {
				return err
			}
			switch purgeOutcome(status.String) {
			case committed:
				outcome = committed
				return m.finish(root, true)
			case aborted:
				outcome = aborted
			default:
				return pendingProfile
			}
		}
		var owner, profile, version string
		err := tx.QueryRowContext(ctx, "select owner_user_id,profile_dir,xmin::text from accounts where account_id=$1 for update", m.Account).Scan(&owner, &profile, &version)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		target := filepath.Join(root.Name(), m.Path)
		if _, err := tx.ExecContext(ctx, "select pg_advisory_xact_lock(hashtext($1))", "weibogroup:profile:"+target); err != nil {
			return err
		}
		if _, err := root.Lstat(m.hidden()); errors.Is(err, os.ErrNotExist) {
			return m.finish(root, false)
		} else if err != nil {
			return err
		}
		live, err := filepath.Abs(profile)
		if err != nil {
			return err
		}
		if owner != m.Owner || version != m.RowVersion || live != target {
			return pendingProfile
		}
		if _, err := root.Lstat(m.Path); !errors.Is(err, os.ErrNotExist) {
			if err == nil {
				return pendingProfile
			}
			return err
		}
		if err := restoreAbsent(root, m.hidden(), m.Path); err != nil {
			return err
		}
		if err := syncDir(root, filepath.Dir(m.Path)); err != nil {
			return err
		}
		return m.finish(root, false)
	})
	return outcome, err
}
func (m removal) finish(root *os.Root, discard bool) error {
	if discard {
		if err := root.RemoveAll(m.hidden()); err != nil {
			return err
		}
		if err := syncDir(root, filepath.Dir(m.Path)); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	if err := root.Remove(m.marker()); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return syncDir(root, ".")
}

func readRemoval(root *os.Root, name string) ([]byte, error) {
	info, err := root.Lstat(name)
	if err != nil {
		return nil, err
	}
	// Markers contain short account IDs and a relative profile path.
	const limit = 64 << 10
	if !info.Mode().IsRegular() || info.Size() > limit {
		return nil, errors.New("invalid profile recovery marker")
	}
	f, err := root.Open(name)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(io.LimitReader(f, limit+1))
}

// Account lifecycle operations retry durable intents after a failed status
// lookup or a process restart. The root index also locates a committed delete
// whose account row (and original profile_dir) no longer exists.
func (s *Server) pendingRemovals(ctx context.Context, owner, id, path string, settle bool) error {
	base, err := filepath.Abs(s.cfg.ProfilesRootDir)
	if err != nil {
		return err
	}
	root, err := os.OpenRoot(base)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer root.Close()
	if path != "" {
		path, err = filepath.Abs(path)
		if err != nil {
			return err
		}
	}
	d, err := root.Open(".")
	if err != nil {
		return err
	}
	defer d.Close()
	for {
		names, e := d.Readdirnames(128)
		for _, name := range names {
			if !strings.HasSuffix(name, ".json") || !markerFilename(name) {
				continue
			}
			data, err := readRemoval(root, name)
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			if err != nil {
				return err
			}
			var m removal
			if json.Unmarshal(data, &m) != nil || !m.valid(name) {
				return fmt.Errorf("invalid profile recovery marker")
			}
			if !(id == m.Account && owner == m.Owner) && filepath.Join(base, m.Path) != path {
				continue
			}
			if !settle {
				return pendingProfile
			}
			if _, err := s.settleRemoval(ctx, root, m, uncertain); err != nil {
				return pendingProfile
			}
		}
		if e == io.EOF {
			return nil
		}
		if e != nil {
			return e
		}
	}
}

// After an ambiguous commit the original connection and request context may
// be unusable. A later retry uses the same marker if PG is unavailable now.
func (s *Server) completeRemoval(root *os.Root, m removal, outcome purgeOutcome) (purgeOutcome, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	settled, err := s.settleRemoval(ctx, root, m, outcome)
	if err != nil {
		log.Printf("profile purge reconciliation pending: %T", err)
	}
	return settled, err
}
