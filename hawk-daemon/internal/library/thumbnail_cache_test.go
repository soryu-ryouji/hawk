package library

import (
	"bytes"
	"image"
	"image/color"
	"os"
	"path/filepath"
	"testing"
)

// 一张小图只需要访问一次源像素，两个尺寸写入相同编码。
type countedImage struct {
	image.Image
	reads int
}

func (img *countedImage) At(x, y int) color.Color {
	img.reads++
	return img.Image.At(x, y)
}

func TestSmallThumbnailEncodedOnce(t *testing.T) {
	lib := openTestLibrary(t)
	const hash = "1111111111111111"
	addImageItemForTest(t, lib, hash, "photo.png")
	src, err := decodeImage(filepath.Join(lib.Paths.Root, "photo.png"))
	if err != nil {
		t.Fatal(err)
	}
	img := &countedImage{Image: src}
	if err := lib.generateThumbnails(img, hash, false, thumbnailSizes); err != nil {
		t.Fatal(err)
	}
	if want := src.Bounds().Dx() * src.Bounds().Dy(); img.reads != want {
		t.Fatalf("source pixel reads = %d, want %d", img.reads, want)
	}
	small, ok := lib.thumbnailBytes(hash, 512)
	large, okLarge := lib.thumbnailBytes(hash, 1024)
	if !ok || !okLarge || !bytes.Equal(small, large) {
		t.Fatal("small source did not produce identical cached files")
	}
	if cached, err := decodeImage(lib.thumbnailPath(hash, 512)); err != nil || cached.Bounds() != src.Bounds() {
		t.Fatalf("cached WebP did not preserve image size: %v", err)
	}
}

func TestThumbnailSizesAndPartialRepair(t *testing.T) {
	lib := openTestLibrary(t)
	const hash = "2222222222222222"
	img := image.NewNRGBA(image.Rect(0, 0, 1280, 320))
	if err := lib.generateThumbnails(img, hash, false, thumbnailSizes); err != nil {
		t.Fatal(err)
	}
	for _, size := range thumbnailSizes {
		cached, err := decodeImage(lib.thumbnailPath(hash, size))
		if err != nil || cached.Bounds().Size() != image.Pt(size, size/4) {
			t.Fatalf("invalid %dpx thumbnail: %v", size, err)
		}
	}
	if err := os.Truncate(lib.thumbnailPath(hash, 512), 0); err != nil {
		t.Fatal(err)
	}
	if err := lib.generateThumbnails(image.NewRGBA(image.Rect(0, 0, 20, 10)), hash, false, thumbnailSizes); err != nil {
		t.Fatal(err)
	}
	largeAfter, err := decodeImage(lib.thumbnailPath(hash, 1024))
	if err != nil || largeAfter.Bounds().Size() != image.Pt(1024, 256) || !lib.thumbnailsComplete(hash) {
		t.Fatal("repair should only replace the empty thumbnail")
	}
}

func BenchmarkGenerateThumbnails(b *testing.B) {
	lib := &Library{Paths: &Paths{ThumbnailsDir: b.TempDir()}}
	src, err := decodeImage(filepath.Join("..", "..", "..", ".assets", "screenshot_windows_01.png"))
	if err != nil {
		b.Fatal(err)
	}
	b.ReportAllocs()
	for b.Loop() {
		if err := lib.generateThumbnails(src, "0000000000000000", true, thumbnailSizes); err != nil {
			b.Fatal(err)
		}
	}
}
