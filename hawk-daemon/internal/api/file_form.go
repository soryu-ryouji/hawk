package api

import (
	"bytes"
	"errors"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"

	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/library"
)

type fileForm struct {
	fields   url.Values
	filename string
	file     io.ReadSeeker
	hash     string
	tmp      *os.File
}

func (f *fileForm) close() {
	if f.tmp != nil {
		f.tmp.Close()
		os.Remove(f.tmp.Name())
	}
}

// 按部件读取，允许元数据出现在文件前后。只接受表单字段，不合并 URL 查询参数。
func (s *Server) readFileForm(w http.ResponseWriter, r *http.Request, allowed ...string) *fileForm {
	form := &fileForm{fields: make(url.Values)}
	err := form.read(r, s.Lib.Paths.CacheDir, allowed)
	if err == nil {
		return form
	}
	form.close()
	var limit *http.MaxBytesError
	var disk *os.PathError
	switch {
	case errors.As(err, &limit):
		writeError(w, http.StatusRequestEntityTooLarge, CodeInvalidParam, "请求体超过 256 MiB")
	case errors.As(err, &disk):
		writeError(w, http.StatusInternalServerError, CodeInternal, "暂存上传文件失败，请检查缓存目录的空间和权限")
	default:
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "请检查 multipart/form-data 字段及文件内容")
	}
	return nil
}

func (f *fileForm) read(r *http.Request, cache string, allowed []string) error {
	if !isItemUpload(r) && r.ContentLength > maxRequestBytes {
		return &http.MaxBytesError{Limit: maxRequestBytes}
	}
	mediaType, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "multipart/form-data" || params["boundary"] == "" {
		return http.ErrNotMultipart
	}
	reader := multipart.NewReader(r.Body, params["boundary"])
	remaining := int64(1 << 20)
	for count := 0; ; count++ {
		part, err := reader.NextRawPart()
		if err == io.EOF {
			if f.file == nil {
				return http.ErrMissingFile
			}
			return nil
		}
		if err != nil {
			return err
		}
		if count >= 1000 {
			return errors.New("表单字段过多")
		}
		key := part.FormName()
		if key == "file" {
			if f.file != nil || part.FileName() == "" {
				return errors.New("需要单个 file 文件")
			}
			f.filename = filepath.Base(part.FileName())
			if err := f.receive(part, cache, r.ContentLength); err != nil {
				return err
			}
			continue
		}
		if part.FileName() != "" || !slices.Contains(allowed, key) || (f.fields.Has(key) && key != "tags" && key != "categories") {
			return errors.New("未知或重复字段")
		}
		data, err := io.ReadAll(io.LimitReader(part, remaining+1))
		if err != nil {
			return err
		}
		remaining -= int64(len(data))
		if remaining < 0 {
			return errors.New("表单元数据过大")
		}
		f.fields.Add(key, string(data))
	}
}

// 接收时同步计算 BLAKE3。大请求和长度未知的请求落在本库缓存，避免依赖系统临时目录。
func (f *fileForm) receive(part io.Reader, cache string, length int64) error {
	var buf bytes.Buffer
	var dst io.Writer = &buf
	if length < 0 || length > 8<<20 {
		tmp, err := os.CreateTemp(cache, "upload-*")
		if err != nil {
			return err
		}
		f.tmp = tmp
		dst = tmp
	}
	hash, err := library.HashReader(io.TeeReader(part, dst))
	if err != nil {
		return err
	}
	f.hash = hash
	if f.tmp == nil {
		if buf.Len() == 0 {
			return http.ErrMissingFile
		}
		f.file = bytes.NewReader(buf.Bytes())
	} else {
		size, err := f.tmp.Seek(0, io.SeekCurrent)
		if err != nil {
			return err
		}
		if size == 0 {
			return http.ErrMissingFile
		}
		f.file = io.NewSectionReader(f.tmp, 0, size)
	}
	return nil
}
