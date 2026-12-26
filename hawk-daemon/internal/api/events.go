package api

import (
	"encoding/json"
	"net/http"

	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/library"
)

func eventDTOVisible(guard library.LockGuard, dto library.ItemDTO) bool {
	paths := dto.Paths
	if len(paths) == 0 {
		paths = []string{dto.Path}
	}
	if !guard.ItemVisible(paths, dto.Categories, dto.Tags) {
		return false
	}
	// DTO 会携带全部位置；混合公开/锁内位置时保守跳过，不能只放行后把锁内路径一起广播。
	for _, path := range paths {
		if !guard.EntryVisible(path, nil, nil) {
			return false
		}
	}
	return true
}

func invalidatedEvent(id string) library.Event {
	data, _ := json.Marshal(map[string]string{"id": id})
	return library.Event{Name: library.EventItemInvalidated, Data: data}
}

func (s *Server) visibleTaskResources(guard library.LockGuard, resources []library.TaskActiveResource) []library.TaskActiveResource {
	visible := make([]library.TaskActiveResource, 0, len(resources))
	for _, resource := range resources {
		dto, ok := s.Lib.Index.GetDTO(resource.ID)
		if ok && eventDTOVisible(guard, dto) {
			visible = append(visible, library.TaskResourceFromDTO(dto))
		}
	}
	return visible
}

// filterEvent 按当前 SSE 连接的票据过滤完整素材负载；仅 id 的结构信号不含锁内元数据。
func (s *Server) filterEvent(r *http.Request, event library.Event) (library.Event, bool) {
	guard := s.lockGuard(r)
	switch event.Name {
	case library.EventItemAdded, library.EventItemUpdated, library.EventItemRestored:
		var dto library.ItemDTO
		if json.Unmarshal(event.Data, &dto) != nil {
			return event, false
		}
		if eventDTOVisible(guard, dto) {
			return event, true
		}
		if event.Name == library.EventItemAdded {
			return event, false
		}
		// 位置移入锁内后，其他未解锁客户端仍需清除旧位置；只发 id，不泄露新路径与元数据。
		return invalidatedEvent(dto.ID), true
	case library.EventItemsUpdated:
		var payload struct {
			Items []library.ItemDTO `json:"items"`
		}
		if json.Unmarshal(event.Data, &payload) != nil {
			return event, false
		}
		visible := make([]library.ItemDTO, 0, len(payload.Items))
		for _, dto := range payload.Items {
			if eventDTOVisible(guard, dto) {
				visible = append(visible, dto)
			}
		}
		if len(visible) == 0 {
			return event, false
		}
		payload.Items = visible
		data, err := json.Marshal(payload)
		if err != nil {
			return event, false
		}
		event.Data = data
		return event, true
	case library.EventTaskProgress:
		var payload library.TaskProgress
		if json.Unmarshal(event.Data, &payload) != nil {
			return event, false
		}
		payload.ActiveResources = s.visibleTaskResources(guard, payload.ActiveResources)
		data, err := json.Marshal(payload)
		if err != nil {
			return event, false
		}
		event.Data = data
		return event, true
	}
	return event, true
}

func (s *Server) handleEvents(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeError(w, http.StatusInternalServerError, CodeInternal, "streaming unsupported")
		return
	}
	id, ch := s.Lib.Bus.Subscribe()
	defer s.Lib.Bus.Unsubscribe(id)
	access := accessFrom(r)

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(": connected\n\n"))
	flusher.Flush()

	for {
		select {
		case <-r.Context().Done():
			return
		case event, ok := <-ch:
			if !ok {
				return
			}
			// 已连接的其他标签页也要遵守注销和密钥撤销，不能继续接收后续事件。
			if access.KeyID != "" {
				if _, valid := s.resolveAccess(r); !valid {
					return
				}
			}
			event, visible := s.filterEvent(r, event)
			if !visible {
				continue
			}
			_, _ = w.Write([]byte("event: " + event.Name + "\n"))
			_, _ = w.Write([]byte("data: "))
			_, _ = w.Write(event.Data)
			_, _ = w.Write([]byte("\n\n"))
			flusher.Flush()
		}
	}
}
