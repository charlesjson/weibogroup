package main

import (
	"crypto/sha256"
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
)

//go:embed handback_runtime.cjs
var handbackRuntime string

//go:embed handback_cache.cjs
var handbackCache string

const operationLabel = "org.weibogroup.handoff.operation"

type handbackJournal struct {
	Scope        string            `json:"scope"`
	Version      int               `json:"version"`
	LastDrain    handoffReport     `json:"lastDrain"`
	LastViewerID string            `json:"lastViewerId"`
	Original     handoffReport     `json:"original"`
	ViewerID     string            `json:"viewerId"`
	Directory    string            `json:"directory"`
	Images       map[string]string `json:"images"`
	Binary       string            `json:"binary"`
	Resources    map[string]string `json:"resources,omitempty"`
	Accepted     bool              `json:"accepted"`
}

func journalScope() string {
	key := sha256.Sum256([]byte(os.Getenv("DOCKER_HOST") + "\x00" + os.Getenv("COMPOSE_PROJECT_NAME")))
	return fmt.Sprintf("%x", key[:16])
}
func handbackStateDirectory() (string, error) {
	path := os.Getenv("WG_HANDBACK_STATE_DIR")
	if path == "" {
		root, err := os.UserConfigDir()
		if err != nil {
			return "", err
		}
		key := sha256.Sum256([]byte(os.Getenv("DOCKER_HOST") + "\x00" + os.Getenv("COMPOSE_PROJECT_NAME")))
		path = filepath.Join(root, "weibogroup-handback", fmt.Sprintf("%x", key[:16]))
	}
	path, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	if err = os.MkdirAll(path, 0700); err != nil {
		return "", err
	}
	info, err := os.Lstat(path)
	if err != nil || !info.IsDir() || info.Mode().Perm() != 0700 {
		return "", errors.New("handoff state directory must be private (0700)")
	}
	return path, nil
}
func saveHandoffJournal(path string, j *handbackJournal) error {
	resources, err := approvedResources(j.Directory)
	if err != nil {
		return err
	}
	if j.Resources == nil || !reflect.DeepEqual(resources, j.Resources) {
		return errors.New("journal cannot publish incomplete or changed resources")
	}
	data, err := json.Marshal(j)
	if err != nil {
		return err
	}
	f, err := os.CreateTemp(path, "journal-*.tmp")
	if err != nil {
		return err
	}
	temporary := f.Name()
	defer os.Remove(temporary)
	if _, err = f.Write(data); err == nil {
		err = syncHandoffFile(f)
	}
	closeErr := f.Close()
	if err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	if err = os.Rename(temporary, filepath.Join(path, "journal.json")); err != nil {
		return err
	}
	dir, err := os.Open(path)
	if err != nil {
		return err
	}
	defer dir.Close()
	return syncHandoffFile(dir)
}
func readHandoffJournal(path string) (*handbackJournal, error) {
	data, err := os.ReadFile(filepath.Join(path, "journal.json"))
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var j handbackJournal
	if json.Unmarshal(data, &j) != nil || j.Scope != journalScope() || j.Version != 1 || j.Original.Instance == "" || j.Original.Phase != "drained" {
		return nil, errors.New("invalid original handoff proof journal")
	}
	// Accepted operations no longer authorize any retry. Once no container
	// references them, the snapshot may be archived without deleting history.
	if j.Accepted {
		referenced, err := snapshotReferences(j.Directory, j.Original.Instance)
		if err != nil {
			return nil, err
		}
		if !referenced {
			return nil, nil
		}
	}
	if j.Resources != nil {
		actual, err := approvedResources(j.Directory)
		if err != nil || !reflect.DeepEqual(actual, j.Resources) {
			return nil, errors.New("journal references unavailable approved resources")
		}
	}
	if j.Accepted {
		return nil, nil
	}
	if j.Resources == nil {
		return nil, errors.New("pending journal has no durable resource manifest")
	}
	return &j, nil
}

var snapshotReferences = func(directory, operation string) (bool, error) {
	ids, err := dockerOutput("ps", "-aq")
	if err != nil {
		return false, err
	}
	for _, id := range strings.Fields(string(ids)) {
		data, err := dockerOutput("inspect", id)
		if err != nil {
			// Unrelated projects may disappear during this read-only scan.
			// Only a confirmed absence is safe to ignore.
			remaining, lookupErr := dockerOutput("ps", "-aq", "--filter", "id="+id)
			if lookupErr == nil && len(remaining) == 0 {
				continue
			}
			return false, err
		}
		var states []struct {
			Config struct{ Labels map[string]string }
			Mounts []struct{ Source string }
		}
		if json.Unmarshal(data, &states) != nil || len(states) != 1 {
			return false, errors.New("cannot verify completed snapshot references")
		}
		state := states[0]
		if state.Config.Labels[operationLabel] == operation {
			return true, nil
		}
		for _, mount := range state.Mounts {
			source := filepath.Clean(mount.Source)
			root := filepath.Clean(directory)
			if source == root || strings.HasPrefix(source, root+string(os.PathSeparator)) {
				return true, nil
			}
		}
	}
	return false, nil
}

func bindFile(service map[string]any, source, target string) {
	volumes, _ := service["volumes"].([]any)
	kept := []any{}
	for _, entry := range volumes {
		v, ok := entry.(map[string]any)
		if !ok || v["target"] != target {
			kept = append(kept, entry)
		}
	}
	service["volumes"] = append(kept, map[string]any{"type": "bind", "source": source, "target": target, "read_only": true, "bind": map[string]any{"create_host_path": false}})
}
func serviceEnv(service map[string]any) map[string]any {
	env, ok := service["environment"].(map[string]any)
	if !ok {
		env = map[string]any{}
		service["environment"] = env
	}
	delete(service, "env_file")
	return env
}
func (p *handbackPlan) pinApproved(j *handbackJournal, guard, legacy handoffTarget) error {
	var err error
	if j.Directory == "" {
		j.Directory, err = os.MkdirTemp(p.stateDirectory, "approved-")
		if err != nil {
			return err
		}
		services := p.model["services"].(map[string]any)
		approval := handoffApproval{Original: j.Original, Query: handoffQuery}
		data, _ := json.Marshal(approval)
		if err = writeSyncedHandoffFile(filepath.Join(j.Directory, "approval.json"), data, 0444); err != nil {
			return err
		}
		if err = writeSyncedHandoffFile(filepath.Join(j.Directory, "runtime.cjs"), []byte(handbackRuntime), 0444); err != nil {
			return err
		}
		if err = writeSyncedHandoffFile(filepath.Join(j.Directory, "cache.cjs"), []byte(handbackCache), 0444); err != nil {
			return err
		}
		for name, snapshot := range map[string]configSnapshot{"viewer": guard.Config, "viewer-rollback": legacy.Config} {
			if snapshot.Data == "" || snapshot.Path == "" || (snapshot.Format != "json" && snapshot.Format != "yaml") {
				return errors.New("missing observed configuration document")
			}
			bytes, err := base64.StdEncoding.DecodeString(snapshot.Data)
			if err != nil {
				return err
			}
			hostPath := filepath.Join(j.Directory, name+"."+snapshot.Format)
			if err = writeSyncedHandoffFile(hostPath, bytes, 0444); err != nil {
				return err
			}
			target := "/app/.handoff-config/" + name + "." + snapshot.Format
			service := services[name].(map[string]any)
			env := serviceEnv(service)
			bindFile(service, hostPath, target)
			bindFile(service, filepath.Join(j.Directory, "approval.json"), "/app/.handoff-config/approval.json")
			env["WG_HANDOFF_APPROVAL_FILE"] = "/app/.handoff-config/approval.json"
			env["WEIBO_CHAT_CONFIG"] = target
			if name == "viewer" {
				// Also cover reviewed command wrappers reading the normal config path.
				bindFile(service, hostPath, snapshot.Path)
				command := service["command"].([]any)
				for i, arg := range command {
					if arg == "-config" && i+1 < len(command) {
						command[i+1] = target
					}
				}
			} else {
				bindFile(service, filepath.Join(j.Directory, "runtime.cjs"), "/app/.handoff-config/runtime.cjs")
				bindFile(service, filepath.Join(j.Directory, "cache.cjs"), "/app/.handoff-config/cache.cjs")
				prior, _ := env["NODE_OPTIONS"].(string)
				env["NODE_OPTIONS"] = prior + " --require /app/.handoff-config/runtime.cjs"
			}
		}
		guardService := services["viewer"].(map[string]any)
		copied := map[string]any{}
		for k, v := range guardService {
			copied[k] = v
		}
		delete(copied, "ports")
		delete(copied, "depends_on")
		delete(copied, "container_name")
		nets := map[string]any{}
		for name := range guardService["networks"].(map[string]any) {
			nets[name] = nil
		}
		copied["networks"] = nets
		services["viewer-handoff-check"] = copied
		for _, name := range []string{"viewer", "nginx", "viewer-rollback"} {
			service := services[name].(map[string]any)
			labels, ok := service["labels"].(map[string]any)
			if !ok {
				labels = map[string]any{}
				service["labels"] = labels
			}
			labels[operationLabel] = j.Original.Instance
		}
		if err = writeCompose(filepath.Join(j.Directory, "compose.json"), p.model); err != nil {
			return err
		}
	}
	resources, err := approvedResources(j.Directory)
	if err != nil {
		return err
	}
	if j.Resources != nil && !reflect.DeepEqual(resources, j.Resources) {
		return errors.New("approved resources changed")
	}
	j.Resources = resources
	if !reflect.DeepEqual(j.Images, p.images) || j.Binary != p.binaryDigest {
		return errors.New("pending handoff requires the approved images and candidate")
	}
	raw, err := os.ReadFile(filepath.Join(j.Directory, "compose.json"))
	if err != nil {
		return err
	}
	if err = json.Unmarshal(raw, &p.model); err != nil {
		return err
	}
	command := p.model["services"].(map[string]any)["viewer"].(map[string]any)["command"].([]any)
	p.guardCommand = nil
	for _, arg := range command {
		p.guardCommand = append(p.guardCommand, arg.(string))
	}
	p.approvedFile = filepath.Join(j.Directory, "compose.json")
	return os.Setenv("COMPOSE_FILE", p.approvedFile)
}
func (p *handbackPlan) requestedTargets(original handoffReport) (handoffTarget, handoffTarget, error) {
	current := os.Getenv("COMPOSE_FILE")
	os.Setenv("COMPOSE_FILE", p.requestedFile)
	defer os.Setenv("COMPOSE_FILE", current)
	command := p.guardCommand
	p.guardCommand = p.requestedCommand
	defer func() { p.guardCommand = command }()
	legacy, err := legacyObserved()
	if err != nil {
		return handoffTarget{}, legacy, err
	}
	guard, err := p.guardTarget()
	if err != nil {
		return guard, legacy, err
	}
	if err = matchHandoffTarget(original, legacy); err == nil {
		err = matchHandoffTarget(original, guard)
	}
	return guard, legacy, err
}
