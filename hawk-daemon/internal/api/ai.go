package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"time"
)

// AIProvider 仅指向启动此 daemon 的 Electron 实例。端口和凭证不接受请求参数覆盖。
// 使用独立的环回连接，不转发局域网密钥、Cookie、解锁票据或用户提供的请求头。
type AIProvider struct {
	base, token string
	client      *http.Client
}

func NewAIProvider(port int, token string) *AIProvider {
	if port < 1 || port > 65535 || token == "" {
		return nil
	}
	return &AIProvider{
		base:   "http://127.0.0.1:" + strconv.Itoa(port),
		token:  token,
		client: &http.Client{Transport: &http.Transport{MaxIdleConnsPerHost: 4, IdleConnTimeout: time.Minute}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }},
	}
}

type aiStatus struct {
	Enabled  bool     `json:"enabled"`
	Ready    bool     `json:"ready"`
	Progress *float64 `json:"progress,omitempty"`
}

type aiSearchResult struct {
	IDs []string `json:"ids"`
}

func (p *AIProvider) call(ctx context.Context, method, route string, body io.Reader, dest any) int {
	req, err := http.NewRequestWithContext(ctx, method, p.base+route, body)
	if err != nil {
		return http.StatusServiceUnavailable
	}
	req.Header.Set("Authorization", "Bearer "+p.token)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := p.client.Do(req)
	if err != nil {
		return http.StatusServiceUnavailable
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusBadRequest {
		return http.StatusBadRequest
	}
	if res.StatusCode != http.StatusOK || json.NewDecoder(io.LimitReader(res.Body, 64<<10)).Decode(dest) != nil {
		return http.StatusServiceUnavailable
	}
	return http.StatusOK
}

func (s *Server) handleAIStatus(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	var status aiStatus
	if s.AI != nil {
		ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
		defer cancel()
		if s.AI.call(ctx, http.MethodGet, "/status", nil, &status) != http.StatusOK {
			writeError(w, http.StatusServiceUnavailable, CodeNotReady, "目标设备 AI 服务不可用")
			return
		}
	}
	writeOK(w, status)
}

func (s *Server) handleAISearch(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	// 参考图是最长边 512 像素的 WebP，预留 Base64 和视图字段的空间。模型侧统一校验查询契约。
	const maxPayload = 2 << 20
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxPayload))
	if err != nil || !json.Valid(body) {
		msg := "AI 搜索请求无效"
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			msg = "AI 搜索请求超过 2 MiB"
		}
		writeError(w, http.StatusBadRequest, CodeInvalidParam, msg)
		return
	}
	if s.AI == nil {
		writeError(w, http.StatusServiceUnavailable, CodeNotReady, "目标设备未启用 AI 搜索")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 35*time.Second)
	defer cancel()
	var result aiSearchResult
	status := s.AI.call(ctx, http.MethodPost, "/search", bytes.NewReader(body), &result)
	if status == http.StatusBadRequest {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "AI 查询参数无效或参考图不可用")
		return
	}
	if status != http.StatusOK || result.IDs == nil || len(result.IDs) > 200 {
		writeError(w, http.StatusServiceUnavailable, CodeNotReady, "目标设备的 AI 索引未就绪或服务繁忙")
		return
	}
	writeOK(w, result)
}
