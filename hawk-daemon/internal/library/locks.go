package library

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"fmt"
	"os"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	toml "github.com/pelletier/go-toml/v2"
	"golang.org/x/crypto/argon2"
)

// LocksChangedEvent 是锁集变更事件名。
const LocksChangedEvent = "locks.changed"

const (
	throttleMaxFailures = 5
	throttleCooldown    = 60 * time.Second
)

// LockDim 是锁的维度。
type LockDim string

const (
	LockFolder   LockDim = "folder"
	LockCategory LockDim = "category"
	LockTag      LockDim = "tag"
)

func ParseLockDim(s string) (LockDim, bool) {
	switch s {
	case "folder":
		return LockFolder, true
	case "category":
		return LockCategory, true
	case "tag":
		return LockTag, true
	}
	return "", false
}

type lockEntry struct {
	Name     string
	Password string
}

// LocksSnapshot 是锁名称快照。
type LocksSnapshot struct {
	Folders    []string `json:"folders"`
	Categories []string `json:"categories"`
	Tags       []string `json:"tags"`
}

// LockGuard 是请求级「未解锁」锁集合。
type LockGuard struct {
	folders    map[string]struct{}
	categories map[string]struct{}
	tags       map[string]struct{}
}

func (g LockGuard) IsEmpty() bool {
	return len(g.folders) == 0 && len(g.categories) == 0 && len(g.tags) == 0
}

func (g LockGuard) FolderViewLocked(folder string) bool {
	if len(g.folders) == 0 {
		return false
	}
	cur := folder
	for {
		if _, ok := g.folders[cur]; ok {
			return true
		}
		if i := strings.LastIndexByte(cur, '/'); i >= 0 {
			cur = cur[:i]
			continue
		}
		return false
	}
}

// FolderWriteLocked 检查写入路径及其祖先，移动或删除整棵子树时还要保护所有子目录锁。
func (g LockGuard) FolderWriteLocked(folder string, subtree bool) bool {
	folder = folderWritePath(folder)
	for locked := range g.folders {
		locked = folderWritePath(locked)
		if folder == locked || strings.HasPrefix(folder, locked+"/") || (subtree && strings.HasPrefix(locked, folder+"/")) {
			return true
		}
	}
	return false
}

// Windows 普通目录路径不区分大小写，且段尾的空格、点可能被文件系统忽略。
func folderWritePath(path string) string {
	if runtime.GOOS != "windows" {
		return path
	}
	parts := strings.Split(path, "/")
	for i, part := range parts {
		parts[i] = strings.TrimRight(part, " .")
	}
	return strings.ToLower(strings.Join(parts, "/"))
}

func (g LockGuard) CategoryLocked(name string) bool {
	_, ok := g.categories[name]
	return ok
}

func (g LockGuard) TagLocked(name string) bool {
	_, ok := g.tags[name]
	return ok
}

func (g LockGuard) EntryVisible(locPath string, categories, tags []string) bool {
	return !g.HasLockedAncestor(locPath) && g.taxonomyVisible(categories, tags)
}

func (g LockGuard) ItemVisible(locPaths []string, categories, tags []string) bool {
	if g.IsEmpty() {
		return true
	}
	if !g.taxonomyVisible(categories, tags) {
		return false
	}
	for _, path := range locPaths {
		if !g.HasLockedAncestor(path) {
			return true
		}
	}
	return false
}

func (g LockGuard) hasVisibleLocation(item *Item, includeTrash bool) bool {
	if !g.taxonomyVisible(item.Categories, item.Tags) {
		return false
	}
	for _, loc := range item.Locations {
		if (includeTrash || !IsInTrash(loc.Path)) && !g.HasLockedAncestor(loc.Path) {
			return true
		}
	}
	return false
}

// HasLockedAncestor 只检查上级目录，保留上锁目录自身的入口。
func (g LockGuard) HasLockedAncestor(path string) bool {
	return len(g.folders) > 0 && g.FolderViewLocked(DirOf(path))
}

func (g LockGuard) taxonomyVisible(categories, tags []string) bool {
	if len(g.categories) > 0 {
		for _, category := range categories {
			if _, ok := g.categories[category]; ok {
				return false
			}
		}
	}
	if len(g.tags) > 0 {
		for _, tag := range tags {
			if _, ok := g.tags[tag]; ok {
				return false
			}
		}
	}
	return true
}

// UnlockOutcome 是解锁结果。
type UnlockOutcome int

const (
	UnlockGranted UnlockOutcome = iota
	UnlockNotFound
	UnlockWrongPassword
	UnlockThrottled
)

// ManageOutcome 是设锁/解锁结果。
type ManageOutcome int

const (
	ManageOK ManageOutcome = iota
	ManageNotFound
	ManageWrongOldPassword
	ManageThrottled
)

// Locks 管理 .hawk/locks.toml 与内存解锁票据。
type Locks struct {
	file string

	mu         sync.RWMutex
	folders    []lockEntry
	categories []lockEntry
	tags       []lockEntry
	tickets    map[string]struct{}

	throttleMu    sync.Mutex
	failures      int
	throttleUntil time.Time
}

func NewLocks(paths *Paths) *Locks {
	lock := &Locks{
		file:    paths.LocksFile,
		tickets: map[string]struct{}{},
	}
	lock.reloadFromDisk()
	return lock
}

// Snapshot 供 locks.changed 广播。锁集变更使旧票据失效，所有订阅者都只接收公开入口。
func (l *Locks) Snapshot() LocksSnapshot {
	snapshot, _ := l.SnapshotFor(nil)
	return snapshot
}

// SnapshotFor 在同一读锁内校验全局票据和生成锁名称快照。空锁集本身不代表已解锁。
func (l *Locks) SnapshotFor(tickets []string) (LocksSnapshot, bool) {
	l.mu.RLock()
	defer l.mu.RUnlock()
	unlocked := l.validTicketLocked(tickets)
	out := LocksSnapshot{
		Folders:    namesOf(l.folders),
		Categories: namesOf(l.categories),
		Tags:       namesOf(l.tags),
	}
	if !unlocked && len(out.Folders) > 1 {
		guard := LockGuard{folders: guardNames(l.folders)}
		out.Folders = slices.DeleteFunc(out.Folders, guard.HasLockedAncestor)
	}
	SortEntries(out.Folders)
	SortEntries(out.Categories)
	SortEntries(out.Tags)
	return out, unlocked
}

func (l *Locks) Contains(dim LockDim, name string) bool {
	l.mu.RLock()
	defer l.mu.RUnlock()
	list := l.listLocked(dim)
	for _, entry := range list {
		if entry.Name == name {
			return true
		}
	}
	return false
}

func (l *Locks) validTicketLocked(tickets []string) bool {
	for _, ticket := range tickets {
		if _, ok := l.tickets[ticket]; ok {
			return true
		}
	}
	return false
}

func (l *Locks) Guard(tickets []string) LockGuard {
	l.mu.RLock()
	defer l.mu.RUnlock()
	if l.validTicketLocked(tickets) {
		return LockGuard{}
	}
	return LockGuard{folders: guardNames(l.folders), categories: guardNames(l.categories), tags: guardNames(l.tags)}
}

func guardNames(entries []lockEntry) map[string]struct{} {
	if len(entries) == 0 {
		return nil
	}
	names := make(map[string]struct{}, len(entries))
	for _, entry := range entries {
		names[entry.Name] = struct{}{}
	}
	return names
}

func (l *Locks) ZeroGuard() LockGuard { return l.Guard(nil) }

func (l *Locks) Unlock(dim LockDim, name, password string) (UnlockOutcome, string) {
	if wait := l.throttled(); wait {
		return UnlockThrottled, ""
	}
	l.mu.Lock()
	entry := l.entryLocked(dim, name)
	if entry == nil {
		l.mu.Unlock()
		return UnlockNotFound, ""
	}
	phc := entry.Password
	l.mu.Unlock()
	if !verifyPassword(phc, password) {
		l.recordFailure()
		return UnlockWrongPassword, ""
	}
	l.clearFailures()
	ticket := randomHex(32)
	l.mu.Lock()
	defer l.mu.Unlock()
	entry = l.entryLocked(dim, name)
	if entry == nil {
		return UnlockNotFound, ""
	}
	if entry.Password != phc {
		return UnlockWrongPassword, ""
	}
	// 旧库可能留有不同密码：首次成功解锁时，以本次验证的密码统一全库。
	if l.unifyPasswordLocked(phc) {
		l.persistLocked()
	}
	l.tickets[ticket] = struct{}{}
	return UnlockGranted, ticket
}

func (l *Locks) Set(dim LockDim, name, password string, oldPassword *string) ManageOutcome {
	if l.throttled() {
		return ManageThrottled
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	entries := l.listLocked(dim)
	index := -1
	for i := range entries {
		if entries[i].Name == name {
			index = i
			break
		}
	}
	passwordHash := ""
	if index >= 0 {
		if oldPassword == nil || !verifyPassword(entries[index].Password, *oldPassword) {
			l.recordFailureLocked()
			return ManageWrongOldPassword
		}
		l.clearFailuresLocked()
		passwordHash = hashPassword(password)
		entries[index].Password = passwordHash
	} else {
		phc, exists := l.globalPasswordLocked()
		if exists {
			if !verifyPassword(phc, password) {
				l.recordFailureLocked()
				return ManageWrongOldPassword
			}
			l.clearFailuresLocked()
		} else {
			phc = hashPassword(password)
		}
		passwordHash = phc
		entries = append(entries, lockEntry{Name: name, Password: phc})
	}
	l.setListLocked(dim, entries)
	l.unifyPasswordLocked(passwordHash)
	l.tickets = map[string]struct{}{}
	l.persistLocked()
	return ManageOK
}

func (l *Locks) Remove(dim LockDim, name, password string) ManageOutcome {
	if l.throttled() {
		return ManageThrottled
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	entries := l.listLocked(dim)
	index := -1
	for i := range entries {
		if entries[i].Name == name {
			index = i
			break
		}
	}
	if index < 0 {
		return ManageNotFound
	}
	if !verifyPassword(entries[index].Password, password) {
		l.recordFailureLocked()
		return ManageWrongOldPassword
	}
	l.clearFailuresLocked()
	entries = append(entries[:index], entries[index+1:]...)
	l.setListLocked(dim, entries)
	l.tickets = map[string]struct{}{}
	l.persistLocked()
	return ManageOK
}

func (l *Locks) entryLocked(dim LockDim, name string) *lockEntry {
	var entries []lockEntry
	switch dim {
	case LockFolder:
		entries = l.folders
	case LockCategory:
		entries = l.categories
	case LockTag:
		entries = l.tags
	}
	for i := range entries {
		if entries[i].Name == name {
			return &entries[i]
		}
	}
	return nil
}

func (l *Locks) globalPasswordLocked() (string, bool) {
	for _, entries := range [][]lockEntry{l.folders, l.categories, l.tags} {
		if len(entries) > 0 {
			return entries[0].Password, true
		}
	}
	return "", false
}

func (l *Locks) unifyPasswordLocked(phc string) bool {
	changed := false
	for _, entries := range [][]lockEntry{l.folders, l.categories, l.tags} {
		for i := range entries {
			if entries[i].Password != phc {
				entries[i].Password = phc
				changed = true
			}
		}
	}
	return changed
}

func (l *Locks) RenameFolderPrefix(oldDir, newDir string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	prefix := oldDir + "/"
	hits := make([]lockEntry, 0)
	for _, entry := range l.folders {
		if entry.Name == oldDir || strings.HasPrefix(entry.Name, prefix) {
			hits = append(hits, entry)
		}
	}
	if len(hits) == 0 {
		return false
	}
	for _, hit := range hits {
		moved := newDir + hit.Name[len(oldDir):]
		l.folders = removeEntry(l.folders, hit.Name)
		if !hasEntry(l.folders, moved) {
			l.folders = append(l.folders, lockEntry{Name: moved, Password: hit.Password})
		}
	}
	sortLockEntries(l.folders)
	l.tickets = map[string]struct{}{}
	l.persistLocked()
	return true
}

func (l *Locks) DeleteFolderPrefix(dir string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	prefix := dir + "/"
	before := len(l.folders)
	kept := l.folders[:0]
	for _, entry := range l.folders {
		if entry.Name != dir && !strings.HasPrefix(entry.Name, prefix) {
			kept = append(kept, entry)
		}
	}
	l.folders = kept
	if len(l.folders) == before {
		return false
	}
	l.tickets = map[string]struct{}{}
	l.persistLocked()
	return true
}

func (l *Locks) RenameTaxonomy(dim LockDim, oldName, newName string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	entries := l.listLocked(dim)
	index := -1
	for i := range entries {
		if entries[i].Name == oldName {
			index = i
			break
		}
	}
	if index < 0 {
		return false
	}
	if j := indexOfEntry(entries, newName); j >= 0 {
		if j == index {
			return false
		}
		entries = append(entries[:index], entries[index+1:]...)
	} else {
		entries[index].Name = newName
	}
	l.setListLocked(dim, entries)
	l.tickets = map[string]struct{}{}
	l.persistLocked()
	return true
}

func (l *Locks) DeleteTaxonomy(dim LockDim, name string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	entries := l.listLocked(dim)
	before := len(entries)
	entries = removeEntry(entries, name)
	if len(entries) == before {
		return false
	}
	l.setListLocked(dim, entries)
	l.tickets = map[string]struct{}{}
	l.persistLocked()
	return true
}

func (l *Locks) Reload() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	oldFolders := append([]lockEntry{}, l.folders...)
	oldCategories := append([]lockEntry{}, l.categories...)
	oldTags := append([]lockEntry{}, l.tags...)
	l.reloadFromDiskLocked()
	changed := !equalLockEntries(oldFolders, l.folders) ||
		!equalLockEntries(oldCategories, l.categories) ||
		!equalLockEntries(oldTags, l.tags)
	if changed {
		l.tickets = map[string]struct{}{}
	}
	return changed
}

func equalLockEntries(a, b []lockEntry) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func (l *Locks) listLocked(dim LockDim) []lockEntry {
	switch dim {
	case LockFolder:
		return append([]lockEntry{}, l.folders...)
	case LockCategory:
		return append([]lockEntry{}, l.categories...)
	case LockTag:
		return append([]lockEntry{}, l.tags...)
	}
	return nil
}

func (l *Locks) setListLocked(dim LockDim, entries []lockEntry) {
	sortLockEntries(entries)
	switch dim {
	case LockFolder:
		l.folders = entries
	case LockCategory:
		l.categories = entries
	case LockTag:
		l.tags = entries
	}
}

func (l *Locks) throttled() bool {
	l.throttleMu.Lock()
	defer l.throttleMu.Unlock()
	if l.throttleUntil.IsZero() {
		return false
	}
	if time.Now().Before(l.throttleUntil) {
		return true
	}
	l.throttleUntil = time.Time{}
	l.failures = 0
	return false
}

func (l *Locks) recordFailure() {
	l.throttleMu.Lock()
	defer l.throttleMu.Unlock()
	l.failures++
	if l.failures >= throttleMaxFailures {
		l.throttleUntil = time.Now().Add(throttleCooldown)
	}
}

func (l *Locks) recordFailureLocked() {
	l.throttleMu.Lock()
	defer l.throttleMu.Unlock()
	l.failures++
	if l.failures >= throttleMaxFailures {
		l.throttleUntil = time.Now().Add(throttleCooldown)
	}
}

func (l *Locks) clearFailures() {
	l.throttleMu.Lock()
	defer l.throttleMu.Unlock()
	l.failures = 0
	l.throttleUntil = time.Time{}
}

func (l *Locks) clearFailuresLocked() {
	l.throttleMu.Lock()
	defer l.throttleMu.Unlock()
	l.failures = 0
	l.throttleUntil = time.Time{}
}

func (l *Locks) reloadFromDisk() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.reloadFromDiskLocked()
}

func (l *Locks) reloadFromDiskLocked() {
	l.folders, l.categories, l.tags = loadLocks(l.file)
}

func (l *Locks) persistLocked() {
	_ = saveLocks(l.file, l.folders, l.categories, l.tags)
}

func namesOf(entries []lockEntry) []string {
	out := make([]string, len(entries))
	for i, entry := range entries {
		out[i] = entry.Name
	}
	return out
}

func hasEntry(entries []lockEntry, name string) bool { return indexOfEntry(entries, name) >= 0 }

func indexOfEntry(entries []lockEntry, name string) int {
	for i := range entries {
		if entries[i].Name == name {
			return i
		}
	}
	return -1
}

func removeEntry(entries []lockEntry, name string) []lockEntry {
	kept := entries[:0]
	for _, entry := range entries {
		if entry.Name != name {
			kept = append(kept, entry)
		}
	}
	return kept
}

func sortLockEntries(entries []lockEntry) {
	sortSlice(entries, func(a, b lockEntry) bool {
		return strings.ToLower(a.Name) < strings.ToLower(b.Name)
	})
}

func sortSlice[T any](items []T, less func(a, b T) bool) {
	// 小型插入排序即可，避免引入泛型 sort 包装
	for i := 1; i < len(items); i++ {
		for j := i; j > 0 && less(items[j], items[j-1]); j-- {
			items[j], items[j-1] = items[j-1], items[j]
		}
	}
}

// ---------- 密码哈希（Argon2id PHC，参数与 Rust argon2::default 一致） ----------

const (
	argonTime    = 2
	argonMemory  = 19 * 1024
	argonThreads = 1
	argonKeyLen  = 32
	argonSaltLen = 16
)

func hashPassword(password string) string {
	salt := make([]byte, argonSaltLen)
	_, _ = rand.Read(salt)
	hash := argon2.IDKey([]byte(password), salt, argonTime, argonMemory, argonThreads, argonKeyLen)
	return fmt.Sprintf("$argon2id$v=19$m=%d,t=%d,p=%d$%s$%s",
		argonMemory, argonTime, argonThreads,
		base64.RawStdEncoding.EncodeToString(salt),
		base64.RawStdEncoding.EncodeToString(hash),
	)
}

func verifyPassword(phc, password string) bool {
	parts := strings.Split(phc, "$")
	if len(parts) != 6 || parts[1] != "argon2id" {
		return false
	}
	var memory uint32
	var timeCost uint32
	var threads uint8
	params := strings.Split(parts[3], ",")
	for _, param := range params {
		key, value, ok := strings.Cut(param, "=")
		if !ok {
			return false
		}
		n, err := strconv.ParseUint(value, 10, 32)
		if err != nil {
			return false
		}
		switch key {
		case "m":
			memory = uint32(n)
		case "t":
			timeCost = uint32(n)
		case "p":
			threads = uint8(n)
		}
	}
	salt, err := base64.RawStdEncoding.DecodeString(parts[4])
	if err != nil {
		return false
	}
	expected, err := base64.RawStdEncoding.DecodeString(parts[5])
	if err != nil {
		return false
	}
	actual := argon2.IDKey([]byte(password), salt, timeCost, memory, threads, uint32(len(expected)))
	return subtle.ConstantTimeCompare(actual, expected) == 1
}

func randomHex(n int) string {
	buf := make([]byte, n)
	_, _ = rand.Read(buf)
	const hexChars = "0123456789abcdef"
	out := make([]byte, n*2)
	for i, b := range buf {
		out[i*2] = hexChars[b>>4]
		out[i*2+1] = hexChars[b&0x0f]
	}
	return string(out)
}

// ---------- 文件读写 ----------

type lockFile struct {
	Folders    []folderLock `toml:"folders"`
	Categories []namedLock  `toml:"categories"`
	Tags       []namedLock  `toml:"tags"`
}

type folderLock struct {
	Path     string `toml:"path"`
	Password string `toml:"password"`
}

type namedLock struct {
	Name     string `toml:"name"`
	Password string `toml:"password"`
}

func loadLocks(file string) ([]lockEntry, []lockEntry, []lockEntry) {
	data, err := os.ReadFile(file)
	if err != nil {
		return nil, nil, nil
	}
	var doc lockFile
	if err := toml.Unmarshal(data, &doc); err != nil {
		return nil, nil, nil
	}
	folders := make([]lockEntry, 0, len(doc.Folders))
	for _, entry := range doc.Folders {
		name := strings.TrimSpace(entry.Path)
		if name == "" || entry.Password == "" {
			continue
		}
		folders = append(folders, lockEntry{Name: name, Password: entry.Password})
	}
	categories := make([]lockEntry, 0, len(doc.Categories))
	for _, entry := range doc.Categories {
		name := strings.TrimSpace(entry.Name)
		if name == "" || entry.Password == "" {
			continue
		}
		categories = append(categories, lockEntry{Name: name, Password: entry.Password})
	}
	tags := make([]lockEntry, 0, len(doc.Tags))
	for _, entry := range doc.Tags {
		name := strings.TrimSpace(entry.Name)
		if name == "" || entry.Password == "" {
			continue
		}
		tags = append(tags, lockEntry{Name: name, Password: entry.Password})
	}
	folders = dedupLockEntries(folders)
	categories = dedupLockEntries(categories)
	tags = dedupLockEntries(tags)
	sortLockEntries(folders)
	sortLockEntries(categories)
	sortLockEntries(tags)
	return folders, categories, tags
}

func dedupLockEntries(entries []lockEntry) []lockEntry {
	seen := map[string]struct{}{}
	out := make([]lockEntry, 0, len(entries))
	for _, entry := range entries {
		if _, ok := seen[entry.Name]; ok {
			continue
		}
		seen[entry.Name] = struct{}{}
		out = append(out, entry)
	}
	return out
}

func saveLocks(file string, folders, categories, tags []lockEntry) error {
	doc := lockFile{
		Folders:    make([]folderLock, 0, len(folders)),
		Categories: make([]namedLock, 0, len(categories)),
		Tags:       make([]namedLock, 0, len(tags)),
	}
	for _, entry := range folders {
		doc.Folders = append(doc.Folders, folderLock{Path: entry.Name, Password: entry.Password})
	}
	for _, entry := range categories {
		doc.Categories = append(doc.Categories, namedLock{Name: entry.Name, Password: entry.Password})
	}
	for _, entry := range tags {
		doc.Tags = append(doc.Tags, namedLock{Name: entry.Name, Password: entry.Password})
	}
	data, err := toml.Marshal(doc)
	if err != nil {
		return err
	}
	AtomicWrite(file, string(data))
	return nil
}
