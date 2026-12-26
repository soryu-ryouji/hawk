package library

import (
	"encoding/json"
	"image/color"
	"path/filepath"
	"testing"
	"time"
)

func TestThumbnailStatsIncludesActiveResources(t *testing.T) {
	lib := openTestLibrary(t)
	abs := filepath.Join(lib.Paths.Root, "photo.png")
	writePNG(t, abs, color.RGBA{R: 255, A: 255})
	result, err := lib.UpsertFile(abs, "", false)
	if err != nil {
		t.Fatal(err)
	}
	job, ok := lib.imageQueue.dequeue()
	if !ok || job.Hash != result.Hash {
		t.Fatalf("dequeue = %+v, %v", job, ok)
	}
	stats := lib.ThumbnailStats()
	if stats.Pending != 0 || stats.Active != 1 || len(stats.ActiveResources) != 1 {
		t.Fatalf("stats = %+v", stats)
	}
	resource := stats.ActiveResources[0]
	if resource.ID != result.Hash || resource.Name != "photo.png" || resource.Path != "photo.png" {
		t.Fatalf("active resource = %+v", resource)
	}
	lib.imageQueue.finish(job.Hash)
	stats = lib.ThumbnailStats()
	if stats.Active != 0 || len(stats.ActiveResources) != 0 {
		t.Fatalf("finished stats = %+v", stats)
	}
}

func TestTaskProgressPublishesTrailingZeroPerTask(t *testing.T) {
	lib := openTestLibrary(t)
	if !lib.imageQueue.enqueue("missing", false, deriveBackground) {
		t.Fatal("enqueue failed")
	}
	subscriber, events := lib.Bus.Subscribe()
	defer lib.Bus.Unsubscribe(subscriber)

	lib.PublishTaskProgress("thumbnail", "", 0, 0)
	job, ok := lib.imageQueue.dequeue()
	if !ok {
		t.Fatal("dequeue failed")
	}
	lib.PublishTaskProgress("thumbnail", "", 0, 0)
	lib.imageQueue.finish(job.Hash)
	lib.PublishTaskProgress("thumbnail", "", 0, 0)
	// 另一类任务有独立的首帧与尾随窗口，不能覆盖缩略图归零。
	lib.PublishTaskProgress("index", "scan", 1, 2)

	deadline := time.After(2 * time.Second)
	seenIndex := false
	for {
		select {
		case event := <-events:
			if event.Name != EventTaskProgress {
				continue
			}
			var progress TaskProgress
			if err := json.Unmarshal(event.Data, &progress); err != nil {
				t.Fatal(err)
			}
			if progress.Task == "index" {
				seenIndex = true
				continue
			}
			if progress.Task == "thumbnail" && progress.Pending == 0 && progress.Active == 0 {
				if !seenIndex {
					t.Fatal("thumbnail trailing frame arrived without the independent index frame")
				}
				if len(progress.ActiveResources) != 0 {
					t.Fatalf("stale active resources = %+v", progress.ActiveResources)
				}
				return
			}
		case <-deadline:
			t.Fatal("未收到缩略图任务最终的归零帧")
		}
	}
}

func TestTaskProgressRejectsStaleTimer(t *testing.T) {
	lib := openTestLibrary(t)
	lib.PublishTaskProgress("thumbnail", "", 0, 0)
	lib.PublishTaskProgress("thumbnail", "", 0, 0)
	lib.taskMu.Lock()
	state := lib.taskProgress["thumbnail"]
	staleGeneration := state.generation
	state.last = time.Now().Add(-time.Second)
	lib.taskMu.Unlock()

	// 新 leading 使旧 timer 回调失效，再排入一个不得被旧回调消费的尾帧。
	lib.PublishTaskProgress("thumbnail", "", 0, 0)
	lib.PublishTaskProgress("thumbnail", "", 0, 0)
	lib.taskMu.Lock()
	state = lib.taskProgress["thumbnail"]
	pending := state.latest
	timer := state.timer
	lib.taskMu.Unlock()
	lib.flushTaskProgress("thumbnail", staleGeneration)
	lib.taskMu.Lock()
	defer lib.taskMu.Unlock()
	if state.latest != pending || state.timer != timer {
		t.Fatal("过期 timer 回调消费了新一代 pending 状态")
	}
}

func TestIndexCompletionIgnoresThumbnailBacklog(t *testing.T) {
	lib := openTestLibrary(t)
	subscriber, events := lib.Bus.Subscribe()
	defer lib.Bus.Unsubscribe(subscriber)
	lib.PublishTaskProgress("index", "scan", 0, 0)
	if p := lib.IndexStats(); p.Active != 1 || p.Phase != "scan" {
		t.Fatalf("scan without thumbnails = %+v", p)
	}
	lib.imageQueue.enqueue("queued", false, deriveBackground)
	lib.PublishTaskProgress("index", "hash", 3, 5)
	if p := lib.IndexStats(); p.Active != 1 || p.Phase != "hash" || p.Processed != 3 || p.Total != 5 || p.Pending != 0 {
		t.Fatalf("status during throttle = %+v", p)
	}
	lib.PublishTaskProgress("index", "", 0, 0)
	if p := lib.IndexStats(); p.Active+p.Pending != 0 || p.Phase != "" {
		t.Fatalf("status after scan = %+v", p)
	}
	deadline := time.After(2 * time.Second)
	for {
		select {
		case event := <-events:
			var p TaskProgress
			if err := json.Unmarshal(event.Data, &p); err != nil {
				t.Fatal(err)
			}
			if p.Task == "index" && p.Phase == "" {
				if p.Active+p.Pending != 0 || p.ActiveResources == nil || len(p.ActiveResources) != 0 {
					t.Fatalf("stale index completion = %+v", p)
				}
				return
			}
		case <-deadline:
			t.Fatal("missing index completion")
		}
	}
}
