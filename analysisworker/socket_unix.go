//go:build !windows

package main

import (
	"os"
	"syscall"
)

// Bootstrap the dedicated bind mount on a fresh container installation.
func prepareSocketDirectory() error {
	const dir = "/app/run/analysis"
	if os.Geteuid() != 0 || os.Getenv("AI_ANALYSIS_SOCKET") != dir+"/service.sock" {
		return nil
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	if err := os.Chown(dir, 1000, 1000); err != nil {
		return err
	}
	if err := syscall.Setgroups(nil); err != nil {
		return err
	}
	if err := syscall.Setgid(1000); err != nil {
		return err
	}
	return syscall.Setuid(1000)
}
