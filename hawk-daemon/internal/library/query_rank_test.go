package library

import (
	"maps"
	"strconv"
	"testing"
)

func TestSkeletonFilterCounts(t *testing.T) {
	idx := NewIndex()
	idx.Hydrate([]*Item{
		{ID: "a", Star: 5, Locations: []PathEntry{
			{Path: "album/photo.JPG", Size: 8}, {Path: "album/other/photo.jpg", Size: 4},
			{Path: "album/photo.PNG"}, {Path: "album/photo"}, {Path: "album/hidden/photo.jpg"},
			{Path: "album/draft.jpg"}, {Path: "outside/photo.jpg"},
		}},
		{ID: "b", Locations: []PathEntry{{Path: "album/photo-b.jpg"}, {Path: "album/photo.gif"}}},
		{ID: "c", Star: 3, Tags: []string{"hidden"}, Locations: []PathEntry{{Path: "album/photo-c.jpg"}}},
		{ID: "d", Star: 5, Categories: []string{"hidden"}, Locations: []PathEntry{{Path: "album/photo-d.webp"}}},
	})
	q := ItemQuery{
		IncludeFilterCounts: true, Folders: []string{"album"}, Keywords: []string{"photo"},
		ExcludeFolders: []string{"album/hidden"}, ExcludeTags: []string{"hidden"}, ExcludeCategories: []string{"hidden"},
		Star: new(5), Ext: "JPG",
	}
	result := idx.QuerySkeleton(q)
	counts := result.FilterCounts
	if len(result.Items) != 2 || result.TotalSize != 12 || counts == nil || counts.Stars != [6]int{1, 0, 0, 0, 0, 2} ||
		!maps.Equal(counts.Extensions, map[string]int{"jpg": 2, "png": 1}) {
		t.Fatalf("交叉筛选应按可见位置分别忽略自身条件，得到 %+v %+v", result, counts)
	}
	q.Star = new(0)
	q.Ext = "png"
	result = idx.QuerySkeleton(q)
	counts = result.FilterCounts
	if len(result.Items) != 0 || result.TotalSize != 0 || counts == nil || counts.Stars != [6]int{5: 1} ||
		!maps.Equal(counts.Extensions, map[string]int{"jpg": 1, "gif": 1}) {
		t.Fatalf("无匹配结果时仍应返回可替换的条件，得到 %+v %+v", result, counts)
	}
	q.Star, q.Ext = nil, ""
	counts = idx.QuerySkeleton(q).FilterCounts
	if counts == nil || counts.Stars != [6]int{2, 0, 0, 0, 0, 4} || !maps.Equal(counts.Extensions, map[string]int{"jpg": 3, "gif": 1, "png": 1}) {
		t.Fatalf("无扩展名的位置仅应计入评分，得到 %+v", counts)
	}
	q.OrderBy = "ids"
	counts = idx.QuerySkeleton(q).FilterCounts
	if counts == nil || counts.Stars != [6]int{} || counts.Extensions == nil || len(counts.Extensions) != 0 {
		t.Fatalf("空排名不应保留上次统计，得到 %+v", counts)
	}
}

func TestViewportQueryRetainsFiltersAndLocations(t *testing.T) {
	idx := NewIndex()
	idx.Hydrate([]*Item{
		{ID: "a", Star: 3, Tags: []string{"photo"}, Locations: []PathEntry{{Path: "one/2.png", Size: 10}, {Path: "one/1.png", Size: 10}, {Path: "two/3.png", Size: 10}}},
		{ID: "b", Locations: []PathEntry{{Path: "one/4.png"}}},
		{ID: "c", Tags: []string{"photo"}, Locations: []PathEntry{{Path: "one/5.png"}}},
	})
	q := ItemQuery{IDs: []string{"a", "missing", "b", "a"}, Folders: []string{"one"}, Tags: []string{"photo"}, OrderBy: "ids"}
	page := idx.Query(q)
	skeleton := idx.QuerySkeleton(q)
	rows := skeleton.Items
	if page.Total != 2 || page.TotalSize != 20 || skeleton.TotalSize != page.TotalSize || len(rows) != 2 {
		t.Fatalf("page = %+v, skeleton = %+v", page, skeleton)
	}
	for i, path := range []string{"one/1.png", "one/2.png"} {
		if page.Items[i].Path != path || rows[i].Path != path || rows[i].Star != 3 {
			t.Fatalf("row %d mismatch: %+v / %+v", i, page.Items[i], rows[i])
		}
	}
}

func TestLibraryCountsMatchVisibleViews(t *testing.T) {
	idx := NewIndex()
	idx.Hydrate([]*Item{
		{ID: "a", Locations: []PathEntry{{Path: "1.png"}, {Path: "open/2.png"}, {Path: "private/3.png"}, {Path: "hidden/nested/4.png"}}},
		{ID: "b", Tags: []string{"hidden"}, Locations: []PathEntry{{Path: "5.png"}, {Path: TrashPrefix + "6.png"}}},
		{ID: "c", Categories: []string{"hidden"}, Locations: []PathEntry{{Path: "7.png"}}},
		{ID: "d", Tags: []string{"tag"}, Locations: []PathEntry{{Path: "8.png"}}},
		{ID: "e", Categories: []string{"private"}, Locations: []PathEntry{{Path: "9.png"}, {Path: TrashPrefix + "10.png"}}},
	})
	guard := LockGuard{folders: map[string]struct{}{"private": {}}, categories: map[string]struct{}{"private": {}}}
	hidden := GlobalFilterSnapshot{Folders: []string{"hidden"}, Tags: []string{"hidden"}, Categories: []string{"hidden"}}
	want := LibraryCounts{All: 3, Root: 2, Trash: 1, Uncategorized: 3, Untagged: 2}
	if got := idx.LibraryCounts(hidden, guard); got != want {
		t.Fatalf("counts = %+v, want %+v", got, want)
	}
}

func BenchmarkViewportQuery(b *testing.B) {
	idx := NewIndex()
	items := make([]*Item, 20000)
	q := ItemQuery{OrderBy: "ids", Limit: 40}
	for i := range items {
		id := strconv.Itoa(i)
		items[i] = &Item{ID: id, Locations: []PathEntry{{Path: id + ".jpg", ModificationTime: int64(i)}}}
		if i >= 9960 && i < 10000 {
			q.IDs = append(q.IDs, id)
		}
	}
	idx.Hydrate(items)
	b.Run("offset", func(b *testing.B) {
		for b.Loop() {
			idx.Query(ItemQuery{OrderBy: "modification_time", Offset: 10000, Limit: 40})
		}
	})
	b.Run("ids", func(b *testing.B) {
		for b.Loop() {
			idx.Query(q)
		}
	})
}

func TestVisualRankAndDuplicateLocations(t *testing.T) {
	entries := []queryEntry{
		{item: &querySnapshot{ID: "a"}, loc: PathEntry{Path: "a.png"}},
		{item: &querySnapshot{ID: "b"}, loc: PathEntry{Path: "z.png"}},
		{item: &querySnapshot{ID: "b"}, loc: PathEntry{Path: "b.png"}},
	}
	sortEntries(entries, ItemQuery{OrderBy: "ids", IDs: []string{"b", "missing", "a", "b"}})
	for i, want := range []string{"b.png", "z.png", "a.png"} {
		if entries[i].loc.Path != want {
			t.Fatalf("位置 %d 应为 %s，实际 %s", i, want, entries[i].loc.Path)
		}
	}
	idx := &Index{}
	if result := idx.QuerySkeleton(ItemQuery{OrderBy: "ids", IDs: []string{}}); len(result.Items) != 0 || result.TotalSize != 0 {
		t.Fatal("空排名必须返回空骨架")
	}
}

func TestSkeletonSearchTextIsOptInAndScoped(t *testing.T) {
	idx := NewIndex()
	idx.Hydrate([]*Item{
		{ID: "a", Tags: []string{"海报", "封面"}, Categories: []string{"草稿"}, Annotation: "书展", Locations: []PathEntry{{Path: "print/a.png"}}},
		{ID: "b", Annotation: "其他", Locations: []PathEntry{{Path: "b.png"}}},
	})
	q := ItemQuery{Folders: []string{"print"}}
	if rows := idx.QuerySkeleton(q).Items; len(rows) != 1 || rows[0].SearchText != "" {
		t.Fatalf("默认不附带检索字段 %v", rows)
	}
	q.IncludeSearchText = true
	if rows := idx.QuerySkeleton(q).Items; len(rows) != 1 || rows[0].SearchText != "海报\n封面\n草稿\n书展" {
		t.Fatalf("仅返回视图内可见项的搜索字段 %v", rows)
	}
}
