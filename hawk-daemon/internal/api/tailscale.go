package api

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"time"
)

// tailscaleStatusTimeout 限制 Tailscale 状态查询，避免发现流程被外部命令拖住。
const tailscaleStatusTimeout = 500 * time.Millisecond

type tailscaleStatus struct {
	Peer map[string]struct {
		TailscaleIPs []string `json:"TailscaleIPs"`
	} `json:"Peer"`
}

// parseTailscalePeerIPv4s 从 `tailscale status --json` 的输出里取同 tailnet 其他节点的 IPv4 地址。
// 不包含 Self：本机节点由发现流程自己过滤。
func parseTailscalePeerIPv4s(data []byte) []net.IP {
	var status tailscaleStatus
	if err := json.Unmarshal(data, &status); err != nil {
		return nil
	}
	seen := map[string]bool{}
	ips := make([]net.IP, 0, len(status.Peer))
	for _, peer := range status.Peer {
		for _, raw := range peer.TailscaleIPs {
			ip := net.ParseIP(raw).To4()
			if ip == nil || ip.IsLoopback() || ip.IsUnspecified() {
				continue
			}
			key := ip.String()
			if seen[key] {
				continue
			}
			seen[key] = true
			ips = append(ips, ip)
		}
	}
	sort.Slice(ips, func(i, j int) bool { return ips[i].String() < ips[j].String() })
	return ips
}

// tailscalePeerIPv4s 枚举当前 tailnet 其他节点的 IPv4 地址。
// 未安装、未运行或查询失败都返回空，调用方继续只用广播探测。
func tailscalePeerIPv4s() []net.IP {
	executable := tailscaleExecutable()
	if executable == "" {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), tailscaleStatusTimeout)
	defer cancel()
	output, err := exec.CommandContext(ctx, executable, "status", "--json").Output()
	if err != nil {
		return nil
	}
	return parseTailscalePeerIPv4s(output)
}

// tailscaleExecutable 优先查 PATH，再查各平台默认安装位置。
func tailscaleExecutable() string {
	if path, err := exec.LookPath("tailscale"); err == nil {
		return path
	}
	var candidates []string
	switch runtime.GOOS {
	case "windows":
		for _, base := range []string{os.Getenv("ProgramFiles"), os.Getenv("ProgramFiles(x86)")} {
			if base != "" {
				candidates = append(candidates, filepath.Join(base, "Tailscale", "tailscale.exe"))
			}
		}
	case "darwin":
		candidates = []string{
			"/Applications/Tailscale.app/Contents/MacOS/Tailscale",
			"/usr/local/bin/tailscale",
			"/opt/homebrew/bin/tailscale",
		}
	default:
		candidates = []string{"/usr/bin/tailscale", "/usr/local/bin/tailscale"}
	}
	for _, candidate := range candidates {
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			return candidate
		}
	}
	return ""
}
