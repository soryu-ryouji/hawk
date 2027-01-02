package library

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestWatcherDebounceRejectsStaleTimerGeneration(t *testing.T) {
	w := &watcher{
		done:     make(chan struct{}),
		jobs:     make(chan watcherJob, 4),
		debounce: map[string]*time.Timer{},
	}
	for i := 0; i < 100; i++ {
		w.scheduleUpsert("same-path", 40*time.Millisecond)
	}
	select {
	case job := <-w.jobs:
		if job.kind != watcherJobUpsert || job.abs != "same-path" {
			t.Fatalf("防抖任务 = %+v", job)
		}
	case <-time.After(time.Second):
		t.Fatal("防抖结束后未生成任务")
	}
	select {
	case job := <-w.jobs:
		t.Fatalf("过期 timer 生成了重复任务: %+v", job)
	case <-time.After(80 * time.Millisecond):
	}
	w.mu.Lock()
	pending := len(w.debounce)
	w.mu.Unlock()
	if pending != 0 {
		t.Fatalf("防抖结束后仍保留 %d 个计时器", pending)
	}
	close(w.done)
}

func TestWatcherRenamePairsOnlySameTypeAndUsesOldest(t *testing.T) {
	root := t.TempDir()
	oldFile := filepath.Join(root, "old-file")
	olderFile := filepath.Join(root, "older-file")
	oldDir := filepath.Join(root, "old-dir")
	now := time.Now()
	w := &watcher{pendingRenames: map[string]pendingRename{
		oldFile:   {stamp: now, dir: false},
		olderFile: {stamp: now.Add(-time.Millisecond), dir: false},
		oldDir:    {stamp: now.Add(-2 * time.Millisecond), dir: true},
	}}
	if old, paired := w.pairRename(false); !paired || old != olderFile {
		t.Fatalf("文件 rename 配对 = %q, %v", old, paired)
	}
	if old, paired := w.pairRename(false); !paired || old != oldFile {
		t.Fatalf("次旧文件 rename 配对 = %q, %v", old, paired)
	}
	if old, paired := w.pairRename(true); !paired || old != oldDir {
		t.Fatalf("目录 rename 未按类型独立配对 = %q, %v", old, paired)
	}
	if _, paired := w.pairRename(false); paired {
		t.Fatal("空 pendingRenames 仍发生配对")
	}
}

func TestWatcherQueueOverflowSchedulesSingleFullReindex(t *testing.T) {
	lib := &Library{}
	w := &watcher{
		lib:  lib,
		done: make(chan struct{}),
		jobs: make(chan watcherJob, 1),
	}
	w.enqueue(watcherJob{kind: watcherJobUpsert, abs: "first"})
	for i := 0; i < 100; i++ {
		w.enqueue(watcherJob{kind: watcherJobUpsert, abs: "dropped"})
	}
	w.mu.Lock()
	overflowQueued := w.overflowQueued
	w.mu.Unlock()
	if !overflowQueued || len(w.jobs) != 1 {
		t.Fatalf("溢出恢复未排队或任务队列越界 overflow=%v len=%d", overflowQueued, len(w.jobs))
	}
	if !lib.QueueOverflowed() {
		t.Fatal("内部 watcher 队列溢出未设置 queue_overflow")
	}
	if job := <-w.jobs; job.kind != watcherJobUpsert {
		t.Fatalf("首任务 = %+v", job)
	}
	select {
	case job := <-w.jobs:
		if job.kind != watcherJobReindex {
			t.Fatalf("溢出恢复任务 = %+v，期望全库 reindex", job)
		}
	case <-time.After(time.Second):
		t.Fatal("队列满后未补全库 reindex")
	}
	waitForCondition(t, time.Second, func() bool {
		w.mu.Lock()
		defer w.mu.Unlock()
		return !w.overflowQueued
	})
	close(w.done)
}

func TestMergeScanOptionsUsesCommonAncestor(t *testing.T) {
	tests := []struct {
		name    string
		pending *scanOptions
		next    scanOptions
		scope   string
		full    bool
	}{
		{name: "first", next: scanOptions{Scope: "album/one"}, scope: "album/one"},
		{name: "siblings", pending: &scanOptions{Scope: "album/one"}, next: scanOptions{Scope: "album/two"}, scope: "album"},
		{name: "ancestor already pending", pending: &scanOptions{Scope: "album"}, next: scanOptions{Scope: "album/one"}, scope: "album"},
		{name: "unrelated roots", pending: &scanOptions{Scope: "one"}, next: scanOptions{Scope: "two"}, scope: ""},
		{name: "full pending wins", pending: &scanOptions{Full: true}, next: scanOptions{Scope: "album"}, scope: "", full: true},
		{name: "full next wins", pending: &scanOptions{Scope: "album"}, next: scanOptions{Full: true}, scope: "", full: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			merged := mergeScanOptions(tt.pending, tt.next)
			if merged.Scope != tt.scope || merged.Full != tt.full {
				t.Fatalf("合并结果 = %+v，期望 scope=%q full=%v", merged, tt.scope, tt.full)
			}
		})
	}
}

func TestUpsertGenerationAdvancesInsideWriteLockAndRejectsStaleScan(t *testing.T) {
	lib := openTestLibrary(t)
	before := lib.locationGeneration.Load()
	published := false
	summary, err := lib.commitFiles("test.upsert", []scanResult{{File: scanFile{Rel: "current.txt"}, Hash: "current"}}, func(summary fileCommitSummary) {
		published = true
		if got := lib.locationGeneration.Load(); got != before+1 {
			t.Fatalf("generation during publish = %d, want %d", got, before+1)
		}
		if lib.writeMu.TryLock() {
			lib.writeMu.Unlock()
			t.Fatal("publish ran without the write lock")
		}
	})
	if err != nil || summary.Applied != 1 || !published {
		t.Fatalf("commit summary=%+v published=%v err=%v", summary, published, err)
	}
	if got := lib.locationGeneration.Load(); got != before+1 {
		t.Fatalf("generation advanced more than once: %d -> %d", before, got)
	}
	stale, err := lib.commitScanFiles(t.Context(), before, []scanResult{{File: scanFile{Rel: "current.txt"}, Hash: "stale"}}, lib.publishScanCommit)
	if err != nil {
		t.Fatal(err)
	}
	if stale.Applied != 0 || len(stale.Results) != 0 {
		t.Fatalf("stale scan was applied: %+v", stale)
	}
	if hash, ok := lib.Index.HashByLocation("current.txt"); !ok || hash != "current" {
		t.Fatalf("stale scan replaced current content: hash=%q ok=%v", hash, ok)
	}
}

func TestCommitScanFilesRejectsStaleLocationVersionWithSameStat(t *testing.T) {
	lib := openTestLibrary(t)
	abs := filepath.Join(lib.Paths.Root, "same.txt")
	if err := os.WriteFile(abs, []byte("aaaa"), 0o644); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(abs)
	if err != nil {
		t.Fatal(err)
	}
	oldHash, err := HashFile(abs)
	if err != nil {
		t.Fatal(err)
	}
	file := scanFile{Rel: "same.txt", Abs: abs, Size: info.Size(), Mtime: UnixMillis(info.ModTime())}
	generation := lib.locationGeneration.Load()

	if err := os.WriteFile(abs, []byte("bbbb"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(abs, time.Now(), info.ModTime()); err != nil {
		t.Fatal(err)
	}
	current, err := lib.UpsertFile(abs, "", false)
	if err != nil {
		t.Fatal(err)
	}
	if current.Hash == oldHash {
		t.Fatal("测试内容未产生不同哈希")
	}
	summary, err := lib.commitScanFiles(t.Context(), generation, []scanResult{{File: file, Hash: oldHash}}, lib.publishScanCommit)
	if err != nil {
		t.Fatal(err)
	}
	if len(summary.Results) != 0 || summary.Applied != 0 || len(summary.Added) != 0 || len(summary.Updated) != 0 {
		t.Fatalf("旧位置版本的结果被应用: summary=%+v", summary)
	}
	hash, ok := lib.Index.HashByLocation("same.txt")
	if !ok || hash != current.Hash {
		t.Fatalf("旧扫描覆盖了 watcher 新结果: hash=%q current=%q", hash, current.Hash)
	}
}
