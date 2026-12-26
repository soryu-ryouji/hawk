//go:build !windows

package media

import "os/exec"

var mediaCommand = exec.CommandContext
