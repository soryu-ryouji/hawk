package api

import (
	"encoding/json"
	"net/http"
	"slices"
	"strconv"

	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/library"
)

func eventDTOVisible(guard library.LockGuard, dto library.ItemDTO) bool {
	if !guard.EntryVisible(dto.Path, dto.Categories, dto.Tags) {
		return false
	}
	// DTO 会携带全部位置；混合公开/锁内位置时保守跳过，不能只放行后把锁内路径一起广播。
	prefix := ""
	if library.IsInTrash(dto.Path) {
		prefix = library.TrashPrefix
	}
	for _, path := range dto.Paths {
		if guard.HasLockedAncestor(prefix + path) {
			return false
		}
	}
	return true
}

func invalidatedEvent(id string, sequence uint64) library.Event {
	data, _ := json.Marshal(map[string]string{"id": id})
	return library.Event{Sequence: sequence, Name: library.EventItemInvalidated, Data: data}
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

// filterEvent 按当前 SSE 连接的票据过滤素材和隐藏项。locks.changed 发布时已统一裁剪。
func (s *Server) filterEvent(r *http.Request, event library.Event) (library.Event, bool) {
	guard := s.lockGuard(r)
	switch event.Name {
	case library.EventGlobalFilterChange:
		if guard.IsEmpty() {
			return event, true
		}
		var snapshot library.GlobalFilterSnapshot
		if json.Unmarshal(event.Data, &snapshot) != nil {
			return event, false
		}
		snapshot.Folders = slices.DeleteFunc(snapshot.Folders, guard.HasLockedAncestor)
		data, err := json.Marshal(snapshot)
		if err != nil {
			return event, false
		}
		event.Data = data
		return event, true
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
		return invalidatedEvent(dto.ID, event.Sequence), true
	case library.EventItemsUpdated:
		if guard.IsEmpty() {
			return event, true
		}
		var payload struct {
			Items          []library.ItemDTO `json:"items"`
			InvalidatedIDs []string          `json:"invalidated_ids,omitempty"`
		}
		if json.Unmarshal(event.Data, &payload) != nil {
			return event, false
		}
		visible := payload.Items[:0]
		for _, dto := range payload.Items {
			if eventDTOVisible(guard, dto) {
				visible = append(visible, dto)
			} else {
				// 批量加锁定标签或分类后，旧卡片也必须从其他客户端撤下。
				payload.InvalidatedIDs = append(payload.InvalidatedIDs, dto.ID)
			}
		}
		if len(payload.InvalidatedIDs) == 0 {
			return event, true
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

func writeSSEEvent(w http.ResponseWriter, event library.Event) {
	_, _ = w.Write([]byte("id: " + strconv.FormatUint(event.Sequence, 10) + "\n"))
	_, _ = w.Write([]byte("event: " + event.Name + "\n"))
	_, _ = w.Write([]byte("data: "))
	_, _ = w.Write(event.Data)
	_, _ = w.Write([]byte("\n\n"))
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
			writeSSEEvent(w, event)
			flusher.Flush()
		}
	}
}
