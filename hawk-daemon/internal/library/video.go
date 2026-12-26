package library

import (
	"errors"
	"fmt"
	"image"
	"os"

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
	var img image.Image
	rebuild := job.Force
	if !job.Force && item.Media != nil && item.Media.Status == MediaReady {
		probe = &media.ProbeResult{
			DurationMS: item.Media.DurationMS, VideoCodec: item.Media.VideoCodec, AudioCodec: item.Media.AudioCodec, HasAudio: item.Media.HasAudio,
			Width: item.Width, Height: item.Height,
		}
		var err error
		img, err = decodeImage(l.thumbnailPath(job.Hash, previewSize))
		if err != nil {
			img = nil
			rebuild = invalidImageData(err)
		}
	}
	// 仅缺小图时直接使用本地预览，无需启动解码器。
	if img == nil {
		result, frame, err := l.Media.Extract(l.deriveCtx, abs, probe)
		if err != nil {
			if errors.Is(err, media.ErrToolUnavailable) || l.deriveCtx.Err() != nil {
				return
			}
			l.applyVideoDerived(job.Hash, MediaFailed, result, nil)
			fmt.Fprintf(os.Stderr, "视频抽帧失败 %s: %v\n", job.Hash, err)
			return
		}
		probe, img = &result, frame
	}
	if err := l.generateThumbnails(img, job.Hash, rebuild, thumbnailSizes); err != nil {
		l.applyVideoDerived(job.Hash, MediaFailed, *probe, nil)
		fmt.Fprintf(os.Stderr, "视频缩略图生成失败 %s: %v\n", job.Hash, err)
		return
	}
	if !job.Force && item.derivedReady() {
		l.publishChanged(job.Hash)
		return
	}
	l.applyVideoDerived(job.Hash, MediaReady, *probe, ExtractPalette(img))
}

func (l *Library) applyVideoDerived(hash, status string, probe media.ProbeResult, palette []PaletteEntry) {
	l.updateDerived(hash, func(item *Item) {
		item.ensureMediaState()
		if item.Media == nil {
			return
		}
		item.Media.Status = status
		if probe.Width > 0 && probe.Height > 0 {
			item.Media.DurationMS = probe.DurationMS
			item.Media.VideoCodec = probe.VideoCodec
			item.Media.AudioCodec = probe.AudioCodec
			item.Media.HasAudio = probe.HasAudio
			item.Width, item.Height = probe.Width, probe.Height
		}
		if status == MediaReady {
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
