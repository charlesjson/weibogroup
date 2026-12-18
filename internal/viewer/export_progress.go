package viewer

import (
	"errors"
	"os"
	"path/filepath"
)

type exportCursor struct {
	offset      int
	status      string
	progressSig string
	accountID   string
	groupID     string
	version     uint64
}

func (s *Server) SetExportDirectory(dir string) error {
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
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 || !trustedExportPermissions(path, info) {
		return errors.New("export directory must be a trusted directory")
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

func (p *realtimePeer) exportProgress(initial bool, ownedAccounts map[string]bool) error {
	if p.s.exports == nil {
		return nil
	}
	return p.exportProgressFromMemory(initial, ownedAccounts)
}

func (p *realtimePeer) exportProgressFromMemory(initial bool, ownedAccounts map[string]bool) error {
	curVer := p.s.exports.currentVersion()
	if !initial {
		if meta, ok := p.exports[""]; ok && meta.version == curVer {
			return nil
		}
	}
	ver, jobs := p.s.exports.snapshotForOwner(p.owner)
	next := make(map[string]exportCursor, len(jobs)+1)
	next[""] = exportCursor{version: ver}

	for _, job := range jobs {
		if !ownedAccounts[job.AccountID] {
			continue
		}
		states := make([]string, 0, max(1, len(job.RealtimeTransitions)))
		for _, transition := range job.RealtimeTransitions {
			states = append(states, transition.Status)
		}
		if len(states) == 0 {
			states = append(states, job.Status)
		}
		progSig := ""
		if job.Progress != nil {
			progSig = string(jsonBytes(job.Progress))
		}
		if initial {
			next[job.ID] = exportCursor{
				offset:      len(states),
				status:      job.Status,
				progressSig: progSig,
				accountID:   job.AccountID,
				groupID:     job.GroupID,
			}
			continue
		}
		cursor, seen := p.exports[job.ID]
		offset := cursor.offset
		if !seen || offset > len(states) {
			offset = 0
		}
		if len(job.RealtimeTransitions) == 0 {
			offset = 0
			if seen && cursor.status == job.Status {
				offset = 1
			}
		}
		emittedRunningWithProgress := false
		for i, status := range states[offset:] {
			switch status {
			case "queued", "running", "ready", "failed", "canceled":
			default:
				continue
			}
			evt := object{
				"type":      "task-updated",
				"task":      "export",
				"id":        job.ID,
				"accountId": job.AccountID,
				"groupId":   job.GroupID,
				"status":    status,
			}
			if status == "running" && i == len(states[offset:])-1 && job.Progress != nil {
				evt["progress"] = job.Progress
				emittedRunningWithProgress = true
			}
			if err := p.send(evt); err != nil {
				return err
			}
		}
		if !emittedRunningWithProgress && job.Status == "running" && job.Progress != nil && progSig != cursor.progressSig {
			evt := object{
				"type":      "task-updated",
				"task":      "export",
				"id":        job.ID,
				"accountId": job.AccountID,
				"groupId":   job.GroupID,
				"status":    job.Status,
				"progress":  job.Progress,
			}
			if err := p.send(evt); err != nil {
				return err
			}
		}
		next[job.ID] = exportCursor{
			offset:      len(states),
			status:      job.Status,
			progressSig: progSig,
			accountID:   job.AccountID,
			groupID:     job.GroupID,
		}
	}

	if !initial {
		for oldID, oldCursor := range p.exports {
			if oldID == "" {
				continue
			}
			if _, stillPresent := next[oldID]; !stillPresent {
				evt := object{
					"type":      "task-updated",
					"task":      "export",
					"id":        oldID,
					"accountId": oldCursor.accountID,
					"groupId":   oldCursor.groupID,
					"status":    "deleted",
				}
				if err := p.send(evt); err != nil {
					return err
				}
			}
		}
	}

	p.exports = next
	return nil
}
