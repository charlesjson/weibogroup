//go:build !linux

package viewer

import (
	"errors"
	"os"
)

// Without an atomic no-replace operation, keep the staged copy for recovery.
func restoreAbsent(_ *os.Root, _, _ string) error {
	return errors.New("atomic profile restoration is unavailable on this platform")
}
