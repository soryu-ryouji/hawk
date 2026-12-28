package library

import (
	"encoding/binary"
	"io"
)

// 只探测 MP4 结构，跳过视频数据。纯音频也可能带有 MP4 文件头，
// 因此还要确认存在视频轨及非空媒体数据。实际解码由入库后的派生任务完成。
func isMP4Video(src io.ReadSeeker) bool {
	size, err := src.Seek(0, io.SeekEnd)
	if err != nil || size < 16 {
		return false
	}
	probe := mp4Probe{src: src}
	return probe.scan(0, size, "") && probe.video && probe.data
}

type mp4Probe struct {
	src         io.ReadSeeker
	boxes       int
	video, data bool
}

// 只沿 moov/trak/mdia/minf 下降，层数固定。每个 box 都必须完整落在父级范围内。
func (p *mp4Probe) scan(start, end int64, parent string) bool {
	var videoHandler, mediaInfo, sampleTable bool
	var buf [12]byte
	for start < end {
		p.boxes++
		if p.boxes > 65536 || end-start < 8 {
			return false
		}
		if _, err := p.src.Seek(start, io.SeekStart); err != nil {
			return false
		}
		if _, err := io.ReadFull(p.src, buf[:8]); err != nil {
			return false
		}
		kind := string(buf[4:8])
		if start == 0 && kind != "ftyp" {
			return false
		}
		size, header := int64(binary.BigEndian.Uint32(buf[:4])), int64(8)
		switch size {
		case 0: // 最后的 box 可延伸到文件末尾。
			if parent != "" {
				return false
			}
			size = end - start
		case 1:
			if end-start < 16 {
				return false
			}
			if _, err := io.ReadFull(p.src, buf[:8]); err != nil {
				return false
			}
			size, header = int64(binary.BigEndian.Uint64(buf[:8])), 16
		}
		if size < header || size > end-start {
			return false
		}
		payload := size - header
		path := parent + "/" + kind
		switch path {
		case "/ftyp":
			if start != 0 || payload < 8 || payload%4 != 0 {
				return false
			}
			if _, err := io.ReadFull(p.src, buf[:4]); err != nil {
				return false
			}
			switch string(buf[:4]) {
			case "isom", "iso2", "iso3", "iso4", "iso5", "iso6", "iso7", "iso8", "iso9", "mp41", "mp42", "avc1", "dash", "M4V ":
			default:
				return false
			}
		case "/mdat":
			p.data = p.data || payload > 0
		case "/moov", "/moov/trak", "/moov/trak/mdia", "/moov/trak/mdia/minf":
			if !p.scan(start+header, start+size, path) {
				return false
			}
			mediaInfo = mediaInfo || kind == "minf"
		case "/moov/trak/mdia/hdlr":
			if payload < 24 {
				return false
			}
			if _, err := io.ReadFull(p.src, buf[:]); err != nil {
				return false
			}
			videoHandler = string(buf[8:12]) == "vide"
		case "/moov/trak/mdia/minf/stbl":
			sampleTable = payload >= 16
		}
		start += size
	}
	p.video = p.video || videoHandler && mediaInfo
	return parent != "/moov/trak/mdia/minf" || sampleTable
}
