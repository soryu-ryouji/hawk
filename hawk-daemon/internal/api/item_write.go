package api

import (
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/library"
)

func (s *Server) handleItemUpdate(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ID               string   `json:"id"`
		AddTags          []string `json:"add_tags"`
		AddCategories    []string `json:"add_categories"`
		AppendAnnotation *string  `json:"append_annotation"`
		Path             *string  `json:"path"`
		Name             *string  `json:"name"`
		Tags             []string `json:"tags"`
		Categories       []string `json:"categories"`
		FolderPath       *string  `json:"folder_path"`
		Star             *int     `json:"star"`
		Annotation       *string  `json:"annotation"`
		URL              *string  `json:"url"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, err.Error())
		return
	}
	if strings.TrimSpace(body.ID) == "" {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "缺少 id")
		return
	}
	if (body.Annotation != nil && body.AppendAnnotation != nil) || (body.Tags != nil && body.AddTags != nil) || (body.Categories != nil && body.AddCategories != nil) {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "同一字段不能同时覆盖和追加")
		return
	}
	loc, ok := s.Lib.Index.FindLocation(body.ID, body.Path, boolPtr(false))
	if !ok {
		writeError(w, http.StatusBadRequest, CodeItemNotFound, "item 不存在")
		return
	}
	if !s.itemVisible(r, body.ID) {
		writeError(w, http.StatusForbidden, CodeLocked, "内容已锁定")
		return
	}
	if body.Star != nil && (*body.Star < 0 || *body.Star > 5) {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "评分须为 0–5")
		return
	}
	if body.Name != nil || body.FolderPath != nil {
		targetRel, err := s.renamedRel(loc.LibraryPath, body.Name, body.FolderPath)
		if err != nil {
			writeError(w, http.StatusBadRequest, CodeInvalidParam, err.Error())
			return
		}
		if targetRel != loc.LibraryPath {
			targetAbs, _ := s.Lib.Paths.ToAbsolute(targetRel)
			if _, err := os.Stat(targetAbs); err == nil {
				writeError(w, http.StatusBadRequest, CodeFileExists, "目标文件已存在")
				return
			}
			oldAbs, _ := s.Lib.Paths.ToAbsolute(loc.LibraryPath)
			s.Lib.SuppressPath(oldAbs, 2*time.Second)
			s.Lib.SuppressPath(targetAbs, 2*time.Second)
			if err := os.Rename(oldAbs, targetAbs); err != nil {
				writeError(w, http.StatusInternalServerError, CodeInternal, "重命名失败: "+err.Error())
				return
			}
			s.Lib.MovePath(oldAbs, targetAbs)
		}
	}
	if body.AddTags != nil || body.AddCategories != nil || body.AppendAnnotation != nil || body.Tags != nil || body.Categories != nil || body.Star != nil || body.Annotation != nil || body.URL != nil {
		_, _, err := s.Lib.ApplyMetadata(body.ID, func(item *library.Item) {
			// 在库的写锁内读取并追加，预览期间其他客户端提交的修改也会保留。
			if body.AppendAnnotation != nil {
				note := strings.TrimSpace(*body.AppendAnnotation)
				if note != "" && !strings.Contains("\n"+item.Annotation+"\n", "\n"+note+"\n") {
					if item.Annotation != "" {
						item.Annotation += "\n"
					}
					item.Annotation += note
				}
			}
			if body.AddTags != nil {
				item.Tags = library.NormalizeNameList(append(item.Tags, body.AddTags...))
			}
			if body.AddCategories != nil {
				item.Categories = library.NormalizeNameList(append(item.Categories, body.AddCategories...))
			}
			if body.Tags != nil {
				item.Tags = library.NormalizeNameList(body.Tags)
			}
			if body.Categories != nil {
				item.Categories = library.NormalizeNameList(body.Categories)
			}
			if body.Star != nil {
				item.Star = *body.Star
			}
			if body.Annotation != nil {
				item.Annotation = strings.TrimSpace(*body.Annotation)
			}
			if body.URL != nil {
				item.URL = strings.TrimSpace(*body.URL)
			}
		})
		if err != nil {
			writeError(w, http.StatusInternalServerError, CodeInternal, err.Error())
			return
		}
	}
	dto, _ := s.Lib.Index.GetDTO(body.ID)
	writeOK(w, dto)
}

func (s *Server) handleItemBatchUpdate(w http.ResponseWriter, r *http.Request) {
	var body struct {
		IDs              []string  `json:"ids"`
		Paths            []*string `json:"paths"`
		AddTags          []string  `json:"add_tags"`
		AddCategories    []string  `json:"add_categories"`
		Star             *int      `json:"star"`
		RemoveTags       []string  `json:"remove_tags"`
		RemoveCategories []string  `json:"remove_categories"`
		FolderPath       *string   `json:"folder_path"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, err.Error())
		return
	}
	if len(body.IDs) == 0 {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "ids 不能为空")
		return
	}
	if body.AddTags == nil && body.AddCategories == nil && body.Star == nil && body.RemoveTags == nil && body.RemoveCategories == nil && body.FolderPath == nil {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "至少提供一个更新字段")
		return
	}
	if body.Star != nil && (*body.Star < 0 || *body.Star > 5) {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "评分须为 0–5")
		return
	}
	missing := make([]string, 0)
	conflicts := make([]string, 0)
	// 同内容可以有多个位置。移动按原位置执行；元数据由 ApplyMetadataBatch 按内容去重。
	seenPaths := map[string]struct{}{}
	moved := 0
	ids := make([]string, 0, len(body.IDs))
	guard := s.lockGuard(r)
	for i, id := range body.IDs {
		paths, categories, tags, ok := s.Lib.Index.LockProjection(id)
		if !ok || !guard.ItemVisible(paths, categories, tags) {
			missing = append(missing, id)
			continue
		}
		ids = append(ids, id)
		if body.FolderPath == nil {
			continue
		}
		var path *string
		if i < len(body.Paths) {
			path = body.Paths[i]
		}
		if path != nil {
			if _, seen := seenPaths[*path]; seen {
				continue
			}
		}
		loc, ok := s.Lib.Index.FindLocation(id, path, boolPtr(false))
		if !ok || !guard.EntryVisible(loc.LibraryPath, categories, tags) {
			missing = append(missing, id)
			continue
		}
		seenPaths[loc.LibraryPath] = struct{}{}
		targetRel, err := s.renamedRel(loc.LibraryPath, nil, body.FolderPath)
		if err != nil {
			missing = append(missing, id)
			continue
		}
		if targetRel == loc.LibraryPath {
			continue
		}
		targetAbs, _ := s.Lib.Paths.ToAbsolute(targetRel)
		if _, err := os.Stat(targetAbs); err == nil {
			conflicts = append(conflicts, filepath.Base(targetRel))
			continue
		}
		oldAbs, _ := s.Lib.Paths.ToAbsolute(loc.LibraryPath)
		s.Lib.SuppressPath(oldAbs, 2*time.Second)
		s.Lib.SuppressPath(targetAbs, 2*time.Second)
		if err := os.Rename(oldAbs, targetAbs); err != nil {
			missing = append(missing, id)
			continue
		}
		s.Lib.MovePath(oldAbs, targetAbs)
		moved++
	}
	if body.AddTags == nil && body.AddCategories == nil && body.Star == nil && body.RemoveTags == nil && body.RemoveCategories == nil {
		writeOK(w, map[string]any{"updated": moved, "missing_ids": missing, "conflicts": conflicts})
		return
	}
	updated, batchMissing, err := s.Lib.ApplyMetadataBatch(ids, func(item *library.Item) {
		if body.AddTags != nil {
			for _, tag := range library.NormalizeNameList(body.AddTags) {
				if !contains(item.Tags, tag) {
					item.Tags = append(item.Tags, tag)
				}
			}
		}
		if body.AddCategories != nil {
			for _, category := range library.NormalizeNameList(body.AddCategories) {
				if !contains(item.Categories, category) {
					item.Categories = append(item.Categories, category)
				}
			}
		}
		if body.RemoveTags != nil {
			item.Tags = removeAll(item.Tags, body.RemoveTags)
		}
		if body.RemoveCategories != nil {
			item.Categories = removeAll(item.Categories, body.RemoveCategories)
		}
		if body.Star != nil {
			item.Star = *body.Star
		}
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, CodeInternal, err.Error())
		return
	}
	missing = append(missing, batchMissing...)
	writeOK(w, map[string]any{"updated": updated, "missing_ids": unique(missing), "conflicts": conflicts})
}

func (s *Server) handleItemDelete(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ID   string  `json:"id"`
		Path *string `json:"path"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, err.Error())
		return
	}
	if strings.TrimSpace(body.ID) == "" {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "缺少 id")
		return
	}
	if !s.itemVisible(r, body.ID) {
		writeError(w, http.StatusForbidden, CodeLocked, "内容已锁定")
		return
	}
	var locations []library.LocationSnapshot
	if body.Path != nil {
		if loc, ok := s.Lib.Index.FindLocation(body.ID, body.Path, boolPtr(false)); ok {
			locations = []library.LocationSnapshot{loc}
		}
	} else {
		locations = s.Lib.Index.ItemLocations(body.ID, boolPtr(false))
	}
	if len(locations) == 0 {
		writeError(w, http.StatusBadRequest, CodeItemNotFound, "item 不存在或已在回收站")
		return
	}
	for _, loc := range locations {
		abs, _ := s.Lib.Paths.ToAbsolute(loc.Path)
		trashAbs := s.Lib.FindFreeTrashPath(loc.LibraryPath, false)
		library.EnsureParentDir(trashAbs)
		s.Lib.SuppressPath(abs, 2*time.Second)
		s.Lib.SuppressPath(trashAbs, 2*time.Second)
		if err := os.Rename(abs, trashAbs); err != nil {
			writeError(w, http.StatusInternalServerError, CodeInternal, "移入回收站失败: "+err.Error())
			return
		}
		s.Lib.MovePath(abs, trashAbs)
	}
	writeSuccess(w)
}

func (s *Server) handleItemRestore(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ID   string  `json:"id"`
		Path *string `json:"path"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, err.Error())
		return
	}
	var locations []library.LocationSnapshot
	if body.Path != nil {
		if loc, ok := s.Lib.Index.FindLocation(body.ID, body.Path, boolPtr(true)); ok {
			locations = []library.LocationSnapshot{loc}
		}
	} else {
		locations = s.Lib.Index.ItemLocations(body.ID, boolPtr(true))
	}
	if len(locations) == 0 {
		writeError(w, http.StatusBadRequest, CodeItemNotFound, "item 不存在或不在回收站")
		return
	}
	restored := 0
	conflict := 0
	for _, loc := range locations {
		abs, _ := s.Lib.Paths.ToAbsolute(loc.Path)
		targetAbs, _ := s.Lib.Paths.ToAbsolute(loc.LibraryPath)
		if _, err := os.Stat(targetAbs); err == nil {
			conflict++
			continue
		}
		library.EnsureParentDir(targetAbs)
		s.Lib.SuppressPath(abs, 2*time.Second)
		s.Lib.SuppressPath(targetAbs, 2*time.Second)
		if err := os.Rename(abs, targetAbs); err != nil {
			writeError(w, http.StatusInternalServerError, CodeInternal, "恢复失败: "+err.Error())
			return
		}
		s.Lib.MovePath(abs, targetAbs)
		restored++
	}
	if restored == 0 && conflict > 0 {
		writeError(w, http.StatusBadRequest, CodeFileExists, "原路径已被占用")
		return
	}
	writeSuccess(w)
}

func (s *Server) renamedRel(currentRel string, newName, newFolder *string) (string, error) {
	name := library.NameOf(currentRel)
	ext := library.ExtOf(currentRel)
	if newName != nil {
		name = strings.TrimSpace(*newName)
	}
	if !library.IsValidName(name) {
		return "", fmt.Errorf("非法文件名")
	}
	dir := library.DirOf(currentRel)
	if newFolder != nil {
		dir = strings.TrimSpace(*newFolder)
	}
	if dir != "" && !library.IsValidLibraryPath(dir) {
		return "", fmt.Errorf("非法文件夹路径")
	}
	filename := name
	if ext != "" {
		filename += "." + ext
	}
	if dir == "" {
		return filename, nil
	}
	return dir + "/" + filename, nil
}

func contains(list []string, value string) bool {
	for _, item := range list {
		if item == value {
			return true
		}
	}
	return false
}

func removeAll(list, remove []string) []string {
	set := map[string]struct{}{}
	for _, value := range remove {
		set[value] = struct{}{}
	}
	out := make([]string, 0, len(list))
	for _, value := range list {
		if _, ok := set[value]; !ok {
			out = append(out, value)
		}
	}
	return out
}

func unique(values []string) []string {
	seen := map[string]struct{}{}
	out := make([]string, 0, len(values))
	for _, value := range values {
		if _, ok := seen[value]; ok {
			continue
		}
		seen[value] = struct{}{}
		out = append(out, value)
	}
	return out
}

func boolPtr(value bool) *bool { return &value }
