package library

import (
	"image/color"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/media"
)

func addImageItemForTest(t *testing.T, lib *Library, hash, rel string) {
	t.Helper()
	abs := filepath.Join(lib.Paths.Root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		t.Fatal(err)
	}
	writePNG(t, abs, color.RGBA{R: 200, G: 100, A: 255})
	created, _ := lib.Index.GetOrAddWithLocation(hash, rel, 10, 1)
	if !created {
		t.Fatalf("image item %s already exists", rel)
	}
	item, ok := lib.Index.ItemSnapshot(hash)
	if !ok {
		t.Fatalf("image item %s missing", rel)
	}
	if err := lib.DB.Save(item); err != nil {
		t.Fatal(err)
	}
}

func TestThumbnailFileMissQueuesForeground(t *testing.T) {
	lib := openTestLibrary(t)
	const hash = "1111111111111111"
	addImageItemForTest(t, lib, hash, "photo.png")

	if _, ok := lib.ThumbnailFile(hash, 512); ok {
		t.Fatal("expected a thumbnail miss")
	}
	foreground, background := queuedDeriveJobs(lib.imageQueue)
	if len(foreground) != 1 || len(background) != 0 {
		t.Fatalf("queued foreground=%v background=%v", foreground, background)
	}
	assertDeriveJob(t, foreground[0], hash, false, deriveForeground)
	if stats := lib.ThumbnailStats(); stats.Pending != 1 || stats.Active != 0 {
		t.Fatalf("ThumbnailStats = %+v", stats)
	}

	// 再次请求另一档以及定期维护都不得重复入队或把前台任务降级。
	lib.ThumbnailFile(hash, 1024)
	lib.runDerivedMaintenance()
	foreground, background = queuedDeriveJobs(lib.imageQueue)
	if len(foreground) != 1 || len(background) != 0 {
		t.Fatalf("after retry/maintenance foreground=%v background=%v", foreground, background)
	}
	assertDeriveJob(t, foreground[0], hash, false, deriveForeground)
	if pending, _ := lib.imageQueue.stats(); pending != 1 {
		t.Fatalf("pending after retry/maintenance = %d", pending)
	}
}

func TestScanMaintenanceAndRefreshQueueBackground(t *testing.T) {
	lib := openTestLibrary(t)
	abs := filepath.Join(lib.Paths.Root, "scanned.png")
	writePNG(t, abs, color.RGBA{B: 255, A: 255})
	old := time.Now().Add(-2 * time.Second)
	if err := os.Chtimes(abs, old, old); err != nil {
		t.Fatal(err)
	}
	if err := lib.RunScan(scanOptions{}); err != nil {
		t.Fatal(err)
	}
	hashes := lib.Index.HashesInScope(RefreshScope{Kind: "library"})
	if len(hashes) != 1 {
		t.Fatalf("scan indexed %d items", len(hashes))
	}
	hash := hashes[0]

	// 扫描入队是后台任务。
	foreground, background := queuedDeriveJobs(lib.imageQueue)
	if len(foreground) != 0 || len(background) != 1 {
		t.Fatalf("scan queued foreground=%v background=%v", foreground, background)
	}
	assertDeriveJob(t, background[0], hash, false, deriveBackground)

	// HTTP 未命中把同一后台任务提升到前台，不重复入队。
	if _, ok := lib.ThumbnailFile(hash, 512); ok {
		t.Fatal("expected a thumbnail miss")
	}
	foreground, background = queuedDeriveJobs(lib.imageQueue)
	if len(foreground) != 1 || len(background) != 0 {
		t.Fatalf("after HTTP miss foreground=%v background=%v", foreground, background)
	}
	assertDeriveJob(t, foreground[0], hash, false, deriveForeground)
	if pending, _ := lib.imageQueue.stats(); pending != 1 {
		t.Fatalf("pending after HTTP miss = %d", pending)
	}

	// 定期维护不得把已提升的前台任务降级。
	lib.runDerivedMaintenance()
	foreground, background = queuedDeriveJobs(lib.imageQueue)
	if len(foreground) != 1 || len(background) != 0 {
		t.Fatalf("maintenance downgraded foreground=%v background=%v", foreground, background)
	}
	assertDeriveJob(t, foreground[0], hash, false, deriveForeground)

	// 清空队列后，定期维护进入后台队列。
	job := mustDequeueDerive(t, lib.imageQueue)
	lib.imageQueue.finish(job.Hash)
	lib.runDerivedMaintenance()
	foreground, background = queuedDeriveJobs(lib.imageQueue)
	if len(foreground) != 0 || len(background) != 1 {
		t.Fatalf("maintenance queued foreground=%v background=%v", foreground, background)
	}
	assertDeriveJob(t, background[0], hash, false, deriveBackground)
	job = mustDequeueDerive(t, lib.imageQueue)
	lib.imageQueue.finish(job.Hash)

	// 单条强制刷新进入后台队列并保留 force。
	lib.RefreshThumbnail(hash)
	foreground, background = queuedDeriveJobs(lib.imageQueue)
	if len(foreground) != 0 || len(background) != 1 {
		t.Fatalf("forced refresh queued foreground=%v background=%v", foreground, background)
	}
	assertDeriveJob(t, background[0], hash, true, deriveBackground)
	job = mustDequeueDerive(t, lib.imageQueue)
	lib.imageQueue.finish(job.Hash)

	// 按范围修复只补缺失，保留单项强制刷新的独立语义。
	dispatched, removed, err := lib.RefreshCache(RefreshScope{Kind: "library"})
	if err != nil || dispatched != 1 || removed != 0 {
		t.Fatalf("RefreshCache = %d dispatched, %d removed, %v", dispatched, removed, err)
	}
	foreground, background = queuedDeriveJobs(lib.imageQueue)
	if len(foreground) != 0 || len(background) != 1 {
		t.Fatalf("RefreshCache queued foreground=%v background=%v", foreground, background)
	}
	assertDeriveJob(t, background[0], hash, false, deriveBackground)
	job = mustDequeueDerive(t, lib.imageQueue)
	lib.imageQueue.finish(job.Hash)
}

func TestVideoForegroundRequestPromotesBackground(t *testing.T) {
	lib := openTestLibrary(t)
	lib.Media = &fakeMediaProcessor{available: true}
	hash := addVideoForTest(t, lib, "clip.mp4")

	lib.runDerivedMaintenance()
	foreground, background := queuedDeriveJobs(lib.videoQueue)
	if len(foreground) != 0 || len(background) != 1 {
		t.Fatalf("maintenance queued foreground=%v background=%v", foreground, background)
	}
	assertDeriveJob(t, background[0], hash, false, deriveBackground)

	if _, ok := lib.ThumbnailFile(hash, 512); ok {
		t.Fatal("expected a thumbnail miss")
	}
	foreground, background = queuedDeriveJobs(lib.videoQueue)
	if len(foreground) != 1 || len(background) != 0 {
		t.Fatalf("after HTTP miss foreground=%v background=%v", foreground, background)
	}
	assertDeriveJob(t, foreground[0], hash, false, deriveForeground)
	if stats := lib.ThumbnailStats(); stats.Pending != 1 || stats.Active != 0 {
		t.Fatalf("ThumbnailStats = %+v", stats)
	}

	// 后台 force 刷新与已提升的前台任务合并，不降级也不重复。
	lib.RefreshThumbnail(hash)
	foreground, background = queuedDeriveJobs(lib.videoQueue)
	if len(foreground) != 1 || len(background) != 0 {
		t.Fatalf("forced refresh after promotion foreground=%v background=%v", foreground, background)
	}
	assertDeriveJob(t, foreground[0], hash, true, deriveForeground)
	if pending, _ := lib.videoQueue.stats(); pending != 1 {
		t.Fatalf("pending after forced refresh = %d", pending)
	}
	job := mustDequeueDerive(t, lib.videoQueue)
	lib.videoQueue.finish(job.Hash)

	// 独立的后台 force 刷新使用后台优先级。
	lib.RefreshThumbnail(hash)
	foreground, background = queuedDeriveJobs(lib.videoQueue)
	if len(foreground) != 0 || len(background) != 1 {
		t.Fatalf("standalone forced refresh foreground=%v background=%v", foreground, background)
	}
	assertDeriveJob(t, background[0], hash, true, deriveBackground)
}

func TestVideoPromotionWorksWhenToolsBecomeUnavailable(t *testing.T) {
	lib := openTestLibrary(t)
	fake := &fakeMediaProcessor{available: true}
	lib.Media = fake
	hash := addVideoForTest(t, lib, "clip.mp4")

	lib.runDerivedMaintenance()
	_, background := queuedDeriveJobs(lib.videoQueue)
	if len(background) != 1 {
		t.Fatalf("background=%v", background)
	}
	fake.mu.Lock()
	fake.available = false
	fake.mu.Unlock()

	// 工具暂时不可用时不能新建任务，但 HTTP 请求仍可提升已排队的后台任务。
	if _, ok := lib.ThumbnailFile(hash, 512); ok {
		t.Fatal("expected a thumbnail miss")
	}
	foreground, background := queuedDeriveJobs(lib.videoQueue)
	if len(foreground) != 1 || len(background) != 0 {
		t.Fatalf("after HTTP miss foreground=%v background=%v", foreground, background)
	}
	assertDeriveJob(t, foreground[0], hash, false, deriveForeground)
	if pending, _ := lib.videoQueue.stats(); pending != 1 {
		t.Fatalf("pending after promotion = %d", pending)
	}
}

func TestThumbnailStatsAggregatesQueues(t *testing.T) {
	lib := openTestLibrary(t)
	lib.Media = &fakeMediaProcessor{available: true}
	const imageHash = "1111111111111111"
	addImageItemForTest(t, lib, imageHash, "photo.png")
	videoHash := addVideoForTest(t, lib, "clip.mp4")

	if stats := lib.ThumbnailStats(); stats.Pending != 0 || stats.Active != 0 {
		t.Fatalf("initial ThumbnailStats = %+v", stats)
	}
	lib.RefreshThumbnail(imageHash)
	lib.RefreshThumbnail(videoHash)
	if stats := lib.ThumbnailStats(); stats.Pending != 2 || stats.Active != 0 {
		t.Fatalf("ThumbnailStats after enqueue = %+v", stats)
	}

	imageJob, ok := lib.imageQueue.dequeue()
	if !ok {
		t.Fatal("image dequeue failed")
	}
	if stats := lib.ThumbnailStats(); stats.Pending != 1 || stats.Active != 1 {
		t.Fatalf("ThumbnailStats with active image = %+v", stats)
	}
	videoJob, ok := lib.videoQueue.dequeue()
	if !ok {
		t.Fatal("video dequeue failed")
	}
	if stats := lib.ThumbnailStats(); stats.Pending != 0 || stats.Active != 2 {
		t.Fatalf("ThumbnailStats with active image and video = %+v", stats)
	}
	lib.imageQueue.finish(imageJob.Hash)
	if stats := lib.ThumbnailStats(); stats.Pending != 0 || stats.Active != 1 {
		t.Fatalf("ThumbnailStats after image finish = %+v", stats)
	}
	lib.videoQueue.finish(videoJob.Hash)
	if stats := lib.ThumbnailStats(); stats.Pending != 0 || stats.Active != 0 {
		t.Fatalf("ThumbnailStats after all finish = %+v", stats)
	}

	// 运行期间的 force 跟进也计入 pending，并等当前任务结束后才可出队。
	lib.RefreshThumbnail(imageHash)
	imageJob, _ = lib.imageQueue.dequeue()
	lib.RefreshThumbnail(imageHash)
	if stats := lib.ThumbnailStats(); stats.Pending != 1 || stats.Active != 1 {
		t.Fatalf("ThumbnailStats with force followup = %+v", stats)
	}
	lib.imageQueue.finish(imageJob.Hash)
	if stats := lib.ThumbnailStats(); stats.Pending != 1 || stats.Active != 0 {
		t.Fatalf("ThumbnailStats after active finish = %+v", stats)
	}
	followup, ok := lib.imageQueue.dequeue()
	if !ok {
		t.Fatal("followup dequeue failed")
	}
	assertDeriveJob(t, followup, imageHash, true, deriveBackground)
	lib.imageQueue.finish(followup.Hash)
	if stats := lib.ThumbnailStats(); stats.Pending != 0 || stats.Active != 0 {
		t.Fatalf("ThumbnailStats after followup finish = %+v", stats)
	}
}

func TestCloseStopsDeriveWorkersAndRejectsQueueing(t *testing.T) {
	lib := openTestLibrary(t)
	lib.Media = &fakeMediaProcessor{available: true, probe: media.ProbeResult{DurationMS: 5000}}
	const imageHash = "1111111111111111"
	const queuedAfterCloseHash = "2222222222222222"
	addImageItemForTest(t, lib, imageHash, "photo.png")
	addImageItemForTest(t, lib, queuedAfterCloseHash, "after-close.png")
	videoHash := addVideoForTest(t, lib, "clip.mp4")

	lib.startDeriveWorkers()
	lib.RefreshThumbnail(imageHash)
	lib.RefreshThumbnail(videoHash)

	done := make(chan struct{})
	go func() {
		lib.Close()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("Close did not wait for derive workers")
	}
	if stats := lib.ThumbnailStats(); stats.Pending != 0 || stats.Active != 0 {
		t.Fatalf("ThumbnailStats after Close = %+v", stats)
	}
	if pending, active := lib.imageQueue.stats(); pending != 0 || active != 0 {
		t.Fatalf("image queue after Close = %d pending, %d active", pending, active)
	}
	if pending, active := lib.videoQueue.stats(); pending != 0 || active != 0 {
		t.Fatalf("video queue after Close = %d pending, %d active", pending, active)
	}

	// Close 后新的派生请求应被安全丢弃，不阻塞也不改变统计。
	if _, ok := lib.ThumbnailFile(queuedAfterCloseHash, 512); ok {
		t.Fatal("unexpected thumbnail for untouched item after Close")
	}
	lib.RefreshThumbnail(queuedAfterCloseHash)
	lib.RefreshThumbnail(videoHash)
	if stats := lib.ThumbnailStats(); stats.Pending != 0 || stats.Active != 0 {
		t.Fatalf("ThumbnailStats after post-close enqueue = %+v", stats)
	}
}
