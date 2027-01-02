package library

import (
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite"
)

const sqliteSchemaVersion = "4"

type SQLiteTransactionMetrics struct {
	Transactions  uint64 `json:"transactions"`
	Failed        uint64 `json:"failed"`
	Items         uint64 `json:"items"`
	DurationUS    uint64 `json:"duration_us"`
	MaxDurationUS uint64 `json:"max_duration_us"`
}

// MetadataDB 是 .hawk/metadata.db 的唯一读写入口。
type MetadataDB struct {
	db *sql.DB

	metricsMu    sync.Mutex
	transactions map[string]SQLiteTransactionMetrics
}

// OpenMetadataDB 打开数据库并建表。失败时返回错误，由启动流程进入错误页。
func OpenMetadataDB(file string) (*MetadataDB, error) {
	db, err := sql.Open("sqlite", file)
	if err != nil {
		return nil, fmt.Errorf("元数据数据库打开失败 %s: %w", file, err)
	}
	db.SetMaxOpenConns(1)
	for _, pragma := range []string{
		"PRAGMA journal_mode=DELETE",
		"PRAGMA busy_timeout=5000",
		"PRAGMA synchronous=NORMAL",
	} {
		if _, err := db.Exec(pragma); err != nil {
			_ = db.Close()
			return nil, fmt.Errorf("元数据数据库初始化失败 %s: %w", file, err)
		}
	}
	m := &MetadataDB{db: db}
	if err := m.initSchema(); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("元数据数据库 schema 初始化失败 %s: %w", file, err)
	}
	return m, nil
}

func (m *MetadataDB) Close() error { return m.db.Close() }

// 用已有 meta 表记录待办。按请求标识删除，避免较早完成的扫描清掉后来的重建请求。
func (m *MetadataDB) recordReindex() error {
	_, err := m.db.Exec("INSERT INTO meta(key, value) VALUES ('pending_reindex', ?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value", rand.Text())
	return err
}

// 这些单行读写与索引事务一样在进入前检查取消，开始后读完或提交再关闭数据库。
func (m *MetadataDB) pendingReindex() (string, error) {
	var ticket string
	err := m.db.QueryRow("SELECT value FROM meta WHERE key='pending_reindex'").Scan(&ticket)
	if err == sql.ErrNoRows {
		return "", nil
	}
	return ticket, err
}

func (m *MetadataDB) finishReindex(ticket string) error {
	_, err := m.db.Exec("DELETE FROM meta WHERE key='pending_reindex' AND value=?1", ticket)
	return err
}

func (m *MetadataDB) initSchema() error {
	statements := []string{
		"CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
		`CREATE TABLE IF NOT EXISTS items (hash TEXT PRIMARY KEY, url TEXT, star INTEGER NOT NULL DEFAULT 0,
		 annotation TEXT, source_mtime INTEGER NOT NULL DEFAULT 0, width INTEGER NOT NULL DEFAULT 0,
		 height INTEGER NOT NULL DEFAULT 0, palette TEXT, media_status TEXT,
		 media_duration_ms INTEGER, media_video_codec TEXT, media_audio_codec TEXT,
		 media_has_audio INTEGER)`,
		"CREATE TABLE IF NOT EXISTS paths (hash TEXT NOT NULL, path TEXT NOT NULL, size INTEGER NOT NULL, mtime INTEGER NOT NULL, PRIMARY KEY (hash, path))",
		"CREATE TABLE IF NOT EXISTS tags (hash TEXT NOT NULL, tag TEXT NOT NULL, PRIMARY KEY (hash, tag))",
		"CREATE TABLE IF NOT EXISTS categories (hash TEXT NOT NULL, category TEXT NOT NULL, PRIMARY KEY (hash, category))",
		"CREATE TABLE IF NOT EXISTS folders (path TEXT PRIMARY KEY, mtime INTEGER NOT NULL, entries INTEGER NOT NULL)",
	}
	for _, statement := range statements {
		if _, err := m.db.Exec(statement); err != nil {
			return err
		}
	}
	if err := m.ensureMediaColumns(); err != nil {
		return err
	}
	var version string
	err := m.db.QueryRow("SELECT value FROM meta WHERE key='schema_version'").Scan(&version)
	if err != nil && err != sql.ErrNoRows {
		return err
	}
	if version != "" && version > sqliteSchemaVersion {
		return fmt.Errorf("元数据 schema 版本 %s 高于当前支持版本 %s", version, sqliteSchemaVersion)
	}
	_, err = m.db.Exec(
		"INSERT INTO meta (key, value) VALUES ('schema_version', ?1) ON CONFLICT(key) DO UPDATE SET value=?1",
		sqliteSchemaVersion,
	)
	return err
}

func (m *MetadataDB) ensureMediaColumns() error {
	rows, err := m.db.Query("PRAGMA table_info(items)")
	if err != nil {
		return err
	}
	columns := map[string]bool{}
	for rows.Next() {
		var cid, notNull, primaryKey int
		var name, kind string
		var defaultValue sql.NullString
		if err := rows.Scan(&cid, &name, &kind, &notNull, &defaultValue, &primaryKey); err != nil {
			rows.Close()
			return err
		}
		columns[name] = true
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()
	migrations := []struct {
		name string
		ddl  string
	}{
		{"media_status", "ALTER TABLE items ADD COLUMN media_status TEXT"},
		{"media_duration_ms", "ALTER TABLE items ADD COLUMN media_duration_ms INTEGER"},
		{"media_video_codec", "ALTER TABLE items ADD COLUMN media_video_codec TEXT"},
		{"media_audio_codec", "ALTER TABLE items ADD COLUMN media_audio_codec TEXT"},
		{"media_has_audio", "ALTER TABLE items ADD COLUMN media_has_audio INTEGER"},
	}
	for _, migration := range migrations {
		if columns[migration.name] {
			continue
		}
		if _, err := m.db.Exec(migration.ddl); err != nil {
			return err
		}
	}
	return nil
}

// LoadAll 一次读取全部素材，作为内存索引的注水来源。
func (m *MetadataDB) LoadAll() ([]*Item, error) {
	items := make(map[string]*Item)
	rows, err := m.db.Query(`SELECT hash, url, star, annotation, width, height, palette,
		media_status, media_duration_ms, media_video_codec, media_audio_codec,
		media_has_audio FROM items`)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var (
			url, annotation sql.NullString
			hash            string
			star, width, h  int64
			palette         sql.NullString
			mediaStatus     sql.NullString
			mediaDuration   sql.NullInt64
			mediaVideo      sql.NullString
			mediaAudio      sql.NullString
			mediaHasAudio   sql.NullInt64
		)
		if err := rows.Scan(&hash, &url, &star, &annotation, &width, &h, &palette,
			&mediaStatus, &mediaDuration, &mediaVideo, &mediaAudio, &mediaHasAudio); err != nil {
			rows.Close()
			return nil, err
		}
		item := newItem(hash)
		item.URL = url.String
		item.Star = int(star)
		item.Annotation = annotation.String
		item.Width = int(width)
		item.Height = int(h)
		if mediaStatus.Valid {
			item.Media = &MediaInfo{
				Status: mediaStatus.String, DurationMS: mediaDuration.Int64,
				VideoCodec: mediaVideo.String, AudioCodec: mediaAudio.String,
				HasAudio: mediaHasAudio.Int64 != 0,
			}
		}
		if palette.Valid {
			item.PaletteSet = true
			if palette.String != "" {
				_ = json.Unmarshal([]byte(palette.String), &item.Palette)
			}
			if item.Palette == nil {
				item.Palette = []PaletteEntry{}
			}
			item.rebuildPaletteLab()
		}
		items[hash] = item
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	rows.Close()

	if err := m.loadLocations(items); err != nil {
		return nil, err
	}
	for _, item := range items {
		item.ensureMediaState()
	}
	if err := m.loadTags(items); err != nil {
		return nil, err
	}
	if err := m.loadCategories(items); err != nil {
		return nil, err
	}

	out := make([]*Item, 0, len(items))
	for _, item := range items {
		// 无位置的元数据不进入索引（item 的存续由位置决定）。
		if len(item.Locations) == 0 {
			continue
		}
		out = append(out, item)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out, nil
}

func (m *MetadataDB) loadLocations(items map[string]*Item) error {
	rows, err := m.db.Query("SELECT hash, path, size, mtime FROM paths")
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var hash, path string
		var size, mtime int64
		if err := rows.Scan(&hash, &path, &size, &mtime); err != nil {
			return err
		}
		if item, ok := items[hash]; ok {
			item.Locations = append(item.Locations, PathEntry{Path: path, Size: size, ModificationTime: mtime})
		}
	}
	return rows.Err()
}

func (m *MetadataDB) loadTags(items map[string]*Item) error {
	rows, err := m.db.Query("SELECT hash, tag FROM tags")
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var hash, tag string
		if err := rows.Scan(&hash, &tag); err != nil {
			return err
		}
		if item, ok := items[hash]; ok {
			item.Tags = append(item.Tags, tag)
		}
	}
	return rows.Err()
}

func (m *MetadataDB) loadCategories(items map[string]*Item) error {
	rows, err := m.db.Query("SELECT hash, category FROM categories")
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var hash, category string
		if err := rows.Scan(&hash, &category); err != nil {
			return err
		}
		if item, ok := items[hash]; ok {
			item.Categories = append(item.Categories, category)
		}
	}
	return rows.Err()
}

// SaveBatch 在单个事务中写入全部条目，并按调用操作记录耗时。
func (m *MetadataDB) SaveBatch(items []*Item, operations ...string) error {
	return m.ApplyBatch(nil, items, transactionOperation(operations, "save"))
}

// Save 写入单条。
func (m *MetadataDB) Save(item *Item, operations ...string) error {
	return m.SaveBatch([]*Item{item}, operations...)
}

// Delete 删除一条素材及其子表。
func (m *MetadataDB) Delete(id string, operations ...string) error {
	return m.DeleteBatch([]string{id}, operations...)
}

// DeleteBatch 在一个事务中删除一批素材及其子表。
func (m *MetadataDB) DeleteBatch(ids []string, operations ...string) error {
	return m.ApplyBatch(ids, nil, transactionOperation(operations, "delete"))
}

func transactionOperation(operations []string, fallback string) string {
	if len(operations) > 0 && operations[0] != "" {
		return operations[0]
	}
	return fallback
}

// ApplyBatch 在一个事务中应用删除和保存；任一步失败都不会留下部分提交。
func (m *MetadataDB) ApplyBatch(deletes []string, items []*Item, operation string) (err error) {
	if len(deletes) == 0 && len(items) == 0 {
		return nil
	}
	if operation == "" {
		operation = "apply"
	}
	started := time.Now()
	defer func() { m.observeTransaction(operation, len(deletes)+len(items), time.Since(started), err) }()
	tx, err := m.db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	for _, id := range deletes {
		if err := deleteItemTx(tx, id); err != nil {
			return err
		}
	}
	for _, item := range items {
		if err := saveItemTx(tx, item); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func saveItemTx(tx *sql.Tx, item *Item) error {
	var palette any
	var mediaStatus, mediaDuration, mediaVideo, mediaAudio, mediaHasAudio any
	if item.Media != nil {
		mediaStatus = item.Media.Status
		mediaDuration = item.Media.DurationMS
		mediaVideo = item.Media.VideoCodec
		mediaAudio = item.Media.AudioCodec
		if item.Media.HasAudio {
			mediaHasAudio = 1
		} else {
			mediaHasAudio = 0
		}
	}
	if item.PaletteSet {
		data, err := json.Marshal(item.Palette)
		if err != nil {
			return err
		}
		palette = string(data)
	}
	if _, err := tx.Exec(
		`INSERT INTO items (hash, url, star, annotation, source_mtime, width, height, palette,
		 media_status, media_duration_ms, media_video_codec, media_audio_codec, media_has_audio)
		 VALUES (?1, NULLIF(?2, ''), ?3, NULLIF(?4, ''), 0, ?5, ?6, ?7,
		 ?8, ?9, ?10, ?11, ?12)
		 ON CONFLICT(hash) DO UPDATE SET url=NULLIF(?2, ''), star=?3, annotation=NULLIF(?4, ''),
		 source_mtime=0, width=?5, height=?6, palette=?7, media_status=?8,
		 media_duration_ms=?9, media_video_codec=?10, media_audio_codec=?11, media_has_audio=?12`,
		item.ID, item.URL, item.Star, item.Annotation, item.Width, item.Height, palette,
		mediaStatus, mediaDuration, mediaVideo, mediaAudio, mediaHasAudio,
	); err != nil {
		return err
	}
	for _, statement := range []string{
		"DELETE FROM paths WHERE hash=?1",
		"DELETE FROM tags WHERE hash=?1",
		"DELETE FROM categories WHERE hash=?1",
	} {
		if _, err := tx.Exec(statement, item.ID); err != nil {
			return err
		}
	}
	for _, loc := range item.Locations {
		if _, err := tx.Exec(
			"INSERT INTO paths (hash, path, size, mtime) VALUES (?1, ?2, ?3, ?4)",
			item.ID, loc.Path, loc.Size, loc.ModificationTime,
		); err != nil {
			return err
		}
	}
	for _, tag := range item.Tags {
		if _, err := tx.Exec("INSERT OR IGNORE INTO tags (hash, tag) VALUES (?1, ?2)", item.ID, tag); err != nil {
			return err
		}
	}
	for _, category := range item.Categories {
		if _, err := tx.Exec("INSERT OR IGNORE INTO categories (hash, category) VALUES (?1, ?2)", item.ID, category); err != nil {
			return err
		}
	}
	return nil
}

func deleteItemTx(tx *sql.Tx, id string) error {
	for _, statement := range []string{
		"DELETE FROM items WHERE hash=?1",
		"DELETE FROM paths WHERE hash=?1",
		"DELETE FROM tags WHERE hash=?1",
		"DELETE FROM categories WHERE hash=?1",
	} {
		if _, err := tx.Exec(statement, id); err != nil {
			return err
		}
	}
	return nil
}

func (m *MetadataDB) observeTransaction(operation string, items int, duration time.Duration, err error) {
	microseconds := uint64(0)
	if duration > 0 {
		microseconds = uint64(duration.Microseconds())
	}
	m.metricsMu.Lock()
	defer m.metricsMu.Unlock()
	if m.transactions == nil {
		m.transactions = map[string]SQLiteTransactionMetrics{}
	}
	metrics := m.transactions[operation]
	metrics.Transactions++
	metrics.Items += uint64(items)
	metrics.DurationUS += microseconds
	metrics.MaxDurationUS = max(metrics.MaxDurationUS, microseconds)
	if err != nil {
		metrics.Failed++
	}
	m.transactions[operation] = metrics
}

func (m *MetadataDB) TransactionMetrics() map[string]SQLiteTransactionMetrics {
	m.metricsMu.Lock()
	defer m.metricsMu.Unlock()
	out := make(map[string]SQLiteTransactionMetrics, len(m.transactions))
	for operation, metrics := range m.transactions {
		out[operation] = metrics
	}
	return out
}

// LoadFolderSnapshots 读取目录快照；读取失败按空表处理。
func (m *MetadataDB) LoadFolderSnapshots() map[string][2]int64 {
	out := make(map[string][2]int64)
	rows, err := m.db.Query("SELECT path, mtime, entries FROM folders")
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var path string
		var mtime, entries int64
		if err := rows.Scan(&path, &mtime, &entries); err != nil {
			return out
		}
		out[path] = [2]int64{mtime, entries}
	}
	return out
}

// ReplaceFolderSnapshots 整体替换目录快照。
func (m *MetadataDB) ReplaceFolderSnapshots(snapshots map[string][2]int64) (err error) {
	started := time.Now()
	defer func() { m.observeTransaction("folders.replace", len(snapshots), time.Since(started), err) }()
	tx, err := m.db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.Exec("DELETE FROM folders"); err != nil {
		return err
	}
	for path, values := range snapshots {
		if _, err := tx.Exec("INSERT INTO folders (path, mtime, entries) VALUES (?1, ?2, ?3)", path, values[0], values[1]); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// NormalizeNameList 去除空项、去重并保留顺序。
func NormalizeNameList(names []string) []string {
	seen := make(map[string]struct{}, len(names))
	out := make([]string, 0, len(names))
	for _, name := range names {
		name = strings.TrimSpace(name)
		if name == "" {
			continue
		}
		if _, ok := seen[name]; ok {
			continue
		}
		seen[name] = struct{}{}
		out = append(out, name)
	}
	return out
}
