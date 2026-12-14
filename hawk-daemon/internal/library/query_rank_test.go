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
