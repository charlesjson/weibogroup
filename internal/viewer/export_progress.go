package viewer

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"time"

	"weibogroup/internal/models"
)

type exportCursor struct {
	offset int
	status string // Unadapted metadata has one snapshot, not an append-only log.
}

var exportMetadataName = regexp.MustCompile(`^[0-9a-f-]{36}\.json$`)

func (s *Server) SetLegacyExportDirectory(dir string) error {
	path, err := filepath.Abs(dir)
	if err != nil {
		return err
	}
	info, err := os.Lstat(path)
	if os.IsNotExist(err) {
		s.exportDirectory = path
		return nil
	}
	if err != nil {
		return err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 || info.Mode().Perm()&0002 != 0 {
		return errors.New("legacy export directory must be a trusted directory")
	}
	s.exportDirectory = path
	if s.groups["exports"] && (s.exports == nil || s.exports.dir != path) {
		if s.exports != nil {
			s.exports.Close()
		}
		mgr, err := newExportJobManager(s, path)
		if err != nil {
			return err
		}
		s.exports = mgr
	}
	return nil
}
func (p *realtimePeer) exportProgress(ctx context.Context, initial bool) error {
	if p.s.exportDirectory == "" {
		return nil
	}
	info, err := os.Lstat(p.s.exportDirectory)
	if os.IsNotExist(err) {
		p.exports = map[string]exportCursor{}
		return nil
	}
	if err != nil {
		return err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 || info.Mode().Perm()&0002 != 0 {
		return errors.New("unsafe export metadata directory")
	}
	entries, err := os.ReadDir(p.s.exportDirectory)
	if err != nil {
		return err
	}
	next := map[string]exportCursor{}
	for _, entry := range entries {
		if !exportMetadataName.MatchString(entry.Name()) || !entry.Type().IsRegular() {
			continue
		}
		file, err := os.Open(filepath.Join(p.s.exportDirectory, entry.Name()))
		if err != nil {
			continue
		}
		data, err := io.ReadAll(io.LimitReader(file, 64*1024+1))
		file.Close()
		if err != nil || len(data) > 64*1024 {
			continue
		}
		var job struct {
			ID          string `json:"id"`
			Owner       string `json:"ownerUserId"`
			Account     string `json:"accountId"`
			Group       string `json:"groupId"`
			Status      string `json:"status"`
			Expires     *int64 `json:"expiresAt"`
			Transitions []struct {
				Status string `json:"status"`
				At     int64  `json:"at"`
			} `json:"realtimeTransitions"`
		}
		if json.Unmarshal(data, &job) != nil || job.ID+".json" != entry.Name() || job.Owner != p.owner || job.Expires != nil && *job.Expires <= time.Now().UnixMilli() {
			continue
		}
		var ownedCount int64
		if err := p.s.gdb(ctx).Model(&models.Account{}).Where("account_id = ? AND owner_user_id = ?", job.Account, p.owner).Count(&ownedCount).Error; err != nil {
			return err
		}
		if ownedCount == 0 {
			continue
		}
		states := []string{}
		for _, transition := range job.Transitions {
			states = append(states, transition.Status)
		}
		if len(states) == 0 {
			states = append(states, job.Status)
		}
		cursor, seen := p.exports[job.ID]
		offset := cursor.offset
		if initial {
			next[job.ID] = exportCursor{offset: len(states) - 1}
			continue
		}
		if !seen {
			offset = 0
		}
		if offset > len(states) {
			offset = 0
		}
		if len(job.Transitions) == 0 {
			offset = 0
			if seen && cursor.status == job.Status {
				offset = 1
			}
		}
		for _, status := range states[offset:] {
			switch status {
			case "queued", "running", "ready", "failed":
			default:
				continue
			}
			if err := p.send(object{"type": "task-updated", "task": "export", "id": job.ID, "accountId": job.Account, "groupId": job.Group, "status": status}); err != nil {
				return err
			}
		}
		next[job.ID] = exportCursor{offset: len(states), status: job.Status}
	}
	p.exports = next
	return nil
}
