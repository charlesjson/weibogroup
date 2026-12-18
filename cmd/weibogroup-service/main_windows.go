// Command weibogroup-service manages a single-machine installation under the
// Windows Service Control Manager. All writable paths live under ProgramData.
package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
)

var installDir string

type service struct{}

func (service) Execute(_ []string, requests <-chan svc.ChangeRequest, changes chan<- svc.Status) (bool, uint32) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	status := svc.Status{State: svc.StartPending, WaitHint: 30000}
	changes <- status
	ready := make(chan struct{})
	done := make(chan error, 1)
	go func() { done <- run(ctx, ready) }()
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case err := <-done:
			if err != nil {
				log.Print(err)
				return true, 1
			}
			log.Print("Stopped")
			return false, 0
		case <-ready:
			ready = nil
			status = svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}
			changes <- status
			log.Print("Ready")
		case req := <-requests:
			if req.Cmd == svc.Stop || req.Cmd == svc.Shutdown {
				status = svc.Status{State: svc.StopPending, WaitHint: 30000}
				cancel()
			}
			changes <- status
		case <-ticker.C:
			if status.State != svc.Running {
				status.CheckPoint++
				changes <- status
			}
		}
	}
}

// Keep the job handle for the service lifetime. Windows closes it on process
// exit, including crashes, so recovery never leaves an orphan database behind.
func superviseChildren() error {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return err
	}
	var limit windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	limit.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	_, err = windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&limit)), uint32(unsafe.Sizeof(limit)))
	if err != nil {
		return err
	}
	if err = windows.AssignProcessToJobObject(job, windows.CurrentProcess()); err != nil {
		return err
	}
	// CTRL_BREAK_EVENT reaches Go's os.Interrupt handlers in the shared console.
	alloc := windows.NewLazySystemDLL("kernel32.dll").NewProc("AllocConsole")
	if ok, _, err := alloc.Call(); ok == 0 && !errors.Is(err, windows.ERROR_ACCESS_DENIED) {
		return err
	}
	return nil
}

type child struct {
	cmd  *exec.Cmd
	done chan struct{}
}

func stopChildren(children []child) {
	for _, c := range children {
		select {
		case <-c.done:
			continue
		default:
			if err := windows.GenerateConsoleCtrlEvent(windows.CTRL_BREAK_EVENT, uint32(c.cmd.Process.Pid)); err != nil {
				log.Print(err)
			}
		}
	}
	deadline := time.After(65 * time.Second)
	for _, c := range children {
		select {
		case <-c.done:
		case <-deadline:
			log.Print("Worker shutdown timeout")
			for _, other := range children {
				_ = other.cmd.Process.Kill()
			}
			return
		}
	}
}

func run(ctx context.Context, ready chan<- struct{}) error {
	if err := superviseChildren(); err != nil {
		return err
	}
	// Always migrate the local archive, even if a development environment
	// configured machine-wide overrides.
	os.Unsetenv("WEIBO_CHAT_DB_URL")
	os.Unsetenv("WEIBO_SKIP_MIGRATIONS")
	os.Unsetenv("LOG_DIR")
	log.Print("Starting database")
	if err := startDatabase(); err != nil {
		return err
	}
	defer stopDatabase()
	cfg, err := prepareDatabase(ctx)
	if err != nil {
		return err
	}
	viewerURL := cfg.ViewerURL()

	data, err := os.Getwd()
	if err != nil {
		return err
	}
	bin := filepath.Join(installDir, "bin")
	socket := filepath.Join(data, "run", "service.sock")
	// The private directory belongs exclusively to this service. A hard stop
	// can leave Windows AF_UNIX reparse points behind.
	for _, name := range []string{socket, filepath.Join(data, "run", "worker.sock")} {
		if st, err := os.Lstat(name); err == nil && st.Mode()&os.ModeSocket != 0 {
			if err := os.Remove(name); err != nil {
				return err
			}
		}
	}
	for key, value := range map[string]string{
		"WEIBO_CHAT_CONFIG":     filepath.Join(data, "config.yaml"),
		"WEIBO_PROFILES_DIR":    filepath.Join(data, "profiles"),
		"WEIBO_SKIP_MIGRATIONS": "1",
		"AI_ANALYSIS_SOCKET":    socket,
		"PATH":                  bin + ";" + os.Getenv("PATH"),
	} {
		if err := os.Setenv(key, value); err != nil {
			return err
		}
	}
	names := []string{"analysis-worker", "matcher", "telegram-worker", "collector", "viewer"}
	failures := make(chan error, len(names))
	var children []child
	defer func() { stopChildren(children) }()
	for _, name := range names {
		var args []string
		if name == "viewer" {
			args = []string{"-public", filepath.Join(installDir, "public"), "-docs", filepath.Join(installDir, "assets", "viewer-docs")}
		}
		cmd := exec.Command(filepath.Join(bin, "weibogroup-"+name+".exe"), args...)
		cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_NEW_PROCESS_GROUP}
		cmd.Env = append(os.Environ(), "SERVICE_NAME="+name)
		out, err := openLog(name)
		if err != nil {
			return err
		}
		cmd.Stdout, cmd.Stderr = out, out
		if name == "matcher" {
			// Matcher already writes its structured logs to logs/matcher.log.
			cmd.Stdout = nil
		}
		err = cmd.Start()
		out.Close()
		if err != nil {
			return err
		}
		done := make(chan struct{})
		children = append(children, child{cmd, done})
		go func() {
			err := cmd.Wait()
			close(done)
			failures <- fmt.Errorf("%s exited: %v", name, err)
		}()
	}

	check := time.NewTicker(500 * time.Millisecond)
	defer check.Stop()
	deadline := time.After(90 * time.Second)
	client := http.Client{Timeout: 3 * time.Second, Transport: &http.Transport{}}
	missed := 0
	for {
		select {
		case <-ctx.Done():
			return nil
		case err := <-failures:
			return err
		case <-deadline:
			return errors.New("startup timed out, check worker logs")
		case <-check.C:
			resp, err := client.Get(viewerURL + "health/ready")
			if err == nil {
				resp.Body.Close()
				if resp.StatusCode != http.StatusOK {
					err = fmt.Errorf("HTTP %s", resp.Status)
				}
			}
			if err != nil {
				missed++
				if ready == nil && missed >= 3 {
					return fmt.Errorf("viewer health check: %w", err)
				}
				continue
			}
			missed = 0
			if ready != nil {
				conn, err := net.DialTimeout("unix", socket, time.Second)
				if err != nil {
					continue
				}
				conn.Close()
				updateShortcuts(viewerURL)
				close(ready)
				ready = nil
				deadline = nil
				check.Reset(30 * time.Second)
			}
		}
	}
}

// The installer grants write access to these two files only. Respect users
// who have removed either shortcut since installation.
func updateShortcuts(viewerURL string) {
	for _, folder := range []*windows.KNOWNFOLDERID{windows.FOLDERID_PublicDesktop, windows.FOLDERID_CommonPrograms} {
		dir, err := windows.KnownFolderPath(folder, 0)
		if err != nil {
			log.Printf("locate shortcut: %v", err)
			continue
		}
		path := filepath.Join(dir, "WeiboGroup.url")
		content := "[InternetShortcut]\r\nURL=" + viewerURL + "\r\n"
		current, err := os.ReadFile(path)
		if os.IsNotExist(err) || string(current) == content {
			continue
		}
		if err == nil {
			err = os.WriteFile(path, []byte(content), 0644)
		}
		if err != nil {
			log.Printf("update shortcut: %v", err)
		}
	}
}

func openLog(name string) (*os.File, error) {
	path := filepath.Join("logs", name+".log")
	if st, err := os.Stat(path); err == nil && st.Size() >= 10<<20 {
		if err := os.Rename(path, path+".old"); err != nil {
			return nil, err
		}
	}
	return os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
}

func main() {
	exe, err := os.Executable()
	if err != nil {
		log.Fatal(err)
	}
	installDir = filepath.Dir(exe)
	if err := os.Chdir(filepath.Join(os.Getenv("ProgramData"), "WeiboGroup")); err != nil {
		log.Fatal(err)
	}
	if err := os.MkdirAll("logs", 0700); err != nil {
		log.Fatal(err)
	}
	out, err := openLog("service")
	if err != nil {
		log.Fatal(err)
	}
	defer out.Close()
	log.SetOutput(out)
	if err := svc.Run("WeiboGroup", service{}); err != nil {
		log.Print(err)
	}
}
