package main

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// A narrow I/O seam also permits deterministic sync-failure tests. No runtime
// environment flag bypasses durability checks.
var syncHandoffFile = func(file *os.File) error { return file.Sync() }

func syncHandoffDirectory(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	return syncHandoffFile(f)
}
func syncHandoffAncestors(path string) error {
	for {
		if err := syncHandoffDirectory(path); err != nil {
			return err
		}
		parent := filepath.Dir(path)
		if parent == path {
			return nil
		}
		path = parent
	}
}
func writeSyncedHandoffFile(path string, data []byte, mode os.FileMode) error {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
	if err != nil {
		return err
	}
	if _, err = f.Write(data); err == nil {
		err = syncHandoffFile(f)
	}
	closed := f.Close()
	if err != nil {
		return err
	}
	return closed
}
func approvedResources(dir string) (map[string]string, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	hashes := map[string]string{}
	for _, entry := range entries {
		if !entry.Type().IsRegular() {
			return nil, errors.New("approved resources must be regular files")
		}
		path := filepath.Join(dir, entry.Name())
		file, err := os.Open(path)
		if err != nil {
			return nil, err
		}
		err = syncHandoffFile(file)
		file.Close()
		if err != nil {
			return nil, err
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return nil, err
		}
		hashes[entry.Name()] = fmt.Sprintf("%x", sha256.Sum256(data))
	}
	for _, required := range []string{"approval.json", "runtime.cjs", "cache.cjs", "compose.json"} {
		if hashes[required] == "" {
			return nil, errors.New("approved resource set is incomplete")
		}
	}
	if err = syncHandoffAncestors(dir); err != nil {
		return nil, err
	}
	return hashes, nil
}
