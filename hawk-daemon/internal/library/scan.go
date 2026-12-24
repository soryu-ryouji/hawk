package library

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

type scanOptions struct {
	Full      bool
	ForceWalk bool
	Scope     string
}

type scanFile struct {
	Rel   string
	Abs   string
	Size  int64
	Mtime int64
}

type scanResult struct {
	File scanFile
	Hash string
	Err  error
}

// RunScan 执行一轮文件系统扫描。Full=true 时重算全部哈希；Scope 非空时只处理该子树。
func (l *Library) RunScan(opts scanOptions) error {
	l.scanMu.Lock()
	defer l.scanMu.Unlock()

	if opts.Scope != "" {
		if !IsValidLibraryPath(opts.Scope) {
			return fmt.Errorf("非法扫描路径: %s", opts.Scope)
		}
		abs, ok := l.Paths.ToAbsolute(opts.Scope)
		if !ok {
			return fmt.Errorf("非法扫描路径: %s", opts.Scope)
		}
		info, err := os.Stat(abs)
		if os.IsNotExist(err) {
			// 创建后立刻移走/删除是正常事件序列，延迟补扫直接收敛，不置坏整个库。
			return nil
		}
		if err != nil || !info.IsDir() {
			return fmt.Errorf("文件夹不存在: %s", opts.Scope)
		}
	}

	started := time.Now()
	startedMS := UnixMillis(started)
	l.ClearQueueOverflow()
	l.Startup.SetProgress("scan", 0, 0)
	l.PublishTaskProgress("index", "scan", 0, 0)

	generation := l.locationGeneration.Load()
	files, walkIncomplete := l.collectFiles(opts.Scope)
	locations := l.Index.LocationInfo()
	seen := make(map[string]struct{}, len(files))
	for _, file := range files {
		seen[file.Rel] = struct{}{}
	}

	todo := make([]scanFile, 0, len(files))
	for _, file := range files {
		if opts.Full {
			todo = append(todo, file)
			continue
		}
		if known, ok := locations[file.Rel]; ok && known.Size == file.Size && known.Mtime == file.Mtime {
			continue
		}
		if time.Since(time.UnixMilli(file.Mtime)) < time.Second {
			// 文件仍在写入：保留索引现状，交给 watcher/下一轮扫描。
			continue
		}
		todo = append(todo, file)
	}
	dirty := make(map[string]*Item)
	pendingAdded := make([]string, 0)
	pendingAddedSet := make(map[string]struct{})
	appliedCount := 0
	lastFlush := time.Time{}

	// 把已哈希完成的文件分批落盘并立即派发派生，不等整批大视频全部读完。
	flush := func() error {
		if len(dirty) == 0 {
			return nil
		}
		ids := make([]string, 0, len(dirty))
		batch := make([]*Item, 0, len(dirty))
		for id, item := range dirty {
			ids = append(ids, id)
			batch = append(batch, item)
		}
		l.writeMu.Lock()
		err := l.DB.SaveBatch(batch)
		l.writeMu.Unlock()
		if err != nil {
			return fmt.Errorf("元数据批量写入失败: %w", err)
		}
		if len(pendingAdded) > 0 {
			l.Bus.Publish(EventItemsAdded, map[string]any{"ids": pendingAdded})
			for _, id := range pendingAdded {
				l.enqueueDerive(id, false, deriveBackground)
			}
		}
		updated := make([]ItemDTO, 0, len(ids))
		for _, id := range ids {
			if _, wasAdded := pendingAddedSet[id]; wasAdded {
				continue
			}
			if dto, ok := l.Index.GetDTO(id); ok {
				updated = append(updated, dto)
			}
		}
		for start := 0; start < len(updated); start += 1000 {
			end := min(len(updated), start+1000)
			l.Bus.Publish(EventItemsUpdated, map[string]any{"items": updated[start:end]})
		}
		dirty = make(map[string]*Item)
		pendingAdded = nil
		pendingAddedSet = make(map[string]struct{})
		lastFlush = time.Now()
		return nil
	}

	processed := 0
	scanErr := l.hashFiles(todo, func(result scanResult) error {
		processed++
		if processed%100 == 0 || processed == len(todo) {
			l.Startup.SetProgress("hash", processed, len(todo))
		}
		if result.Err != nil {
			// 读取失败不摘除已有位置；下一轮扫描重试。
			return nil
		}
		info, err := os.Stat(result.File.Abs)
		if err != nil || info.IsDir() || info.Size() != result.File.Size || UnixMillis(info.ModTime()) != result.File.Mtime {
			// 哈希期间文件已被改写/移动：旧结果不得覆盖 watcher 已应用的新状态。
			return nil
		}
		l.writeMu.Lock()
		created, changed, id := l.applyFileLocked(result.File, result.Hash)
		if created || changed {
			dirty[id] = l.itemCloneLocked(id)
			appliedCount++
		}
		if created {
			pendingAdded = append(pendingAdded, id)
			pendingAddedSet[id] = struct{}{}
		}
		l.writeMu.Unlock()
		if len(dirty) >= 64 || time.Since(lastFlush) >= 100*time.Millisecond {
			return flush()
		}
		return nil
	})
	if scanErr != nil {
		return scanErr
	}
	if err := flush(); err != nil {
		return err
	}

	if !walkIncomplete && generation == l.locationGeneration.Load() {
		l.writeMu.Lock()
		for rel := range l.Index.LocationInfo() {
			if opts.Scope != "" && !pathInScope(rel, opts.Scope) {
				continue
			}
			if _, ok := seen[rel]; ok {
				continue
			}
			if hash, ok := l.Index.RemoveLocation(rel); ok {
				if !l.Index.Contains(hash) {
					_ = l.DB.Delete(hash)
					l.deleteThumbnails(hash)
					l.publishLocationLoss(hash)
				} else {
					if item, ok := l.Index.ItemSnapshot(hash); ok {
						_ = l.DB.Save(item)
					}
					l.publishChanged(hash)
				}
			}
		}
		l.writeMu.Unlock()
	}

	l.PublishFolderChanged()

	stats := ScanStats{
		StartedUnixMS: startedMS,
		DurationMS:    UnixMillis(time.Now()) - startedMS,
		Files:         len(files),
		Applied:       appliedCount,
	}
	l.statsMu.Lock()
	l.lastScan = &stats
	l.statsMu.Unlock()
	l.Startup.SetProgress("ready", 0, 0)
	l.ClearQueueOverflow()
	l.PublishTaskProgress("index", "", 0, 0)
	return nil
}

func (l *Library) collectFiles(scope string) ([]scanFile, bool) {
	root := l.Paths.Root
	start := root
	if scope != "" {
		if abs, ok := l.Paths.ToAbsolute(scope); ok {
			start = abs
		}
	}
	incomplete := false
	files := make([]scanFile, 0, 1024)
	err := filepath.WalkDir(start, func(abs string, d os.DirEntry, err error) error {
		if err != nil {
			incomplete = true
			if d != nil && d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		rel, ok := l.Paths.ToRelative(abs)
		if !ok {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if rel == "" {
			return nil
		}
		if rel == internalName {
			return nil
		}
		if strings.HasPrefix(rel, internalName+"/") && !strings.HasPrefix(rel, TrashPrefix) {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		inTrash := strings.HasPrefix(rel, TrashPrefix)
		if d.IsDir() {
			if !inTrash && (IsHidden(rel) || l.Config.IsIgnored(rel)) {
				return filepath.SkipDir
			}
			return nil
		}
		if !d.Type().IsRegular() {
			return nil
		}
		if IsHidden(rel) || IsInternal(rel) {
			return nil
		}
		if !inTrash && !l.Config.IsFileIncluded(rel) {
			return nil
		}
		info, statErr := d.Info()
		if statErr != nil {
			incomplete = true
			return nil
		}
		files = append(files, scanFile{
			Rel:   rel,
			Abs:   abs,
			Size:  info.Size(),
			Mtime: UnixMillis(info.ModTime()),
		})
		return nil
	})
	if err != nil {
		incomplete = true
	}
	return files, incomplete
}

func (l *Library) hashFiles(files []scanFile, consume func(scanResult) error) error {
	if len(files) == 0 {
		return nil
	}
	workers := l.scanWorkers()
	jobs := make(chan scanFile)
	results := make(chan scanResult)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for file := range jobs {
				hash, err := HashFile(file.Abs)
				select {
				case results <- scanResult{File: file, Hash: hash, Err: err}:
				case <-ctx.Done():
					return
				}
			}
		}()
	}
	go func() {
		defer close(jobs)
		for _, file := range files {
			select {
			case jobs <- file:
			case <-ctx.Done():
				return
			}
		}
	}()
	go func() {
		wg.Wait()
		close(results)
	}()
	var consumeErr error
	for result := range results {
		if consumeErr != nil {
			continue
		}
		if err := consume(result); err != nil {
			consumeErr = err
			cancel()
		}
	}
	return consumeErr
}

// applyFileLocked 把一条文件结果应用到索引。调用方必须持有 writeMu。
func (l *Library) applyFileLocked(file scanFile, hash string) (created, changed bool, id string) {
	if IsHidden(file.Rel) || (IsInternal(file.Rel) && !IsInTrash(file.Rel)) {
		if oldHash, ok := l.Index.HashByLocation(file.Rel); ok {
			l.Index.RemoveLocation(file.Rel)
			l.publishLocationLoss(oldHash)
		}
		return false, false, ""
	}
	if !IsInTrash(file.Rel) && !l.Config.IsFileIncluded(file.Rel) {
		if oldHash, ok := l.Index.HashByLocation(file.Rel); ok {
			l.Index.RemoveLocation(file.Rel)
			l.publishLocationLoss(oldHash)
		}
		return false, false, ""
	}

	existingHash, hasExisting := l.Index.HashByLocation(file.Rel)
	if hasExisting && existingHash == hash {
		item, _ := l.Index.ItemSnapshot(hash)
		locChanged := item != nil && l.locationChanged(item, file.Rel, file.Size, file.Mtime)
		l.Index.AddOrUpdateLocation(hash, file.Rel, file.Size, file.Mtime)
		if item != nil && (locChanged || item.Width == 0) {
			changed = true
		}
		return false, changed, hash
	}

	var oldItem *Item
	if hasExisting {
		oldItem, _ = l.Index.ItemSnapshot(existingHash)
		l.Index.RemoveLocation(file.Rel)
		if !l.Index.Contains(existingHash) {
			_ = l.DB.Delete(existingHash)
			l.deleteThumbnails(existingHash)
			l.publishLocationLoss(existingHash)
		} else {
			l.publishChanged(existingHash)
		}
	}

	createdNow, _ := l.Index.GetOrAddWithLocation(hash, file.Rel, file.Size, file.Mtime)
	if createdNow && oldItem != nil {
		l.Index.UpdateItem(hash, func(item *Item) {
			item.Tags = append([]string{}, oldItem.Tags...)
			item.Categories = append([]string{}, oldItem.Categories...)
			item.Star = oldItem.Star
			item.Annotation = oldItem.Annotation
			item.URL = oldItem.URL
		})
	}
	item, _ := l.Index.ItemSnapshot(hash)
	if item != nil {
		l.Categories.RegisterAll(item.Categories)
		l.Tags.RegisterAll(item.Tags)
	}
	return createdNow, !createdNow, hash
}

func (l *Library) locationChanged(item *Item, rel string, size, mtime int64) bool {
	for _, loc := range item.Locations {
		if loc.Path == rel {
			return loc.Size != size || loc.ModificationTime != mtime
		}
	}
	return true
}

func (l *Library) itemCloneLocked(hash string) *Item {
	item, ok := l.Index.ItemSnapshot(hash)
	if !ok {
		return nil
	}
	return item
}

func pathInScope(rel, scope string) bool {
	return rel == scope || strings.HasPrefix(rel, scope+"/")
}

// RequestScan 异步触发扫描。运行期间到达的请求合并为最多一轮后续扫描。
func (l *Library) RequestScan(full bool) {
	l.requestScan(scanOptions{Full: full})
}

func (l *Library) RequestRescan(scope string) {
	l.requestScan(scanOptions{ForceWalk: true, Scope: scope})
}

func (l *Library) requestScan(opts scanOptions) {
	l.scanRequestMu.Lock()
	if l.scanStopped {
		l.scanRequestMu.Unlock()
		return
	}
	if l.scanRunning {
		l.scanPending = mergeScanOptions(l.scanPending, opts)
		l.scanRequestMu.Unlock()
		return
	}
	l.scanRunning = true
	l.stopWG.Add(1)
	l.scanRequestMu.Unlock()
	go func() {
		defer l.stopWG.Done()
		l.runRequestedScans(opts)
	}()
}

func mergeScanOptions(pending *scanOptions, next scanOptions) *scanOptions {
	if pending == nil {
		return &next
	}
	merged := scanOptions{
		Full:      pending.Full || next.Full,
		ForceWalk: pending.ForceWalk || next.ForceWalk,
		Scope:     next.Scope,
	}
	if pending.Scope != next.Scope {
		// 不同子树无法安全合并成其中一个，下一轮用全库扫描覆盖两者。
		merged.Scope = ""
	}
	return &merged
}

func (l *Library) runRequestedScans(opts scanOptions) {
	for {
		if err := l.RunScan(opts); err != nil {
			// 启动首轮由 initialScan 负责置错；后台竞态/IO 错误不能将可用库切成错误态。
			fmt.Fprintf(os.Stderr, "后台扫描失败: %v\n", err)
		}
		l.scanRequestMu.Lock()
		if l.scanStopped || l.scanPending == nil {
			l.scanPending = nil
			l.scanRunning = false
			l.scanRequestMu.Unlock()
			return
		}
		opts = *l.scanPending
		l.scanPending = nil
		l.scanRequestMu.Unlock()
	}
}

// NumCPU 是给状态输出用的稳定并发度。
func NumCPU() int { return runtime.NumCPU() }
