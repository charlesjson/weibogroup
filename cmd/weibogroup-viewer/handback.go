package main

import (
	"archive/tar"
	"bytes"
	"crypto/sha256"
	"crypto/tls"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"time"
	"weibogroup/internal/viewer"
)

//go:embed handback_legacy.cjs
var legacyTargetScript string

// Never echo Docker's stderr, composed configuration or subprocess arguments:
// they may contain database credentials. Only operation names leave this layer.
func dockerOutput(args ...string) ([]byte, error) {
	out, err := exec.Command("docker", args...).Output()
	if err != nil {
		return nil, errors.New("Docker operation failed (details withheld)")
	}
	return bytes.TrimSpace(out), nil
}

func composeOutput(args ...string) ([]byte, error) {
	return dockerOutput(append([]string{"compose"}, args...)...)
}

type containerState struct {
	ID     string `json:"Id"`
	Image  string
	Path   string
	Args   []string
	Config struct {
		Entrypoint, Cmd []string
		WorkingDir      string
		Labels          map[string]string
	}
	RestartCount int
	State        struct {
		Running, OOMKilled bool
		ExitCode           int
		Status             string
	}
}

func inspectContainer(id string) (containerState, error) {
	var states []containerState
	data, err := dockerOutput("inspect", id)
	if err == nil {
		err = json.Unmarshal(data, &states)
	}
	if err != nil || len(states) != 1 {
		return containerState{}, errors.New("cannot inspect container state")
	}
	return states[0], nil
}

func serviceContainers(service string) ([]string, error) {
	data, err := composeOutput("ps", "--all", "-q", service)
	if err != nil {
		return nil, err
	}
	var ids []string
	for _, id := range strings.Fields(string(data)) {
		state, err := inspectContainer(id)
		if err != nil {
			return nil, err
		}
		if strings.EqualFold(state.Config.Labels["com.docker.compose.oneoff"], "true") {
			continue
		}
		if state.Config.Labels["com.docker.compose.project"] != os.Getenv("COMPOSE_PROJECT_NAME") || state.Config.Labels["com.docker.compose.service"] != service {
			return nil, errors.New("unexpected service container identity")
		}
		ids = append(ids, id)
	}
	return ids, nil
}
func serviceID(service string) (string, error) {
	ids, err := serviceContainers(service)
	if err != nil || len(ids) > 1 {
		return "", errors.New("expected exactly one service container for " + service)
	}
	if len(ids) == 0 {
		return "", nil
	}
	return ids[0], nil
}

func liveReport(id string) (handoffReport, error) {
	var state handoffReport
	data, err := dockerOutput("exec", id, handoffDir+"/client", "-handoff-status", "-handoff-dir", handoffDir)
	if err == nil {
		err = json.Unmarshal(data, &state)
	}
	if err != nil || state.Version != 1 || state.Instance == "" || state.Phase != "serving" || len(state.Target) == 0 {
		return state, errors.New("native preflight unavailable; run the reviewed Viewer with -handoff-dir " + handoffDir)
	}
	return state, nil
}

func finalReport(id string) (handoffReport, error) {
	var state handoffReport
	data, err := dockerOutput("cp", id+":"+handoffDir+"/final.json", "-")
	if err == nil {
		reader := tar.NewReader(bytes.NewReader(data))
		_, err = reader.Next()
		if err == nil {
			err = json.NewDecoder(io.LimitReader(reader, 16384)).Decode(&state)
		}
	}
	if err != nil || state.Version != 1 || state.Phase != "drained" {
		return state, errors.New("missing final native drain proof; preserve original container for recovery")
	}
	return state, nil
}

func sameTarget(a, b json.RawMessage) bool {
	var left, right []any
	return json.Unmarshal(a, &left) == nil && json.Unmarshal(b, &right) == nil &&
		len(left) == 12 && reflect.DeepEqual(left, right)
}

func targetDifference(a, b json.RawMessage) string {
	var left, right []any
	if json.Unmarshal(a, &left) != nil || json.Unmarshal(b, &right) != nil || len(left) != 12 || len(right) != 12 {
		return "invalid target shape"
	}
	names := []string{"server", "port", "database", "database OID", "session role", "effective role", "search_path", "effective schemas", "accounts OID", "instances OID", "purges OID", "purges schema"}
	var differences []string
	for i := range left {
		if !reflect.DeepEqual(left[i], right[i]) {
			differences = append(differences, names[i])
		}
	}
	return strings.Join(differences, ", ")
}

func legacyObserved() (handoffTarget, error) {
	data, err := privateTargetProbe("viewer-rollback", "node", []string{"-e", `const p=require("node:child_process").spawnSync(process.execPath,["-e",process.argv[1]],{stdio:["ignore","ignore","ignore"]});process.exit(p.status??2)`, legacyTargetScript}, "WG_HANDOFF_QUERY="+handoffQuery)
	if err == nil {
		var result struct {
			Target    json.RawMessage      `json:"target"`
			Config    configSnapshot       `json:"config"`
			Redis     *viewer.RedisBinding `json:"redis"`
			Resources struct {
				UID            *int   `json:"uid"`
				Analysis       bool   `json:"analysisEnabled"`
				ProtocolSHA256 string `json:"protocolSHA256"`
			} `json:"resources"`
		}
		if json.Unmarshal(data, &result) == nil && len(result.Target) != 0 && result.Resources.UID != nil {
			fmt.Printf("released resources: uid=%d analysis=%t protocol_sha256=%s\n", *result.Resources.UID, result.Resources.Analysis, result.Resources.ProtocolSHA256)
			return handoffTarget{result.Target, result.Redis, result.Config}, nil
		}
	}
	return handoffTarget{}, errors.New("released writer resources or database target cannot be verified; no writer was started")
}

func legacyTarget() (json.RawMessage, *viewer.RedisBinding, error) {
	out, err := legacyObserved()
	return out.Target, out.Redis, err
}

func stopAndWait(service, id, signal string, before containerState) error {
	if _, err := dockerOutput("stop", "--signal="+signal, "--timeout=-1", id); err != nil {
		return fmt.Errorf("%s drain command failed", service)
	}
	exit, err := dockerOutput("wait", id)
	after, inspectErr := inspectContainer(id)
	if err != nil || inspectErr != nil {
		return fmt.Errorf("%s exit could not be verified", service)
	}
	fmt.Printf("drained %s %s wait=%s exit=%d\n", service, id, exit, after.State.ExitCode)
	if string(exit) != "0" || after.State.ExitCode != 0 || after.State.Running || after.State.OOMKilled ||
		after.State.Status != "exited" || after.RestartCount != before.RestartCount {
		return fmt.Errorf("%s did not exit cleanly; old writer remains blocked", service)
	}
	return nil
}

func stillStopped(service, id string) error {
	current, err := serviceID(service)
	state, inspectErr := inspectContainer(id)
	if err != nil || inspectErr != nil || current != id || state.State.Running || state.State.ExitCode != 0 || state.State.OOMKilled {
		return errors.New("original entries changed after draining; old writer remains blocked")
	}
	return nil
}

func publishedURL(service, port, scheme string) (string, error) {
	data, err := composeOutput("port", service, port)
	if err != nil {
		return "", err
	}
	host, hostPort, err := net.SplitHostPort(string(data))
	if err != nil {
		return "", errors.New("expected one published " + service + " port")
	}
	if host == "0.0.0.0" || host == "::" {
		host = "127.0.0.1"
	}
	return scheme + "://" + net.JoinHostPort(host, hostPort) + "/api/admin/accounts/handback-probe", nil
}

func guardProbe(url string) error {
	transport := &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, Timeout: 10 * time.Second, CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }}
	req, err := http.NewRequest(http.MethodDelete, url, nil)
	if err != nil {
		return errors.New("invalid probe address")
	}
	req.Header.Set("If-Match", `"handback-probe"`)
	res, err := client.Do(req)
	if err != nil {
		return errors.New("guard probe network failure")
	}
	defer res.Body.Close()
	body, err := io.ReadAll(io.LimitReader(res.Body, 65537))
	var reply map[string]json.RawMessage
	var code string
	if err != nil || len(body) > 65536 || res.StatusCode != http.StatusServiceUnavailable ||
		json.Unmarshal(body, &reply) != nil || json.Unmarshal(reply["code"], &code) != nil || code != "ACCOUNT_PURGE_UNAVAILABLE" {
		return errors.New("guard probe requires HTTP 503 and JSON code ACCOUNT_PURGE_UNAVAILABLE")
	}
	return nil
}

func probeStartedEntry(address string) error {
	// Container start is not listener readiness. Wait only for TCP admission;
	// once connected, a wrong HTTP/JSON response or TLS failure is final.
	req, err := http.NewRequest(http.MethodDelete, address, nil)
	if err != nil {
		return errors.New("invalid probe address")
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		conn, err := net.DialTimeout("tcp", req.URL.Host, 200*time.Millisecond)
		if err == nil {
			conn.Close()
			return guardProbe(address)
		}
		if time.Now().After(deadline) {
			return errors.New("guard probe network failure")
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func composeHandback() (result error) {
	for _, name := range []string{"COMPOSE_FILE", "COMPOSE_PROJECT_NAME", "WG_HANDBACK_BINARY", "WG_ROLLBACK_VIEWER_IMAGE"} {
		if os.Getenv(name) == "" {
			return fmt.Errorf("set %s before handback", name)
		}
	}
	// Serialize this project's handbacks; no other deployment operation may
	// start/reconfigure its writers while the handback owns the project.
	key := sha256.Sum256([]byte(os.Getenv("DOCKER_HOST") + "\x00" + os.Getenv("COMPOSE_PROJECT_NAME")))
	lock, err := os.OpenFile(filepath.Join(os.TempDir(), fmt.Sprintf("weibogroup-handback-%x.lock", key[:8])), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return errors.New("cannot lock handback project")
	}
	defer lock.Close()
	if syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) != nil {
		return errors.New("another handback owns this project")
	}
	defer syscall.Flock(int(lock.Fd()), syscall.LOCK_UN)
	if _, err := composeOutput("config", "--quiet"); err != nil {
		return errors.New("invalid Compose configuration")
	}
	plan, err := freezeHandback()
	if err != nil {
		return err
	}
	defer plan.close()
	plan.stateDirectory, err = handbackStateDirectory()
	if err != nil {
		return err
	}
	if err = recoverPrivateProbes(); err != nil {
		return err
	}
	journal, err := readHandoffJournal(plan.stateDirectory)
	if err != nil {
		return err
	}

	viewerID, err := serviceID("viewer")
	if err != nil || viewerID == "" {
		return errors.New("a running protected native Viewer is required")
	}
	nginxID, err := serviceID("nginx")
	if err != nil || nginxID == "" {
		return errors.New("the original nginx container is required")
	}
	viewerBefore, err := inspectContainer(viewerID)
	if err != nil {
		return err
	}
	resuming := !viewerBefore.State.Running
	if resuming && (viewerBefore.State.Status != "exited" || viewerBefore.State.ExitCode != 0 || viewerBefore.State.OOMKilled) {
		return errors.New("restore the protected native Viewer before retrying handback")
	}
	nginxBefore, err := inspectContainer(nginxID)
	if err != nil {
		return err
	}
	var initial handoffReport
	if resuming {
		if nginxBefore.State.Running || nginxBefore.State.ExitCode != 0 {
			return errors.New("resumable handoff requires both original entries stopped cleanly")
		}
		initial, err = finalReport(viewerID)
		fmt.Println("resuming: using original final drain proof")
	} else {
		if _, err = dockerOutput("cp", os.Getenv("WG_HANDBACK_BINARY"), viewerID+":"+handoffDir+"/client"); err != nil {
			return errors.New("native handoff control unavailable")
		}
		initial, err = liveReport(viewerID)
	}
	if err != nil {
		return err
	}
	currentProof := initial
	if journal != nil {
		if viewerID != journal.ViewerID && currentProof.Mode != "native" && viewerBefore.Config.Labels[operationLabel] != journal.Original.Instance {
			return errors.New("replacement does not belong to pending handoff")
		}
		if !sameTarget(currentProof.Target, journal.Original.Target) || currentProof.Redis == nil || journal.Original.Redis == nil || *currentProof.Redis != *journal.Original.Redis {
			return errors.New("pending handoff target differs from current entry")
		}
		initial = journal.Original
		fmt.Println("resuming: retained original operation " + initial.Instance)
	}
	if initial.Mode != "native" && initial.Mode != "guard" {
		return errors.New("unprotected original writer")
	}
	probeOperation = initial.Instance
	fmt.Printf("preflight: original container=%s image=%s mode=%s\n", viewerID, viewerBefore.Image, initial.Mode)
	fmt.Printf("preflight: unsettled=%d\n", currentProof.Unsettled)
	if currentProof.Unsettled != 0 {
		return errors.New("unsettled receipts: settle with the protected native Viewer before handback")
	}
	rollbackID, err := serviceID("viewer-rollback")
	if err != nil {
		return err
	}
	if rollbackID != "" && currentProof.Mode != "guard" {
		old, err := inspectContainer(rollbackID)
		if err != nil || old.State.Running {
			return errors.New("a legacy writer is already active beside the native Viewer")
		}
	}
	target, legacyRedis, err := legacyTarget()
	if err != nil {
		return err
	}
	if !sameTarget(initial.Target, target) {
		return errors.New("released writer database/role/search_path/table identity differs from native Viewer: " + targetDifference(initial.Target, target))
	}
	if err := plan.checkGuardResources(); err != nil {
		return err
	}
	if err := plan.checkRedisBinding(initial.Redis, legacyRedis); err != nil {
		return err
	}
	if err := plan.mediaHandoff(true); err != nil {
		return err
	}
	guardObserved, legacyObservation, err := plan.requestedTargets(initial)
	if err != nil {
		return err
	}
	freshOperation := journal == nil
	if journal == nil {
		journal = &handbackJournal{Version: 1, Scope: journalScope(), Original: initial, ViewerID: viewerID, Images: plan.images, Binary: plan.binaryDigest}
	}
	if err = plan.pinApproved(journal, guardObserved, legacyObservation); err != nil {
		return err
	}
	if err = plan.checkGuardResources(); err != nil {
		return err
	}
	approvedGuard, err := plan.guardTarget()
	if err != nil {
		return err
	}
	if err = matchHandoffTarget(initial, approvedGuard); err != nil {
		return err
	}
	approvedLegacy, err := legacyObserved()
	if err != nil {
		return err
	}
	if err = matchHandoffTarget(initial, approvedLegacy); err != nil {
		return err
	}
	fmt.Println("preflight: effective native and released database targets match")

	// Fire both stops before waiting for either. nginx receives QUIT, not TERM;
	// Docker has no force-kill deadline, and disables automatic restart for the
	// manual stop. The Go listener closes while existing handlers keep running.
	if !resuming {
		fmt.Println("draining: stop admission on both published entries")
		nginxDone, viewerDone := make(chan error, 1), make(chan error, 1)
		go func() { nginxDone <- stopAndWait("nginx", nginxID, "SIGQUIT", nginxBefore) }()
		go func() { viewerDone <- stopAndWait("viewer", viewerID, "SIGTERM", viewerBefore) }()
		nginxErr, viewerErr := <-nginxDone, <-viewerDone
		if nginxErr != nil {
			return nginxErr
		}
		if viewerErr != nil {
			return viewerErr
		}
		if rollbackID != "" && currentProof.Mode == "guard" {
			before, err := inspectContainer(rollbackID)
			if err != nil {
				return err
			}
			if err := stopAndWait("viewer-rollback", rollbackID, "SIGTERM", before); err != nil {
				return err
			}
		}
	} else if rollbackID != "" {
		old, e := inspectContainer(rollbackID)
		if e != nil || old.State.Running || old.State.ExitCode != 0 {
			return errors.New("legacy writer is not drained")
		}
	}
	final, err := finalReport(viewerID)
	if err != nil {
		return err
	}
	if final.Redis == nil || initial.Redis == nil || *final.Redis != *initial.Redis || final.Instance != currentProof.Instance || final.Mode != currentProof.Mode || !sameTarget(initial.Target, final.Target) {
		return errors.New("final drain proof does not belong to the checked original writer")
	}
	fmt.Printf("final: unsettled=%d\n", final.Unsettled)
	if final.Unsettled != 0 {
		return errors.New("final check found unsettled receipts; keep nginx stopped, docker start the original native Viewer, settle through its protected published port, then rerun")
	}
	// Re-run the released loader check after draining too; file or environment
	// changes during draining must not silently select another database/schema.
	target, legacyRedis, err = legacyTarget()
	if err != nil {
		return err
	}
	if !sameTarget(final.Target, target) {
		return errors.New("released target changed during drain; restore the protected native Viewer")
	}
	for service, id := range map[string]string{"viewer": viewerID, "nginx": nginxID} {
		if err := stillStopped(service, id); err != nil {
			return err
		}
	}

	if err := plan.checkGuardResources(); err != nil {
		return err
	}
	if err := plan.checkRedisBinding(final.Redis, legacyRedis); err != nil {
		return err
	}
	guardObserved, legacyObservation, err = plan.requestedTargets(initial)
	if err != nil {
		return err
	}
	if freshOperation {
		journal.Original = final
	}
	if err = plan.pinApproved(journal, guardObserved, legacyObservation); err != nil {
		return err
	}
	journal.LastDrain = final
	journal.LastViewerID = viewerID
	if err = saveHandoffJournal(plan.stateDirectory, journal); err != nil {
		return err
	}
	final = journal.Original
	plan.retirementID = initial.Instance
	if err := plan.mediaHandoff(false); err != nil {
		return err
	}
	// No old writer runs until BOTH real published entries pass their guard
	// probes. --no-deps is essential: Compose must not start the private TS as
	// an implicit dependency before the proof is complete.
	defer func() {
		if result == nil {
			return
		}
		stop := func(service string) error {
			ids, err := serviceContainers(service)
			if err != nil {
				return fmt.Errorf("cannot locate actual %s for failure cleanup", service)
			}
			for _, id := range ids {
				if _, err = dockerOutput("stop", "--timeout=-1", id); err != nil {
					return fmt.Errorf("failed to stop %s", service)
				}
				state, err := inspectContainer(id)
				if err != nil || state.State.Running || state.State.Status != "exited" || state.State.OOMKilled || state.State.ExitCode != 0 {
					return fmt.Errorf("%s did not confirm a clean exit", service)
				}
			}
			return nil
		}
		// Failure also closes both entries together; a slow accepted HTTPS
		// response must not keep the directly published listener open.
		stopped := make(chan error, 2)
		for _, service := range []string{"nginx", "viewer"} {
			go func(service string) { stopped <- stop(service) }(service)
		}
		cleanupError := errors.Join(<-stopped, <-stopped, stop("viewer-rollback"))
		if cleanupError != nil {
			result = errors.Join(result, cleanupError)
			fmt.Fprintln(os.Stderr, "handback failure cleanup unconfirmed; keep public ports closed")
			return
		}
		fmt.Fprintln(os.Stderr, "handback failed: real entries and private writer confirmed exited; restore the reviewed native Compose configuration before recovery")
	}()
	if _, err := composeOutput("up", "-d", "--pull", "never", "--no-build", "--no-deps", "--force-recreate", "viewer"); err != nil {
		return errors.New("guard startup failed")
	}
	guardID, err := serviceID("viewer")
	if err != nil {
		return err
	}
	// Readiness waits on the local control channel, which does not proxy to TS.
	deadline := time.Now().Add(15 * time.Second)
	for {
		if _, err = dockerOutput("cp", os.Getenv("WG_HANDBACK_BINARY"), guardID+":"+handoffDir+"/client"); err == nil {
			var state handoffReport
			state, err = liveReport(guardID)
			if err == nil {
				if state.Redis == nil || final.Redis == nil || *state.Redis != *final.Redis || state.Mode != "guard" || !sameTarget(final.Target, state.Target) || state.Unsettled != 0 {
					return errors.New("candidate is not the guard for the checked native target")
				}
				break
			}
		}
		if time.Now().After(deadline) {
			return errors.New("guard control did not become ready")
		}
		time.Sleep(100 * time.Millisecond)
	}
	directURL, err := publishedURL("viewer", "8787", "http")
	if err != nil {
		return err
	}
	if err := probeStartedEntry(directURL); err != nil {
		return fmt.Errorf("published Viewer: %w", err)
	}
	fmt.Println("published Viewer: HTTP 503 ACCOUNT_PURGE_UNAVAILABLE")
	if _, err := composeOutput("up", "-d", "--pull", "never", "--no-build", "--no-deps", "--force-recreate", "nginx"); err != nil {
		return errors.New("nginx startup failed")
	}
	httpsURL, err := publishedURL("nginx", "8443", "https")
	if err != nil {
		return err
	}
	if err := probeStartedEntry(httpsURL); err != nil {
		return fmt.Errorf("HTTPS entry: %w", err)
	}
	fmt.Println("HTTPS entry: HTTP 503 ACCOUNT_PURGE_UNAVAILABLE")
	target, legacyRedis, err = legacyTarget()
	if err != nil {
		return err
	}
	if err := plan.checkRedisBinding(final.Redis, legacyRedis); err != nil {
		return err
	}
	if !sameTarget(final.Target, target) {
		return errors.New("released PG target changed before admission")
	}
	if _, _, err = plan.requestedTargets(final); err != nil {
		return err
	}
	if _, err := composeOutput("up", "-d", "--pull", "never", "--no-build", "--no-deps", "--force-recreate", "--wait", "viewer-rollback"); err != nil {
		return errors.New("private released writer startup failed")
	}
	for _, service := range []string{"viewer", "nginx", "viewer-rollback"} {
		if err := plan.verifyRunning(service); err != nil {
			return err
		}
	}
	if err := guardProbe(directURL); err != nil {
		return fmt.Errorf("final published Viewer: %w", err)
	}
	if err := guardProbe(httpsURL); err != nil {
		return fmt.Errorf("final HTTPS entry: %w", err)
	}
	journal.Accepted = true
	if err = saveHandoffJournal(plan.stateDirectory, journal); err != nil {
		return err
	}
	fmt.Println("handback complete: public entry serves through the guarded Viewer")
	return nil
}

func executableSHA256(path string) (string, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	hash := sha256.Sum256(data)
	return fmt.Sprintf("%x", hash), nil
}
func printGuardResources(docs string) error {
	if err := viewer.CheckRequestResources(docs); err != nil {
		return err
	}
	binary, err := executableSHA256("/proc/self/exe")
	if err != nil {
		return err
	}
	data, _ := json.Marshal(map[string]any{"uid": os.Getuid(), "schema": viewer.RequestSchemaSHA256, "binary": binary})
	fmt.Println("GUARD_RESOURCES=" + string(data))
	return nil
}
func (p *handbackPlan) checkGuardResources() error {
	args := append([]string{"run", "--rm", "--no-deps", "-T", "viewer-handoff-check"}, p.guardCommand...)
	data, err := composeOutput(append(args, "-check-resources")...)
	expected := p.binaryDigest
	if err != nil {
		return errors.New("guard resource probe execution failed before drain")
	}
	if err == nil {
		for _, line := range strings.Split(string(data), "\n") {
			var facts struct {
				UID            *int `json:"uid"`
				Schema, Binary string
			}
			if strings.HasPrefix(line, "GUARD_RESOURCES=") && json.Unmarshal([]byte(strings.TrimPrefix(line, "GUARD_RESOURCES=")), &facts) == nil && facts.UID != nil && facts.Schema == viewer.RequestSchemaSHA256 && facts.Binary == expected {
				fmt.Printf("guard resources: uid=%d schema_sha256=%s binary_sha256=%s\n", *facts.UID, facts.Schema, facts.Binary)
				return nil
			}
		}
	}
	return fmt.Errorf("guard resource probe did not match candidate (output_bytes=%d)", len(data))
}

func (p *handbackPlan) mediaHandoff(checkOnly bool) error {
	flag := "-retire-media-generation"
	if checkOnly {
		flag = "-check-media-handoff"
	}
	args := append([]string{"run", "--rm", "--no-deps", "-T", "viewer-handoff-check"}, p.guardCommand...)
	out, err := composeOutput(append(args, flag, "-media-retirement-id", p.retirementID)...)
	if err != nil {
		return errors.New("media cache handoff not confirmed; keep legacy refresh closed")
	}
	fmt.Println(string(out))
	return nil
}

func (p *handbackPlan) checkRedisBinding(original, released *viewer.RedisBinding) error {
	if original == nil || released == nil {
		return errors.New("original or released Redis binding unavailable; upgrade the protected native writer before handback")
	}
	args := append([]string{"run", "--rm", "--no-deps", "-T", "viewer-handoff-check"}, p.guardCommand...)
	out, err := composeOutput(append(args, "-redis-binding")...)
	if err == nil {
		for _, line := range strings.Split(string(out), "\n") {
			var candidate viewer.RedisBinding
			if strings.HasPrefix(line, "REDIS_BINDING=") && json.Unmarshal([]byte(strings.TrimPrefix(line, "REDIS_BINDING=")), &candidate) == nil {
				if candidate != *original || candidate != *released {
					return errors.New("Redis instance or logical DB differs between original, candidate guard and released writer")
				}
				fmt.Printf("Redis binding: original=guard=released enabled=%t run_id=%s db=%d\n", candidate.Enabled, candidate.RunID, candidate.DB)
				return nil
			}
		}
	}
	return errors.New("candidate Redis binding cannot be verified")
}
