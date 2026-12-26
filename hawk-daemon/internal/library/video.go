package library

import (
	"errors"
	"fmt"
	"image"
	"os"
	"path/filepath"
	"time"

	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/media"
)

func (l *Library) startVideoDeriveWorker() {
	workers := min(l.scanWorkers(), 4)
	for range workers {
		l.deriveWG.Add(1)
		go func() {
			defer l.deriveWG.Done()
			for {
				job, ok := l.videoQueue.dequeue()
				if !ok {
					return
				}
				l.PublishTaskProgress("thumbnail", "", 0, 0)
				l.runVideoDerive(job)
				l.videoQueue.finish(job.Hash)
				l.PublishTaskProgress("thumbnail", "", 0, 0)
			}
		}()
	}
}

func (l *Library) runVideoDerive(job deriveJob) {
	item, ok := l.Index.ItemSnapshot(job.Hash)
	if !ok || (!job.Force && (item.derivedFailed() || item.derivedReady() && l.thumbnailsComplete(job.Hash))) {
		return
	}
	loc := item.deriveLocation()
	if loc == nil || ResourceKindForPath(loc.Path) != ResourceVideo {
		return
	}
	abs, ok := l.Paths.ToAbsolute(loc.Path)
	if !ok {
		return
	}
	var probe *media.ProbeResult
	var durationMS int64
	if !job.Force && item.Media != nil && item.Media.Status == MediaReady {
		durationMS = item.Media.DurationMS
	} else {
		result, err := l.Media.Probe(l.deriveCtx, abs)
		if err != nil {
			if errors.Is(err, media.ErrToolUnavailable) || l.deriveCtx.Err() != nil {
				return
			}
			l.applyVideoDerived(job.Hash, MediaFailed, nil, 0, 0, nil, false)
			fmt.Fprintf(os.Stderr, "视频探测失败 %s: %v\n", job.Hash, err)
			return
		}
		probe, durationMS = &result, result.DurationMS
	}
	img, err := l.videoPoster(job, abs, durationMS)
	if err != nil {
		if errors.Is(err, media.ErrToolUnavailable) || l.deriveCtx.Err() != nil {
			return
		}
		l.applyVideoDerived(job.Hash, MediaFailed, probe, 0, 0, nil, false)
		fmt.Fprintf(os.Stderr, "视频海报生成失败 %s: %v\n", job.Hash, err)
		return
	}
	if err := l.generateThumbnails(img, job.Hash, job.Force, []int{512}); err != nil {
		l.applyVideoDerived(job.Hash, MediaFailed, probe, 0, 0, nil, false)
		fmt.Fprintf(os.Stderr, "视频缩略图生成失败 %s: %v\n", job.Hash, err)
		return
	}
	if !job.Force && item.derivedReady() {
		l.publishChanged(job.Hash)
		return
	}
	bounds := img.Bounds()
	l.applyVideoDerived(job.Hash, MediaReady, probe, bounds.Dx(), bounds.Dy(), ExtractPalette(img), true)
}

// FFmpeg 输出本身就是最长边 1024 的 WebP，校验后直接作为预览，避免重复有损编码。
func (l *Library) videoPoster(job deriveJob, abs string, durationMS int64) (image.Image, error) {
	poster := l.thumbnailPath(job.Hash, previewSize)
	if !job.Force {
		if img, err := decodeImage(poster); err == nil {
			return img, nil
		}
	}
	if err := os.MkdirAll(filepath.Dir(poster), 0o755); err != nil {
		return nil, err
	}
	tmp := filepath.Join(filepath.Dir(poster), job.Hash+".tmp.webp")
	defer os.Remove(tmp)
	seek := time.Duration(0)
	if durationMS > 1000 {
		seek = time.Second
	}
	if err := l.Media.Poster(l.deriveCtx, abs, tmp, seek); err != nil {
		return nil, err
	}
	img, err := decodeImage(tmp)
	if err != nil {
		return nil, err
	}
	if err := os.Rename(tmp, poster); err != nil {
		return nil, err
	}
	return img, nil
}

func (l *Library) applyVideoDerived(hash, status string, probe *media.ProbeResult, width, height int, palette []PaletteEntry, paletteSet bool) {
	l.updateDerived(hash, func(item *Item) {
		item.ensureMediaState()
		if item.Media == nil {
			return
		}
		item.Media.Status = status
		if probe != nil {
			item.Media.DurationMS = probe.DurationMS
			item.Media.VideoCodec = probe.VideoCodec
			item.Media.AudioCodec = probe.AudioCodec
			item.Media.HasAudio = probe.HasAudio
		}
		if paletteSet {
			item.Width, item.Height = width, height
			item.Palette = append([]PaletteEntry{}, palette...)
			item.PaletteSet = true
			item.rebuildPaletteLab()
		}
	})
}

func (l *Library) thumbnailsComplete(hash string) bool {
	for _, size := range thumbnailSizes {
		if !regularFile(l.thumbnailPath(hash, size)) {
			return false
		}
	}
	return true
}

func regularFile(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular() && info.Size() > 0
}
