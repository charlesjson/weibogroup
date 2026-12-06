package viewer

import (
	"context"
	"encoding/json"
	"errors"

	"io"

	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"weibogroup/internal/models"
)

// Read-only compatibility with files written by 8362f3f. New intents live in PG.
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

type purgeOutcome string

const (
	uncertain purgeOutcome = ""
	aborted   purgeOutcome = "aborted"
	committed purgeOutcome = "committed"
)

var pendingProfile = apiError{503, "PROFILE_RECOVERY_PENDING", "Profile recovery is pending; retry the account operation"}

// Only pre-0089 markers use an XID. Record a committed legacy deletion
// before removing its marker, so a later bare retry cannot delete a replacement.
func (s *Server) settleLegacyRemoval(ctx context.Context, root *os.Root, m removal) error {
	var status *string
	err := s.gdb(ctx).Table("pg_database").
		Where("datname = current_database() AND oid = ?", m.DatabaseOID).
		Select("pg_xact_status(?::xid8)", m.XID).
		Scan(&status).Error
	if err != nil {
		return err
	}
	outcome := uncertain
	if status != nil {
		outcome = purgeOutcome(*status)
	}
	switch outcome {
	case committed:
		rec := models.ViewerAccountPurge{
			OperationID: m.ID,
			OwnerUserID: m.Owner,
			AccountID:   m.Account,
			ProfileDir:  filepath.Join(root.Name(), m.Path),
			Stamp:       m.Stamp,
			Result:      json.RawMessage(`{"ok":true,"profileRemoved":true}`),
			Settled:     true,
		}
		err = s.gdb(ctx).Clauses(clause.OnConflict{DoNothing: true}).
			Select("OperationID", "OwnerUserID", "AccountID", "ProfileDir", "Stamp", "Result", "Settled").
			Create(&rec).Error
		if err != nil {
			return err
		}
		return s.txGorm(ctx, func(tx *gorm.DB) error {
			if _, err := root.Lstat(m.hidden()); err == nil {
				if err = discardStaged(ctx, tx, root, m.hidden()); err != nil {
					return err
				}
				if err = syncDir(root, filepath.Dir(m.Path)); err != nil {
					return err
				}
			} else if !errors.Is(err, os.ErrNotExist) {
				return err
			}
			return m.finish(root)
		})
	case aborted:
	default:
		return pendingProfile
	}
	return s.txGorm(ctx, func(tx *gorm.DB) error {
		var row struct {
			OwnerUserID string `gorm:"column:owner_user_id"`
			ProfileDir  string `gorm:"column:profile_dir"`
			RowVersion  string `gorm:"column:row_version"`
			Initial     string `gorm:"column:initial_xmin"`
		}
		err := tx.Table("accounts AS a").
			Joins("JOIN viewer_account_instances AS i ON i.account_id = a.account_id").
			Where("a.account_id = ?", m.Account).
			Clauses(clause.Locking{Strength: "UPDATE", Table: clause.Table{Name: "a"}}).
			Select("a.owner_user_id, a.profile_dir, a.xmin::text AS row_version, i.initial_xmin").
			Take(&row).Error
		if err != nil && !isNotFound(err) {
			return err
		}
		target := filepath.Join(root.Name(), m.Path)
		if err := advisoryXactLock(tx, "weibogroup:profile:"+target); err != nil {
			return err
		}
		if _, err := root.Lstat(m.hidden()); errors.Is(err, os.ErrNotExist) {
			return m.finish(root)
		} else if err != nil {
			return err
		}
		live, err := filepath.Abs(row.ProfileDir)
		if err != nil {
			return err
		}
		if row.OwnerUserID != m.Owner || (row.RowVersion != m.RowVersion && row.Initial != m.RowVersion) || live != target {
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
		return m.finish(root)
	})
}
func (m removal) finish(root *os.Root) error {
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

// A damaged pre-upgrade record contains no trustworthy account ID. Its UUID
// still identifies a staged sibling of a particular profile, if one exists.
func checkDamagedMarker(root *os.Root, marker, path string) error {
	if path == "" {
		return nil
	}
	rel, err := filepath.Rel(root.Name(), path)
	if err != nil || !filepath.IsLocal(rel) {
		return err
	}
	if rel == marker {
		info, err := root.Lstat(marker)
		if err != nil {
			return err
		}
		if !info.IsDir() {
			return pendingProfile
		}
	}
	dir, err := root.Open(filepath.Dir(rel))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer dir.Close()
	names, err := dir.Readdirnames(-1)
	if err != nil {
		return err
	}
	id := strings.TrimSuffix(strings.TrimPrefix(marker, markerPrefix), ".json")
	for _, name := range names {
		suffix, ok := strings.CutPrefix(name, filepath.Base(rel)+".deleting-")
		stamp, candidate, found := strings.Cut(suffix, "-")
		if _, e := strconv.ParseInt(stamp, 10, 64); ok && found && candidate == id && e == nil {
			return pendingProfile
		}
	}
	return nil
}

// Account lifecycle operations retry durable intents after a failed status
// lookup or a process restart. The root index also locates a committed delete
// whose account row (and original profile_dir) no longer exists.
func (s *Server) pendingLegacyRemovals(ctx context.Context, owner, id, path string, settle bool) error {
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
			var m removal
			if err != nil || json.Unmarshal(data, &m) != nil || !m.valid(name) {
				if err := checkDamagedMarker(root, name, path); err != nil {
					return err
				}
				continue
			}
			if path == filepath.Join(base, name) || path == filepath.Join(base, m.hidden()) {
				return pendingProfile
			}
			if !(id == m.Account && owner == m.Owner) && filepath.Join(base, m.Path) != path {
				continue
			}
			if !settle {
				return pendingProfile
			}
			if err := s.settleLegacyRemoval(ctx, root, m); err != nil {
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
