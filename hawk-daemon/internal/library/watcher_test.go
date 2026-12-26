package library

import (
	"image/color"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/fsnotify/fsnotify"
)

func waitForCondition(t *testing.T, timeout time.Duration, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if condition() {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !condition() {
		t.Fatal("等待文件监听收敛超时")
	}
}

func TestStartServesCachedItemsBeforeWalkingDirectories(t *testing.T) {
	t.Setenv("HAWK_MAINTENANCE_INTERVAL", "3600")
	seed := openTestLibrary(t)
	dir := filepath.Join(seed.Paths.Root, "album", "sub")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	image := filepath.Join(dir, "photo.png")
	writePNG(t, image, color.RGBA{B: 255, A: 255})
	saved, err := seed.UpsertFile(image, "", false)
	if err != nil {
		t.Fatal(err)
	}
	trash := filepath.Join(seed.Paths.TrashDir, "deleted.txt")
	if err := os.WriteFile(trash, []byte("deleted"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := seed.UpsertFile(trash, "", false); err != nil {
		t.Fatal(err)
	}
	seed.Close()

	lib, err := OpenLibrary(seed.Paths.Root, filepath.Dir(seed.Paths.CacheDir))
	if err != nil {
		t.Fatal(err)
	}
	defer lib.Close()
	// 阻止后台扫描开始，验证就绪路径只需打开 SQLite 和几个固定的监听入口。
	func() {
		lib.scanMu.Lock()
		defer lib.scanMu.Unlock()
		lib.Start()
		if !lib.Startup.IsReady() || lib.Index.Count(LockGuard{}) != 1 || !lib.Index.Contains(saved.Hash) {
			t.Fatal("未能直接浏览 SQLite 中的已有素材")
		}
		if lib.watcher == nil || !lib.watcher.isDirectory(lib.Paths.Root) || lib.watcher.isDirectory(dir) {
			t.Fatal("启动同步阶段不应递归注册整棵目录树")
		}
	}()
	waitForCondition(t, 5*time.Second, func() bool { return lib.LastScanStats() != nil })
	if stats := lib.LastScanStats(); stats.Files != 2 || stats.Applied != 0 {
		t.Fatalf("已有素材不应重复入库，扫描统计 %+v", stats)
	}
	if !lib.watcher.isDirectory(dir) {
		t.Fatal("首轮遍历未注册已有子目录监听")
	}
	if _, ok := lib.Index.HashByLocation(TrashPrefix + "deleted.txt"); !ok {
		t.Fatal("全库扫描误删了回收站位置")
	}
	waitForCondition(t, 5*time.Second, func() bool {
		item, ok := lib.Index.ItemSnapshot(saved.Hash)
		return ok && item.Width == 16 && item.Height == 12 && item.PaletteSet
	})
}

func TestStartRechecksRecentWritesBeforeWatchRegistration(t *testing.T) {
	lib := openTestLibrary(t)
	dir := filepath.Join(lib.Paths.Root, "album")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "recent.txt"), []byte("recent"), 0o644); err != nil {
		t.Fatal(err)
	}
	lib.Start()
	waitForCondition(t, 5*time.Second, func() bool {
		_, ok := lib.Index.HashByLocation("album/recent.txt")
		return ok
	})
}

func TestScanFailureClearsProgress(t *testing.T) {
	lib := openTestLibrary(t)
	if err := os.WriteFile(filepath.Join(lib.Paths.Root, "new.txt"), []byte("new"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := lib.DB.Close(); err != nil {
		t.Fatal(err)
	}
	if err := lib.RunScan(scanOptions{Full: true}); err == nil {
		t.Fatal("关闭数据库后写入应失败")
	}
	if p := lib.IndexStats(); p.Active != 0 || p.Pending != 0 || p.Phase != "" {
		t.Fatalf("扫描失败后进度未清除 %+v", p)
	}
}

func TestRescanScopeReconcilesOnlyItsSubtree(t *testing.T) {
	pending := mergeScanOptions(&scanOptions{Scope: "album/one"}, scanOptions{Scope: "album/two"})
	if pending.Scope != "album" {
		t.Fatalf("同一目录下的批量创建意外触发全库补扫，范围 %q", pending.Scope)
	}
	lib := openTestLibrary(t)
	for _, name := range []string{"album", "album2"} {
		dir := filepath.Join(lib.Paths.Root, name)
		if err := os.Mkdir(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		file := filepath.Join(dir, "a.txt")
		if err := os.WriteFile(file, []byte(name), 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := lib.UpsertFile(file, "", false); err != nil {
			t.Fatal(err)
		}
		if err := os.Remove(file); err != nil {
			t.Fatal(err)
		}
	}
	if err := lib.RunScan(*pending); err != nil {
		t.Fatal(err)
	}
	if _, ok := lib.Index.HashByLocation("album/a.txt"); ok {
		t.Fatal("补扫未移除范围内已删除的文件")
	}
	if _, ok := lib.Index.HashByLocation("album2/a.txt"); !ok {
		t.Fatal("补扫误删范围外的文件")
	}
}

func TestDeletePathRemovesDirectoryTree(t *testing.T) {
	lib := openTestLibrary(t)
	dir := filepath.Join(lib.Paths.Root, "album")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	writePNG(t, filepath.Join(dir, "a.png"), color.RGBA{R: 255, A: 255})
	sibling := filepath.Join(lib.Paths.Root, "album2")
	if err := os.Mkdir(sibling, 0o755); err != nil {
		t.Fatal(err)
	}
	writePNG(t, filepath.Join(sibling, "b.png"), color.RGBA{B: 255, A: 255})
	time.Sleep(1100 * time.Millisecond)
	if err := lib.RunScan(scanOptions{}); err != nil {
		t.Fatal(err)
	}

	if err := os.Rename(dir, filepath.Join(filepath.Dir(lib.Paths.Root), "outside")); err != nil {
		t.Fatal(err)
	}
	lib.DeletePath(dir)
	if _, ok := lib.Index.HashByLocation("album/a.png"); ok {
		t.Fatal("目录移出素材库后仍保留旧位置")
	}
	if got := lib.Index.Count(LockGuard{}); got != 1 {
		t.Fatalf("目录删除后应有 1 个条目，实际 %d", got)
	}
	if _, ok := lib.Index.HashByLocation("album2/b.png"); !ok {
		t.Fatal("目录前缀清理误删了同名前缀的 album2")
	}
}

func TestDeletePathPublishesFolderChangeForEmptyDirectory(t *testing.T) {
	lib := openTestLibrary(t)
	dir := filepath.Join(lib.Paths.Root, "empty")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	id, events := lib.Bus.Subscribe()
	defer lib.Bus.Unsubscribe(id)

	if err := os.Remove(dir); err != nil {
		t.Fatal(err)
	}
	lib.DeletePath(dir)
	select {
	case event := <-events:
		if event.Name != EventFolderChanged {
			t.Fatalf("事件 = %s，期望 %s", event.Name, EventFolderChanged)
		}
	case <-time.After(time.Second):
		t.Fatal("空目录删除后未广播 folder.changed")
	}
}

func TestWatcherDirectoryRenameMovesLocationsAndKeepsWatching(t *testing.T) {
	lib := openTestLibrary(t)
	lib.Start()
	oldDir := filepath.Join(lib.Paths.Root, "album")
	newDir := filepath.Join(lib.Paths.Root, "renamed")
	if err := os.Mkdir(oldDir, 0o755); err != nil {
		t.Fatal(err)
	}
	writePNG(t, filepath.Join(oldDir, "a.png"), color.RGBA{G: 255, A: 255})
	waitForCondition(t, 6*time.Second, func() bool {
		_, ok := lib.Index.HashByLocation("album/a.png")
		return ok
	})

	if err := os.Rename(oldDir, newDir); err != nil {
		t.Fatal(err)
	}
	waitForCondition(t, 6*time.Second, func() bool {
		_, oldOK := lib.Index.HashByLocation("album/a.png")
		hash, newOK := lib.Index.HashByLocation("renamed/a.png")
		if oldOK || !newOK {
			return false
		}
		abs, ok := lib.Index.MainSourceAbs(hash, lib.Paths)
		return ok && abs == filepath.Join(newDir, "a.png")
	})

	writePNG(t, filepath.Join(newDir, "b.png"), color.RGBA{B: 255, A: 255})
	waitForCondition(t, 6*time.Second, func() bool {
		_, ok := lib.Index.HashByLocation("renamed/b.png")
		return ok
	})
}

func TestMoveDirUnwatchesSubtreeBeforeRename(t *testing.T) {
	lib := openTestLibrary(t)
	lib.Start()
	oldDir := filepath.Join(lib.Paths.Root, "album")
	subDir := filepath.Join(oldDir, "sub")
	if err := os.MkdirAll(subDir, 0o755); err != nil {
		t.Fatal(err)
	}
	writePNG(t, filepath.Join(subDir, "a.png"), color.RGBA{R: 255, A: 255})
	// 等价启动扫描后的状态：父目录与子目录都已被 watch（Windows 下子目录句柄会阻止父目录 rename）
	lib.WatchTree(oldDir)

	newDir := filepath.Join(lib.Paths.Root, "moved")
	if err := lib.MoveDir(oldDir, newDir); err != nil {
		t.Fatalf("MoveDir: %v", err)
	}
	if _, err := os.Stat(filepath.Join(newDir, "sub", "a.png")); err != nil {
		t.Fatalf("目录移动后文件缺失: %v", err)
	}
	lib.watcher.dirMu.Lock()
	_, watched := lib.watcher.directories[filepath.Clean(filepath.Join(newDir, "sub"))]
	lib.watcher.dirMu.Unlock()
	if !watched {
		t.Fatal("移动后新子树未重建监听")
	}
}

func TestWatcherDirectoryMovedOutRemovesLocations(t *testing.T) {
	lib := openTestLibrary(t)
	lib.Start()
	dir := filepath.Join(lib.Paths.Root, "album")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	writePNG(t, filepath.Join(dir, "a.png"), color.RGBA{R: 255, A: 255})
	waitForCondition(t, 6*time.Second, func() bool {
		_, ok := lib.Index.HashByLocation("album/a.png")
		return ok
	})

	if err := os.Rename(dir, filepath.Join(filepath.Dir(lib.Paths.Root), "moved-out")); err != nil {
		t.Fatal(err)
	}
	waitForCondition(t, 6*time.Second, func() bool {
		_, ok := lib.Index.HashByLocation("album/a.png")
		return !ok && lib.Index.Count(LockGuard{}) == 0
	})
}

func TestWatcherDirectoryRenameWithoutChildEvents(t *testing.T) {
	lib := openTestLibrary(t)
	oldDir := filepath.Join(lib.Paths.Root, "album")
	newDir := filepath.Join(lib.Paths.Root, "renamed")
	if err := os.Mkdir(oldDir, 0o755); err != nil {
		t.Fatal(err)
	}
	// 直接建立索引，避免全库扫描先发布 folder.changed，令改名事件落入 200ms 合并窗口。
	source := filepath.Join(oldDir, "a.png")
	writePNG(t, source, color.RGBA{R: 255, A: 255})
	if _, err := lib.UpsertFile(source, "", false); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(oldDir, newDir); err != nil {
		t.Fatal(err)
	}

	fw, err := fsnotify.NewWatcher()
	if err != nil {
		t.Fatal(err)
	}
	w := &watcher{
		fw:             fw,
		lib:            lib,
		done:           make(chan struct{}),
		jobs:           make(chan watcherJob, 16),
		pendingRenames: map[string]pendingRename{},
		debounce:       map[string]*time.Timer{},
		directories:    map[string]struct{}{filepath.Clean(oldDir): {}},
	}
	w.wg.Add(1)
	go func() {
		defer w.wg.Done()
		w.workLoop()
	}()
	t.Cleanup(func() {
		close(w.done)
		_ = fw.Close()
		w.wg.Wait()
	})

	id, events := lib.Bus.Subscribe()
	defer lib.Bus.Unsubscribe(id)
	w.handle(fsnotify.Event{Name: oldDir, Op: fsnotify.Rename})
	select {
	case event := <-events:
		if event.Name != EventFolderChanged {
			t.Fatalf("目录改名事件 = %s，期望 %s", event.Name, EventFolderChanged)
		}
	case <-time.After(200 * time.Millisecond):
		t.Fatal("目录改名后未立即广播 folder.changed")
	}
	w.handle(fsnotify.Event{Name: newDir, Op: fsnotify.Create})
	waitForCondition(t, 3*time.Second, func() bool {
		_, oldOK := lib.Index.HashByLocation("album/a.png")
		_, newOK := lib.Index.HashByLocation("renamed/a.png")
		return !oldOK && newOK
	})
}

func TestUpsertFileDetectsSameStatContentChange(t *testing.T) {
	lib := openTestLibrary(t)
	abs := filepath.Join(lib.Paths.Root, "a.png")
	if err := os.WriteFile(abs, []byte("aaaa"), 0o644); err != nil {
		t.Fatal(err)
	}
	first, err := lib.UpsertFile(abs, "", false)
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(abs)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(abs, []byte("bbbb"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(abs, time.Now(), info.ModTime()); err != nil {
		t.Fatal(err)
	}

	second, err := lib.UpsertFile(abs, "", false)
	if err != nil {
		t.Fatal(err)
	}
	if second.Hash == first.Hash {
		t.Fatal("同 size/mtime 的内容变化未被 watcher 入库路径检测")
	}
	forced, err := lib.UpsertFile(abs, "", true)
	if err != nil {
		t.Fatal(err)
	}
	if forced.Hash != second.Hash || forced.Created || forced.Changed {
		t.Fatal("重复哈希未修改的文件不应产生更新")
	}
}

func TestFolderChangedNotificationsAreCoalesced(t *testing.T) {
	lib := openTestLibrary(t)
	id, events := lib.Bus.Subscribe()
	defer lib.Bus.Unsubscribe(id)

	for i := 0; i < 50; i++ {
		lib.PublishFolderChanged()
	}
	select {
	case event := <-events:
		if event.Name != EventFolderChanged {
			t.Fatalf("事件 = %s，期望 %s", event.Name, EventFolderChanged)
		}
	case <-time.After(time.Second):
		t.Fatal("首条 folder.changed 未立即广播")
	}
	select {
	case <-events:
		t.Fatal("同一合并窗口内不应重复广播 folder.changed")
	case <-time.After(50 * time.Millisecond):
	}
	select {
	case <-events:
	case <-time.After(time.Second):
		t.Fatal("合并窗口结束后未补发尾随 folder.changed")
	}
	select {
	case <-events:
		t.Fatal("尾随后不应再有多余 folder.changed")
	case <-time.After(50 * time.Millisecond):
	}
}

func TestLibraryCloseWithPendingWatcherJobs(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "lib")
	if err := os.Mkdir(root, 0o755); err != nil {
		t.Fatal(err)
	}
	lib, err := OpenLibrary(root, filepath.Join(base, "cache"))
	if err != nil {
		t.Fatal(err)
	}
	lib.Start()
	for _, name := range []string{"a.png", "b.png", "c.png", "d.png"} {
		writePNG(t, filepath.Join(root, name), color.RGBA{A: 255})
	}
	lib.RequestRescan("")

	closed := make(chan struct{})
	go func() {
		lib.Close()
		close(closed)
	}()
	select {
	case <-closed:
	case <-time.After(10 * time.Second):
		t.Fatal("存在待处理监听与扫描任务时 Close 未收敛")
	}
}
