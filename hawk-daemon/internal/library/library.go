package library

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/media"
)

// StartupState 是 /app/startup 与就绪网关的共同数据源。
type StartupState struct {
	mu        sync.RWMutex
	status    string // starting / ready / error
	phase     string
	message   string
	processed int
	total     int
	ready     bool
}

func NewStartupState() *StartupState {
	return &StartupState{status: "starting", phase: "sync"}
}

func (s *StartupState) Snapshot() (status, phase, message string, processed, total int) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.status, s.phase, s.message, s.processed, s.total
}

func (s *StartupState) IsReady() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.ready
}

func (s *StartupState) MarkReady() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.status = "ready"
	s.ready = true
	s.phase = ""
	s.message = ""
}

func (s *StartupState) Fail(message string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.status = "error"
	s.message = message
	s.ready = false
}

func (s *StartupState) SetProgress(phase string, processed, total int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.status == "ready" || s.status == "error" {
		return
	}
	s.phase = phase
	s.processed = processed
	s.total = total
}

// ScanStats 是最近一轮全库扫描的统计。
type ScanStats struct {
	StartedUnixMS int64 `json:"started_unix_ms"`
	DurationMS    int64 `json:"duration_ms"`
	Files         int   `json:"files"`
	DirtyDirs     int   `json:"dirty_dirs"`
	Applied       int   `json:"applied"`
}

// Library 是一个打开的素材库。所有可变状态的写入由 writeMu 串行化。
type Library struct {
	Paths  *Paths
	Config *Config
	DB     *MetadataDB
	Index  *Index
	Bus    *EventBus
	Media  media.Processor

	Categories *CategoryRegistry
	Tags       *TagRegistry
	Prefs      *ViewPreferences
	Filter     *GlobalFilter
	Locks      *Locks

	Startup *StartupState

	writeMu            sync.Mutex
	writeOperation     string
	writeStarted       time.Time
	scheduler          *Scheduler
	locationGeneration atomic.Uint64
	scanMu             sync.Mutex

	scanRequestMu sync.Mutex
	scanRequestID uint64
	scanCtx       context.Context
	scanPending   *scanOptions
	scanRetry     *scanOptions

	imageQueue *deriveQueue
	videoQueue *deriveQueue

	taskMu       sync.Mutex
	taskProgress map[string]*taskProgressState
	taskStopped  bool

	folderNotifyMu      sync.Mutex
	folderNotifyTimer   *time.Timer
	folderNotifyPending bool

	watcher     atomic.Pointer[watcher]
	lifecycleMu sync.Mutex
	started     bool
	workCtx     context.Context
	cancelWork  context.CancelFunc
	stopWG      sync.WaitGroup
	closeOnce   sync.Once

	suppressMu       sync.Mutex
	suppressedPaths  map[string]time.Time
	suppressedPrefix map[string]time.Time

	// OnWebChanged 由 main 注入：配置 [web] 变化时唤醒局域网监听重绑。
	OnWebChanged func()

	statsMu       sync.Mutex
	lastScan      *ScanStats
	overflow      bool
	overflowEpoch uint64
	thumbnail     ThumbnailStats
}

// ThumbnailStats 是缩略图 worker 队列快照。
type ThumbnailStats struct {
	Pending         int                  `json:"pending"`
	Active          int                  `json:"active"`
	ActiveResources []TaskActiveResource `json:"active_resources"`
}

// OpenLibrary 打开素材库：创建目录、读取配置、注水 SQLite、构建内存索引。
func OpenLibrary(root, cacheParent string) (*Library, error) {
	paths, err := NewPaths(root, cacheParent)
	if err != nil {
		return nil, err
	}
	if info, err := os.Stat(paths.Root); err != nil || !info.IsDir() {
		return nil, fmt.Errorf("素材库目录不存在: %s", paths.Root)
	}
	if locationErr := paths.CacheLocationError(); locationErr != "" {
		return nil, fmt.Errorf("%s", locationErr)
	}
	if err := paths.EnsureLayout(); err != nil {
		return nil, err
	}

	config := NewConfig(paths)
	db, err := OpenMetadataDB(paths.MetadataDB)
	if err != nil {
		return nil, err
	}
	items, err := db.LoadAll()
	if err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("元数据读取失败: %w", err)
	}

	index := NewIndex()
	valid := make([]*Item, 0, len(items))
	for _, item := range items {
		kept := item.Locations[:0]
		for _, loc := range item.Locations {
			if IsHidden(loc.Path) || (!IsInTrash(loc.Path) && !config.IsFileIncluded(loc.Path)) {
				continue
			}
			kept = append(kept, loc)
		}
		if len(kept) == 0 {
			if len(item.Locations) > 0 {
				_ = db.Delete(item.ID)
			}
			continue
		}
		item.Locations = kept
		valid = append(valid, item)
	}
	index.Hydrate(valid)
	workCtx, cancelWork := context.WithCancel(context.Background())

	lib := &Library{
		Paths:            paths,
		Config:           config,
		DB:               db,
		Index:            index,
		Bus:              NewEventBus(),
		Media:            media.NewRunner(media.Discover()),
		Categories:       NewCategoryRegistry(paths),
		Tags:             NewTagRegistry(paths),
		Prefs:            NewViewPreferences(paths),
		Filter:           NewGlobalFilter(paths),
		Locks:            NewLocks(paths),
		Startup:          NewStartupState(),
		imageQueue:       newDeriveQueue(deriveQueueCapacity),
		videoQueue:       newDeriveQueue(deriveQueueCapacity),
		workCtx:          workCtx,
		cancelWork:       cancelWork,
		suppressedPaths:  map[string]time.Time{},
		suppressedPrefix: map[string]time.Time{},
	}
	lib.scheduler = newLibraryScheduler(workCtx, min(lib.scanWorkers(), 8), min(lib.scanWorkers(), 4))
	return lib, nil
}

// StopBackground 在 HTTP 连接排空前取消后台工作。已开始的事务仍由 Close 等待完成。
func (l *Library) StopBackground() {
	l.lifecycleMu.Lock()
	defer l.lifecycleMu.Unlock()
	l.cancelWork()
	l.scanRequestMu.Lock()
	l.scanCtx, l.scanPending, l.scanRetry = nil, nil, nil
	l.scanRequestMu.Unlock()
}

// Close 停止 watcher 与 worker，可重复调用。
func (l *Library) Close() {
	l.closeOnce.Do(func() {
		l.StopBackground()
		l.stopTaskProgress()
		l.imageQueue.close()
		l.videoQueue.close()
		l.scheduler.Close()
		l.stopWG.Wait()
		// 同步调用的 RunScan 也可能仍在访问 watcher 或 SQLite。
		l.scanMu.Lock()
		defer l.scanMu.Unlock()
		if w := l.watcher.Load(); w != nil {
			w.Close()
		}
		l.stopFolderChanged()
		// 队列溢出后的补扫可能还未被 watcher 消费。
		if l.QueueOverflowed() {
			l.lockWrite("scan.shutdown")
			err := l.DB.recordReindex()
			l.unlockWrite()
			if err != nil {
				fmt.Fprintf(os.Stderr, "保存溢出补扫请求失败: %v\n", err)
			}
		}
		_ = l.DB.Close()
	})
}

// Start 启动 worker、文件监听与后台扫描；就绪在注水完成后立即置位。
func (l *Library) Start() {
	l.lifecycleMu.Lock()
	defer l.lifecycleMu.Unlock()
	if l.started || l.workCtx.Err() != nil {
		return
	}
	l.started = true
	l.startDeriveWorkers()
	l.startWatcher()
	l.Startup.MarkReady()
	if _, err := l.scheduler.Submit(Task{ID: "initial-scan", Queue: QueueIndex, Run: l.initialScan}); err != nil {
		l.Startup.Fail(err.Error())
		return
	}
	l.stopWG.Go(l.periodicLoop)
}

func (l *Library) initialScan(ctx context.Context) error {
	ticket, err := l.DB.pendingReindex()
	if err == nil {
		err = l.runScan(ctx, scanOptions{Full: ticket != ""})
	}
	if err != nil {
		// 恢复重建遇到不可读文件时保留标记，已有索引仍可浏览。
		if !errors.Is(err, errScanSuperseded) && !errors.Is(err, errReindexIncomplete) && !errors.Is(err, context.Canceled) {
			l.Startup.Fail(err.Error())
		}
		return err
	}
	// 续上次退出时未完成的宽高、调色板和视频元数据，不等首个周期。
	if maintenanceInterval() > 0 {
		l.scheduleDerivedMaintenance()
	}
	return nil
}

func (l *Library) periodicLoop() {
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	var maintenanceC <-chan time.Time
	var maintenanceTicker *time.Ticker
	if interval := maintenanceInterval(); interval > 0 {
		maintenanceTicker = time.NewTicker(interval)
		maintenanceC = maintenanceTicker.C
		defer maintenanceTicker.Stop()
	}
	var lastFullScan int64
	for {
		select {
		case <-l.workCtx.Done():
			return
		case <-maintenanceC:
			l.scheduleDerivedMaintenance()
		case <-ticker.C:
			l.retryInterruptedScan()
			settings := l.Config.ScanSettings()
			if !settings.Periodic {
				continue
			}
			l.statsMu.Lock()
			if l.lastScan != nil {
				lastFullScan = l.lastScan.StartedUnixMS
			}
			l.statsMu.Unlock()
			if lastFullScan > 0 && UnixMillis(time.Now())-lastFullScan >= int64(settings.Interval)*1000 {
				l.RequestRescan("")
			}
		}
	}
}

func (l *Library) scheduleDerivedMaintenance() bool {
	if l.scheduler == nil {
		l.runDerivedMaintenance()
		return true
	}
	_, err := l.scheduler.Submit(Task{ID: "derived-maintenance", Queue: QueueMaintenance, Run: func(ctx context.Context) error {
		l.runDerivedMaintenance()
		return ctx.Err()
	}})
	return err == nil
}

func maintenanceInterval() time.Duration {
	raw := strings.TrimSpace(os.Getenv("HAWK_MAINTENANCE_INTERVAL"))
	if raw == "0" {
		return 0
	}
	if seconds, err := time.ParseDuration(raw + "s"); err == nil && seconds > 0 {
		return seconds
	}
	return 60 * time.Second
}

// LastScanStats 返回最近一轮扫描统计。
func (l *Library) LastScanStats() *ScanStats {
	l.statsMu.Lock()
	defer l.statsMu.Unlock()
	if l.lastScan == nil {
		return nil
	}
	copyValue := *l.lastScan
	return &copyValue
}

// QueueOverflowed 返回索引队列是否曾溢出。
func (l *Library) QueueOverflowed() bool {
	l.statsMu.Lock()
	defer l.statsMu.Unlock()
	return l.overflow
}

func (l *Library) setQueueOverflow() {
	l.statsMu.Lock()
	l.overflowEpoch++
	l.overflow = true
	l.statsMu.Unlock()
}

// lockWrite records wait and hold time for one attributed commit operation.
func (l *Library) lockWrite(operations ...string) {
	operation := "unspecified"
	if len(operations) > 0 && operations[0] != "" {
		operation = operations[0]
	}
	start := time.Now()
	l.writeMu.Lock()
	l.writeOperation = operation
	l.writeStarted = time.Now()
	if l.scheduler != nil {
		l.scheduler.ObserveWriteMuWait(operation, l.writeStarted.Sub(start))
	}
}

func (l *Library) unlockWrite() {
	if l.scheduler != nil {
		l.scheduler.ObserveWriteMuHold(l.writeOperation, time.Since(l.writeStarted))
	}
	l.writeOperation = ""
	l.writeStarted = time.Time{}
	l.writeMu.Unlock()
}

// SchedulerMetrics returns queue state and attributed write/SQLite measurements.
func (l *Library) SchedulerMetrics() SchedulerMetrics {
	var metrics SchedulerMetrics
	if l.scheduler == nil {
		metrics = SchedulerMetrics{Queues: map[QueueKind]QueueMetrics{}, WriteOperations: map[string]WriteLockMetrics{}}
	} else {
		metrics = l.scheduler.Metrics()
	}
	if l.DB != nil {
		metrics.SQLiteTransactions = l.DB.TransactionMetrics()
	} else if metrics.SQLiteTransactions == nil {
		metrics.SQLiteTransactions = map[string]SQLiteTransactionMetrics{}
	}
	return metrics
}

func (l *Library) LibraryName() string {
	config := l.Config.Current()
	if strings.TrimSpace(config.Name) != "" {
		return strings.TrimSpace(config.Name)
	}
	return filepath.Base(l.Paths.Root)
}

func (l *Library) LibraryKey() string { return LibraryKey(l.Paths.Root) }

// TouchStartupProgress 让 app/startup 能看到扫描阶段。
func (l *Library) TouchStartupProgress(phase string, processed, total int) {
	l.Startup.SetProgress(phase, processed, total)
}

// publishChanged 发布 item.updated；SSE 按连接票据过滤，不能公开完整 DTO 时降级为失效信号。
func (l *Library) publishChanged(hash string) {
	if dto, ok := l.Index.GetDTO(hash); ok {
		l.Bus.Publish(EventItemUpdated, dto)
	}
}

// publishLocationLoss 在位置被摘除后调用。
func (l *Library) publishLocationLoss(hash string) {
	if !l.Index.Contains(hash) {
		l.Bus.Publish(EventItemRemoved, map[string]string{"id": hash})
		return
	}
	if !l.Index.HasLibraryLocation(hash) {
		l.Bus.Publish(EventItemTrashed, map[string]string{"id": hash})
		return
	}
	l.publishChanged(hash)
}

// publishTransition 在位置进出回收站后调用。
func (l *Library) publishTransition(hash string, wasInTrash, nowInTrash bool) {
	count := l.Index.LibraryLocationCount(hash)
	if !wasInTrash && nowInTrash && count == 0 {
		l.Bus.Publish(EventItemTrashed, map[string]string{"id": hash})
		return
	}
	if wasInTrash && !nowInTrash && count == 1 {
		if dto, ok := l.Index.GetDTO(hash); ok {
			l.Bus.Publish(EventItemRestored, dto)
			return
		}
	}
	l.publishChanged(hash)
}

// SuppressPath 让 watcher 在短时间内忽略该路径的事件（API 已完成索引变更，避免事件抢跑）。
func (l *Library) SuppressPath(abs string, duration time.Duration) {
	if duration <= 0 {
		duration = 2 * time.Second
	}
	abs = filepath.Clean(abs)
	l.suppressMu.Lock()
	l.suppressedPaths[abs] = time.Now().Add(duration)
	l.suppressMu.Unlock()
}

// SuppressPrefix 让 watcher 忽略某目录前缀下的事件。
func (l *Library) SuppressPrefix(abs string, duration time.Duration) {
	if duration <= 0 {
		duration = 2 * time.Second
	}
	abs = filepath.Clean(abs)
	l.suppressMu.Lock()
	l.suppressedPrefix[abs] = time.Now().Add(duration)
	l.suppressMu.Unlock()
}

func (l *Library) isSuppressed(abs string) bool {
	abs = filepath.Clean(abs)
	now := time.Now()
	l.suppressMu.Lock()
	defer l.suppressMu.Unlock()
	for path, until := range l.suppressedPaths {
		if now.After(until) {
			delete(l.suppressedPaths, path)
			continue
		}
		if path == abs {
			return true
		}
	}
	for prefix, until := range l.suppressedPrefix {
		if now.After(until) {
			delete(l.suppressedPrefix, prefix)
			continue
		}
		if abs == prefix || strings.HasPrefix(abs, prefix+string(filepath.Separator)) {
			return true
		}
	}
	return false
}

func (l *Library) scanWorkers() int {
	workers := runtime.NumCPU() / 2
	if workers < 1 {
		workers = 1
	}
	if workers > 16 {
		workers = 16
	}
	return workers
}
