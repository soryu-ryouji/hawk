package library

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sort"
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

var errScanSuperseded = errors.New("扫描期间索引位置变化，需要重新扫描")
var errReindexIncomplete = errors.New("全量重建未完成，部分目录或文件无法读取")

// RunScan 执行一轮文件系统扫描。Full=true 时重算全部哈希；Scope 非空时只处理该子树。
func (l *Library) RunScan(opts scanOptions) error {
	return l.runScan(l.workCtx, opts)
}

func (l *Library) runScan(ctx context.Context, opts scanOptions) error {
	l.scanMu.Lock()
	defer l.scanMu.Unlock()
	// 代际变化后必须重新走目录和哈希，不能用新代际提交旧哈希。同步只重试一次。
	err := l.scanOnce(ctx, opts)
	if errors.Is(err, errScanSuperseded) {
		err = l.scanOnce(ctx, opts)
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if errors.Is(err, errScanSuperseded) {
		// 忙碌时保留原始范围/强制哈希意图，用已有周期循环合并补扫，避免连续写入时热循环。
		l.scanRequestMu.Lock()
		if ctx.Err() == nil {
			l.scanRetry = mergeScanOptions(l.scanRetry, opts)
		}
		l.scanRequestMu.Unlock()
	}
	return err
}

func (l *Library) retryInterruptedScan() {
	l.scanRequestMu.Lock()
	retry := l.scanRetry
	l.scanRetry = nil
	l.scanRequestMu.Unlock()
	if retry != nil {
		l.requestScan(*retry)
	}
}

func (l *Library) scanOnce(ctx context.Context, opts scanOptions) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if opts.Scope != "" {
		if !IsValidLibraryPath(opts.Scope) {
			return fmt.Errorf("非法扫描路径: %s", opts.Scope)
		}
		abs, ok := l.Paths.ToAbsolute(opts.Scope)
		if !ok {
			return fmt.Errorf("非法扫描路径: %s", opts.Scope)
		}
		info, err := libraryStat(abs)
		if os.IsNotExist(err) {
			return nil
		}
		if err != nil || !info.IsDir() {
			return fmt.Errorf("文件夹不存在: %s", opts.Scope)
		}
	}

	// 在遍历之前读取标识，只有覆盖了该请求的扫描才可以清除它。
	var ticket string
	if opts.Full && opts.Scope == "" {
		var err error
		ticket, err = l.DB.pendingReindex()
		if err != nil {
			return err
		}
	}
	started := time.Now()
	startedMS := UnixMillis(started)
	l.statsMu.Lock()
	overflowEpoch := l.overflowEpoch
	l.statsMu.Unlock()
	l.Startup.SetProgress("scan", 0, 0)
	l.PublishTaskProgress("index", "scan", 0, 0)
	defer l.PublishTaskProgress("index", "", 0, 0)

	generation := l.locationGeneration.Load()
	missing := l.Index.locationInfoInScope(opts.Scope)
	todo, fileCount, walkIncomplete := l.collectFiles(ctx, opts, missing)
	if err := ctx.Err(); err != nil {
		return err
	}
	pending := make([]scanResult, 0, sqliteWriteBatchSize)
	appliedCount := 0
	lastFlush := time.Now()

	flush := func() error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if len(pending) == 0 {
			return nil
		}
		for _, result := range pending {
			if err := ctx.Err(); err != nil {
				return err
			}
			// 文件校验在锁外执行；旧哈希不得覆盖 watcher 已应用的新状态。
			if !validScanResult(result) {
				return errScanSuperseded
			}
		}
		summary, err := l.commitScanFiles(ctx, generation, pending, l.publishScanCommit)
		if err != nil {
			return fmt.Errorf("元数据批量写入失败: %w", err)
		}
		if summary.Stale {
			return errScanSuperseded
		}
		// 缓存删除和派生派发均不持有 writeMu。
		for _, hash := range summary.Deleted {
			l.deleteThumbnails(hash)
		}
		for _, id := range summary.Added {
			l.enqueueDerive(id, false, deriveBackground)
		}
		appliedCount += summary.Applied
		pending = nil
		lastFlush = time.Now()
		return nil
	}

	processed := 0
	hashFailed := false
	if len(todo) > 0 {
		l.PublishTaskProgress("index", "hash", 0, len(todo))
	}
	scanErr := l.hashFiles(ctx, todo, func(result scanResult) error {
		processed++
		l.Startup.SetProgress("hash", processed, len(todo))
		l.PublishTaskProgress("index", "hash", processed, len(todo))
		if result.Err != nil {
			hashFailed = true
			return nil
		}
		pending = append(pending, result)
		if len(pending) >= sqliteWriteBatchSize || time.Since(lastFlush) >= 100*time.Millisecond {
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

	removedMissing := 0
	if !walkIncomplete && len(missing) > 0 {
		stale := false
		summary, err := l.commitLocationRemovals("scan.missing", func() []string {
			if ctx.Err() != nil {
				return nil
			}
			if generation != l.locationGeneration.Load() {
				stale = true
				return nil
			}
			paths := make([]string, 0, len(missing))
			for rel := range missing {
				paths = append(paths, rel)
			}
			sort.Strings(paths)
			return paths
		}, func(summary locationRemovalSummary) {
			for _, hash := range summary.Hashes {
				l.publishLocationLoss(hash)
			}
		})
		if err != nil {
			return fmt.Errorf("消失位置写入失败: %w", err)
		}
		for _, hash := range summary.Deleted {
			l.deleteThumbnails(hash)
		}
		if stale {
			return errScanSuperseded
		}
		removedMissing = summary.Removed
	}

	if err := ctx.Err(); err != nil {
		return err
	}
	if opts.Full && (walkIncomplete || hashFailed || processed != len(todo)) {
		return errReindexIncomplete
	}
	if opts.ForceWalk || opts.Full || appliedCount > 0 || removedMissing > 0 {
		l.PublishFolderChanged()
	}

	stats := ScanStats{
		StartedUnixMS: startedMS,
		DurationMS:    UnixMillis(time.Now()) - startedMS,
		Files:         fileCount,
		Applied:       appliedCount,
	}
	if ticket != "" {
		l.lockWrite("scan.finish")
		err := ctx.Err()
		if err == nil {
			err = l.DB.finishReindex(ticket)
		}
		l.unlockWrite()
		if err != nil {
			return err
		}
	}
	l.statsMu.Lock()
	if err := ctx.Err(); err != nil {
		l.statsMu.Unlock()
		return err
	}
	l.lastScan = &stats
	if opts.Full && opts.Scope == "" && overflowEpoch == l.overflowEpoch {
		l.overflow = false
	}
	l.statsMu.Unlock()
	l.Startup.SetProgress("ready", 0, 0)
	return nil
}

func (l *Library) publishScanCommit(summary fileCommitSummary) {
	for _, hash := range summary.Previous {
		l.publishLocationLoss(hash)
	}
	if len(summary.Added) > 0 {
		l.Bus.Publish(EventItemsAdded, map[string]any{"ids": summary.Added})
	}
	updated := make([]ItemDTO, 0, len(summary.Updated))
	for _, id := range summary.Updated {
		if dto, ok := l.Index.GetDTO(id); ok {
			updated = append(updated, dto)
		}
	}
	for start := 0; start < len(updated); start += 1000 {
		end := min(len(updated), start+1000)
		l.Bus.Publish(EventItemsUpdated, map[string]any{"items": updated[start:end]})
	}
}

func (l *Library) includesDirectory(rel string) bool {
	// .hawk/trash 本身不含末尾斜杠，不能用 IsInTrash 判定入口。
	if rel == "" || rel == HawkDirName || rel == HawkDirName+"/"+TrashDirName || IsInTrash(rel) {
		return true
	}
	return !IsHidden(rel) && !l.Config.IsIgnored(rel)
}

func (l *Library) collectFiles(ctx context.Context, opts scanOptions, missing map[string]LocationInfo) (todo []scanFile, fileCount int, incomplete bool) {
	start := l.Paths.Root
	if opts.Scope != "" {
		start, _ = l.Paths.ToAbsolute(opts.Scope)
	}
	err := filepath.WalkDir(start, func(abs string, d os.DirEntry, err error) error {
		if ctx.Err() != nil {
			incomplete = true
			return filepath.SkipAll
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
			if w := l.watcher.Load(); w != nil && !w.isDirectory(abs) {
				w.addDirectory(abs)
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

func (l *Library) hashFiles(parent context.Context, files []scanFile, consume func(scanResult) error) error {
	if len(files) == 0 {
		return nil
	}
	workers := l.scanWorkers()
	jobs := make(chan scanFile)
	results := make(chan scanResult)
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for file := range jobs {
				hash, err := hashMediaFile(ctx, file.Abs)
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
		if ctx.Err() != nil {
			continue
		}
		if err := consume(result); err != nil {
			consumeErr = err
			cancel()
		}
	}
	if consumeErr != nil {
		return consumeErr
	}
	return parent.Err()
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
func (l *Library) RequestScan(full bool) error {
	if err := l.workCtx.Err(); err != nil {
		return err
	}
	if full {
		// 先记录再受理，连排队期间退出也能恢复。这里只写一个标识，不等待扫描执行。
		l.lockWrite("scan.request")
		err := l.workCtx.Err()
		if err == nil {
			err = l.DB.recordReindex()
		}
		l.unlockWrite()
		if err != nil {
			return err
		}
	}
	l.requestScan(scanOptions{Full: full})
	return nil
}

func (l *Library) RequestRescan(scope string) {
	l.requestScan(scanOptions{ForceWalk: true, Scope: scope})
}

func (l *Library) requestScan(opts scanOptions) {
	l.scanRequestMu.Lock()
	defer l.scanRequestMu.Unlock()
	if l.workCtx.Err() != nil {
		return
	}
	// 排队时取消的任务不会进入 Run。新请求不能再合并到这个已失效的任务。
	if l.scanCtx != nil && l.scanCtx.Err() == nil {
		l.scanPending = mergeScanOptions(l.scanPending, opts)
		return
	}
	l.scanPending = nil
	l.scanRequestID++
	id := fmt.Sprintf("requested-scans:%d", l.scanRequestID)
	item, err := l.scheduler.submit(Task{ID: id, Queue: QueueIndex, Run: func(ctx context.Context) error {
		return l.runRequestedScans(ctx, opts)
	}})
	if err != nil {
		l.scanCtx = nil
		if !errors.Is(err, context.Canceled) {
			l.scanRetry = mergeScanOptions(l.scanRetry, opts)
			fmt.Fprintf(os.Stderr, "后台扫描调度失败: %v\n", err)
		}
		return
	}
	l.scanCtx = item.ctx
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

func (l *Library) runRequestedScans(ctx context.Context, opts scanOptions) error {
	var result error
	for {
		if err := l.runScan(ctx, opts); errors.Is(err, context.Canceled) {
			return err
		} else if err != nil {
			// 启动首轮由 initialScan 负责置错；后台竞态/IO 错误不能将可用库切成错误态。
			result = err
			fmt.Fprintf(os.Stderr, "后台扫描失败: %v\n", err)
		}
		l.scanRequestMu.Lock()
		// 旧任务取消后，另一请求可能已持有新的 scanCtx 和待扫描范围。
		if ctx.Err() != nil {
			l.scanRequestMu.Unlock()
			return ctx.Err()
		}
		if l.scanPending == nil {
			l.scanCtx = nil
			l.scanRequestMu.Unlock()
			return result
		}
		opts = *l.scanPending
		l.scanPending = nil
		l.scanRequestMu.Unlock()
	}
}

// NumCPU 是给状态输出用的稳定并发度。
func NumCPU() int { return runtime.NumCPU() }
