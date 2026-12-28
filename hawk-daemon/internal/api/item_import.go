package api

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/soryu-ryouji/hawk/hawk-daemon/internal/library"
)

type importOptions struct {
	Name         string   `json:"name"`
	FolderPath   string   `json:"folder_path"`
	Tags         []string `json:"tags"`
	Categories   []string `json:"categories"`
	Annotation   *string  `json:"annotation"`
	Website      *string  `json:"website"`
	SkipExisting bool     `json:"skip_existing"`
}

type itemAddResponse struct {
	Item           library.ItemDTO `json:"item"`
	AlreadyExisted bool            `json:"already_existed"`
	Skipped        bool            `json:"skipped"`
}

func (s *Server) handleItemAdd(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Path string `json:"path"`
		importOptions
	}
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if decoder.Decode(&body) != nil || decoder.Decode(new(any)) != io.EOF || !filepath.IsAbs(body.Path) {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "请提供有效的本地文件绝对路径和导入参数")
		return
	}
	file, err := os.Open(body.Path)
	if err != nil {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "无法打开源文件")
		return
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "源路径必须是普通文件")
		return
	}
	if library.ExtOf(info.Name()) == "" {
		writeError(w, http.StatusBadRequest, CodeUnsupportedFormat, "源文件缺少扩展名")
		return
	}
	hash, err := library.HashReader(file)
	if err != nil {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "读取源文件失败")
		return
	}
	s.importItem(w, r, body.importOptions, file, hash, info.Name(), info.ModTime())
}

func optionalField(form url.Values, key string) *string {
	if !form.Has(key) {
		return nil
	}
	value := form.Get(key)
	return &value
}

func (s *Server) handleItemUpload(w http.ResponseWriter, r *http.Request) {
	upload := s.readFileForm(w, r, "name", "folder_path", "skip_existing", "tags", "categories", "website", "annotation")
	if upload == nil {
		return
	}
	defer upload.close()
	form := upload.fields
	skip := form.Get("skip_existing")
	if form.Has("skip_existing") && skip != "true" && skip != "false" {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "skip_existing 必须为 true 或 false")
		return
	}
	opts := importOptions{
		Name: form.Get("name"), FolderPath: form.Get("folder_path"), SkipExisting: skip == "true",
		Tags: form["tags"], Categories: form["categories"],
		Website: optionalField(form, "website"), Annotation: optionalField(form, "annotation"),
	}
	s.importItem(w, r, opts, upload.file, upload.hash, upload.filename, time.Time{})
}

func (s *Server) importItem(w http.ResponseWriter, r *http.Request, opts importOptions, file io.ReadSeeker, hash, filename string, mtime time.Time) {
	folder := strings.TrimSpace(opts.FolderPath)
	name := strings.TrimSpace(opts.Name)
	hasSourceName := name != "" || library.ExtOf(filename) != ""
	ext := library.ExtOf(filename)
	if ext == "" {
		// 浏览器 Blob 没有可信文件名，按内容识别并以哈希作为缺省名。
		ext = library.UploadExtension(file)
		if ext == "" {
			writeError(w, http.StatusBadRequest, CodeUnsupportedFormat, "无法识别图像或 MP4 视频")
			return
		}
	} else if name == "" {
		name = library.NameOf(filename)
	}
	if name == "" {
		name = hash
	}
	if folder != "" && (!library.IsValidLibraryPath(folder) || library.IsInTrash(folder) || library.IsHidden(folder)) {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "非法目标目录")
		return
	}
	if !library.IsValidName(name) || library.IsHidden(name) {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "非法文件名")
		return
	}
	// 锁内匿名导入只用于浏览器扩展的内容哈希命名，避免自定义文件名形成路径探测。
	if hasSourceName && s.lockGuard(r).FolderViewLocked(folder) {
		writeError(w, http.StatusForbidden, CodeLocked, "内容已锁定")
		return
	}
	rel := library.NormalizeFilePath(folder, name, ext)
	if !s.Lib.Config.IsFileIncluded(rel) {
		writeError(w, http.StatusBadRequest, CodeUnsupportedFormat, "目标路径被 ignore 规则或扩展名白名单排除")
		return
	}
	known := s.Lib.Index.Contains(hash)
	existed := s.Lib.Index.HasLibraryLocation(hash)
	// 全新内容可匿名写入锁内；任意已有内容（含回收站独存）仍须可见，避免响应泄露元数据。
	if known && !s.itemVisible(r, hash) {
		writeError(w, http.StatusForbidden, CodeLocked, "内容已锁定")
		return
	}
	if opts.SkipExisting && existed {
		dto, _ := s.Lib.Index.GetDTO(hash)
		dto, ok := s.projectWriteLocations(s.lockGuard(r), dto, "")
		if !ok {
			writeError(w, http.StatusForbidden, CodeLocked, "内容已锁定")
			return
		}
		writeOK(w, itemAddResponse{Item: dto, AlreadyExisted: true, Skipped: true})
		return
	}
	result, err := s.Lib.ImportFile(file, hash, rel, mtime)
	if errors.Is(err, os.ErrExist) {
		writeError(w, http.StatusBadRequest, CodeFileExists, "同名文件过多，无法生成新的文件名")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, CodeInternal, fmt.Sprintf("导入文件失败: %v", err))
		return
	}
	// 与并发导入或扫描汇合时，在返回 DTO 前再次检查，不能靠导入前的快照放行。
	if !result.Created && !s.itemVisible(r, hash) {
		writeError(w, http.StatusForbidden, CodeLocked, "内容已锁定")
		return
	}
	dto := result.DTO
	if opts.Tags != nil || opts.Categories != nil || opts.Annotation != nil || opts.Website != nil {
		updated, changed, err := s.Lib.ApplyMetadata(hash, func(item *library.Item) {
			if opts.Tags != nil {
				item.Tags = library.NormalizeNameList(opts.Tags)
			}
			if opts.Categories != nil {
				item.Categories = library.NormalizeNameList(opts.Categories)
			}
			if opts.Annotation != nil {
				item.Annotation = strings.TrimSpace(*opts.Annotation)
			}
			if opts.Website != nil {
				item.URL = strings.TrimSpace(*opts.Website)
			}
		})
		if err != nil {
			writeError(w, http.StatusInternalServerError, CodeInternal, err.Error())
			return
		}
		if changed {
			dto = updated
		}
	}
	written := rel
	if result.Created {
		written = result.DTO.Path
	}
	dto, ok := s.projectWriteLocations(s.lockGuard(r), dto, written)
	if !ok {
		writeError(w, http.StatusForbidden, CodeLocked, "内容已锁定")
		return
	}
	writeOK(w, itemAddResponse{Item: dto, AlreadyExisted: existed})
}

func (s *Server) handleItemReplace(w http.ResponseWriter, r *http.Request) {
	upload := s.readFileForm(w, r, "id", "path")
	if upload == nil {
		return
	}
	defer upload.close()
	form := upload.fields
	id := strings.TrimSpace(form.Get("id"))
	loc, ok := s.Lib.Index.FindLocation(id, optionalField(form, "path"), boolPtr(false))
	if !ok {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "目标位置不在库内")
		return
	}
	_, categories, tags, ok := s.Lib.Index.LockProjection(id)
	if !ok || !s.lockGuard(r).EntryVisible(loc.Path, categories, tags) {
		writeError(w, http.StatusForbidden, CodeLocked, "内容已锁定")
		return
	}
	ext := library.ExtOf(loc.Path)
	if ext == "jpeg" {
		ext = "jpg"
	}
	if ext == "tif" {
		ext = "tiff"
	}
	if ext == "" || library.ImageExtension(upload.file) != ext {
		writeError(w, http.StatusBadRequest, CodeUnsupportedFormat, "内容格式与文件扩展名不一致")
		return
	}
	if s.Lib.Index.Contains(upload.hash) && !s.itemVisible(r, upload.hash) {
		writeError(w, http.StatusForbidden, CodeLocked, "内容已锁定")
		return
	}
	if upload.hash != id {
		if _, err := s.Lib.ReplaceFile(upload.file, upload.hash, loc.Path); err != nil {
			writeError(w, http.StatusInternalServerError, CodeInternal, err.Error())
			return
		}
	}
	// 内容未变或命中已有哈希时，主位置可能是另一份文件，甚至位于锁内。
	dto, ok := s.Lib.Index.GetDTOAt(upload.hash, &loc.Path)
	if !ok || dto.Path != loc.Path {
		writeError(w, http.StatusBadRequest, CodeInvalidParam, "目标位置不在库内")
		return
	}
	guard := s.lockGuard(r)
	if !guard.EntryVisible(dto.Path, dto.Categories, dto.Tags) {
		writeError(w, http.StatusForbidden, CodeLocked, "内容已锁定")
		return
	}
	filterItemLocations(guard, &dto)
	writeOK(w, dto)
}
