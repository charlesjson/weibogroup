package main

import (
	"archive/tar"
	"bytes"
	"encoding/json"
	"errors"
	"github.com/google/uuid"
	"io"
	"os"
	"path/filepath"
	"syscall"
)

// Snapshot bytes never enter container stdout/stderr. Docker cp transfers a
// private result file through the API, outside the container logging driver.
func writeProbeResult(value any) error {
	path := os.Getenv("WG_HANDOFF_TARGET_FILE")
	if path == "" {
		return errors.New("private target result channel is required")
	}
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return errors.New("private target channel unavailable")
	}
	data, err := json.Marshal(value)
	if err != nil {
		return errors.New("target serialization failed")
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return errors.New("private target channel unavailable")
	}
	defer f.Close()
	if _, err = f.Write(data); err != nil {
		return errors.New("private target write failed")
	}
	return f.Sync()
}
func privateTargetProbe(service, entrypoint string, command []string, env ...string) ([]byte, error) {
	name := "wg-target-" + uuid.NewString()
	path := "/tmp/" + name + "/result.json"
	args := []string{"run", "--no-deps", "-T", "--name", name, "-e", "WG_HANDOFF_TARGET_FILE=" + path}
	for _, value := range env {
		args = append(args, "-e", value)
	}
	if entrypoint != "" {
		args = append(args, "--entrypoint", entrypoint)
	}
	args = append(args, service)
	args = append(args, command...)
	defer func() { _, _ = dockerOutput("rm", "-f", name) }()
	if _, err := composeOutput(args...); err != nil {
		return nil, errors.New("private target probe failed")
	}
	archive, err := dockerOutput("cp", name+":"+path, "-")
	if err != nil {
		return nil, errors.New("private target result unavailable")
	}
	reader := tar.NewReader(bytes.NewReader(archive))
	header, err := reader.Next()
	if err != nil || header.Size < 1 || header.Size > 16*1024*1024 {
		return nil, errors.New("invalid private target result")
	}
	result, err := io.ReadAll(io.LimitReader(reader, 16*1024*1024+1))
	if err != nil {
		return nil, errors.New("private target result unreadable")
	}
	return result, nil
}

func quietTargetProbe() error {
	sink, err := os.OpenFile(os.DevNull, os.O_WRONLY, 0)
	if err != nil {
		return err
	}
	defer sink.Close()
	if err = syscall.Dup2(int(sink.Fd()), 1); err != nil {
		return err
	}
	return syscall.Dup2(int(sink.Fd()), 2)
}
