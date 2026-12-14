package auth

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestKeyStoreScopesEveryOperationToLibrary(t *testing.T) {
	dir := t.TempDir()
	open := func(libraryID string) *KeyStore {
		t.Helper()
		store, err := OpenKeyStore(dir, libraryID)
		if err != nil {
			t.Fatal(err)
		}
		return store
	}
	a := open("a")
	first, err := a.Create(KeyRequest{Label: "手机"})
	if err != nil {
		t.Fatal(err)
	}
	if first.Secret == "" {
		t.Fatal("未生成密钥")
	}
	b := open("b")
	if len(b.List()) != 0 {
		t.Fatal("跨库列表泄露")
	}
	if _, ok := b.Get(first.ID); ok {
		t.Fatal("跨库读取")
	}
	if _, ok := b.Resolve(first.Secret); ok {
		t.Fatal("跨库鉴权")
	}
	if removed, err := b.Remove(first.ID); removed || err != nil {
		t.Fatal("跨库撤销")
	}
	second, err := b.Create(KeyRequest{Label: "桌面", AccessKey: "custom-key-123456"})
	if err != nil {
		t.Fatal(err)
	}
	a = open("a")
	if _, ok := a.Resolve(first.Secret); !ok {
		t.Fatal("原库密钥未保留")
	}
	if _, ok := a.Get(second.ID); ok {
		t.Fatal("跨库读取新密钥")
	}
	data, err := json.Marshal(a.List())
	if err != nil || bytes.Contains(data, []byte(first.Secret)) {
		t.Fatal("列表不应包含明文")
	}
	if _, err := a.Create(KeyRequest{Label: "重复", AccessKey: first.Secret}); err == nil {
		t.Fatal("接受了重复密钥")
	}
	if ok, err := a.Remove(first.ID); !ok || err != nil {
		t.Fatal("撤销失败")
	}
	if _, ok := open("b").Resolve(second.Secret); !ok {
		t.Fatal("撤销影响其他库")
	}
	if _, ok := open("a").Resolve(first.Secret); ok {
		t.Fatal("撤销后重启仍然可用")
	}
}

func TestKeyStoreWriteFailureKeepsPreviousState(t *testing.T) {
	dir := t.TempDir()
	store, err := OpenKeyStore(dir, "library")
	if err != nil {
		t.Fatal(err)
	}
	key, err := store.Create(KeyRequest{Label: "existing"})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(dir, "keys.json.tmp"), 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Create(KeyRequest{Label: "new"}); err == nil || len(store.List()) != 1 {
		t.Fatal("写入失败却产生了授权")
	}
	if ok, err := store.Remove(key.ID); ok || err == nil {
		t.Fatal("写入失败却报告撤销成功")
	}
	if _, ok := store.Resolve(key.Secret); !ok {
		t.Fatal("撤销失败导致内存与文件不一致")
	}
}

func TestKeyStoreRejectsInvalidFile(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "keys.json"), []byte("["), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := OpenKeyStore(dir, "library"); err == nil {
		t.Fatal("不可将损坏的密钥文件视为空列表")
	}
}
