//go:build !windows

package api

import (
	"errors"
	"os"
)

func launchUpdater(zip string) error {
	_ = zip
	_ = os.Getenv("HAWK_UPDATE_SCRIPT")
	return errors.New("整包 updater 当前仅支持 Windows")
}
