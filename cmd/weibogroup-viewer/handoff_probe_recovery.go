package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/google/uuid"
)

const probeScopeLabel = "org.weibogroup.handoff.probe.scope"
const probeOperationLabel = "org.weibogroup.handoff.probe.operation"
const probeIdentityLabel = "org.weibogroup.handoff.probe.identity"

// Records are written before Docker can create a result-bearing container.
// The project coordinator lock protects live probes from another local run.
// A running probe is never removed, even if its coordinator was interrupted.
type privateProbeRecord struct {
	Scope     string `json:"scope"`
	Project   string `json:"project"`
	Operation string `json:"operation"`
	Identity  string `json:"identity"`
	Service   string `json:"service"`
}

var probeOperation = uuid.NewString()

func probeDirectory() (string, error) {
	state, err := handbackStateDirectory()
	if err != nil {
		return "", err
	}
	dir := filepath.Join(state, "probes")
	if err = os.MkdirAll(dir, 0700); err != nil {
		return "", err
	}
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() || info.Mode().Perm() != 0700 {
		return "", errors.New("private probe registry must be private")
	}
	return dir, nil
}
func registerPrivateProbe(name, service string) (privateProbeRecord, string, error) {
	r := privateProbeRecord{journalScope(), os.Getenv("COMPOSE_PROJECT_NAME"), probeOperation, name, service}
	dir, err := probeDirectory()
	if err != nil {
		return r, "", err
	}
	path := filepath.Join(dir, name+".json")
	data, _ := json.Marshal(r)
	if err = writeSyncedHandoffFile(path, data, 0600); err == nil {
		err = syncHandoffAncestors(dir)
	}
	return r, path, err
}
func validProbeRecord(r privateProbeRecord) bool {
	_, err := uuid.Parse(strings.TrimPrefix(r.Identity, "wg-target-"))
	_, opErr := uuid.Parse(r.Operation)
	return r.Scope == journalScope() && r.Project == os.Getenv("COMPOSE_PROJECT_NAME") && strings.HasPrefix(r.Identity, "wg-target-") && err == nil && opErr == nil && (r.Service == "viewer-rollback" || r.Service == "viewer-handoff-check")
}
func removePrivateProbe(r privateProbeRecord, path string) error {
	if !validProbeRecord(r) {
		return errors.New("invalid private probe ownership record")
	}
	ids, err := dockerOutput("ps", "-aq", "--filter", "name=^/"+r.Identity+"$")
	if err != nil {
		return err
	}
	if len(ids) != 0 {
		state, err := inspectContainer(string(ids))
		if err != nil {
			return err
		}
		labels := state.Config.Labels
		if labels[probeScopeLabel] != r.Scope || labels[probeOperationLabel] != r.Operation || labels[probeIdentityLabel] != r.Identity || labels["com.docker.compose.project"] != r.Project || labels["com.docker.compose.service"] != r.Service || !strings.EqualFold(labels["com.docker.compose.oneoff"], "true") {
			return errors.New("private probe ownership changed")
		}
		if state.State.Running || state.State.Status == "restarting" {
			return nil
		}
		// No force: a probe that became active after inspection must be retained.
		if _, err = dockerOutput("rm", state.ID); err != nil {
			return errors.New("private probe cleanup could not be confirmed")
		}
		remaining, err := dockerOutput("ps", "-aq", "--filter", "name=^/"+r.Identity+"$")
		if err != nil || len(remaining) != 0 {
			return errors.New("private probe still present after cleanup")
		}
	}
	if err = os.Remove(path); err != nil && !os.IsNotExist(err) {
		return err
	}
	return syncHandoffDirectory(filepath.Dir(path))
}
func recoverPrivateProbes() error {
	dir, err := probeDirectory()
	if err != nil {
		return err
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if !entry.Type().IsRegular() || !strings.HasSuffix(entry.Name(), ".json") {
			return errors.New("invalid private probe registry entry")
		}
		path := filepath.Join(dir, entry.Name())
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		var r privateProbeRecord
		if json.Unmarshal(data, &r) != nil || entry.Name() != r.Identity+".json" {
			return errors.New("invalid private probe record")
		}
		if err = removePrivateProbe(r, path); err != nil {
			return err
		}
	}
	return nil
}
