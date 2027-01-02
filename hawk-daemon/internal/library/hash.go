package library

import (
	"context"
	"encoding/hex"
	"io"

	"github.com/zeebo/blake3"
)

// HashFile 返回文件内容的 BLAKE3 hex。
func HashFile(abs string) (string, error) {
	return hashFileContext(context.Background(), abs)
}

func hashFileContext(ctx context.Context, abs string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	f, err := OpenSource(abs)
	if err != nil {
		return "", err
	}
	defer f.Close()
	return HashReader(hashReader{ctx, f})
}

// 每次读取前检查取消。即使源文件很大，也不用等整份文件读完才停机。
type hashReader struct {
	ctx    context.Context
	source io.Reader
}

func (r hashReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.source.Read(p)
}

// HashReader 流式计算 BLAKE3。
func HashReader(reader io.Reader) (string, error) {
	hasher := blake3.New()
	if _, err := io.Copy(hasher, reader); err != nil {
		return "", err
	}
	return hex.EncodeToString(hasher.Sum(nil)), nil
}
