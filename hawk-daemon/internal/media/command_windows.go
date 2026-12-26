package media

import (
	"context"
	"os/exec"
	"syscall"

	"golang.org/x/sys/windows"
)

// 从无控制台的桌面端启动时，抽帧不应闪出命令行窗口。
func mediaCommand(ctx context.Context, name string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_NO_WINDOW}
	return cmd
}
