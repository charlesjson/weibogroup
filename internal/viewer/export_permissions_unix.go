//go:build !windows

package viewer

import "os"

func trustedExportPermissions(_ string, info os.FileInfo) bool {
	return info.Mode().Perm()&0002 == 0
}
