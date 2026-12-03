//go:build linux

package viewer

import (
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
)

// Open the confined parent once; never replace a directory created during recovery.
func restoreAbsent(root *os.Root, from, to string) error {
	dir, err := root.Open(filepath.Dir(to))
	if err != nil {
		return err
	}
	defer dir.Close()
	fd := int(dir.Fd())
	return unix.Renameat2(fd, filepath.Base(from), fd, filepath.Base(to), unix.RENAME_NOREPLACE)
}
