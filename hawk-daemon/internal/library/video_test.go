package library

import (
	"context"
	"errors"
	"fmt"
	"image"
	"image/color"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/gen2brain/webp"
	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/media"
)

type fakeMediaProcessor struct {
	mu          sync.Mutex
	available   bool
	probe       media.ProbeResult
	probeErr    error
	posterErr   error
	probeCalls  int
	posterCalls int
}

func (f *fakeMediaProcessor) Available() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.available
}

func (f *fakeMediaProcessor) Probe(context.Context, string) (media.ProbeResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.probeCalls++
	return f.probe, f.probeErr
}

func (f *fakeMediaProcessor) Poster(_ context.Context, _, output string, seek time.Duration) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.posterCalls++
	if f.posterErr != nil {
		return f.posterErr
	}
	if seek != time.Second {
		return errors.New("unexpected seek")
	}
	img := image.NewRGBA(image.Rect(0, 0, 60, 120))
	for y := 0; y < 120; y++ {
		for x := 0; x < 60; x++ {
			img.Set(x, y, color.RGBA{R: 30, G: 100, B: 200, A: 255})
		}
	}
	file, err := os.Create(output)
	if err != nil {
		return err
	}
	if err := webp.Encode(file, img, webp.Options{Quality: 80}); err != nil {
		file.Close()
		return err
	}
	return file.Close()
}

func addVideoForTest(t *testing.T, lib *Library, rel string) string {
	t.Helper()
	abs := filepath.Join(lib.Paths.Root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(abs, []byte("fake video"), 0o644); err != nil {
		t.Fatal(err)
	}
	const hash = "0123456789abcdef"
	created, _ := lib.Index.GetOrAddWithLocation(hash, rel, 10, 1)
	if !created {
		t.Fatal("video item already exists")
	}
	item, _ := lib.Index.ItemSnapshot(hash)
	if err := lib.DB.Save(item); err != nil {
		t.Fatal(err)
	}
	return hash
}

func TestVideoDeriveReadyRotationPersistenceAndSkeleton(t *testing.T) {
	lib := openTestLibrary(t)
	hash := addVideoForTest(t, lib, "videos/rotated.mp4")
	fake := &fakeMediaProcessor{available: true, probe: media.ProbeResult{
		DurationMS: 12345, VideoCodec: "h264", AudioCodec: "aac", HasAudio: true,
		Width: 1080, Height: 1920, Rotation: 90,
	}}
	lib.Media = fake
	lib.runVideoDerive(deriveJob{Hash: hash})
	dto, ok := lib.Index.GetDTO(hash)
	if !ok || dto.ResourceKind != ResourceVideo || dto.Media == nil || dto.Media.Status != MediaReady {
		t.Fatalf("video DTO = %+v", dto)
	}
	if dto.Media.DurationMS != 12345 || dto.Media.MIMEType != "video/mp4" || dto.Media.VideoCodec != "h264" ||
		dto.Media.AudioCodec != "aac" || !dto.Media.HasAudio || dto.Width != 60 || dto.Height != 120 {
		t.Fatalf("derived DTO = %+v", dto)
	}
	if !regularFile(lib.posterPath(hash)) || !lib.thumbnailsComplete(hash) || len(dto.Palette) == 0 {
		t.Fatal("poster, thumbnails or palette missing")
	}
	skeletons, _ := lib.Index.QuerySkeleton(ItemQuery{})
	if len(skeletons) != 1 || skeletons[0].ResourceKind != ResourceVideo || skeletons[0].Media == nil || skeletons[0].Media.DurationMS != 12345 {
		t.Fatalf("skeleton = %+v", skeletons)
	}
	items, err := lib.DB.LoadAll()
	if err != nil || len(items) != 1 || items[0].Media == nil || items[0].Media.Status != MediaReady {
		t.Fatalf("reloaded media = %+v, %v", items, err)
	}
}

func TestFailedVideoIsTerminalUntilManualRefresh(t *testing.T) {
	lib := openTestLibrary(t)
	hash := addVideoForTest(t, lib, "video.mkv")
	lib.Media = &fakeMediaProcessor{available: true, probeErr: errors.New("invalid video")}
	lib.runVideoDerive(deriveJob{Hash: hash})
	item, _ := lib.Index.ItemSnapshot(hash)
	if item.Media == nil || item.Media.Status != MediaFailed {
		t.Fatalf("media = %+v", item.Media)
	}
	lib.runDerivedMaintenance()
	if got := derivePending(lib.videoQueue); got != 0 {
		t.Fatalf("maintenance requeued failed video: %d", got)
	}
	if _, ok := lib.ThumbnailFile(hash, 512); ok {
		t.Fatal("failed derivation produced a thumbnail")
	}
	if got := derivePending(lib.videoQueue); got != 0 {
		t.Fatalf("thumbnail miss caused retry loop: %d", got)
	}
	lib.RefreshThumbnail(hash)
	if got := derivePending(lib.videoQueue); got != 1 {
		t.Fatalf("manual refresh queue length = %d", got)
	}
	// HTTP 请求可以提升已排队的强制刷新，但不会新增失败重试。
	if _, ok := lib.ThumbnailFile(hash, 512); ok {
		t.Fatal("failed derivation produced a thumbnail")
	}
	if got := derivePending(lib.videoQueue); got != 1 {
		t.Fatalf("promotion changed pending count = %d", got)
	}
	foreground, background := queuedDeriveJobs(lib.videoQueue)
	if len(foreground) != 1 || len(background) != 0 {
		t.Fatalf("promoted foreground=%v background=%v", foreground, background)
	}
	assertDeriveJob(t, foreground[0], hash, true, deriveForeground)
}

func TestUnavailableMediaToolsWaitWithoutMutatingOrRetrying(t *testing.T) {
	lib := openTestLibrary(t)
	hash := addVideoForTest(t, lib, "pending.mp4")
	fake := &fakeMediaProcessor{available: false, probeErr: media.ErrToolUnavailable}
	lib.Media = fake
	lib.runVideoDerive(deriveJob{Hash: hash})
	dto, _ := lib.Index.GetDTO(hash)
	if dto.Media == nil || dto.Media.Status != MediaPending {
		t.Fatalf("pending media = %+v", dto.Media)
	}
	lib.runDerivedMaintenance()
	lib.RefreshThumbnail(hash)
	if got := derivePending(lib.videoQueue); got != 0 {
		t.Fatalf("unavailable tools queued %d jobs", got)
	}

	fake.mu.Lock()
	fake.available = true
	fake.probeErr = nil
	fake.mu.Unlock()
	lib.runDerivedMaintenance()
	if got := derivePending(lib.videoQueue); got != 1 {
		t.Fatalf("available tools did not requeue pending video: %d", got)
	}
}

func TestVideoAndImageQueuesAreSeparate(t *testing.T) {
	lib := openTestLibrary(t)
	lib.Media = &fakeMediaProcessor{available: true}
	videoHash := addVideoForTest(t, lib, "video.webm")
	lib.enqueueDerive(videoHash, false, deriveBackground)
	if derivePending(lib.videoQueue) != 1 || derivePending(lib.imageQueue) != 0 {
		t.Fatalf("video queues: image=%d video=%d", derivePending(lib.imageQueue), derivePending(lib.videoQueue))
	}
	imageHash := "fedcba9876543210"
	lib.Index.GetOrAddWithLocation(imageHash, "image.png", 1, 1)
	lib.enqueueDerive(imageHash, false, deriveBackground)
	if derivePending(lib.videoQueue) != 1 || derivePending(lib.imageQueue) != 1 {
		t.Fatalf("image queues: image=%d video=%d", derivePending(lib.imageQueue), derivePending(lib.videoQueue))
	}
}

func TestResourceKindsAndVideoMIME(t *testing.T) {
	for path, want := range map[string]ResourceKind{
		"a.png": ResourceImage, "a.mov": ResourceVideo, "a.flac": ResourceAudio,
		"a.glb": ResourceModel, "a.pdf": ResourceDocument, "a.unknown": ResourceOther,
	} {
		if got := ResourceKindForPath(path); got != want {
			t.Errorf("ResourceKindForPath(%q) = %q, want %q", path, got, want)
		}
	}
	for path, want := range map[string]string{
		"a.mp4": "video/mp4", "a.mov": "video/quicktime", "a.mkv": "video/x-matroska",
		"a.webm": "video/webm", "a.3gp": "video/3gpp",
	} {
		if got := FileMIMEType(path); got != want {
			t.Errorf("FileMIMEType(%q) = %q, want %q", path, got, want)
		}
	}
}

func TestUnsupportedThumbnailKindsStayNotFoundWithoutQueue(t *testing.T) {
	lib := openTestLibrary(t)
	for i, rel := range []string{"model.glb", "document.pdf", "blob.bin", "vector.svg", "photo.avif"} {
		hash := fmt.Sprintf("%016d", i+1)
		abs := filepath.Join(lib.Paths.Root, rel)
		if err := os.WriteFile(abs, []byte("unsupported"), 0o644); err != nil {
			t.Fatal(err)
		}
		lib.Index.GetOrAddWithLocation(hash, rel, 11, 1)
		lib.enqueueDerive(hash, false, deriveBackground)
		if _, ok := lib.ThumbnailFile(hash, 512); ok {
			t.Fatalf("%s unexpectedly has thumbnail", rel)
		}
	}
	if derivePending(lib.imageQueue) != 0 || derivePending(lib.videoQueue) != 0 {
		t.Fatalf("unsupported resources queued: image=%d video=%d", derivePending(lib.imageQueue), derivePending(lib.videoQueue))
	}
	lib.runDerivedMaintenance()
	if derivePending(lib.imageQueue) != 0 || derivePending(lib.videoQueue) != 0 {
		t.Fatal("maintenance queued unsupported resources")
	}
}
