package library

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/fsnotify/fsnotify"
)

const renamePairTimeout = 300 * time.Millisecond

type pendingRename struct {
	stamp time.Time
	dir   bool
	timer *time.Timer
}

type watcherJobKind uint8

const (
	watcherJobUpsert watcherJobKind = iota
	watcherJobWatch
	watcherJobDelete
	watcherJobMove
	watcherJobDirMove
	watcherJobRescan
	watcherJobReindex
)

type watcherJob struct {
	kind   watcherJobKind
	abs    string
	oldAbs string
}

type watcher struct {
	fw  *fsnotify.Watcher
	lib *Library

	done chan struct{}
	jobs chan watcherJob
	wg   sync.WaitGroup

	mu             sync.Mutex
	pendingRenames map[string]pendingRename
	debounce       map[string]*time.Timer
	overflowQueued bool

	dirMu       sync.Mutex
	directories map[string]struct{}
}

func (l *Library) startWatcher() {
	fw, err := fsnotify.NewWatcher()
	if err != nil {
		fmt.Fprintf(os.Stderr, "文件监听启动失败: %v\n", err)
		return
	}
	w := &watcher{
		fw:             fw,
		lib:            l,
		done:           make(chan struct{}),
		jobs:           make(chan watcherJob, 4096),
		pendingRenames: map[string]pendingRename{},
		debounce:       map[string]*time.Timer{},
		directories:    map[string]struct{}{},
	}
	w.wg.Add(2)
	go func() {
		defer w.wg.Done()
		w.loop()
	}()
	go func() {
		defer w.wg.Done()
		w.workLoop()
	}()
	// 启动只监听固定入口。其余目录由后台扫描在读取目录项前注册，
	// 避免 HTTP 服务就绪前把全库走一遍，再为索引走第二遍。
	w.addDirectory(l.Paths.Root)
	w.addDirectory(l.Paths.HawkDir)
	w.addDirectory(l.Paths.TrashDir)
	// 与 Start 并发的扫描只能看到已初始化的监听器。
	l.watcher.Store(w)
}

func (w *watcher) Close() {
	close(w.done)
	// Windows 的 Add/Remove 需要 fsnotify 读循环回执。先等目录移动后的监听重建完成，
	// 再关闭底层监听；等待期间排空事件，避免读循环阻塞在无人接收的发送上。
	go func() {
		for {
			select {
			case _, ok := <-w.fw.Events:
				if !ok {
					return
				}
			case _, ok := <-w.fw.Errors:
				if !ok {
					return
				}
			}
		}
	}()
	w.wg.Wait()
	w.mu.Lock()
	for _, timer := range w.debounce {
		timer.Stop()
	}
	for _, pending := range w.pendingRenames {
		if pending.timer != nil {
			pending.timer.Stop()
		}
	}
	clear(w.debounce)
	clear(w.pendingRenames)
	w.mu.Unlock()
	_ = w.fw.Close()
}

func (w *watcher) loop() {
	for {
		select {
		case <-w.done:
			return
		case event, ok := <-w.fw.Events:
			if !ok {
				return
			}
			if w.lib.workCtx.Err() == nil {
				w.handle(event)
			}
		case err, ok := <-w.fw.Errors:
			if !ok {
				return
			}
			if err != nil && w.lib.workCtx.Err() == nil {
				// 事件丢失：在已排队事件之后强制重算哈希，覆盖同 stat 的内容写入。
				w.lib.setQueueOverflow()
				w.enqueue(watcherJob{kind: watcherJobReindex})
			}
		}
	}
}

// workLoop 串行应用文件事件；哈希、SQLite 与目录扫描不阻塞 fsnotify 接收循环。
func (w *watcher) workLoop() {
	for {
		select {
		case <-w.done:
			return
		case job := <-w.jobs:
			if w.lib.workCtx.Err() != nil {
				return
			}
			switch job.kind {
			case watcherJobUpsert:
				// API 导入在创建文件后才登记抑制，可能已有一次 Create 排入计时器。
				if !w.lib.isSuppressed(job.abs) {
					w.lib.UpsertPath(job.abs)
				}
			case watcherJobWatch:
				w.addRecursive(job.abs)
			case watcherJobDelete:
				if w.isDirectory(job.abs) {
					w.forgetDirectories(job.abs)
				}
				w.lib.DeletePath(job.abs)
			case watcherJobMove:
				w.lib.MovePath(job.oldAbs, job.abs)
			case watcherJobDirMove:
				w.lib.DirMove(job.oldAbs, job.abs)
			case watcherJobRescan:
				w.lib.RequestRescan(job.abs)
			case watcherJobReindex:
				if err := w.lib.RequestScan(true); err != nil && w.lib.workCtx.Err() == nil {
					// 即使暂时无法写入恢复标记，也不能丢弃内存中的溢出补扫。
					fmt.Fprintf(os.Stderr, "保存溢出补扫请求失败: %v\n", err)
					w.lib.requestScan(scanOptions{Full: true})
				}
			}
		}
	}
}

// enqueue 不阻塞事件接收。队列满时丢弃当前增量事件，并在队尾补一轮全库扫描收敛。
func (w *watcher) enqueue(job watcherJob) {
	select {
	case <-w.done:
		return
	default:
	}
	select {
	case w.jobs <- job:
		return
	default:
	}

	w.mu.Lock()
	if w.overflowQueued {
		w.mu.Unlock()
		return
	}
	w.overflowQueued = true
	if w.lib != nil {
		w.lib.setQueueOverflow()
	}
	w.mu.Unlock()
	go func() {
		select {
		case w.jobs <- watcherJob{kind: watcherJobReindex}:
		case <-w.done:
		}
		w.mu.Lock()
		w.overflowQueued = false
		w.mu.Unlock()
	}()
}

func (w *watcher) handle(event fsnotify.Event) {
	abs := event.Name
	if w.lib.isSuppressed(abs) {
		return
	}
	rel, ok := w.lib.Paths.ToRelative(abs)
	if !ok || rel == "" {
		return
	}
	base := filepath.Base(abs)
	if isConfigFile(base) {
		w.lib.reloadConfigFile(base)
		return
	}
	if strings.HasPrefix(rel, internalName+"/") && !strings.HasPrefix(rel, TrashPrefix) {
		return
	}

	switch {
	case event.Has(fsnotify.Create):
		w.handleCreate(abs)
	case event.Has(fsnotify.Write), event.Has(fsnotify.Chmod):
		if info, err := os.Stat(abs); err == nil && info.IsDir() {
			return
		}
		w.scheduleUpsert(abs, 400*time.Millisecond)
	case event.Has(fsnotify.Remove):
		if w.isDirectory(abs) {
			w.notifyFolderChanged()
		}
		w.enqueue(watcherJob{kind: watcherJobDelete, abs: abs})
	case event.Has(fsnotify.Rename):
		if _, err := os.Stat(abs); err == nil {
			// macOS 的新路径也会发 Rename：与 Create 共用配对/入库逻辑。
			w.handleCreate(abs)
			return
		}
		isDir := w.isDirectory(abs)
		if isDir {
			// 目录已从磁盘消失，先让客户端刷新目录树；索引清理可继续等 rename 配对结果。
			w.notifyFolderChanged()
		}
		w.rememberRename(abs, isDir)
	}
}

func (w *watcher) handleCreate(abs string) {
	info, err := os.Stat(abs)
	if err != nil {
		return
	}
	isDir := info.IsDir()
	old, paired := w.pairRename(isDir)
	if isDir {
		w.notifyFolderChanged()
		if paired {
			w.renameDirectories(old, abs)
			w.enqueue(watcherJob{kind: watcherJobWatch, abs: abs})
			w.enqueue(watcherJob{kind: watcherJobDirMove, oldAbs: old, abs: abs})
			return
		}
		rel, ok := w.lib.Paths.ToRelative(abs)
		if ok {
			w.enqueue(watcherJob{kind: watcherJobRescan, abs: rel})
		}
		return
	}
	if paired {
		w.enqueue(watcherJob{kind: watcherJobMove, oldAbs: old, abs: abs})
		return
	}
	// Create 常紧跟多个 Write；同走 400ms 防抖，避免对同一文件重复完整哈希。
	w.scheduleUpsert(abs, 400*time.Millisecond)
}

func (w *watcher) scheduleUpsert(abs string, delay time.Duration) {
	w.mu.Lock()
	defer w.mu.Unlock()
	select {
	case <-w.done:
		return
	default:
	}
	if timer, ok := w.debounce[abs]; ok {
		timer.Stop()
	}
	var timer *time.Timer
	timer = time.AfterFunc(delay, func() {
		w.mu.Lock()
		if w.debounce[abs] != timer {
			w.mu.Unlock()
			return
		}
		delete(w.debounce, abs)
		w.mu.Unlock()
		select {
		case <-w.done:
			return
		default:
		}
		w.enqueue(watcherJob{kind: watcherJobUpsert, abs: abs})
	})
	w.debounce[abs] = timer
}

func (w *watcher) rememberRename(abs string, isDir bool) {
	stamp := time.Now()
	w.mu.Lock()
	defer w.mu.Unlock()
	select {
	case <-w.done:
		return
	default:
	}
	if old := w.pendingRenames[abs]; old.timer != nil {
		old.timer.Stop()
	}
	var timer *time.Timer
	timer = time.AfterFunc(renamePairTimeout, func() {
		w.mu.Lock()
		current, ok := w.pendingRenames[abs]
		if ok && current.timer == timer {
			delete(w.pendingRenames, abs)
		} else {
			ok = false
		}
		w.mu.Unlock()
		if !ok {
			return
		}
		if _, err := os.Stat(abs); err == nil {
			// 超时前原路径已重建：Create/Write 负责入库，不删除新内容。
			return
		}
		select {
		case <-w.done:
			return
		default:
		}
		w.enqueue(watcherJob{kind: watcherJobDelete, abs: abs})
	})
	w.pendingRenames[abs] = pendingRename{stamp: stamp, dir: isDir, timer: timer}
}

func (w *watcher) pairRename(isDir bool) (string, bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	now := time.Now()
	var chosen string
	var chosenStamp time.Time
	for old, pending := range w.pendingRenames {
		if now.Sub(pending.stamp) > renamePairTimeout {
			// 留给对应的超时定时器删除；此处提前删掉会吞掉兜底删除。
			continue
		}
		if pending.dir != isDir {
			continue
		}
		if _, err := os.Stat(old); err == nil {
			// 原路径已被其他文件占用，不再是可配对的旧端。
			if pending.timer != nil {
				pending.timer.Stop()
			}
			delete(w.pendingRenames, old)
			continue
		}
		if chosen == "" || pending.stamp.Before(chosenStamp) {
			chosen = old
			chosenStamp = pending.stamp
		}
	}
	if chosen != "" {
		if timer := w.pendingRenames[chosen].timer; timer != nil {
			timer.Stop()
		}
		delete(w.pendingRenames, chosen)
		return chosen, true
	}
	return "", false
}

func (w *watcher) addDirectory(abs string) {
	if err := w.fw.Add(abs); err == nil {
		w.dirMu.Lock()
		w.directories[filepath.Clean(abs)] = struct{}{}
		w.dirMu.Unlock()
	}
}

func (w *watcher) addRecursive(root string) {
	_ = filepath.WalkDir(root, func(abs string, d os.DirEntry, err error) error {
		if w.lib.workCtx.Err() != nil {
			return filepath.SkipAll
		}
		if err != nil || !d.IsDir() {
			return nil
		}
		rel, ok := w.lib.Paths.ToRelative(abs)
		if !ok {
			return filepath.SkipDir
		}
		if !w.lib.includesDirectory(rel) {
			return filepath.SkipDir
		}
		w.addDirectory(abs)
		return nil
	})
}

func (w *watcher) isDirectory(abs string) bool {
	w.dirMu.Lock()
	defer w.dirMu.Unlock()
	_, ok := w.directories[filepath.Clean(abs)]
	return ok
}

// renameDirectories 跟随库内目录移动更新自有路径簿记；Windows 的 fsnotify 会同步迁移实际 watch，
// 其他平台由随后的 addRecursive 重建。旧路径在改名后已不存在，不能逐个 Remove。
func (w *watcher) renameDirectories(oldAbs, newAbs string) {
	w.dirMu.Lock()
	defer w.dirMu.Unlock()
	oldAbs = filepath.Clean(oldAbs)
	newAbs = filepath.Clean(newAbs)
	prefix := oldAbs + string(filepath.Separator)
	for path := range w.directories {
		if path != oldAbs && !strings.HasPrefix(path, prefix) {
			continue
		}
		delete(w.directories, path)
		w.directories[newAbs+strings.TrimPrefix(path, oldAbs)] = struct{}{}
	}
}

// UnwatchTree 摘除 abs 及其子孙目录的监听。Windows 上子目录的打开句柄会阻止父目录 rename/删除
// （即便句柄带 FILE_SHARE_DELETE），所以目录移动、移入回收站、恢复和清空回收站前必须先摘除监听。
func (l *Library) UnwatchTree(abs string) {
	if w := l.watcher.Load(); w != nil {
		w.forgetDirectories(abs)
	}
}

// WatchTree 为 abs 及其子孙目录重建监听（跳过规则与启动时一致：隐藏目录、.hawk 内部）。
func (l *Library) WatchTree(abs string) {
	if w := l.watcher.Load(); w != nil {
		w.addRecursive(abs)
	}
}

// MoveDir 重命名目录，并在重命名前后摘除/重建整棵子树的监听。
// 失败时恢复源树监听；短暂占用（杀软扫描、索引服务）重试几次。
func (l *Library) MoveDir(oldAbs, newAbs string) error {
	var err error
	for attempt := 0; attempt < 3; attempt++ {
		l.UnwatchTree(oldAbs)
		if err = os.Rename(oldAbs, newAbs); err == nil {
			l.WatchTree(newAbs)
			return nil
		}
		time.Sleep(100 * time.Millisecond)
	}
	l.WatchTree(oldAbs)
	return err
}

// 和 Add 一样，Windows 的 Remove 也需要等事件线程回执。禁止在
// 事件接收循环中调用，等待回执时不能持有接收循环要用的 dirMu。
func (w *watcher) forgetDirectories(abs string) {
	abs = filepath.Clean(abs)
	prefix := abs + string(filepath.Separator)
	var paths []string
	w.dirMu.Lock()
	for path := range w.directories {
		if path != abs && !strings.HasPrefix(path, prefix) {
			continue
		}
		paths = append(paths, path)
		delete(w.directories, path)
	}
	w.dirMu.Unlock()
	for _, path := range paths {
		_ = w.fw.Remove(path)
	}
}

func (w *watcher) notifyFolderChanged() {
	w.lib.PublishFolderChanged()
}

func isConfigFile(base string) bool {
	switch base {
	case "config.toml", "categories.toml", "tags.toml", "view.toml", "global_filter.toml", "locks.toml":
		return true
	}
	return false
}

func (l *Library) reloadConfigFile(base string) {
	switch base {
	case "config.toml":
		change := l.Config.Reload()
		if change.IgnoreChanged || change.ExtensionsChanged {
			l.RequestRescan("")
		}
		if change.WebChanged && l.OnWebChanged != nil {
			l.OnWebChanged()
		}
	case "categories.toml":
		l.Categories.Reload()
	case "tags.toml":
		l.Tags.Reload()
	case "view.toml":
		l.Prefs.Reload()
	case "global_filter.toml":
		if l.Filter.Reload() {
			l.Bus.Publish(GlobalFilterChangedEvent, l.Filter.Snapshot())
		}
	case "locks.toml":
		if l.Locks.Reload() {
			l.Bus.Publish(LocksChangedEvent, l.Locks.Snapshot())
		}
	}
}
