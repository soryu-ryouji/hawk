package library

import (
	"sort"
	"strings"
)

const colorMatchThreshold = 25.0

// QueryResult 是 item/list 的结果。
type QueryResult struct {
	Items     []ItemDTO
	Total     int
	TotalSize int64
}

type SkeletonResult struct {
	Items        []ItemSkeletonDTO `json:"items"`
	TotalSize    int64             `json:"total_size"`
	FilterCounts *FilterCounts     `json:"filter_counts,omitempty"`
}

type FilterCounts struct {
	Stars      [6]int         `json:"stars"`
	Extensions map[string]int `json:"extensions"`
}

type LibraryCounts struct {
	All           int `json:"all"`
	Root          int `json:"root"`
	Trash         int `json:"trash"`
	Uncategorized int `json:"uncategorized"`
	Untagged      int `json:"untagged"`
}

// LibraryCounts 同一读锁内按位置统计侧栏数量，无需构造详情快照或排序。
func (idx *Index) LibraryCounts(hidden GlobalFilterSnapshot, guard LockGuard) LibraryCounts {
	idx.mu.RLock()
	defer idx.mu.RUnlock()
	var counts LibraryCounts
	for _, item := range idx.byHash {
		excluded := intersects(item.Tags, hidden.Tags) || intersects(item.Categories, hidden.Categories)
		for _, loc := range item.Locations {
			if !guard.EntryVisible(loc.Path, item.Categories, item.Tags) {
				continue
			}
			if IsInTrash(loc.Path) {
				counts.Trash++
				continue
			}
			if excluded || excludedFolder(loc.Path, hidden.Folders) {
				continue
			}
			counts.All++
			if DirOf(loc.Path) == "" {
				counts.Root++
			}
			if len(item.Categories) == 0 {
				counts.Uncategorized++
			}
			if len(item.Tags) == 0 {
				counts.Untagged++
			}
		}
	}
	return counts
}

func intersects(values, excluded []string) bool {
	for _, name := range excluded {
		if containsString(values, name) {
			return true
		}
	}
	return false
}

func excludedFolder(path string, excluded []string) bool {
	for _, folder := range excluded {
		if folder != "" && locInFolder(path, folder, false) {
			return true
		}
	}
	return false
}

// Query 执行过滤、排序与分页。过滤为 AND 语义，结果按位置展开。
func (idx *Index) Query(q ItemQuery) QueryResult {
	entries, totalSize, _ := idx.filter(q, false)
	total := len(entries)
	sortEntries(entries, q)

	offset := max(0, q.Offset)
	limit := q.Limit
	if limit <= 0 {
		limit = 50
	}
	if offset >= len(entries) {
		return QueryResult{Items: []ItemDTO{}, Total: total, TotalSize: totalSize}
	}
	end := min(len(entries), offset+limit)
	items := make([]ItemDTO, 0, end-offset)
	for i := offset; i < end; i++ {
		entry := &entries[i]
		items = append(items, entry.item.toDTOAt(&entry.loc, q.InTrash))
	}
	return QueryResult{Items: items, Total: total, TotalSize: totalSize}
}

// QuerySkeleton 与 Query 共用过滤和排序，不分页，可按需统计筛选项。
func (idx *Index) QuerySkeleton(q ItemQuery) SkeletonResult {
	entries, totalSize, counts := idx.filter(q, true)
	sortEntries(entries, q)
	out := make([]ItemSkeletonDTO, 0, len(entries))
	for _, entry := range entries {
		var searchText string
		if q.IncludeSearchText {
			searchText = strings.TrimSpace(strings.Join(entry.item.Tags, "\n") + "\n" + strings.Join(entry.item.Categories, "\n") + "\n" + entry.item.Annotation)
		}
		out = append(out, ItemSkeletonDTO{
			SearchText:   searchText,
			ID:           entry.item.ID,
			ResourceKind: ResourceKindForPath(entry.loc.Path),
			Path:         entry.loc.Path,
			Width:        entry.item.Width,
			Height:       entry.item.Height,
			Star:         entry.item.Star,
			Size:         entry.loc.Size,
			Media:        mediaAt(entry.loc.Path, entry.item.Media),
		})
	}
	return SkeletonResult{Items: out, TotalSize: totalSize, FilterCounts: counts}
}

type querySnapshot struct {
	ID         string
	Tags       []string
	Categories []string
	Star       int
	Annotation string
	URL        string
	Width      int
	Height     int
	Media      *MediaInfo
	Palette    []PaletteColor
	Locations  []PathEntry
}

func (s *querySnapshot) toDTOAt(loc *PathEntry, trashView bool) ItemDTO {
	paths := make([]string, 0, len(s.Locations))
	folders := make([]string, 0, len(s.Locations))
	seen := map[string]struct{}{}
	for i := range s.Locations {
		l := &s.Locations[i]
		if IsInTrash(l.Path) != trashView {
			continue
		}
		display := l.Path
		if trashView {
			display = TrashToLibraryPath(l.Path)
		}
		paths = append(paths, display)
		dir := DirOf(display)
		if dir != "" {
			if _, ok := seen[dir]; !ok {
				seen[dir] = struct{}{}
				folders = append(folders, dir)
			}
		}
	}
	palette := make([]PaletteColorDTO, 0, len(s.Palette))
	for _, p := range s.Palette {
		palette = append(palette, PaletteColorDTO{Color: ToHex(p.R, p.G, p.B), Percentage: p.Percentage})
	}
	display := loc.Path
	if trashView {
		display = TrashToLibraryPath(loc.Path)
	}
	var url *string
	if s.URL != "" {
		u := s.URL
		url = &u
	}
	var annotation *string
	if s.Annotation != "" {
		a := s.Annotation
		annotation = &a
	}
	return ItemDTO{
		ID:               s.ID,
		ResourceKind:     ResourceKindForPath(loc.Path),
		Path:             loc.Path,
		Name:             NameOf(display),
		Ext:              ExtOf(display),
		Width:            s.Width,
		Height:           s.Height,
		Size:             loc.Size,
		URL:              url,
		Tags:             append([]string{}, s.Tags...),
		Categories:       append([]string{}, s.Categories...),
		Paths:            paths,
		Folders:          folders,
		Star:             s.Star,
		Annotation:       annotation,
		ModificationTime: loc.ModificationTime,
		Palette:          palette,
		Media:            mediaAt(loc.Path, s.Media),
	}
}

type queryEntry struct {
	item *querySnapshot
	loc  PathEntry
}

func (idx *Index) filter(q ItemQuery, skeleton bool) ([]queryEntry, int64, *FilterCounts) {
	var counts *FilterCounts
	if skeleton && q.IncludeFilterCounts {
		counts = &FilterCounts{Extensions: make(map[string]int)}
	}
	wantExt := strings.ToLower(q.Ext)
	idx.mu.RLock()
	defer idx.mu.RUnlock()

	if q.OrderBy == "ids" && len(q.IDs) == 0 {
		return nil, 0, counts
	}
	// 网格按可见 id 补详情。直接查已有哈希索引，同一内容只展开一次，再统一应用过滤与锁。
	candidates := idx.byHash
	if len(q.IDs) > 0 {
		candidates = make(map[string]*Item, len(q.IDs))
		for _, id := range q.IDs {
			if item := idx.byHash[id]; item != nil {
				candidates[id] = item
			}
		}
	}

	entries := make([]queryEntry, 0)
	var totalSize int64
	for _, item := range candidates {
		if len(q.Tags) > 0 {
			ok := true
			for _, tag := range q.Tags {
				if !containsString(item.Tags, tag) {
					ok = false
					break
				}
			}
			if !ok {
				continue
			}
		}
		matchStar := q.Star == nil || item.Star == *q.Star
		if !matchStar && counts == nil {
			continue
		}
		if len(q.Categories) > 0 {
			matchAll := strings.EqualFold(q.CategoriesMatch, "all")
			if matchAll {
				ok := true
				for _, category := range q.Categories {
					if !containsString(item.Categories, category) {
						ok = false
						break
					}
				}
				if !ok {
					continue
				}
			} else {
				ok := false
				for _, category := range q.Categories {
					if containsString(item.Categories, category) {
						ok = true
						break
					}
				}
				if !ok {
					continue
				}
			}
		}
		if intersects(item.Categories, q.ExcludeCategories) || intersects(item.Tags, q.ExcludeTags) {
			continue
		}
		if q.WithoutCategories && len(item.Categories) > 0 {
			continue
		}
		if q.WithoutTags && len(item.Tags) > 0 {
			continue
		}
		if q.Annotation != "" && !strings.Contains(strings.ToLower(item.Annotation), strings.ToLower(q.Annotation)) {
			continue
		}
		if q.URL != "" && !strings.Contains(strings.ToLower(item.URL), strings.ToLower(q.URL)) {
			continue
		}
		if q.MinSideGte != nil || q.MinSideLte != nil {
			side := min(item.Width, item.Height)
			if side <= 0 {
				continue
			}
			if q.MinSideGte != nil && side < *q.MinSideGte {
				continue
			}
			if q.MinSideLte != nil && side > *q.MinSideLte {
				continue
			}
		}
		if q.MinWidth != nil || q.MaxWidth != nil {
			if item.Width <= 0 {
				continue
			}
			if q.MinWidth != nil && item.Width < *q.MinWidth {
				continue
			}
			if q.MaxWidth != nil && item.Width > *q.MaxWidth {
				continue
			}
		}
		if q.MinHeight != nil || q.MaxHeight != nil {
			if item.Height <= 0 {
				continue
			}
			if q.MinHeight != nil && item.Height < *q.MinHeight {
				continue
			}
			if q.MaxHeight != nil && item.Height > *q.MaxHeight {
				continue
			}
		}
		if q.Color != nil {
			matched := false
			threshold := colorMatchThreshold * colorMatchThreshold
			for _, p := range item.paletteLab {
				if DeltaESquared(p.Lab, *q.Color) <= threshold {
					matched = true
					break
				}
			}
			if !matched {
				continue
			}
		}

		var snap *querySnapshot
		for _, loc := range item.Locations {
			if IsInTrash(loc.Path) != q.InTrash {
				continue
			}
			if !q.LockGuard.IsEmpty() && !q.LockGuard.EntryVisible(loc.Path, item.Categories, item.Tags) {
				continue
			}
			if len(q.Keywords) > 0 {
				ok := true
				display := loc.Path
				if q.InTrash {
					display = TrashToLibraryPath(loc.Path)
				}
				name := strings.ToLower(NameOf(display))
				annotation := strings.ToLower(item.Annotation)
				for _, keyword := range q.Keywords {
					k := strings.ToLower(keyword)
					if !strings.Contains(name, k) && !strings.Contains(annotation, k) {
						ok = false
						break
					}
				}
				if !ok {
					continue
				}
			}
			if len(q.Folders) > 0 {
				ok := false
				for _, folder := range q.Folders {
					if locInFolder(loc.Path, folder, q.FoldersExact) {
						ok = true
						break
					}
				}
				if !ok {
					continue
				}
			}
			if excludedFolder(loc.Path, q.ExcludeFolders) {
				continue
			}
			// 先限制可见位置，再分别忽略评分或格式自身的条件。只有两者都命中才返回该行。
			var ext string
			if wantExt != "" || counts != nil {
				ext = ExtOf(TrashToLibraryPath(loc.Path))
			}
			matchExt := wantExt == "" || ext == wantExt
			if counts != nil {
				if matchExt && item.Star >= 0 && item.Star < len(counts.Stars) {
					counts.Stars[item.Star]++
				}
				if matchStar && ext != "" {
					counts.Extensions[ext]++
				}
			}
			if !matchStar || !matchExt {
				continue
			}
			// 首个可见位置才复制快照。骨架排序不需要整份调色板、路径集合或标签。
			if snap == nil {
				snap = &querySnapshot{ID: item.ID, Star: item.Star, Width: item.Width, Height: item.Height, Media: cloneMedia(item.Media)}
				if !skeleton || q.IncludeSearchText {
					snap.Tags = append([]string{}, item.Tags...)
					snap.Categories = append([]string{}, item.Categories...)
					snap.Annotation = item.Annotation
				}
				if !skeleton {
					snap.URL = item.URL
					snap.Palette = append([]PaletteColor{}, item.paletteLab...)
					snap.Locations = append([]PathEntry{}, item.Locations...)
				}
			}
			entries = append(entries, queryEntry{item: snap, loc: loc})
			totalSize += loc.Size
		}
	}
	return entries, totalSize, counts
}

func sortEntries(entries []queryEntry, q ItemQuery) {
	orderBy := strings.ToLower(strings.TrimSpace(q.OrderBy))
	desc := !strings.EqualFold(q.Order, "asc")
	var rank map[string]int
	if orderBy == "ids" {
		rank = make(map[string]int, len(q.IDs))
		for i, id := range q.IDs {
			if _, seen := rank[id]; !seen {
				rank[id] = i
			}
		}
		desc = false
	}
	sort.Slice(entries, func(i, j int) bool {
		a, b := &entries[i], &entries[j]
		cmp := 0
		switch orderBy {
		case "ids":
			cmp = compareInt(rank[a.item.ID], rank[b.item.ID])
		case "name":
			an := strings.ToLower(NameOf(TrashToLibraryPath(a.loc.Path)))
			bn := strings.ToLower(NameOf(TrashToLibraryPath(b.loc.Path)))
			cmp = strings.Compare(an, bn)
		case "size":
			cmp = compareInt64(a.loc.Size, b.loc.Size)
		case "star":
			cmp = compareInt(a.item.Star, b.item.Star)
		default:
			cmp = compareInt64(a.loc.ModificationTime, b.loc.ModificationTime)
		}
		if cmp == 0 {
			cmp = strings.Compare(a.item.ID, b.item.ID)
		}
		if cmp == 0 {
			cmp = strings.Compare(a.loc.Path, b.loc.Path)
		}
		if desc {
			return cmp > 0
		}
		return cmp < 0
	})
}

func compareInt(a, b int) int {
	switch {
	case a < b:
		return -1
	case a > b:
		return 1
	default:
		return 0
	}
}

func compareInt64(a, b int64) int {
	switch {
	case a < b:
		return -1
	case a > b:
		return 1
	default:
		return 0
	}
}

// locInFolder 判断位置是否在文件夹内。folder 为空表示整个素材库；
// exact 为 true 时只匹配直接位于该目录下的位置。
func locInFolder(locPath, folder string, exact bool) bool {
	dir := DirOf(TrashToLibraryPath(locPath))
	if exact {
		return dir == folder
	}
	return folder == "" || dir == folder || strings.HasPrefix(dir, folder+"/")
}
