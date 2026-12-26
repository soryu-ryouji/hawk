package media

import (
	"bytes"
	"encoding/json"
	"errors"
	"image"
)

// hawk-media 输出一行 JSON，随后是去除行填充、自上而下的 BGRA 数据。
func decodeFrame(data []byte) (ProbeResult, image.Image, error) {
	header, pixels, ok := bytes.Cut(data, []byte{'\n'})
	var frame struct {
		ProbeResult
		FrameWidth, FrameHeight int
	}
	if !ok || len(header) > 4096 || json.Unmarshal(header, &frame) != nil {
		return ProbeResult{}, nil, errors.New("视频帧头无效")
	}
	w, h := frame.FrameWidth, frame.FrameHeight
	if frame.Width <= 0 || frame.Height <= 0 || w <= 0 || w > 1024 || h <= 0 || h > 1024 || len(pixels) != 4*w*h {
		return ProbeResult{}, nil, errors.New("视频帧尺寸无效")
	}
	for i := 0; i < len(pixels); i += 4 {
		pixels[i], pixels[i+2], pixels[i+3] = pixels[i+2], pixels[i], 255
	}
	img := &image.NRGBA{Pix: pixels, Stride: 4 * w, Rect: image.Rect(0, 0, w, h)}
	return frame.ProbeResult, img, nil
}
