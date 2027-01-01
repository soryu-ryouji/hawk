//go:build windows

package api

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
)

func launchUpdater(zip string) error {
	script := os.Getenv("HAWK_UPDATE_SCRIPT")
	appDir := os.Getenv("HAWK_APP_DIR")
	if script == "" || appDir == "" {
		return fmt.Errorf("缺少 HAWK_UPDATE_SCRIPT 或 HAWK_APP_DIR")
	}
	ps := filepath.Join(os.Getenv("SystemRoot"), "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
	if _, err := os.Stat(ps); err != nil {
		ps = "powershell.exe"
	}
	c := exec.Command(ps, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", script, "-WaitPid", fmt.Sprint(os.Getpid()), "-Zip", zip, "-AppDir", appDir, "-Exe", "hawk.exe", "-RemovePackage")
	c.Dir = filepath.Dir(zip)
	c.SysProcAttr = &syscall.SysProcAttr{CreationFlags: 0x00000008}
	if err := c.Start(); err != nil {
		return err
	}
	_ = c.Process.Release()
	return nil
}
