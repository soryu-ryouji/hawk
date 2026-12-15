package library

import "testing"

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
	if rows, size := idx.QuerySkeleton(ItemQuery{OrderBy: "ids", IDs: []string{}}); len(rows) != 0 || size != 0 {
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
	if rows, _ := idx.QuerySkeleton(q); len(rows) != 1 || rows[0].SearchText != "" {
		t.Fatalf("默认不附带检索字段 %v", rows)
	}
	q.IncludeSearchText = true
	if rows, _ := idx.QuerySkeleton(q); len(rows) != 1 || rows[0].SearchText != "海报\n封面\n草稿\n书展" {
		t.Fatalf("仅返回视图内可见项的搜索字段 %v", rows)
	}
}
