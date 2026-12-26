package api

import (
	"net/http"
	"slices"
	"strings"

	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/library"
)

type itemListRequest struct {
	IncludeFilterCounts bool `json:"include_filter_counts"`
	IncludeSearchText   bool `json:"include_search_text"`

	IDs               []string `json:"ids"`
	Keywords          []string `json:"keywords"`
	Tags              []string `json:"tags"`
	Star              *int     `json:"star"`
	Folders           []string `json:"folders"`
	FoldersExact      bool     `json:"folders_exact"`
	Categories        []string `json:"categories"`
	CategoriesMatch   *string  `json:"categories_match"`
	ExcludeCategories []string `json:"exclude_categories"`
	ExcludeTags       []string `json:"exclude_tags"`
	ExcludeFolders    []string `json:"exclude_folders"`
	WithoutCategories bool     `json:"without_categories"`
	WithoutTags       bool     `json:"without_tags"`
	Ext               *string  `json:"ext"`
	Annotation        *string  `json:"annotation"`
	URL               *string  `json:"url"`
	MinSideGte        *int     `json:"min_side_gte"`
	MinSideLte        *int     `json:"min_side_lte"`
	MinWidth          *int     `json:"min_width"`
	MaxWidth          *int     `json:"max_width"`
	MinHeight         *int     `json:"min_height"`
	MaxHeight         *int     `json:"max_height"`
	Color             *string  `json:"color"`
	InTrash           bool     `json:"in_trash"`
	OrderBy           *string  `json:"order_by"`
	Order             *string  `json:"order"`
	Offset            int      `json:"offset"`
	Limit             int      `json:"limit"`
}

func (s *Server) buildItemQuery(req itemListRequest, r *http.Request) (library.ItemQuery, *apiError) {
	q := library.ItemQuery{
		IDs:               req.IDs,
		Keywords:          req.Keywords,
		Tags:              req.Tags,
		Star:              req.Star,
		Folders:           req.Folders,
		FoldersExact:      req.FoldersExact,
		Categories:        req.Categories,
		ExcludeCategories: req.ExcludeCategories,
		ExcludeTags:       req.ExcludeTags,
		ExcludeFolders:    req.ExcludeFolders,
		WithoutCategories: req.WithoutCategories,
		WithoutTags:       req.WithoutTags,
		InTrash:           req.InTrash,
		Offset:            max(0, req.Offset),
		Limit:             req.Limit,
	}
	if q.Limit <= 0 {
		q.Limit = 50
	}
	if req.CategoriesMatch != nil {
		q.CategoriesMatch = *req.CategoriesMatch
	}
	if req.Ext != nil {
		q.Ext = strings.ToLower(strings.TrimPrefix(strings.TrimSpace(*req.Ext), "."))
	}
	if req.Annotation != nil {
		q.Annotation = *req.Annotation
	}
	if req.URL != nil {
		q.URL = *req.URL
	}
	q.MinSideGte = req.MinSideGte
	q.MinSideLte = req.MinSideLte
	q.MinWidth = req.MinWidth
	q.MaxWidth = req.MaxWidth
	q.MinHeight = req.MinHeight
	q.MaxHeight = req.MaxHeight
	if req.Color != nil && strings.TrimSpace(*req.Color) != "" {
		r, g, b, ok := library.ParseHex(*req.Color)
		if !ok {
			return q, &apiError{Code: CodeInvalidParam, Message: "颜色格式无效"}
		}
		lab := library.RGBToLab(r, g, b)
		q.Color = &lab
	}
	if req.OrderBy != nil {
		q.OrderBy = strings.ToLower(strings.TrimSpace(*req.OrderBy))
	}
	if req.Order != nil {
		q.Order = strings.ToLower(strings.TrimSpace(*req.Order))
	}
	switch q.OrderBy {
	case "", "modification_time", "name", "size", "star", "ids":
	default:
		return q, &apiError{Code: CodeInvalidParam, Message: "order_by 须为 modification_time/name/size/star/ids"}
	}
	switch q.Order {
	case "", "asc", "desc":
	default:
		return q, &apiError{Code: CodeInvalidParam, Message: "order 须为 asc/desc"}
	}
	guard := s.lockGuard(r)
	for _, folder := range q.Folders {
		if guard.FolderViewLocked(folder) {
			return q, &apiError{Code: CodeLocked, Message: "文件夹已锁定"}
		}
	}
	for _, category := range q.Categories {
		if guard.CategoryLocked(category) {
			return q, &apiError{Code: CodeLocked, Message: "分类已锁定"}
		}
	}
	for _, tag := range q.Tags {
		if guard.TagLocked(tag) {
			return q, &apiError{Code: CodeLocked, Message: "标签已锁定"}
		}
	}
	q.LockGuard = guard
	return q, nil
}

// 当前行可读时，同内容的其他位置仍可能位于锁内。只裁剪本次请求独有的 DTO。
func filterItemLocations(guard library.LockGuard, dto *library.ItemDTO) {
	if guard.IsEmpty() {
		return
	}
	// paths/folders 是展示路径，而随目录移入回收站的锁保留实际路径前缀。
	prefix := ""
	if library.IsInTrash(dto.Path) {
		prefix = library.TrashPrefix
	}
	dto.Paths = slices.DeleteFunc(dto.Paths, func(path string) bool { return !guard.EntryVisible(prefix+path, nil, nil) })
	dto.Folders = slices.DeleteFunc(dto.Folders, func(dir string) bool { return guard.FolderViewLocked(prefix + dir) })
}

func (s *Server) readItemQuery(w http.ResponseWriter, r *http.Request) (library.ItemQuery, bool) {
	var req itemListRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, err.Error())
		return library.ItemQuery{}, false
	}
	q, apiErr := s.buildItemQuery(req, r)
	if apiErr != nil {
		status := http.StatusBadRequest
		if apiErr.Code == CodeLocked {
			status = http.StatusForbidden
		}
		writeError(w, status, apiErr.Code, apiErr.Message)
		return q, false
	}
	q.IncludeSearchText = req.IncludeSearchText
	q.IncludeFilterCounts = req.IncludeFilterCounts
	return q, true
}

func (s *Server) handleItemList(w http.ResponseWriter, r *http.Request) {
	q, ok := s.readItemQuery(w, r)
	if !ok {
		return
	}
	result := s.Lib.Index.Query(q)
	for i := range result.Items {
		filterItemLocations(q.LockGuard, &result.Items[i])
	}
	writeOK(w, map[string]any{
		"items":      result.Items,
		"total":      result.Total,
		"total_size": result.TotalSize,
		"offset":     q.Offset,
		"limit":      q.Limit,
	})
}

func (s *Server) handleItemSkeleton(w http.ResponseWriter, r *http.Request) {
	q, ok := s.readItemQuery(w, r)
	if !ok {
		return
	}
	writeOK(w, s.Lib.Index.QuerySkeleton(q))
}

func (s *Server) handleItemDetail(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	id := strings.TrimSpace(query.Get("id"))
	if id == "" {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "缺少 id")
		return
	}
	var path *string
	if query.Has("path") {
		value := query.Get("path")
		path = &value
	}
	dto, ok := s.Lib.Index.GetDTOAt(id, path)
	if !ok {
		writeError(w, http.StatusBadRequest, CodeItemNotFound, "item 不存在")
		return
	}
	guard := s.lockGuard(r)
	if !guard.EntryVisible(dto.Path, dto.Categories, dto.Tags) {
		writeError(w, http.StatusForbidden, CodeLocked, "内容已锁定")
		return
	}
	filterItemLocations(guard, &dto)
	writeOK(w, dto)
}

func (s *Server) handleItemCount(w http.ResponseWriter, r *http.Request) {
	writeOK(w, s.Lib.Index.Count(s.lockGuard(r)))
}

func (s *Server) handleItemAggregate(w http.ResponseWriter, r *http.Request) {
	var body struct {
		IDs []string `json:"ids"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, err.Error())
		return
	}
	tags, categories, ok := s.Lib.Index.CommonTaxonomy(body.IDs, s.lockGuard(r))
	if !ok {
		writeError(w, http.StatusForbidden, CodeLocked, "内容已锁定")
		return
	}
	writeOK(w, map[string]any{"common_tags": tags, "common_categories": categories})
}

func (s *Server) handleItemDuplicates(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Offset int `json:"offset"`
		Limit  int `json:"limit"`
	}
	if r.ContentLength != 0 {
		if err := decodeJSON(r, &body); err != nil {
			writeError(w, http.StatusBadRequest, CodeInvalidParam, err.Error())
			return
		}
	}
	if body.Limit <= 0 {
		body.Limit = 50
	}
	if body.Limit > 100 {
		body.Limit = 100
	}
	groups := s.Lib.Duplicates(s.lockGuard(r))
	total := len(groups)
	start := min(max(0, body.Offset), total)
	end := min(total, start+body.Limit)
	out := make([]map[string]any, 0, end-start)
	for _, group := range groups[start:end] {
		entries := make([]map[string]any, 0, len(group.Entries))
		for _, item := range group.Entries {
			entries = append(entries, map[string]any{"item": item})
		}
		out = append(out, map[string]any{"id": group.ID, "entries": entries})
	}
	writeOK(w, map[string]any{
		"groups": out,
		"total":  total,
		"offset": start,
		"limit":  body.Limit,
	})
}
