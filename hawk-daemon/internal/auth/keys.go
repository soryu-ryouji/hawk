package auth

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

// KeyInfo 是可在连接设置和已授权设备列表中展示的元数据。
type KeyInfo struct {
	ID          string `json:"id"`
	Label       string `json:"label"`
	CreatedAtMS int64  `json:"created_at_ms"`
	PeerID      string `json:"peer_id,omitempty"`
	LibraryName string `json:"library_name,omitempty"`
	URL         string `json:"url,omitempty"`
}

// KeyEntry 仅供认证与按需读取单把密钥。验证摘要从明文计算，不单独持久化。
type KeyEntry struct {
	KeyInfo
	LibraryID string `json:"library_id"`
	Secret    string `json:"secret"`
	hash      [sha256.Size]byte
}

type KeyRequest struct {
	Label       string `json:"label"`
	AccessKey   string `json:"access_key"`
	PeerID      string `json:"peer_id"`
	LibraryName string `json:"library_name"`
	URL         string `json:"url"`
}

// KeyStore 使用身份目录中的同一份 keys.json，所有读写操作都限定在当前库。
type KeyStore struct {
	file      string
	libraryID string
	mu        sync.Mutex
	entries   []KeyEntry
}

func OpenKeyStore(dir, libraryID string) (*KeyStore, error) {
	if libraryID == "" {
		return nil, fmt.Errorf("访问密钥必须绑定素材库")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("身份目录创建失败 %s: %w", dir, err)
	}
	store := &KeyStore{file: filepath.Join(dir, "keys.json"), libraryID: libraryID}
	data, err := os.ReadFile(store.file)
	if os.IsNotExist(err) {
		return store, nil
	}
	if err != nil {
		return nil, fmt.Errorf("读取访问密钥失败: %w", err)
	}
	if err := json.Unmarshal(data, &store.entries); err != nil {
		return nil, fmt.Errorf("解析访问密钥失败: %w", err)
	}
	for i := range store.entries {
		key := &store.entries[i]
		if key.ID == "" || key.LibraryID == "" || key.Secret == "" {
			return nil, fmt.Errorf("keys.json 第 %d 条记录缺少密钥或归属信息", i+1)
		}
		key.hash = sha256.Sum256([]byte(key.Secret))
	}
	return store, nil
}

func (s *KeyStore) List() []KeyInfo {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]KeyInfo, 0)
	for _, key := range s.entries {
		if key.LibraryID == s.libraryID {
			out = append(out, key.KeyInfo)
		}
	}
	return out
}

func (s *KeyStore) indexLocked(id string) int {
	return slices.IndexFunc(s.entries, func(key KeyEntry) bool { return key.LibraryID == s.libraryID && key.ID == id })
}

func (s *KeyStore) Get(id string) (KeyEntry, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if i := s.indexLocked(id); i >= 0 {
		return s.entries[i], true
	}
	return KeyEntry{}, false
}

// Create 统一签发手动添加和双向配对使用的 AccessKey。
func (s *KeyStore) Create(req KeyRequest) (KeyEntry, error) {
	label := strings.TrimSpace(req.Label)
	if label == "" {
		return KeyEntry{}, fmt.Errorf("设备密钥名称不能为空")
	}
	secret := strings.TrimSpace(req.AccessKey)
	if secret == "" {
		secret = "hk-" + randomHex(32)
	} else if len([]rune(secret)) < 12 {
		return KeyEntry{}, fmt.Errorf("自定义密钥至少 12 个字符")
	}
	hash := sha256.Sum256([]byte(secret))
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, entry := range s.entries {
		if entry.hash == hash {
			return KeyEntry{}, fmt.Errorf("该密钥与现有密钥重复")
		}
	}
	key := KeyEntry{
		KeyInfo: KeyInfo{
			ID:          "k_" + randomHex(8),
			Label:       label,
			CreatedAtMS: time.Now().UnixMilli(),
			PeerID:      strings.TrimSpace(req.PeerID),
			LibraryName: strings.TrimSpace(req.LibraryName),
			URL:         strings.TrimSpace(req.URL),
		},
		LibraryID: s.libraryID, Secret: secret, hash: hash,
	}
	if err := s.saveLocked(append(s.entries, key)); err != nil {
		return KeyEntry{}, err
	}
	return key, nil
}

func (s *KeyStore) Remove(id string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	i := s.indexLocked(id)
	if i < 0 {
		return false, nil
	}
	if err := s.saveLocked(slices.Delete(slices.Clone(s.entries), i, i+1)); err != nil {
		return false, err
	}
	return true, nil
}

func (s *KeyStore) Resolve(credential string) (KeyEntry, bool) {
	hash := sha256.Sum256([]byte(credential))
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, entry := range s.entries {
		if entry.LibraryID == s.libraryID && subtle.ConstantTimeCompare(entry.hash[:], hash[:]) == 1 {
			return entry, true
		}
	}
	return KeyEntry{}, false
}

// 仅在文件替换成功后更新内存，避免写入失败时产生幽灵授权或撤销。
func (s *KeyStore) saveLocked(entries []KeyEntry) error {
	data, err := json.MarshalIndent(entries, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.file + ".tmp"
	if err := os.WriteFile(tmp, data, 0600); err != nil {
		return fmt.Errorf("访问密钥写入失败: %w", err)
	}
	if err := os.Rename(tmp, s.file); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("访问密钥替换失败: %w", err)
	}
	s.entries = entries
	return nil
}
