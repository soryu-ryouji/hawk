package library

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// UpsertResult 是单文件入库的结果。
type UpsertResult struct {
	Hash    string
	Created bool
	Changed bool
	DTO     ItemDTO
}

// UpsertFile 让单个文件进入索引。knownHash 可跳过重算（API 导入已算过哈希）。
func (l *Library) UpsertFile(abs, knownHash string, forceHash bool) (*UpsertResult, error) {
	return l.upsertFile(abs, knownHash, forceHash, "file.upsert")
}

func (l *Library) upsertFile(abs, knownHash string, forceHash bool, operation string) (*UpsertResult, error) {
	info, err := libraryStat(abs)
	if err != nil {
		return nil, fmt.Errorf("文件不存在: %s", abs)
	}
	if info.IsDir() {
		return nil, fmt.Errorf("不是文件: %s", abs)
	}
	rel, ok := l.Paths.ToRelative(abs)
	if !ok {
		return nil, fmt.Errorf("文件不在素材库内: %s", abs)
	}
	hash := knownHash
	if hash == "" || forceHash {
		hash, err = hashFileContext(l.workCtx, abs)
		if err != nil {
			return nil, fmt.Errorf("计算哈希失败: %w", err)
		}
	}

	file := scanFile{Rel: rel, Abs: abs, Size: info.Size(), Mtime: UnixMillis(info.ModTime())}
	var dto ItemDTO
	var hasDTO bool
	summary, err := l.commitFiles(operation, []scanResult{{File: file, Hash: hash}}, func(summary fileCommitSummary) {
		for _, previous := range summary.Previous {
			l.publishLocationLoss(previous)
		}
		if len(summary.Results) != 1 {
			return
		}
		result := summary.Results[0]
		dto, hasDTO = l.Index.GetDTO(result.ID)
		if result.Created {
			if hasDTO {
				l.Bus.Publish(EventItemAdded, dto)
			}
		} else if result.Changed {
			l.publishChanged(result.ID)
		}
	})
	if err != nil {
		return nil, fmt.Errorf("元数据写入失败: %w", err)
	}
	for _, deleted := range summary.Deleted {
		l.deleteThumbnails(deleted)
	}
	if len(summary.Results) != 1 {
		return &UpsertResult{Hash: hash, DTO: dto}, nil
	}
	result := summary.Results[0]
	if result.Created {
		l.enqueueDerive(result.ID, false, deriveBackground)
	} else if result.Changed {
		if item, ok := l.Index.ItemSnapshot(result.ID); ok && item.Width == 0 {
			l.enqueueDerive(result.ID, false, deriveBackground)
		}
	}
	return &UpsertResult{Hash: result.ID, Created: result.Created, Changed: result.Changed, DTO: dto}, nil
}

// DeletePath 处理文件或目录从磁盘消失（外部删除，不经过回收站）。
// 删除事件不保证携带类型，也不保证逐个子文件送达，因此同时按精确路径与目录前缀清理。
func (l *Library) DeletePath(abs string) {
	rel, ok := l.Paths.ToRelative(abs)
	if !ok {
		return
	}
	l.DeletePrefix(rel)
}

// MovePath 处理文件移动/重命名（内容不变）。
func (l *Library) MovePath(oldAbs, newAbs string) {
	oldRel, ok := l.Paths.ToRelative(oldAbs)
	if !ok {
		return
	}
	newRel, ok := l.Paths.ToRelative(newAbs)
	if !ok {
		return
	}
	info := currentFileInfo(newAbs)
	l.lockWrite("move.file")
	batch := newStagedIndexBatch(l.Index)
	if _, ok := l.Index.HashByLocation(oldRel); !ok {
		l.unlockWrite()
		l.UpsertPath(newAbs)
		return
	}
	wasTrash := IsInTrash(oldRel)
	nowTrash := IsInTrash(newRel)
	var hash string
	if !nowTrash && !l.Config.IsFileIncluded(newRel) {
		hash = batch.removePath(oldRel)
	} else {
		hash = batch.movePath(oldRel, newRel, info)
	}
	deleted, err := l.commitStagedLocked(batch, "move.file")
	if err == nil {
		l.locationGeneration.Add(1)
		if !nowTrash && !l.Config.IsFileIncluded(newRel) {
			l.publishLocationLoss(hash)
		} else {
			l.publishTransition(hash, wasTrash, nowTrash)
		}
	}
	l.unlockWrite()
	if err != nil {
		fmt.Fprintf(os.Stderr, "移动索引写入失败 %s: %v\n", oldRel, err)
		return
	}
	for _, deletedHash := range deleted {
		l.deleteThumbnails(deletedHash)
	}
}

// DirMove 处理目录移动/重命名：批量迁移位置与注册表前缀。
func (l *Library) DirMove(oldAbs, newAbs string) {
	oldRel, ok := l.Paths.ToRelative(oldAbs)
	if !ok {
		return
	}
	newRel, ok := l.Paths.ToRelative(newAbs)
	if !ok {
		return
	}
	if oldRel == newRel {
		return
	}
	l.lockWrite("move.directory")
	prefix := oldRel + "/"
	paths := make([]string, 0)
	for rel := range l.Index.LocationInfo() {
		if rel == oldRel || strings.HasPrefix(rel, prefix) {
			paths = append(paths, rel)
		}
	}
	sort.Strings(paths)
	batch := newStagedIndexBatch(l.Index)
	touched := make([]string, 0)
	for _, rel := range paths {
		newPath := newRel + rel[len(oldRel):]
		if hash := batch.movePath(rel, newPath, nil); hash != "" {
			touched = append(touched, hash)
		}
	}
	touched = uniqueStrings(touched)
	_, err := l.commitStagedLocked(batch, "move.directory")
	filterChanged := false
	locksChanged := false
	if err == nil {
		l.locationGeneration.Add(1)
		l.Prefs.RenamePrefix(oldRel, newRel)
		filterChanged = l.Filter.RenameFolderPrefix(oldRel, newRel)
		locksChanged = l.Locks.RenameFolderPrefix(oldRel, newRel)
		if filterChanged {
			l.Bus.Publish(GlobalFilterChangedEvent, l.Filter.Snapshot())
		}
		if locksChanged {
			l.Bus.Publish(LocksChangedEvent, l.Locks.Snapshot())
		}
		oldInTrash := IsInTrash(oldRel + "/")
		newInTrash := IsInTrash(newRel + "/")
		for _, hash := range touched {
			l.publishTransition(hash, oldInTrash, newInTrash)
		}
	}
	l.unlockWrite()
	if err != nil {
		fmt.Fprintf(os.Stderr, "目录索引写入失败 %s: %v\n", oldRel, err)
		return
	}
	l.PublishFolderChanged()
	l.RequestRescan(newRel)
}

// UpsertPath 供 watcher 使用：自动处理目录与文件。
func (l *Library) UpsertPath(abs string) {
	info, err := libraryStat(abs)
	if err != nil {
		l.DeletePath(abs)
		return
	}
	if info.IsDir() {
		if rel, ok := l.Paths.ToRelative(abs); ok {
			l.RequestRescan(rel)
		}
		l.PublishFolderChanged()
		return
	}
	rel, ok := l.Paths.ToRelative(abs)
	if !ok || IsHidden(rel) || (!IsInTrash(rel) && !l.Config.IsFileIncluded(rel)) {
		return
	}
	if l.deferRecentWrite(abs, info.ModTime()) {
		return
	}
	if _, err := l.UpsertFile(abs, "", false); err != nil && !errors.Is(err, context.Canceled) {
		fmt.Fprintf(os.Stderr, "入库失败 %s: %v\n", abs, err)
	}
}

// 保留一秒写入稳定窗口。扫描和文件监听用同一个按路径防抖的计时器，
// 后续 Write 可以取消本次重试，避免同一大文件被并行哈希多次。
func (l *Library) deferRecentWrite(abs string, modified time.Time) bool {
	age := time.Since(modified)
	w := l.watcher.Load()
	if w == nil || age < 0 || age >= time.Second {
		return false
	}
	w.scheduleUpsert(abs, time.Second-age)
	return true
}

func uniqueStrings(values []string) []string {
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

// MetadataMutation 是一次元数据修改。
type MetadataMutation func(*Item)

// ApplyMetadata 应用单条元数据修改并落盘。
func (l *Library) ApplyMetadata(hash string, mutate MetadataMutation) (ItemDTO, bool, error) {
	l.lockWrite("metadata.update")
	defer l.unlockWrite()
	item, ok := l.Index.ItemSnapshot(hash)
	if !ok {
		return ItemDTO{}, false, nil
	}
	before := cloneItem(item)
	mutate(item)
	if itemsEqual(before, item) {
		return ItemDTO{}, false, nil
	}
	if err := l.DB.Save(item, "metadata.update"); err != nil {
		return ItemDTO{}, false, err
	}
	l.Index.ApplyBatch(nil, []*Item{item})
	l.Categories.RegisterAll(item.Categories)
	l.Tags.RegisterAll(item.Tags)
	dto, _ := l.Index.GetDTO(hash)
	l.publishChanged(hash)
	return dto, true, nil
}

// ApplyMetadataBatch 应用批量修改，返回实际更新数与不存在的 ids。
func (l *Library) ApplyMetadataBatch(hashes []string, mutate MetadataMutation) (int, []string, error) {
	l.lockWrite("metadata.batch_update")
	defer l.unlockWrite()
	missing := make([]string, 0)
	changed := make([]*Item, 0)
	seen := map[string]struct{}{}
	for _, hash := range hashes {
		if _, ok := seen[hash]; ok {
			continue
		}
		seen[hash] = struct{}{}
		item, ok := l.Index.ItemSnapshot(hash)
		if !ok {
			missing = append(missing, hash)
			continue
		}
		before := cloneItem(item)
		mutate(item)
		if itemsEqual(before, item) {
			continue
		}
		changed = append(changed, item)
	}
	if len(changed) > 0 {
		if err := l.DB.SaveBatch(changed, "metadata.batch_update"); err != nil {
			return 0, missing, err
		}
		l.Index.ApplyBatch(nil, changed)
		for _, item := range changed {
			l.Categories.RegisterAll(item.Categories)
			l.Tags.RegisterAll(item.Tags)
		}
	}
	for start := 0; start < len(changed); start += 1000 {
		end := min(len(changed), start+1000)
		items := make([]ItemDTO, 0, end-start)
		for _, item := range changed[start:end] {
			if dto, ok := l.Index.GetDTO(item.ID); ok {
				items = append(items, dto)
			}
		}
		if len(items) > 0 {
			l.Bus.Publish(EventItemsUpdated, map[string]any{"items": items})
		}
	}
	return len(changed), missing, nil
}

func itemsEqual(a, b *Item) bool {
	if a.URL != b.URL || a.Star != b.Star || a.Annotation != b.Annotation {
		return false
	}
	if !equalStrings(a.Tags, b.Tags) || !equalStrings(a.Categories, b.Categories) {
		return false
	}
	if a.Width != b.Width || a.Height != b.Height || a.PaletteSet != b.PaletteSet {
		return false
	}
	if len(a.Palette) != len(b.Palette) {
		return false
	}
	for i := range a.Palette {
		if a.Palette[i] != b.Palette[i] {
			return false
		}
	}
	return true
}

var ErrTrashLocked = errors.New("回收站含有锁定的素材或文件夹，请先解锁再清空")

// ClearTrash 清空回收站索引；物理删除由 API 在本调用之后执行。
func (l *Library) ClearTrash(tickets []string) error {
	guard := l.Locks.Guard(tickets)
	trashDir := strings.TrimSuffix(TrashPrefix, "/")
	if guard.FolderWriteLocked(trashDir, true) {
		return ErrTrashLocked
	}
	var validationErr error
	summary, err := l.commitLocationRemovals("trash.clear", func() []string {
		paths := make([]string, 0)
		for _, item := range l.Index.SnapshotItems() {
			for _, loc := range item.Locations {
				if !IsInTrash(loc.Path) {
					continue
				}
				if !guard.EntryVisible(loc.Path, item.Categories, item.Tags) {
					validationErr = ErrTrashLocked
					return nil
				}
				paths = append(paths, loc.Path)
			}
		}
		sort.Strings(paths)
		return paths
	}, func(summary locationRemovalSummary) {
		if validationErr != nil {
			return
		}
		for _, hash := range summary.Hashes {
			l.publishLocationLoss(hash)
		}
		l.Prefs.DeletePrefix(trashDir)
		l.Filter.DeleteFolderPrefix(trashDir)
		if l.Locks.DeleteFolderPrefix(trashDir) {
			l.Bus.Publish(LocksChangedEvent, l.Locks.Snapshot())
		}
	})
	if validationErr != nil {
		return validationErr
	}
	if err != nil {
		return err
	}
	for _, hash := range summary.Deleted {
		l.deleteThumbnails(hash)
	}
	return nil
}

func boolPtr(value bool) *bool { return &value }

// CleanupIndex 清除隐藏/ignore/扩展名白名单外/源文件已删的残留位置。
type CleanupStats struct {
	Checked int `json:"checked"`
	Removed int `json:"removed"`
	Hidden  int `json:"hidden"`
	Ignored int `json:"ignored"`
	Missing int `json:"missing"`
}

func (l *Library) CleanupIndex() (CleanupStats, error) {
	stats := CleanupStats{}
	reasons := map[string]string{}
	// 在锁外检查文件；锁内只删除仍与检查时的哈希和文件信息匹配的位置。
	snapshot := l.Index.LocationInfo()
	for rel := range snapshot {
		if IsInTrash(rel) {
			continue
		}
		stats.Checked++
		reason := ""
		switch {
		case IsHidden(rel):
			reason = "hidden"
		case IsInternal(rel):
			reason = "ignored"
		case !l.Config.IsFileIncluded(rel):
			reason = "ignored"
		default:
			abs, _ := l.Paths.ToAbsolute(rel)
			if info, err := libraryStat(abs); os.IsNotExist(err) || (err == nil && info.IsDir()) {
				reason = "missing"
			}
		}
		if reason != "" {
			reasons[rel] = reason
		}
	}
	summary, err := l.commitLocationRemovals("index.cleanup", func() []string {
		paths := make([]string, 0, len(reasons))
		for rel := range reasons {
			if l.Index.matchesLocation(rel, snapshot[rel]) {
				paths = append(paths, rel)
			}
		}
		sort.Strings(paths)
		return paths
	}, func(summary locationRemovalSummary) {
		for _, hash := range summary.Hashes {
			l.publishLocationLoss(hash)
		}
	})
	if err != nil {
		return stats, err
	}
	stats.Removed = summary.Removed
	for _, rel := range summary.Paths {
		switch reasons[rel] {
		case "hidden":
			stats.Hidden++
		case "ignored":
			stats.Ignored++
		case "missing":
			stats.Missing++
		}
	}
	for _, hash := range summary.Deleted {
		l.deleteThumbnails(hash)
	}
	return stats, nil
}

// RefreshCache 按范围派发派生缓存修复任务，并清理源文件已消失的位置。
func (l *Library) RefreshCache(scope RefreshScope) (dispatched, removed int, err error) {
	hashes := l.Index.HashesInScope(scope)
	for _, hash := range hashes {
		abs, ok := l.Index.MainSourceAbs(hash, l.Paths)
		if !ok {
			continue
		}
		if _, statErr := libraryStat(abs); statErr != nil {
			if os.IsNotExist(statErr) {
				l.DeletePath(abs)
				removed++
			}
			continue
		}
		if l.enqueueDerive(hash, false, deriveBackground) {
			dispatched++
		}
	}
	return dispatched, removed, nil
}

// FileAbs 返回位置对应的绝对路径。
func (l *Library) FileAbs(rel string) (string, bool) { return l.Paths.ToAbsolute(rel) }

// NormalizeFilePath 用于 API 目标路径拼接。
func NormalizeFilePath(folderPath, name, ext string) string {
	name = strings.TrimSpace(name)
	if name == "" {
		return ""
	}
	if ext == "" || strings.EqualFold(filepath.Ext(name), "."+ext) {
		return filepath.ToSlash(filepath.Join(folderPath, name))
	}
	return filepath.ToSlash(filepath.Join(folderPath, name+"."+ext))
}
