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
	defer l.PublishTaskProgress("index", "", 0, 0)

	generation := l.locationGeneration.Load()
	// 已见路径从快照中消掉，遍历后剩下的就是待对账路径。只保留真正需要读内容的文件。
	missing := l.Index.locationInfoInScope(opts.Scope)
	todo, fileCount, walkIncomplete := l.collectFiles(opts, missing)
	dirty := make(map[string]struct{})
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
		l.lockWrite()
		// 扫描期间客户端和派生 worker 可继续更新，落盘时读取最新状态。
		for id := range dirty {
			if item, ok := l.Index.ItemSnapshot(id); ok {
				ids = append(ids, id)
				batch = append(batch, item)
			}
		}
		err := l.DB.SaveBatch(batch)
		l.unlockWrite()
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
		clear(dirty)
		pendingAdded = nil
		pendingAddedSet = make(map[string]struct{})
		lastFlush = time.Now()
		return nil
	}

	processed := 0
	if len(todo) > 0 {
		l.PublishTaskProgress("index", "hash", 0, len(todo))
	}
	scanErr := l.hashFiles(todo, func(result scanResult) error {
		processed++
		l.Startup.SetProgress("hash", processed, len(todo))
		l.PublishTaskProgress("index", "hash", processed, len(todo))
		if result.Err != nil {
			// 读取失败不摘除已有位置；下一轮扫描重试。
			return nil
		}
		created, changed, id, applied := l.applyScannedFile(generation, result)
		if !applied {
			return nil
		}
		if created || changed {
			dirty[id] = struct{}{}
			appliedCount++
		}
		if created {
			pendingAdded = append(pendingAdded, id)
			pendingAddedSet[id] = struct{}{}
		}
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

	if !walkIncomplete && len(missing) > 0 {
		l.lockWrite()
		for rel := range missing {
			if generation != l.locationGeneration.Load() {
				break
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
		l.unlockWrite()
	}

	// 首次展示时客户端已从磁盘读取目录树，无变化时无需再拉一遍。
	if opts.ForceWalk || opts.Full || appliedCount > 0 || len(missing) > 0 {
		l.PublishFolderChanged()
	}

	stats := ScanStats{
		StartedUnixMS: startedMS,
		DurationMS:    UnixMillis(time.Now()) - startedMS,
		Files:         fileCount,
		Applied:       appliedCount,
	}
	l.statsMu.Lock()
	l.lastScan = &stats
	l.statsMu.Unlock()
	l.Startup.SetProgress("ready", 0, 0)
	l.ClearQueueOverflow()
	return nil
}

func (l *Library) includesDirectory(rel string) bool {
	// .hawk/trash 本身不含末尾斜杠，不能用 IsInTrash 判定入口。
	if rel == "" || rel == HawkDirName || rel == HawkDirName+"/"+TrashDirName || IsInTrash(rel) {
		return true
	}
	return !IsHidden(rel) && !l.Config.IsIgnored(rel)
}

func (l *Library) collectFiles(opts scanOptions, missing map[string]LocationInfo) (todo []scanFile, fileCount int, incomplete bool) {
	start := l.Paths.Root
	if opts.Scope != "" {
		start, _ = l.Paths.ToAbsolute(opts.Scope)
	}
	err := filepath.WalkDir(start, func(abs string, d os.DirEntry, err error) error {
		select {
		case <-l.stopCh:
			incomplete = true
			return filepath.SkipAll
		default:
		}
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
		if d.IsDir() {
			if !l.includesDirectory(rel) {
				return filepath.SkipDir
			}
			if l.watcher != nil && !l.watcher.isDirectory(abs) {
				l.watcher.addDirectory(abs)
			}
			return nil
		}
		if !d.Type().IsRegular() {
			return nil
		}
		if IsHidden(rel) || IsInternal(rel) {
			return nil
		}
		if !IsInTrash(rel) && !l.Config.IsFileIncluded(rel) {
			return nil
		}
		info, statErr := d.Info()
		if statErr != nil {
			incomplete = true
			return nil
		}
		fileCount++
		if fileCount%256 == 0 {
			l.PublishTaskProgress("index", "scan", fileCount, 0)
		}
		known, found := missing[rel]
		delete(missing, rel)
		size, mtime := info.Size(), UnixMillis(info.ModTime())
		if !opts.Full {
			if found && known.Size == size && known.Mtime == mtime {
				return nil
			}
			// 文件可能早于父目录监听创建，不能指望还有一次 Write 通知。
			if l.deferRecentWrite(abs, info.ModTime()) {
				return nil
			}
		}
		todo = append(todo, scanFile{Rel: rel, Abs: abs, Size: size, Mtime: mtime})
		return nil
	})
	if err != nil {
		incomplete = true
	}
	return todo, fileCount, incomplete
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
			case <-l.stopCh:
				return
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

// applyScannedFile 校验扫描采集后的文件状态与位置版本，再应用旧哈希结果。
// stat 相同但路径已经移动/删除/重建时，全局位置版本仍会拒绝旧结果；下一轮扫描收敛。
func (l *Library) applyScannedFile(generation uint64, result scanResult) (created, changed bool, id string, applied bool) {
	info, err := os.Stat(result.File.Abs)
	if err != nil || info.IsDir() || info.Size() != result.File.Size || UnixMillis(info.ModTime()) != result.File.Mtime {
		return false, false, "", false
	}
	l.lockWrite()
	defer l.unlockWrite()
	if generation != l.locationGeneration.Load() {
		return false, false, "", false
	}
	created, changed, id = l.applyFileLocked(result.File, result.Hash)
	return created, changed, id, true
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
		if locChanged {
			l.Index.AddOrUpdateLocation(hash, file.Rel, file.Size, file.Mtime)
		}
		return false, locChanged, hash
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
	// 同一目录下批量新建子目录时，仅补扫最近公共祖先。
	for merged.Scope != "" && !pathInScope(pending.Scope, merged.Scope) {
		merged.Scope = DirOf(merged.Scope)
	}
	if merged.Scope != "" && !IsValidLibraryPath(merged.Scope) {
		// 回收站子目录的共同上级可能是内部目录 .hawk/trash。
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
