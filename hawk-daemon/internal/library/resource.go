package library

import "mime"

// ResourceKind 是各预览器共用的粗粒度资源分类。
type ResourceKind string

const (
	ResourceImage    ResourceKind = "image"
	ResourceVideo    ResourceKind = "video"
	ResourceAudio    ResourceKind = "audio"
	ResourceModel    ResourceKind = "model"
	ResourceDocument ResourceKind = "document"
	ResourceOther    ResourceKind = "other"
)

const (
	MediaPending = "pending"
	MediaReady   = "ready"
	MediaFailed  = "failed"
)

// MediaInfo 是持久化的视频派生状态，不包含位置相关的展示字段。
type MediaInfo struct {
	Status     string `json:"status"`
	DurationMS int64  `json:"duration_ms"`
	VideoCodec string `json:"video_codec"`
	AudioCodec string `json:"audio_codec"`
	HasAudio   bool   `json:"has_audio"`
}

// MediaDTO 是 API 的视频信息；MIMEType 由当前文件位置的扩展名派生。
type MediaDTO struct {
	Status     string `json:"status"`
	DurationMS int64  `json:"duration_ms"`
	MIMEType   string `json:"mime_type"`
	VideoCodec string `json:"video_codec"`
	AudioCodec string `json:"audio_codec"`
	HasAudio   bool   `json:"has_audio"`
}

func cloneMedia(info *MediaInfo) *MediaInfo {
	if info == nil {
		return nil
	}
	copyValue := *info
	return &copyValue
}

var resourceKindByExtension = map[string]ResourceKind{
	"jpg": ResourceImage, "jpeg": ResourceImage, "png": ResourceImage, "gif": ResourceImage,
	"webp": ResourceImage, "bmp": ResourceImage, "tif": ResourceImage, "tiff": ResourceImage,
	"avif": ResourceImage, "svg": ResourceImage, "heic": ResourceImage, "heif": ResourceImage,
	"mp4": ResourceVideo, "m4v": ResourceVideo, "mov": ResourceVideo, "webm": ResourceVideo,
	"mkv": ResourceVideo, "avi": ResourceVideo, "wmv": ResourceVideo, "flv": ResourceVideo,
	"mpeg": ResourceVideo, "mpg": ResourceVideo, "ts": ResourceVideo, "m2ts": ResourceVideo,
	"m2t": ResourceVideo, "3gp": ResourceVideo, "3g2": ResourceVideo, "ogv": ResourceVideo,
	"mp3": ResourceAudio, "wav": ResourceAudio, "flac": ResourceAudio, "aac": ResourceAudio,
	"m4a": ResourceAudio, "ogg": ResourceAudio, "oga": ResourceAudio, "opus": ResourceAudio,
	"aif": ResourceAudio, "aiff": ResourceAudio, "wma": ResourceAudio,
	"glb": ResourceModel, "gltf": ResourceModel, "obj": ResourceModel, "fbx": ResourceModel,
	"stl": ResourceModel, "dae": ResourceModel, "3ds": ResourceModel, "ply": ResourceModel,
	"usd": ResourceModel, "usda": ResourceModel, "usdc": ResourceModel, "usdz": ResourceModel,
	"blend": ResourceModel,
	"pdf":   ResourceDocument, "txt": ResourceDocument, "md": ResourceDocument, "rtf": ResourceDocument,
	"doc": ResourceDocument, "docx": ResourceDocument, "xls": ResourceDocument, "xlsx": ResourceDocument,
	"ppt": ResourceDocument, "pptx": ResourceDocument, "csv": ResourceDocument, "epub": ResourceDocument,
}

var videoMIMEByExtension = map[string]string{
	"mp4": "video/mp4", "m4v": "video/mp4", "mov": "video/quicktime", "webm": "video/webm",
	"mkv": "video/x-matroska", "avi": "video/x-msvideo", "wmv": "video/x-ms-wmv",
	"flv": "video/x-flv", "mpeg": "video/mpeg", "mpg": "video/mpeg",
	"ts": "video/mp2t", "m2ts": "video/mp2t", "m2t": "video/mp2t",
	"3gp": "video/3gpp", "3g2": "video/3gpp2", "ogv": "video/ogg",
}

func ResourceKindForPath(path string) ResourceKind {
	if kind, ok := resourceKindByExtension[ExtOf(path)]; ok {
		return kind
	}
	return ResourceOther
}

// FileMIMEType 固定视频 MIME，避免不同操作系统的注册表映射影响播放。
func FileMIMEType(path string) string {
	ext := ExtOf(path)
	if value, ok := videoMIMEByExtension[ext]; ok {
		return value
	}
	return mime.TypeByExtension("." + ext)
}

func mediaAt(path string, info *MediaInfo) *MediaDTO {
	if ResourceKindForPath(path) != ResourceVideo {
		return nil
	}
	if info == nil {
		return &MediaDTO{Status: MediaPending, MIMEType: FileMIMEType(path)}
	}
	return &MediaDTO{
		Status: info.Status, DurationMS: info.DurationMS, MIMEType: FileMIMEType(path),
		VideoCodec: info.VideoCodec, AudioCodec: info.AudioCodec, HasAudio: info.HasAudio,
	}
}

func (it *Item) ensureMediaState() {
	loc := it.mainLocation(false)
	if loc == nil {
		loc = it.mainLocation(true)
	}
	if loc == nil {
		return
	}
	if ResourceKindForPath(loc.Path) != ResourceVideo {
		it.Media = nil
		return
	}
	if it.Media == nil {
		it.Media = &MediaInfo{Status: MediaPending}
	}
	if it.Media.Status == "" {
		it.Media.Status = MediaPending
	}
}
