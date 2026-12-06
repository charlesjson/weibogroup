package browserlogin

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

// FindBrowserBinary locates a Chromium-based browser executable on the current
// host. WEIBO_BROWSER_BIN takes precedence when it points to an existing file.
func FindBrowserBinary() string {
	return findBrowserBinaryFor(runtime.GOOS, os.Getenv, os.Stat, exec.LookPath)
}

func findBrowserBinaryFor(
	goos string,
	getenv func(string) string,
	stat func(string) (os.FileInfo, error),
	lookPath func(string) (string, error),
) string {
	if configured := strings.TrimSpace(getenv("WEIBO_BROWSER_BIN")); configured != "" {
		if info, err := stat(configured); err == nil && !info.IsDir() {
			return configured
		}
	}

	var direct []string
	var commands []string

	switch goos {
	case "windows":
		for _, root := range []string{getenv("ProgramFiles(x86)"), getenv("ProgramFiles"), getenv("LocalAppData")} {
			root = strings.TrimSpace(root)
			if root == "" {
				continue
			}
			direct = append(direct,
				filepath.Join(root, "Microsoft", "Edge", "Application", "msedge.exe"),
				filepath.Join(root, "Google", "Chrome", "Application", "chrome.exe"),
				filepath.Join(root, "Chromium", "Application", "chrome.exe"),
			)
		}
		commands = []string{"msedge", "chrome"}
	case "darwin":
		direct = []string{
			"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
			"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
			"/Applications/Chromium.app/Contents/MacOS/Chromium",
		}
		commands = []string{"google-chrome", "microsoft-edge", "chromium"}
	default:
		commands = []string{
			"chromium-browser",
			"chromium",
			"google-chrome",
			"google-chrome-stable",
			"microsoft-edge",
		}
		direct = []string{
			"/usr/bin/chromium-browser",
			"/usr/bin/chromium",
			"/usr/bin/google-chrome",
		}
	}

	if goos == "windows" || goos == "darwin" {
		if found := firstExistingFile(direct, stat); found != "" {
			return found
		}
		return firstCommand(commands, lookPath)
	}
	if found := firstCommand(commands, lookPath); found != "" {
		return found
	}
	return firstExistingFile(direct, stat)
}

func firstExistingFile(paths []string, stat func(string) (os.FileInfo, error)) string {
	for _, p := range paths {
		if p == "" {
			continue
		}
		if info, err := stat(p); err == nil && !info.IsDir() {
			return p
		}
	}
	return ""
}

func firstCommand(names []string, lookPath func(string) (string, error)) string {
	for _, name := range names {
		if p, err := lookPath(name); err == nil && p != "" {
			return p
		}
	}
	return ""
}
