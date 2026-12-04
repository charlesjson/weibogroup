package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
)

// Compose's resolved model is already escaped for replay. It contains
// credentials: keep it private and delete it on exit. Log only image IDs.
type handbackPlan struct {
	dir, originalFiles                          string
	images                                      map[string]string
	legacy                                      containerState
	guardCommand                                []string
	binaryDigest                                string
	retirementID                                string
	model                                       map[string]any
	requestedFile, approvedFile, stateDirectory string
	requestedCommand                            []string
}

func (p *handbackPlan) close() {
	os.Setenv("COMPOSE_FILE", p.originalFiles)
	os.RemoveAll(p.dir)
}

func writeCompose(path string, model any) error {
	data, err := json.Marshal(model)
	if err == nil {
		err = writeSyncedHandoffFile(path, data, 0600)
	}
	if err != nil {
		return errors.New("cannot save private Compose snapshot")
	}
	return nil
}

func freezeHandback() (_ *handbackPlan, result error) {
	config, err := composeOutput("config", "--format", "json")
	if err != nil {
		return nil, errors.New("cannot resolve Compose configuration")
	}
	var model map[string]any
	decoder := json.NewDecoder(bytes.NewReader(config))
	decoder.UseNumber()
	if decoder.Decode(&model) != nil {
		return nil, errors.New("cannot inspect Compose configuration")
	}
	services, ok := model["services"].(map[string]any)
	if !ok {
		return nil, errors.New("missing Compose services")
	}
	legacy, ok := services["viewer-rollback"].(map[string]any)
	if !ok || legacy["image"] != os.Getenv("WG_ROLLBACK_VIEWER_IMAGE") {
		return nil, errors.New("unsupported released writer image")
	}
	p := &handbackPlan{originalFiles: os.Getenv("COMPOSE_FILE"), images: make(map[string]string, 3)}
	p.binaryDigest, err = executableSHA256("/proc/self/exe")
	if err != nil {
		return nil, errors.New("cannot fingerprint running handoff candidate")
	}
	p.dir, err = os.MkdirTemp("", "wg-handoff-")
	if err != nil {
		return nil, errors.New("cannot create private handback workspace")
	}
	defer func() {
		if result != nil {
			p.close()
		}
	}()
	resolvedImages := make(map[string]string, 3)
	for _, name := range []string{"viewer-rollback", "viewer", "nginx"} {
		service, ok := services[name].(map[string]any)
		if !ok {
			return nil, errors.New("missing handback service")
		}
		image, _ := service["image"].(string)
		if image == "" {
			return nil, errors.New("handback services require explicit local images")
		}
		id := resolvedImages[image]
		if id == "" {
			data, err := dockerOutput("image", "inspect", "--format", "{{.Id}}", image)
			if err != nil || !strings.HasPrefix(string(data), "sha256:") || len(data) != 71 {
				return nil, errors.New("handback image is unavailable locally")
			}
			id = string(data)
			resolvedImages[image] = id
		}
		p.images[name] = id
		service["image"] = id
	}
	guard := services["viewer"].(map[string]any)
	raw, ok := guard["command"].([]any)
	if !ok || len(raw) == 0 {
		return nil, errors.New("guard command must be explicit")
	}
	for _, arg := range raw {
		value, ok := arg.(string)
		if !ok {
			return nil, errors.New("invalid guard command")
		}
		p.guardCommand = append(p.guardCommand, value)
	}
	// A one-off resource probe cannot claim the serving guard's fixed IP.
	// Keep its image, UID, env, launch vector and mounts byte-for-byte; only
	// remove published ports/dependencies and use ephemeral network addresses.
	probeGuard := map[string]any{}
	for k, v := range guard {
		probeGuard[k] = v
	}
	delete(probeGuard, "ports")
	delete(probeGuard, "depends_on")
	delete(probeGuard, "container_name")
	nets := map[string]any{}
	if actual, ok := guard["networks"].(map[string]any); ok {
		for name := range actual {
			nets[name] = nil
		}
	}
	probeGuard["networks"] = nets
	services["viewer-handoff-check"] = probeGuard
	p.model = model
	p.requestedCommand = append([]string(nil), p.guardCommand...)
	file := filepath.Join(p.dir, "compose.json")
	p.requestedFile = file
	if err := writeCompose(file, model); err != nil {
		return nil, err
	}
	// Copy only the fields affecting Docker's launch vector. This separate,
	// never-started project has no dependencies, mounts, ports or network.
	// Docker/Compose itself resolves null, inherited, overridden and empty
	// Entrypoint/Cmd; the read-only DB probe is not evidence for these fields.
	entry := map[string]any{"image": p.images["viewer-rollback"], "network_mode": "none"}
	for _, key := range []string{"entrypoint", "command", "working_dir"} {
		if value, present := legacy[key]; present {
			entry[key] = value
		}
	}
	probeFile := filepath.Join(p.dir, "entry.json")
	if err := writeCompose(probeFile, map[string]any{"services": map[string]any{"entry": entry}}); err != nil {
		return nil, err
	}
	project := filepath.Base(p.dir)
	probe := func(args ...string) ([]byte, error) {
		return composeOutput(append([]string{"-p", project, "-f", probeFile}, args...)...)
	}
	defer func() { _, _ = probe("down", "--volumes") }()
	if _, err := probe("create", "--no-build", "--pull", "never", "entry"); err != nil {
		return nil, errors.New("cannot resolve released image launch configuration")
	}
	id, err := probe("ps", "--all", "-q", "entry")
	if err != nil || len(id) == 0 {
		return nil, errors.New("cannot inspect released image launch configuration")
	}
	p.legacy, err = inspectContainer(string(id))
	if err != nil || p.legacy.Image != p.images["viewer-rollback"] || p.legacy.State.Status != "created" {
		return nil, errors.New("released image launch inspection failed")
	}
	supported := p.legacy.Path == "node" && reflect.DeepEqual(p.legacy.Args, []string{"dist/app/viewer.js"}) ||
		p.legacy.Path == "docker-entrypoint.sh" && reflect.DeepEqual(p.legacy.Args, []string{"node", "dist/app/viewer.js"})
	if !supported || p.legacy.Config.WorkingDir != "/app" {
		return nil, errors.New("unsupported effective released writer entrypoint/command")
	}
	if err := os.Setenv("COMPOSE_FILE", file); err != nil {
		return nil, errors.New("cannot select immutable Compose snapshot")
	}
	fmt.Printf("preflight: released image=%s process=node dist/app/viewer.js\n", p.legacy.Image)
	return p, nil
}

func (p *handbackPlan) verifyRunning(service string) error {
	id, err := serviceID(service)
	if err != nil || id == "" {
		return errors.New("missing final handback container")
	}
	state, err := inspectContainer(id)
	if err != nil || !state.State.Running || state.Image != p.images[service] {
		return fmt.Errorf("%s is not running the pinned image", service)
	}
	if service == "viewer-rollback" && (state.Path != p.legacy.Path || !reflect.DeepEqual(state.Args, p.legacy.Args) || !reflect.DeepEqual(state.Config.Entrypoint, p.legacy.Config.Entrypoint) || !reflect.DeepEqual(state.Config.Cmd, p.legacy.Config.Cmd) || state.Config.WorkingDir != p.legacy.Config.WorkingDir) {
		return errors.New("released writer launch configuration differs from preflight")
	}
	fmt.Printf("running %s container=%s image=%s\n", service, id, state.Image)
	return nil
}
