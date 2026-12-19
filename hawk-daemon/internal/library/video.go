package library

import (
	"errors"
	"fmt"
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
				select {
				case <-l.deriveStop:
					return
				case job := <-l.videoDeriveCh:
					l.videoDeriveActive.Add(1)
					l.PublishTaskProgress("thumbnail", "", 0, 0)
					l.runVideoDerive(job)
					l.videoDeriveActive.Add(-1)
					l.videoInflightMu.Lock()
					delete(l.videoInflight, job.Hash)
					l.videoInflightMu.Unlock()
					l.PublishTaskProgress("thumbnail", "", 0, 0)
				}
			}
		}()
	}
}

func (l *Library) enqueueVideoDerive(hash string, force bool) {
	if !l.Media.Available() {
		return
	}
	item, ok := l.Index.ItemSnapshot(hash)
	if !ok || (!force && item.Media != nil && item.Media.Status == MediaFailed) {
		return
	}
	l.videoInflightMu.Lock()
	// 同一 hash 只能有一个任务写海报临时文件；并发后的强制刷新也必须去重。
	if _, exists := l.videoInflight[hash]; exists {
		l.videoInflightMu.Unlock()
		return
	}
	l.videoInflight[hash] = struct{}{}
	l.videoInflightMu.Unlock()
	select {
	case l.videoDeriveCh <- deriveJob{Hash: hash, Force: force}:
		l.PublishTaskProgress("thumbnail", "", 0, 0)
	default:
		l.videoInflightMu.Lock()
		delete(l.videoInflight, hash)
		l.videoInflightMu.Unlock()
	}
}

func (l *Library) runVideoDerive(job deriveJob) {
	abs, ok := l.Index.MainSourceAbs(job.Hash, l.Paths)
	if !ok || ResourceKindForPath(abs) != ResourceVideo {
		return
	}
	probe, err := l.Media.Probe(l.deriveCtx, abs)
	if err != nil {
		if errors.Is(err, media.ErrToolUnavailable) {
			return
		}
		l.applyVideoDerived(job.Hash, MediaFailed, nil, 0, 0, nil, false)
		fmt.Fprintf(os.Stderr, "视频探测失败 %s: %v\n", job.Hash, err)
		return
	}
	poster := l.posterPath(job.Hash)
	if job.Force || !regularFile(poster) {
		if err := os.MkdirAll(filepath.Dir(poster), 0o755); err != nil {
			l.applyVideoDerived(job.Hash, MediaFailed, &probe, 0, 0, nil, false)
			return
		}
		tmp := filepath.Join(filepath.Dir(poster), job.Hash+".tmp.webp")
		defer os.Remove(tmp)
		seek := time.Duration(0)
		if probe.DurationMS > 1000 {
			seek = time.Second
		}
		if err := l.Media.Poster(l.deriveCtx, abs, tmp, seek); err != nil {
			if errors.Is(err, media.ErrToolUnavailable) {
				return
			}
			l.applyVideoDerived(job.Hash, MediaFailed, &probe, 0, 0, nil, false)
			fmt.Fprintf(os.Stderr, "视频海报生成失败 %s: %v\n", job.Hash, err)
			return
		}
		if err := os.Rename(tmp, poster); err != nil {
			l.applyVideoDerived(job.Hash, MediaFailed, &probe, 0, 0, nil, false)
			return
		}
	}
	img, err := decodeImage(poster)
	if err != nil {
		l.applyVideoDerived(job.Hash, MediaFailed, &probe, 0, 0, nil, false)
		return
	}
	if err := l.generateThumbnails(img, job.Hash, job.Force); err != nil {
		l.applyVideoDerived(job.Hash, MediaFailed, &probe, 0, 0, nil, false)
		fmt.Fprintf(os.Stderr, "视频缩略图生成失败 %s: %v\n", job.Hash, err)
		return
	}
	bounds := img.Bounds()
	l.applyVideoDerived(job.Hash, MediaReady, &probe, bounds.Dx(), bounds.Dy(), ExtractPalette(img), true)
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

func (l *Library) posterPath(hash string) string {
	return filepath.Join(l.Paths.PostersDir, hash+".webp")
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
