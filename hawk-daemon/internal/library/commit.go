package library

import (
	"context"
	"os"
)

var libraryStat = os.Stat
var hashMediaFile = hashFileContext

// sqliteWriteBatchSize 由 SQLiteSave/DeleteBatchSize 基准选择；扫描仍按 100 ms 刷新小批。
const sqliteWriteBatchSize = 256

type stagedIndexBatch struct {
	live        *Index
	index       *Index
	touched     []string
	touchedSet  map[string]struct{}
	seededPaths map[string]struct{}
}

func newStagedIndexBatch(live *Index) *stagedIndexBatch {
	return &stagedIndexBatch{
		live: live, index: NewIndex(), touchedSet: map[string]struct{}{}, seededPaths: map[string]struct{}{},
	}
}

func (b *stagedIndexBatch) seed(hash string) {
	if hash == "" || b.index.Contains(hash) {
		return
	}
	if _, touched := b.touchedSet[hash]; touched {
		return
	}
	if item, ok := b.live.ItemSnapshot(hash); ok {
		b.index.ApplyBatch(nil, []*Item{item})
	}
}

func (b *stagedIndexBatch) seedPath(rel string) {
	if _, ok := b.seededPaths[rel]; ok {
		return
	}
	if hash, ok := b.live.HashByLocation(rel); ok {
		b.seed(hash)
	}
	b.seededPaths[rel] = struct{}{}
}

func (b *stagedIndexBatch) touch(hash string) {
	if hash == "" {
		return
	}
	if _, ok := b.touchedSet[hash]; !ok {
		b.touchedSet[hash] = struct{}{}
		b.touched = append(b.touched, hash)
	}
}

func (b *stagedIndexBatch) changes() (deletes []string, saves []*Item) {
	for _, hash := range b.touched {
		if item, ok := b.index.ItemSnapshot(hash); ok {
			saves = append(saves, item)
		} else {
			deletes = append(deletes, hash)
		}
	}
	return deletes, saves
}

func (b *stagedIndexBatch) applyFile(l *Library, file scanFile, hash string) fileApplyResult {
	b.seedPath(file.Rel)
	b.seed(hash)
	result := l.applyFileToIndex(b.index, file, hash)
	if result.Created || result.Changed {
		b.touch(result.ID)
	}
	if result.Previous != "" {
		b.touch(result.Previous)
	}
	return result
}

func (b *stagedIndexBatch) removePath(rel string) string {
	b.seedPath(rel)
	hash, ok := b.index.RemoveLocation(rel)
	if ok {
		b.touch(hash)
		return hash
	}
	return ""
}

func (b *stagedIndexBatch) movePath(oldRel, newRel string, info *fileInfo) string {
	b.seedPath(oldRel)
	hash, ok := b.index.MoveLocation(oldRel, newRel)
	if !ok {
		return ""
	}
	if info != nil {
		b.index.AddOrUpdateLocation(hash, newRel, info.Size, info.Mtime)
	}
	b.touch(hash)
	return hash
}

type fileInfo struct {
	Size  int64
	Mtime int64
}

func currentFileInfo(abs string) *fileInfo {
	info, err := libraryStat(abs)
	if err != nil {
		return nil
	}
	if info.IsDir() {
		return nil
	}
	return &fileInfo{Size: info.Size(), Mtime: UnixMillis(info.ModTime())}
}

func (l *Library) commitStagedLocked(batch *stagedIndexBatch, operation string) ([]string, error) {
	deletes, saves := batch.changes()
	return deletes, l.commitChangesLocked(deletes, saves, operation)
}

func (l *Library) commitChangesLocked(deletes []string, saves []*Item, operation string) error {
	if len(deletes) == 0 && len(saves) == 0 {
		return nil
	}
	if err := l.DB.ApplyBatch(deletes, saves, operation); err != nil {
		return err
	}
	l.Index.ApplyBatch(deletes, saves)
	for _, item := range saves {
		l.Categories.RegisterAll(item.Categories)
		l.Tags.RegisterAll(item.Tags)
	}
	return nil
}

type fileApplyResult struct {
	Created  bool
	Changed  bool
	ID       string
	Previous string
}

type fileCommitSummary struct {
	Stale    bool
	Results  []fileApplyResult
	Applied  int
	Added    []string
	Updated  []string
	Previous []string
	Deleted  []string
}

func (l *Library) commitFiles(operation string, results []scanResult, publish func(fileCommitSummary)) (summary fileCommitSummary, err error) {
	l.lockWrite(operation)
	defer l.unlockWrite()
	return l.commitFilesLocked(operation, results, func(summary fileCommitSummary) {
		if summary.Applied > 0 || len(summary.Previous) > 0 {
			l.locationGeneration.Add(1)
		}
		if publish != nil {
			publish(summary)
		}
	})
}

// commitScanFiles 在同一个写锁内校验位置代际并提交整个扫描批次。
// 旧批次不得修改 SQLite、内存索引或发布事件。
func (l *Library) commitScanFiles(ctx context.Context, generation uint64, results []scanResult, publish func(fileCommitSummary)) (summary fileCommitSummary, err error) {
	l.lockWrite("scan.apply")
	defer l.unlockWrite()
	if err := ctx.Err(); err != nil {
		return summary, err
	}
	if generation != l.locationGeneration.Load() {
		summary.Stale = true
		return summary, nil
	}
	return l.commitFilesLocked("scan.apply", results, publish)
}

// commitFilesLocked 调用方必须持有 writeMu。
func (l *Library) commitFilesLocked(operation string, results []scanResult, publish func(fileCommitSummary)) (summary fileCommitSummary, err error) {
	batch := newStagedIndexBatch(l.Index)
	addedSet := map[string]struct{}{}
	updatedSet := map[string]struct{}{}
	for _, result := range results {
		if result.Err != nil {
			continue
		}
		applied := batch.applyFile(l, result.File, result.Hash)
		summary.Results = append(summary.Results, applied)
		if applied.Created || applied.Changed {
			summary.Applied++
		}
		if applied.Created {
			if _, seen := addedSet[applied.ID]; !seen {
				addedSet[applied.ID] = struct{}{}
				summary.Added = append(summary.Added, applied.ID)
			}
		} else if applied.Changed {
			if _, seen := updatedSet[applied.ID]; !seen {
				updatedSet[applied.ID] = struct{}{}
				summary.Updated = append(summary.Updated, applied.ID)
			}
		}
		if applied.Previous != "" {
			summary.Previous = append(summary.Previous, applied.Previous)
		}
	}
	// 与基线 pendingAddedSet/dirty 一致：新增 ID 不再发更新，更新 ID 每批只出现一次。
	updated := summary.Updated[:0]
	for _, id := range summary.Updated {
		if _, added := addedSet[id]; !added {
			updated = append(updated, id)
		}
	}
	summary.Updated = updated
	summary.Deleted, err = l.commitStagedLocked(batch, operation)
	if err == nil && publish != nil {
		publish(summary)
	}
	return summary, err
}

type locationRemovalSummary struct {
	Removed int
	Paths   []string
	Hashes  []string
	Deleted []string
}

func (l *Library) commitLocationRemovals(operation string, selectPaths func() []string, publish func(locationRemovalSummary)) (summary locationRemovalSummary, err error) {
	l.lockWrite(operation)
	defer l.unlockWrite()
	removedByHash := map[string][]string{}
	for _, rel := range selectPaths() {
		hash, ok := l.Index.HashByLocation(rel)
		if !ok {
			continue
		}
		summary.Removed++
		summary.Paths = append(summary.Paths, rel)
		if _, seen := removedByHash[hash]; !seen {
			summary.Hashes = append(summary.Hashes, hash)
		}
		removedByHash[hash] = append(removedByHash[hash], rel)
	}
	deletes := make([]string, 0)
	saves := make([]*Item, 0)
	for _, hash := range summary.Hashes {
		removed := map[string]struct{}{}
		for _, rel := range removedByHash[hash] {
			removed[rel] = struct{}{}
		}
		remaining, ok := l.Index.remainingLocationCount(hash, removed)
		if !ok {
			continue
		}
		if remaining == 0 {
			deletes = append(deletes, hash)
			continue
		}
		item, _ := l.Index.ItemSnapshot(hash)
		kept := item.Locations[:0]
		for _, loc := range item.Locations {
			if _, remove := removed[loc.Path]; !remove {
				kept = append(kept, loc)
			}
		}
		item.Locations = kept
		saves = append(saves, item)
	}
	summary.Deleted = deletes
	if err = l.commitChangesLocked(deletes, saves, operation); err == nil {
		if summary.Removed > 0 {
			l.locationGeneration.Add(1)
		}
		if publish != nil {
			publish(summary)
		}
	}
	return summary, err
}

// applyFileToIndex 只修改给定索引；SQLite、缓存 IO 和事件由提交方处理。
func (l *Library) applyFileToIndex(index *Index, file scanFile, hash string) (result fileApplyResult) {
	removeExcluded := func() fileApplyResult {
		if oldHash, ok := index.HashByLocation(file.Rel); ok {
			index.RemoveLocation(file.Rel)
			return fileApplyResult{Previous: oldHash}
		}
		return fileApplyResult{}
	}
	if IsHidden(file.Rel) || (IsInternal(file.Rel) && !IsInTrash(file.Rel)) {
		return removeExcluded()
	}
	if !IsInTrash(file.Rel) && !l.Config.IsFileIncluded(file.Rel) {
		return removeExcluded()
	}

	existingHash, hasExisting := index.HashByLocation(file.Rel)
	result.ID = hash
	if hasExisting && existingHash == hash {
		item, _ := index.ItemSnapshot(hash)
		locChanged := item != nil && l.locationChanged(item, file.Rel, file.Size, file.Mtime)
		if locChanged {
			index.AddOrUpdateLocation(hash, file.Rel, file.Size, file.Mtime)
		}
		result.Changed = locChanged
		return result
	}

	var oldItem *Item
	if hasExisting {
		result.Previous = existingHash
		oldItem, _ = index.ItemSnapshot(existingHash)
		index.RemoveLocation(file.Rel)
	}
	result.Created, _ = index.GetOrAddWithLocation(hash, file.Rel, file.Size, file.Mtime)
	if result.Created && oldItem != nil {
		index.UpdateItem(hash, func(item *Item) {
			item.Tags = append([]string{}, oldItem.Tags...)
			item.Categories = append([]string{}, oldItem.Categories...)
			item.Star = oldItem.Star
			item.Annotation = oldItem.Annotation
			item.URL = oldItem.URL
		})
	}
	result.Changed = !result.Created
	return result
}

func validScanResult(result scanResult) bool {
	info, err := libraryStat(result.File.Abs)
	return err == nil && !info.IsDir() && info.Size() == result.File.Size && UnixMillis(info.ModTime()) == result.File.Mtime
}
