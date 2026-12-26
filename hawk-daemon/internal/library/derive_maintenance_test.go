package library

import (
	"fmt"
	"image/color"
	"os"
	"path/filepath"
	"testing"

	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/media"
)

func BenchmarkDerivedMaintenanceReady(b *testing.B) {
	paths, err := NewPaths(filepath.Join(b.TempDir(), "lib"), b.TempDir())
	if err != nil {
		b.Fatal(err)
	}
	lib := &Library{Index: NewIndex(), Paths: paths}
	for i := range 50000 {
		hash := fmt.Sprintf("%016x", i)
		lib.Index.GetOrAddWithLocation(hash, "images/"+hash+".jpg", 1, 1)
		lib.Index.UpdateItem(hash, func(item *Item) {
			item.Width, item.Height, item.PaletteSet = 200, 100, true
			item.Palette = []PaletteEntry{{Color: "#11aa22", Percentage: 100}}
		})
	}
	b.ReportAllocs()
	b.ResetTimer()
	for range b.N {
		lib.runDerivedMaintenance()
	}
}

func TestInvalidImageNoRepeatedMaintenanceOrReads(t *testing.T) {
	lib := openTestLibrary(t)
	abs := filepath.Join(lib.Paths.Root, "damaged.jpg")
	if err := os.WriteFile(abs, []byte("not a JPEG"), 0o644); err != nil {
		t.Fatal(err)
	}
	result, err := lib.UpsertFile(abs, "", false)
	if err != nil {
		t.Fatal(err)
	}
	job := mustDequeueDerive(t, lib.imageQueue)
	lib.runDerive(job)
	lib.imageQueue.finish(job.Hash)
	items, err := lib.DB.LoadAll()
	if err != nil {
		t.Fatal(err)
	}
	lib.Index.Hydrate(items)
	lib.runDerivedMaintenance()
	lib.ThumbnailFile(result.Hash, 512)
	if got := derivePending(lib.imageQueue); got != 0 {
		t.Fatalf("invalid image requeued after reload: %d", got)
	}
	lib.RefreshThumbnail(result.Hash)
	lib.ThumbnailFile(result.Hash, 512)
	job = mustDequeueDerive(t, lib.imageQueue)
	assertDeriveJob(t, job, result.Hash, true, deriveForeground)
	lib.imageQueue.finish(job.Hash)

	writePNG(t, abs, color.RGBA{G: 50, A: 255})
	repaired, err := lib.UpsertFile(abs, "", false)
	if err != nil {
		t.Fatal(err)
	}
	job = mustDequeueDerive(t, lib.imageQueue)
	assertDeriveJob(t, job, repaired.Hash, false, deriveBackground)
	lib.runDerive(job)
	lib.imageQueue.finish(job.Hash)
	if _, ok := lib.ThumbnailFile(repaired.Hash, 512); !ok {
		t.Fatal("replacement content failed to derive")
	}
}

func TestTemporaryReadErrorDoesNotSuppressImageRetry(t *testing.T) {
	lib := openTestLibrary(t)
	const hash = "abcdef1234567890"
	lib.Index.GetOrAddWithLocation(hash, "missing.png", 10, 1)
	lib.runDerive(deriveJob{Hash: hash})
	lib.runDerivedMaintenance()
	if got := derivePending(lib.imageQueue); got != 1 {
		t.Fatalf("missing source should be retried, got %d jobs", got)
	}
}

func TestChangedFileCannotPoisonImageCache(t *testing.T) {
	lib := openTestLibrary(t)
	abs := filepath.Join(lib.Paths.Root, "changing.png")
	writePNG(t, abs, color.RGBA{R: 75, A: 255})
	result, err := lib.UpsertFile(abs, "", false)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(abs, []byte("incomplete"), 0o644); err != nil {
		t.Fatal(err)
	}
	job := mustDequeueDerive(t, lib.imageQueue)
	lib.runDerive(job)
	lib.imageQueue.finish(job.Hash)
	item, ok := lib.Index.ItemSnapshot(result.Hash)
	if !ok || item.PaletteSet {
		t.Fatal("original content marked invalid after source changed")
	}
}

func TestImageRepairReplacesBrokenPreview(t *testing.T) {
	lib := openTestLibrary(t)
	const hash = "1111111111111111"
	addImageItemForTest(t, lib, hash, "photo.png")
	lib.runDerive(deriveJob{Hash: hash})
	preview := lib.thumbnailPath(hash, previewSize)
	if err := os.WriteFile(preview, []byte("broken"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(lib.thumbnailPath(hash, 512)); err != nil {
		t.Fatal(err)
	}
	lib.runDerive(deriveJob{Hash: hash})
	if _, err := decodeImage(preview); err != nil || !lib.thumbnailsComplete(hash) {
		t.Fatalf("failed to restore both sizes from original: %v", err)
	}
}

func TestRefreshCacheOnlyEnqueuesMissingThumbnails(t *testing.T) {
	lib := openTestLibrary(t)
	const hash = "1111111111111111"
	addImageItemForTest(t, lib, hash, "photo.png")
	lib.runDerive(deriveJob{Hash: hash})
	refresh := func(want int) {
		t.Helper()
		dispatched, removed, err := lib.RefreshCache(RefreshScope{Kind: "library"})
		if err != nil || dispatched != want || removed != 0 {
			t.Fatalf("RefreshCache = %d dispatched, %d removed, %v, want %d", dispatched, removed, err, want)
		}
	}
	refresh(0)
	if err := os.Remove(lib.thumbnailPath(hash, 512)); err != nil {
		t.Fatal(err)
	}
	refresh(1)
	refresh(0)
	job := mustDequeueDerive(t, lib.imageQueue)
	assertDeriveJob(t, job, hash, false, deriveBackground)
	if _, err := lib.DB.db.Exec("CREATE TRIGGER reject_write BEFORE UPDATE ON items BEGIN SELECT RAISE(FAIL, 'metadata already complete'); END"); err != nil {
		t.Fatal(err)
	}
	sub, events := lib.Bus.Subscribe()
	defer lib.Bus.Unsubscribe(sub)
	lib.runDerive(job)
	lib.imageQueue.finish(hash)
	if !lib.thumbnailsComplete(hash) {
		t.Fatal("missing thumbnail not repaired")
	}
	select {
	case e := <-events:
		if e.Name != EventItemUpdated {
			t.Fatalf("expected item update, got %s", e.Name)
		}
	default:
		t.Fatal("cache repair must notify readers without rewriting metadata")
	}
}

func TestMaintenanceUsesCachedPreviewForMissingPalette(t *testing.T) {
	lib := openTestLibrary(t)
	const hash = "1111111111111111"
	addImageItemForTest(t, lib, hash, "photo.png")
	lib.runDerive(deriveJob{Hash: hash})
	lib.Index.UpdateItem(hash, func(item *Item) {
		item.Palette, item.PaletteSet = nil, false
		item.Width, item.Height = 4000, 3000
	})
	if err := os.Remove(filepath.Join(lib.Paths.Root, "photo.png")); err != nil {
		t.Fatal(err)
	}
	lib.runDerivedMaintenance()
	job := mustDequeueDerive(t, lib.imageQueue)
	lib.runDerive(job)
	lib.imageQueue.finish(job.Hash)
	item, _ := lib.Index.ItemSnapshot(hash)
	if !item.PaletteSet || len(item.Palette) == 0 || item.Width != 4000 || item.Height != 3000 {
		t.Fatalf("missing palette or lost original dimensions, got %+v", item)
	}
}

func TestVideoThumbnailRepairReusesProbeAndPoster(t *testing.T) {
	lib := openTestLibrary(t)
	hash := addVideoForTest(t, lib, "clip.mp4")
	fake := &fakeMediaProcessor{available: true, probe: media.ProbeResult{DurationMS: 2400, VideoCodec: "h264", Width: 60, Height: 120}}
	lib.Media = fake
	lib.runVideoDerive(deriveJob{Hash: hash})
	for _, size := range []int{512, 1024} {
		if err := os.Remove(lib.thumbnailPath(hash, size)); err != nil {
			t.Fatal(err)
		}
		lib.runDerivedMaintenance()
		if derivePending(lib.videoQueue) != 0 {
			t.Fatal("complete metadata should not trigger a video cache scan")
		}
		fake.available = size != 512
		lib.ThumbnailFile(hash, size)
		job := mustDequeueDerive(t, lib.videoQueue)
		lib.runVideoDerive(job)
		lib.videoQueue.finish(job.Hash)
		if !lib.thumbnailsComplete(hash) {
			t.Fatalf("%d thumbnail not repaired", size)
		}
	}
	if fake.probeCalls != 1 || fake.posterCalls != 2 {
		t.Fatalf("probe calls = %d, poster calls = %d", fake.probeCalls, fake.posterCalls)
	}
	if err := os.WriteFile(lib.thumbnailPath(hash, previewSize), []byte("bad"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(lib.thumbnailPath(hash, 512)); err != nil {
		t.Fatal(err)
	}
	lib.runVideoDerive(deriveJob{Hash: hash})
	if _, err := decodeImage(lib.thumbnailPath(hash, previewSize)); err != nil {
		t.Fatalf("corrupt poster not replaced: %v", err)
	}
}
