package library

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func blockIndexWorker(t *testing.T, lib *Library) chan struct{} {
	t.Helper()
	active := make(chan struct{})
	release := make(chan struct{})
	_, err := lib.scheduler.Submit(Task{ID: "busy", Queue: QueueIndex, Run: func(ctx context.Context) error {
		close(active)
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-release:
			return nil
		}
	}})
	if err != nil {
		t.Fatal(err)
	}
	<-active
	return release
}

func requestFullScan(t *testing.T, lib *Library) {
	t.Helper()
	if err := lib.RequestScan(true); err != nil {
		t.Fatal(err)
	}
}

func TestQueuedScanCancellationAcceptsNextRequest(t *testing.T) {
	lib := openTestLibrary(t)
	release := blockIndexWorker(t, lib)
	requestFullScan(t, lib)
	lib.RequestRescan("old")
	if !lib.scheduler.Cancel(QueueIndex, "requested-scans:1") {
		t.Fatal("未取消排队的扫描")
	}
	requestFullScan(t, lib)
	m := lib.SchedulerMetrics().Queues[QueueIndex]
	close(release)
	if m.Pending != 1 || m.Cancelled != 1 {
		t.Fatalf("新扫描被已取消的排队任务吞掉: %+v", m)
	}
	waitForCondition(t, 3*time.Second, func() bool { return lib.LastScanStats() != nil })
}

func TestScanCancellationDiscardsUncommittedWork(t *testing.T) {
	for _, closing := range []bool{false, true} {
		name := "cancel"
		if closing {
			name = "close"
		}
		t.Run(name, func(t *testing.T) {
			lib := openTestLibrary(t)
			old := filepath.Join(lib.Paths.Root, "old.txt")
			if err := os.WriteFile(old, []byte("old"), 0600); err != nil {
				t.Fatal(err)
			}
			if _, err := lib.UpsertFile(old, "", false); err != nil {
				t.Fatal(err)
			}
			if err := os.Remove(old); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(lib.Paths.Root, "new.txt"), []byte("new"), 0600); err != nil {
				t.Fatal(err)
			}
			// 阻塞在提交前的最后一次 stat；让取消与真实扫描、写入和缺失位置清理交错。
			ready, release := make(chan struct{}), make(chan struct{})
			var once sync.Once
			original := libraryStat
			libraryStat = func(path string) (os.FileInfo, error) {
				if filepath.Base(path) == "new.txt" {
					once.Do(func() { close(ready); <-release })
				}
				return original(path)
			}
			resume := sync.OnceFunc(func() { close(release) })
			defer func() { resume(); lib.Close(); libraryStat = original }()
			lib.setQueueOverflow()
			requestFullScan(t, lib)
			select {
			case <-ready:
			case <-time.After(3 * time.Second):
				t.Fatal("扫描未到达写入前的检查点")
			}
			lib.RequestRescan("")
			if closing {
				lib.scanRequestMu.Lock()
				scanDone := lib.scanCtx.Done()
				lib.scanRequestMu.Unlock()
				go lib.Close()
				<-scanDone
			} else if !lib.scheduler.Cancel(QueueIndex, "requested-scans:1") {
				t.Fatal("无法取消运行中的扫描")
			}
			resume()
			if closing {
				lib.Close()
			} else {
				waitForCondition(t, 3*time.Second, func() bool { return lib.SchedulerMetrics().Queues[QueueIndex].Active == 0 })
			}
			_, added := lib.Index.HashByLocation("new.txt")
			_, kept := lib.Index.HashByLocation("old.txt")
			if added || !kept || !lib.QueueOverflowed() || lib.LastScanStats() != nil {
				t.Fatalf("取消后仍提交或报告扫描完成: added=%v kept=%v overflow=%v stats=%+v", added, kept, lib.QueueOverflowed(), lib.LastScanStats())
			}
			if m := lib.SchedulerMetrics().Queues[QueueIndex]; m.Active != 0 || m.Pending != 0 || m.Cancelled != 1 {
				t.Fatalf("扫描队列未正确清理: %+v", m)
			}
			if closing {
				if err := lib.RunScan(scanOptions{Full: true}); !errors.Is(err, context.Canceled) {
					t.Fatalf("关库后扫描返回 %v", err)
				}
				return
			}
			requestFullScan(t, lib)
			waitForCondition(t, 3*time.Second, func() bool { return !lib.QueueOverflowed() })
			if _, ok := lib.Index.HashByLocation("new.txt"); !ok {
				t.Fatal("下一轮扫描没有补回文件")
			}
			if _, ok := lib.Index.HashByLocation("old.txt"); ok {
				t.Fatal("下一轮扫描没有清理缺失位置")
			}
		})
	}
}

func TestLibraryStartDoesNotReplaceOrReviveWatcher(t *testing.T) {
	lib := openTestLibrary(t)
	lib.Start()
	first := lib.watcher.Load()
	if first == nil {
		t.Fatal("未启动文件监听")
	}
	waitForCondition(t, 3*time.Second, func() bool { return lib.SchedulerMetrics().Queues[QueueIndex].Completed == 1 })
	lib.Start()
	if lib.watcher.Load() != first {
		first.Close()
		t.Error("重复 Start 覆盖了仍在运行的 watcher")
	}
	current := lib.watcher.Load()
	lib.Close()
	lib.Start()
	if w := lib.watcher.Load(); w != current {
		w.Close()
		t.Error("关库后 Start 又打开了 watcher")
	}
}

func TestLibraryCloseClearsPendingWatcherCallbacks(t *testing.T) {
	lib := openTestLibrary(t)
	lib.Start()
	w := lib.watcher.Load()
	if w == nil {
		t.Fatal("未启动文件监听")
	}
	w.scheduleUpsert("pending.txt", time.Hour)
	w.rememberRename("old.txt", false)
	lib.Close()
	w.mu.Lock()
	defer w.mu.Unlock()
	if len(w.debounce) != 0 || len(w.pendingRenames) != 0 {
		t.Errorf("关库后仍保留文件回调: debounce=%d rename=%d", len(w.debounce), len(w.pendingRenames))
	}
}

func TestHashReaderCancellationDoesNotReturnPartialHash(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	reads := 0
	src := &lockCheckingReadSeeker{reader: bytes.NewReader(make([]byte, 128<<10)), check: func() { reads++; cancel() }}
	hash, err := HashReader(hashReader{ctx, src})
	if hash != "" || !errors.Is(err, context.Canceled) || reads != 1 {
		t.Fatalf("取消后读取 %d 次，hash=%q err=%v", reads, hash, err)
	}
}

func TestLibraryConcurrentStartScanAndClose(t *testing.T) {
	lib := openTestLibrary(t)
	if err := os.WriteFile(filepath.Join(lib.Paths.Root, "race.txt"), []byte("race"), 0600); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	start := make(chan struct{})
	for _, op := range []func(){lib.Start, lib.Start, func() { lib.RequestRescan("") }, func() { lib.RequestScan(true) }} {
		wg.Go(func() { <-start; op() })
	}
	close(start)
	wg.Wait()
	for _, op := range []func(){lib.Close, lib.Start, lib.Close, func() { lib.RequestRescan("") }} {
		wg.Go(op)
	}
	wg.Wait()
	lib.Start()
	w := lib.watcher.Load()
	if w == nil {
		t.Fatal("未启动文件监听")
	}
	select {
	case <-w.done:
	default:
		t.Fatal("关闭后仍保留文件监听")
	}
	// Windows 上只有全部 SQLite 句柄都释放后才允许改名。
	if err := os.Rename(lib.Paths.MetadataDB, lib.Paths.MetadataDB+".closed"); err != nil {
		t.Fatalf("关库后仍占用数据库: %v", err)
	}
	for name, m := range lib.SchedulerMetrics().Queues {
		if m.Pending != 0 || m.Active != 0 {
			t.Errorf("队列 %s 没有清空: %+v", name, m)
		}
	}
}

func TestScanQueueRetryPreservesFullRequest(t *testing.T) {
	lib := openTestLibrary(t)
	release := blockIndexWorker(t, lib)
	q := lib.scheduler.queues[QueueIndex]
	q.mu.Lock()
	q.capacity = 1
	q.mu.Unlock()
	_, err := lib.scheduler.Submit(Task{ID: "filler", Queue: QueueIndex, Run: func(ctx context.Context) error { return ctx.Err() }})
	if err != nil {
		t.Fatal(err)
	}
	lib.setQueueOverflow()
	requestFullScan(t, lib)
	if lib.scanRetry == nil || !lib.scanRetry.Full {
		t.Fatal("排队失败丢失强制重扫请求")
	}
	close(release)
	waitForCondition(t, 3*time.Second, func() bool { return lib.SchedulerMetrics().Queues[QueueIndex].Completed == 2 })
	lib.retryInterruptedScan()
	waitForCondition(t, 3*time.Second, func() bool { return !lib.QueueOverflowed() })
}

func TestInterruptedReindexReopensWithFreshHash(t *testing.T) {
	for _, stage := range []string{"queued", "hashing", "overflow"} {
		t.Run(stage, func(t *testing.T) {
			lib := openTestLibrary(t)
			path := filepath.Join(lib.Paths.Root, "same.txt")
			stamp := time.Now().Add(-time.Hour)
			write := func(body string) {
				t.Helper()
				if err := os.WriteFile(path, []byte(body), 0600); err != nil {
					t.Fatal(err)
				}
				if err := os.Chtimes(path, stamp, stamp); err != nil {
					t.Fatal(err)
				}
			}
			write("old")
			if _, err := lib.UpsertFile(path, "", false); err != nil {
				t.Fatal(err)
			}
			write("new")
			expected, err := HashFile(path)
			if err != nil {
				t.Fatal(err)
			}
			switch stage {
			case "queued":
				blockIndexWorker(t, lib)
				requestFullScan(t, lib)
			case "hashing":
				reached := make(chan struct{})
				original := hashMediaFile
				hashMediaFile = func(ctx context.Context, path string) (string, error) {
					close(reached)
					<-ctx.Done()
					return "", ctx.Err()
				}
				t.Cleanup(func() { lib.Close(); hashMediaFile = original })
				requestFullScan(t, lib)
				select {
				case <-reached:
				case <-time.After(3 * time.Second):
					t.Fatal("未开始哈希")
				}
				lib.Close()
				hashMediaFile = original
			case "overflow":
				// watcher 已发现丢事件，尚未消费补扫任务时关库。
				lib.setQueueOverflow()
			}
			lib.Close()
			next, err := OpenLibrary(lib.Paths.Root, filepath.Dir(lib.Paths.CacheDir))
			if err != nil {
				t.Fatal(err)
			}
			defer next.Close()
			next.Start()
			waitForCondition(t, 4*time.Second, func() bool { return next.SchedulerMetrics().Queues[QueueIndex].Completed == 1 })
			if h, _ := next.Index.HashByLocation("same.txt"); h != expected {
				t.Fatalf("重启后仍复用了同大小、同修改时间的旧内容: %q", h)
			}
			if marker, err := next.DB.pendingReindex(); err != nil || marker != "" {
				t.Fatalf("已完成的全量扫描仍有标记: %v", err)
			}
		})
	}
}

func TestReindexOnlyClearsCompletedGeneration(t *testing.T) {
	lib := openTestLibrary(t)
	if err := os.WriteFile(filepath.Join(lib.Paths.Root, "one.txt"), []byte("new"), 0600); err != nil {
		t.Fatal(err)
	}
	pending := func() string {
		t.Helper()
		id, err := lib.DB.pendingReindex()
		if err != nil {
			t.Fatal(err)
		}
		return id
	}
	ready, resume := make(chan struct{}), make(chan struct{})
	second := make(chan struct{})
	original := hashMediaFile
	calls := 0
	hashMediaFile = func(ctx context.Context, path string) (string, error) {
		calls++
		if calls == 1 {
			close(ready)
			select {
			case <-resume:
			case <-ctx.Done():
				return "", ctx.Err()
			}
			return original(ctx, path)
		}
		close(second)
		return "", os.ErrPermission
	}
	defer func() { lib.Close(); hashMediaFile = original }()
	requestFullScan(t, lib)
	select {
	case <-ready:
	case <-time.After(3 * time.Second):
		t.Fatal("未开始第一轮")
	}
	first := pending()
	requestFullScan(t, lib)
	latest := pending()
	if first == "" || latest == "" || first == latest {
		t.Fatal("新请求没有独立的恢复标记")
	}
	close(resume)
	select {
	case <-second:
	case <-time.After(3 * time.Second):
		t.Fatal("未执行新请求")
	}
	waitForCondition(t, 3*time.Second, func() bool { return lib.SchedulerMetrics().Queues[QueueIndex].Active == 0 })
	if m := lib.SchedulerMetrics().Queues[QueueIndex]; m.Completed != 0 || m.Failed != 1 {
		t.Errorf("还有文件未能读取，重建却报成功: %+v", m)
	}
	if pending() != latest {
		t.Fatal("旧任务或读取失败的扫描清除了新请求")
	}
	lib.Close()
	hashMediaFile = func(ctx context.Context, path string) (string, error) { return "", os.ErrPermission }
	next, err := OpenLibrary(lib.Paths.Root, filepath.Dir(lib.Paths.CacheDir))
	if err != nil {
		t.Fatal(err)
	}
	defer next.Close()
	next.Start()
	waitForCondition(t, 3*time.Second, func() bool { return next.SchedulerMetrics().Queues[QueueIndex].Failed == 1 })
	if !next.Startup.IsReady() || next.LastScanStats() != nil {
		t.Fatal("部分文件不可读时已有索引应保持可用，不能报告重建完成")
	}
	if id, err := next.DB.pendingReindex(); err != nil || id != latest {
		t.Fatal("重试失败不应清除标识")
	}
}
