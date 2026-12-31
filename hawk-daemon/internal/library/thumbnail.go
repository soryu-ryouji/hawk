package library

import (
	"bytes"
	"errors"
	"fmt"
	"image"
	"image/jpeg"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"

	"github.com/disintegration/imaging"
	"github.com/gen2brain/webp"

	_ "image/gif"

	_ "golang.org/x/image/bmp"
	"golang.org/x/image/tiff"
)

const (
	thumbnailQuality = 80
	previewSize      = 1024
)

var thumbnailSizes = []int{512, previewSize}

func (l *Library) startDeriveWorkers() {
	workers := l.scanWorkers()
	if workers > 8 {
		workers = 8
	}
	for i := 0; i < workers; i++ {
		l.deriveWG.Add(1)
		go func() {
			defer l.deriveWG.Done()
			for {
				job, ok := l.imageQueue.dequeue()
				if !ok {
					return
				}
				l.PublishTaskProgress("thumbnail", "", 0, 0)
				l.runDerive(job)
				l.imageQueue.finish(job.Hash)
				l.PublishTaskProgress("thumbnail", "", 0, 0)
			}
		}()
	}
	l.startVideoDeriveWorker()
}

func (item *Item) derivedReady() bool {
	return item.Width > 0 && item.Height > 0 && item.PaletteSet &&
		(item.Media == nil || item.Media.Status == MediaReady)
}

func (item *Item) derivedFailed() bool {
	if item.Media != nil {
		return item.Media.Status == MediaFailed
	}
	// 已解码的透明图也会有空调色板，只有零尺寸与空调色板同时出现才是负缓存。
	return item.Width == 0 && item.Height == 0 && item.PaletteSet && len(item.Palette) == 0
}

func (item *Item) deriveLocation() *PathEntry {
	if loc := item.mainLocation(false); loc != nil {
		return loc
	}
	return item.mainLocation(true)
}

func (l *Library) enqueueDerive(hash string, force bool, priority derivePriority) bool {
	item, ok := l.Index.ItemSnapshot(hash)
	if !ok {
		return false
	}
	loc := item.deriveLocation()
	if loc == nil {
		return false
	}
	queue := l.imageQueue
	blocked := !force && item.derivedFailed()
	if ResourceKindForPath(loc.Path) == ResourceVideo {
		queue = l.videoQueue
		// 已经探测过的视频可以直接用 1024 档海报补小图，无需启动解码器。
		if !l.Media.Available() && (force || item.Media == nil || item.Media.Status != MediaReady || !regularFile(l.thumbnailPath(hash, previewSize))) {
			blocked = true
		}
	} else if !isImageExtension(ExtOf(loc.Path)) {
		return false
	}
	if blocked {
		if priority == deriveForeground {
			queue.promote(hash)
		}
		return false
	}
	if !force && item.derivedReady() && l.thumbnailsComplete(hash) {
		return false
	}
	if !queue.enqueue(hash, force, priority) {
		return false
	}
	l.PublishTaskProgress("thumbnail", "", 0, 0)
	return true
}

func (l *Library) runDerive(job deriveJob) {
	item, ok := l.Index.ItemSnapshot(job.Hash)
	if !ok || (!job.Force && item.derivedFailed()) {
		return
	}
	loc := item.deriveLocation()
	if loc == nil || !isImageExtension(ExtOf(loc.Path)) {
		return
	}
	width, height := item.Width, item.Height
	var img image.Image
	rebuild := job.Force
	if !job.Force && width > 0 && height > 0 {
		if item.PaletteSet && l.thumbnailsComplete(job.Hash) {
			return
		}
		// 只缺小图或调色板时优先复用已有的预览，宽高仍取自原图。
		var err error
		img, err = decodeImage(l.thumbnailPath(job.Hash, previewSize))
		if err != nil && invalidImageData(err) {
			// 文件存在但内容已坏，补图时不能再按文件大小判定它可用。
			rebuild = true
		}
	}
	if img == nil {
		abs, valid := l.Paths.ToAbsolute(loc.Path)
		if !valid {
			return
		}
		var err error
		img, err = decodeImage(abs)
		if err != nil {
			// 只记住内容本身的格式错误。读取失败、文件移动或正在覆写时留待重试。
			if !item.PaletteSet && width == 0 && height == 0 && invalidImageData(err) {
				info, statErr := os.Stat(abs)
				if statErr == nil && info.Size() == loc.Size && UnixMillis(info.ModTime()) == loc.ModificationTime {
					l.applyImageDerived(job.Hash, 0, 0, nil)
				}
			}
			return
		}
		width, height = img.Bounds().Dx(), img.Bounds().Dy()
	}
	if err := l.generateThumbnails(img, job.Hash, rebuild, thumbnailSizes); err != nil {
		fmt.Fprintf(os.Stderr, "缩略图生成失败 %s: %v\n", job.Hash, err)
	} else if !job.Force && item.derivedReady() {
		l.publishChanged(job.Hash)
		return
	}
	if job.Force || !item.derivedReady() {
		l.applyImageDerived(job.Hash, width, height, ExtractPalette(img))
	}
}

func invalidImageData(err error) bool {
	var pathErr *os.PathError
	if errors.As(err, &pathErr) {
		return false
	}
	var jpegErr jpeg.FormatError
	var pngErr png.FormatError
	var tiffErr tiff.FormatError
	return errors.Is(err, image.ErrFormat) || errors.Is(err, webp.ErrDecode) ||
		errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, io.EOF) ||
		errors.As(err, &jpegErr) || errors.As(err, &pngErr) || errors.As(err, &tiffErr)
}

func (l *Library) applyImageDerived(hash string, width, height int, palette []PaletteEntry) {
	l.updateDerived(hash, func(item *Item) {
		item.Width = width
		item.Height = height
		item.Palette = append([]PaletteEntry{}, palette...)
		item.PaletteSet = true
		item.rebuildPaletteLab()
	})
}

// updateDerived 在库写锁内同步修改内存快照、索引与 SQLite，再广播一次变更。
func (l *Library) updateDerived(hash string, mutate func(*Item)) {
	l.lockWrite("derive.metadata")
	defer l.unlockWrite()
	item, ok := l.Index.ItemSnapshot(hash)
	if !ok {
		return
	}
	mutate(item)
	if err := l.DB.Save(item, "derive.metadata"); err != nil {
		fmt.Fprintf(os.Stderr, "派生元数据写入失败 %s: %v\n", hash, err)
		return
	}
	l.Index.ApplyBatch(nil, []*Item{item})
	l.publishChanged(hash)
}

func isImageExtension(ext string) bool {
	switch ext {
	case "jpg", "jpeg", "png", "gif", "webp", "bmp", "tif", "tiff":
		return true
	}
	return false
}

func decodeImage(abs string) (image.Image, error) {
	f, err := OpenSource(abs)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	// webp 已向 image 注册解码器，直接读文件，避免并发解码时整份复制原图。
	img, _, err := image.Decode(f)
	if err != nil {
		return nil, err
	}
	return img, nil
}

func (l *Library) thumbnailPath(hash string, size int) string {
	return filepath.Join(l.Paths.ThumbnailsDir, strconv.Itoa(size), hash+".webp")
}

// ThumbnailFile 返回已缓存的缩略图路径；未命中时进入前台队列生成。
func (l *Library) ThumbnailFile(hash string, size int) (string, bool) {
	abs, ok := l.Index.MainSourceAbs(hash, l.Paths)
	if !ok || (ResourceKindForPath(abs) != ResourceVideo && !isImageExtension(ExtOf(abs))) {
		return "", false
	}
	path := l.thumbnailPath(hash, size)
	if regularFile(path) {
		return path, true
	}
	// 从第一次检查到队列去重之间，另一 worker 可能已写完缓存并发出更新。
	if !l.enqueueDerive(hash, false, deriveForeground) && regularFile(path) {
		return path, true
	}
	return "", false
}

// RefreshThumbnail 以后台优先级强制重建缩略图并补齐调色板/宽高。
func (l *Library) RefreshThumbnail(hash string) {
	l.enqueueDerive(hash, true, deriveBackground)
}

func (l *Library) generateThumbnails(img image.Image, hash string, force bool, sizes []int) error {
	var preview image.Image
	var buf bytes.Buffer
	var encoded image.Point
	for _, size := range sizes {
		path := l.thumbnailPath(hash, size)
		if !force && regularFile(path) {
			continue
		}
		// 只从大图缩放一次，先写网格，再复用未编码的预览像素。
		if preview == nil {
			preview = resizeToFit(img, previewSize)
		}
		resized := resizeToFit(preview, size)
		// 小图不会放大，两档尺寸相同时只编码一次。Method 2 降低纯 Go 编码耗时。
		if buf.Len() == 0 || encoded != resized.Bounds().Size() {
			buf.Reset()
			if err := webp.Encode(&buf, resized, webp.Options{Quality: thumbnailQuality, Method: 2}); err != nil {
				return err
			}
			encoded = resized.Bounds().Size()
		}
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			return err
		}
		tmp := path + ".tmp"
		if err := os.WriteFile(tmp, buf.Bytes(), 0o644); err != nil {
			_ = os.Remove(tmp)
			return err
		}
		if err := os.Rename(tmp, path); err != nil {
			_ = os.Remove(tmp)
			return err
		}
	}
	return nil
}

func resizeToFit(img image.Image, size int) image.Image {
	bounds := img.Bounds()
	w, h := bounds.Dx(), bounds.Dy()
	if w <= size && h <= size {
		return img
	}
	return imaging.Fit(img, size, size, imaging.Lanczos)
}

var removeThumbnailFile = os.Remove

func (l *Library) deleteThumbnails(hash string) {
	for _, size := range thumbnailSizes {
		_ = removeThumbnailFile(l.thumbnailPath(hash, size))
	}
}

func (l *Library) runDerivedMaintenance() {
	for _, hash := range l.Index.pendingDerivations() {
		if l.deriveCtx.Err() != nil {
			return
		}
		l.enqueueDerive(hash, false, deriveBackground)
	}
}

// ThumbnailStats 返回缩略图队列快照。
func (l *Library) ThumbnailStats() ThumbnailStats {
	imagePending, imageActive, imageHashes := l.imageQueue.snapshot()
	videoPending, videoActive, videoHashes := l.videoQueue.snapshot()
	hashes := append(imageHashes, videoHashes...)
	resources := make([]TaskActiveResource, 0, len(hashes))
	for _, hash := range hashes {
		dto, ok := l.Index.GetDTO(hash)
		if !ok {
			continue
		}
		resources = append(resources, TaskResourceFromDTO(dto))
	}
	sort.Slice(resources, func(i, j int) bool {
		if resources[i].Path == resources[j].Path {
			return resources[i].ID < resources[j].ID
		}
		return resources[i].Path < resources[j].Path
	})
	return ThumbnailStats{
		Pending:         imagePending + videoPending,
		Active:          imageActive + videoActive,
		ActiveResources: resources,
	}
}

// thumbnailBytes 读取已有缩略图内容（测试/诊断用）。
func (l *Library) thumbnailBytes(hash string, size int) ([]byte, bool) {
	path, ok := l.ThumbnailFile(hash, size)
	if !ok {
		return nil, false
	}
	f, err := OpenSource(path)
	if err != nil {
		return nil, false
	}
	defer f.Close()
	data, err := io.ReadAll(f)
	return data, err == nil
}
