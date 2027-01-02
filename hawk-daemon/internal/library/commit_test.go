package library

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type lockCheckingReadSeeker struct {
	reader *bytes.Reader
	check  func()
}

func (r *lockCheckingReadSeeker) Read(p []byte) (int, error) {
	r.check()
	return r.reader.Read(p)
}

func (r *lockCheckingReadSeeker) Seek(offset int64, whence int) (int64, error) {
	r.check()
	return r.reader.Seek(offset, whence)
}

func commitTestItem(id string, paths ...string) *Item {
	item := newItem(id)
	for _, rel := range paths {
		item.Locations = append(item.Locations, PathEntry{Path: rel, Size: 128, ModificationTime: 1234})
	}
	item.Tags = []string{"tag-a"}
	item.Categories = []string{"category-a"}
	return item
}

func TestSQLiteApplyBatchRollbackThenCommit(t *testing.T) {
	db, err := OpenMetadataDB(filepath.Join(t.TempDir(), "metadata.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	good := commitTestItem("good", "good.png")
	bad := commitTestItem("bad", "bad.png")
	if _, err := db.db.Exec(`CREATE TRIGGER reject_bad BEFORE INSERT ON items
		WHEN NEW.hash='bad' BEGIN SELECT RAISE(ABORT, 'forced item failure'); END;`); err != nil {
		t.Fatal(err)
	}
	if err := db.ApplyBatch(nil, []*Item{good, bad}, "test.apply"); err == nil {
		t.Fatal("expected forced transaction failure")
	}
	for _, table := range []string{"items", "paths", "tags", "categories"} {
		var count int
		if err := db.db.QueryRow("SELECT COUNT(*) FROM " + table + " WHERE hash='good'").Scan(&count); err != nil {
			t.Fatal(err)
		}
		if count != 0 {
			t.Fatalf("%s retained %d rows after rollback", table, count)
		}
	}
	metrics := db.TransactionMetrics()["test.apply"]
	if metrics.Transactions != 1 || metrics.Failed != 1 || metrics.Items != 2 || metrics.MaxDurationUS == 0 {
		t.Fatalf("failed transaction metrics = %+v", metrics)
	}
	if _, err := db.db.Exec("DROP TRIGGER reject_bad"); err != nil {
		t.Fatal(err)
	}
	if err := db.ApplyBatch(nil, []*Item{good, bad}, "test.apply"); err != nil {
		t.Fatal(err)
	}
	items, err := db.LoadAll()
	if err != nil || len(items) != 2 {
		t.Fatalf("committed items = %d, %v", len(items), err)
	}
	metrics = db.TransactionMetrics()["test.apply"]
	if metrics.Transactions != 2 || metrics.Failed != 1 || metrics.Items != 4 {
		t.Fatalf("recovery metrics = %+v", metrics)
	}
}

func TestImportCommitFailureThenEventAndRecovery(t *testing.T) {
	lib := openTestLibrary(t)
	abs := filepath.Join(lib.Paths.Root, "a.png")
	if err := os.WriteFile(abs, []byte("import-content"), 0o644); err != nil {
		t.Fatal(err)
	}
	hash, err := HashFile(abs)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := lib.DB.db.Exec(`CREATE TRIGGER reject_import BEFORE INSERT ON paths
		WHEN NEW.path='a.png' BEGIN SELECT RAISE(ABORT, 'forced import failure'); END;`); err != nil {
		t.Fatal(err)
	}
	subscriber, events := lib.Bus.Subscribe()
	defer lib.Bus.Unsubscribe(subscriber)
	if _, err := lib.upsertFile(abs, hash, false, "import.upsert"); err == nil {
		t.Fatal("expected forced import failure")
	}
	if got := lib.Index.Count(LockGuard{}); got != 0 {
		t.Fatalf("index changed before commit: %d", got)
	}
	if items, err := lib.DB.LoadAll(); err != nil || len(items) != 0 {
		t.Fatalf("database changed after rollback: %d, %v", len(items), err)
	}
	select {
	case event := <-events:
		if event.Name == EventItemAdded || event.Name == EventItemUpdated {
			t.Fatalf("failed commit published %s", event.Name)
		}
	default:
	}
	failed := lib.SchedulerMetrics()
	if failed.SQLiteTransactions["import.upsert"].Failed != 1 || failed.WriteOperations["import.upsert"].Holds != 1 {
		t.Fatalf("import failure metrics = %+v", failed)
	}
	if _, err := lib.DB.db.Exec("DROP TRIGGER reject_import"); err != nil {
		t.Fatal(err)
	}
	type observation struct {
		event     Event
		persisted int
		indexed   bool
		loadErr   error
	}
	observed := make(chan observation, 1)
	go func() {
		for event := range events {
			if event.Name != EventItemAdded {
				continue
			}
			items, err := lib.DB.LoadAll()
			_, ok := lib.Index.GetDTO(hash)
			observed <- observation{event: event, persisted: len(items), indexed: ok, loadErr: err}
			return
		}
	}()
	if _, err := lib.upsertFile(abs, hash, false, "import.upsert"); err != nil {
		t.Fatal(err)
	}
	select {
	case got := <-observed:
		if got.loadErr != nil || got.persisted != 1 || !got.indexed {
			t.Fatalf("event observed before commit/index: %+v", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("missing item.added after successful retry")
	}

	root := lib.Paths.Root
	cacheParent := filepath.Dir(lib.Paths.CacheDir)
	lib.Close()
	reopened, err := OpenLibrary(root, cacheParent)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	if got := reopened.Index.Count(LockGuard{}); got != 1 {
		t.Fatalf("reopened index count = %d", got)
	}
	if _, ok := reopened.Index.GetDTO(hash); !ok {
		t.Fatal("committed item missing after reopen")
	}
}

func TestScanCommitFailureThenRetry(t *testing.T) {
	lib := openTestLibrary(t)
	for _, name := range []string{"a.png", "b.png"} {
		if err := os.WriteFile(filepath.Join(lib.Paths.Root, name), []byte(name), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := lib.DB.db.Exec(`CREATE TRIGGER reject_scan BEFORE INSERT ON paths
		WHEN NEW.path='b.png' BEGIN SELECT RAISE(ABORT, 'forced scan failure'); END;`); err != nil {
		t.Fatal(err)
	}
	if err := lib.RunScan(scanOptions{}); err == nil {
		t.Fatal("expected forced scan failure")
	}
	if got := lib.Index.Count(LockGuard{}); got != 0 {
		t.Fatalf("scan changed index before commit: %d", got)
	}
	if items, err := lib.DB.LoadAll(); err != nil || len(items) != 0 {
		t.Fatalf("scan retained partial rows: %d, %v", len(items), err)
	}
	if got := lib.SchedulerMetrics().SQLiteTransactions["scan.apply"].Failed; got != 1 {
		t.Fatalf("scan failed transactions = %d", got)
	}
	if _, err := lib.DB.db.Exec("DROP TRIGGER reject_scan"); err != nil {
		t.Fatal(err)
	}
	if err := lib.RunScan(scanOptions{}); err != nil {
		t.Fatal(err)
	}
	if got := lib.Index.Count(LockGuard{}); got != 2 {
		t.Fatalf("scan retry index count = %d", got)
	}
	if items, err := lib.DB.LoadAll(); err != nil || len(items) != 2 {
		t.Fatalf("scan retry database count = %d, %v", len(items), err)
	}
}

func TestDeletePrefixFailureThenRetry(t *testing.T) {
	lib := openTestLibrary(t)
	if err := os.Mkdir(filepath.Join(lib.Paths.Root, "folder"), 0o755); err != nil {
		t.Fatal(err)
	}
	abs := filepath.Join(lib.Paths.Root, "folder", "a.png")
	if err := os.WriteFile(abs, []byte("delete-content"), 0o644); err != nil {
		t.Fatal(err)
	}
	hash, err := HashFile(abs)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := lib.UpsertFile(abs, hash, false); err != nil {
		t.Fatal(err)
	}
	trigger := fmt.Sprintf(`CREATE TRIGGER reject_delete BEFORE DELETE ON items
		WHEN OLD.hash='%s' BEGIN SELECT RAISE(ABORT, 'forced delete failure'); END;`, hash)
	if _, err := lib.DB.db.Exec(trigger); err != nil {
		t.Fatal(err)
	}
	lib.DeletePrefix("folder")
	if _, ok := lib.Index.GetDTO(hash); !ok {
		t.Fatal("delete failure removed the in-memory item")
	}
	if items, err := lib.DB.LoadAll(); err != nil || len(items) != 1 {
		t.Fatalf("delete failure changed database: %d, %v", len(items), err)
	}
	if got := lib.SchedulerMetrics().SQLiteTransactions["delete.prefix"].Failed; got != 1 {
		t.Fatalf("delete failed transactions = %d", got)
	}
	if _, err := lib.DB.db.Exec("DROP TRIGGER reject_delete"); err != nil {
		t.Fatal(err)
	}
	lib.DeletePrefix("folder")
	if lib.Index.Contains(hash) {
		t.Fatal("delete retry left the item indexed")
	}
	if items, err := lib.DB.LoadAll(); err != nil || len(items) != 0 {
		t.Fatalf("delete retry database count = %d, %v", len(items), err)
	}
}

func TestDeletePrefixMultipleLocationsAndPathSwap(t *testing.T) {
	lib := openTestLibrary(t)
	_, err := lib.commitFiles("test.upsert", []scanResult{
		{File: scanFile{Rel: "folder/a.png"}, Hash: "same"},
		{File: scanFile{Rel: "other/b.png"}, Hash: "same"},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	item, ok := lib.Index.ItemSnapshot("same")
	if !ok || len(item.Locations) != 2 {
		t.Fatalf("multiple locations = %+v, %v", item, ok)
	}
	lib.DeletePrefix("folder")
	item, ok = lib.Index.ItemSnapshot("same")
	if !ok || len(item.Locations) != 1 || item.Locations[0].Path != "other/b.png" {
		t.Fatalf("remaining location = %+v, %v", item, ok)
	}
	persisted, err := lib.DB.LoadAll()
	if err != nil || len(persisted) != 1 || len(persisted[0].Locations) != 1 {
		t.Fatalf("persisted remaining location = %+v, %v", persisted, err)
	}
	lib.DeletePrefix("other")
	if lib.Index.Contains("same") {
		t.Fatal("last location removal retained item")
	}

	index := NewIndex()
	index.Hydrate([]*Item{commitTestItem("one", "a.png"), commitTestItem("two", "b.png")})
	index.ApplyBatch(nil, []*Item{commitTestItem("one", "b.png"), commitTestItem("two", "a.png")})
	if hash, _ := index.HashByLocation("a.png"); hash != "two" {
		t.Fatalf("a.png maps to %q", hash)
	}
	if hash, _ := index.HashByLocation("b.png"); hash != "one" {
		t.Fatalf("b.png maps to %q", hash)
	}
}

func TestCommitFilesDeduplicatesBatchEvents(t *testing.T) {
	lib := openTestLibrary(t)
	subscriber, events := lib.Bus.Subscribe()
	defer lib.Bus.Unsubscribe(subscriber)
	nextEvent := func() Event {
		t.Helper()
		select {
		case event := <-events:
			return event
		case <-time.After(time.Second):
			t.Fatal("missing batch event")
			return Event{}
		}
	}
	summary, err := lib.commitFiles("scan.apply", []scanResult{
		{File: scanFile{Rel: "a.png"}, Hash: "same"},
		{File: scanFile{Rel: "b.png"}, Hash: "same"},
		{File: scanFile{Rel: "c.png"}, Hash: "same"},
	}, lib.publishScanCommit)
	if err != nil {
		t.Fatal(err)
	}
	if len(summary.Added) != 1 || len(summary.Updated) != 0 {
		t.Fatalf("added=%v updated=%v", summary.Added, summary.Updated)
	}
	added := nextEvent()
	if added.Name != EventItemsAdded {
		t.Fatalf("first event = %s", added.Name)
	}
	var addedPayload struct {
		IDs []string `json:"ids"`
	}
	if err := json.Unmarshal(added.Data, &addedPayload); err != nil || len(addedPayload.IDs) != 1 {
		t.Fatalf("added payload = %s, %v", added.Data, err)
	}
	select {
	case event := <-events:
		t.Fatalf("duplicate content published extra event %s", event.Name)
	default:
	}

	summary, err = lib.commitFiles("scan.apply", []scanResult{
		{File: scanFile{Rel: "d.png"}, Hash: "same"},
		{File: scanFile{Rel: "e.png"}, Hash: "same"},
	}, lib.publishScanCommit)
	if err != nil {
		t.Fatal(err)
	}
	if len(summary.Added) != 0 || len(summary.Updated) != 1 {
		t.Fatalf("second batch added=%v updated=%v", summary.Added, summary.Updated)
	}
	updated := nextEvent()
	if updated.Name != EventItemsUpdated {
		t.Fatalf("second event = %s", updated.Name)
	}
	var updatedPayload struct {
		Items []ItemDTO `json:"items"`
	}
	if err := json.Unmarshal(updated.Data, &updatedPayload); err != nil || len(updatedPayload.Items) != 1 {
		t.Fatalf("updated payload = %s, %v", updated.Data, err)
	}
	if got := len(updatedPayload.Items[0].Paths); got != 5 {
		t.Fatalf("updated DTO paths = %d", got)
	}
}

func TestConcurrentUpsertAndMetadataConsistency(t *testing.T) {
	lib := openTestLibrary(t)
	const itemCount = 12
	const writers = 6
	paths := make([]string, itemCount)
	for i := range paths {
		paths[i] = filepath.Join(lib.Paths.Root, fmt.Sprintf("item-%02d.png", i))
		if err := os.WriteFile(paths[i], []byte(fmt.Sprintf("content-%02d", i)), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	errCh := make(chan error, itemCount*writers)
	var wg sync.WaitGroup
	for _, abs := range paths {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := lib.UpsertFile(abs, "", false); err != nil {
				errCh <- err
			}
		}()
	}
	wg.Wait()
	for i := 0; i < itemCount; i++ {
		hash, err := HashFile(paths[i])
		if err != nil {
			t.Fatal(err)
		}
		for writer := 0; writer < writers; writer++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				tag := fmt.Sprintf("writer-%02d", writer)
				_, _, err := lib.ApplyMetadata(hash, func(item *Item) {
					item.Tags = append(item.Tags, tag)
				})
				if err != nil {
					errCh <- err
				}
			}()
		}
	}
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Error(err)
	}
	persisted, err := lib.DB.LoadAll()
	if err != nil || len(persisted) != itemCount {
		t.Fatalf("persisted = %d, %v", len(persisted), err)
	}
	byID := make(map[string]*Item, len(persisted))
	for _, item := range persisted {
		byID[item.ID] = item
	}
	indexed := lib.Index.SnapshotItems()
	if len(indexed) != itemCount {
		t.Fatalf("indexed = %d", len(indexed))
	}
	for _, item := range indexed {
		stored := byID[item.ID]
		if stored == nil {
			t.Fatalf("missing persisted item %s", item.ID)
		}
		if len(item.Tags) != writers || len(stored.Tags) != writers {
			t.Fatalf("lost metadata update for %s: index=%v database=%v", item.ID, item.Tags, stored.Tags)
		}
		indexTags := append([]string{}, item.Tags...)
		databaseTags := append([]string{}, stored.Tags...)
		sort.Strings(indexTags)
		sort.Strings(databaseTags)
		if !reflect.DeepEqual(indexTags, databaseTags) || !reflect.DeepEqual(item.Locations, stored.Locations) {
			t.Fatalf("index/database mismatch for %s", item.ID)
		}
	}
}

func TestMediaIODoesNotHoldWriteMu(t *testing.T) {
	lib := openTestLibrary(t)
	var statCalls, hashCalls, removeCalls atomic.Int32
	var lockObserved atomic.Bool
	checkLock := func() {
		if lib.writeMu.TryLock() {
			lib.writeMu.Unlock()
			return
		}
		lockObserved.Store(true)
	}
	originalStat, originalHash, originalRemove := libraryStat, hashMediaFile, removeThumbnailFile
	t.Cleanup(func() {
		libraryStat, hashMediaFile, removeThumbnailFile = originalStat, originalHash, originalRemove
	})
	libraryStat = func(path string) (os.FileInfo, error) {
		statCalls.Add(1)
		checkLock()
		return os.Stat(path)
	}
	hashMediaFile = func(ctx context.Context, path string) (string, error) {
		hashCalls.Add(1)
		checkLock()
		return hashFileContext(ctx, path)
	}
	removeThumbnailFile = func(path string) error {
		removeCalls.Add(1)
		checkLock()
		return nil
	}
	if err := os.WriteFile(filepath.Join(lib.Paths.Root, "a.png"), []byte("one-file"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := lib.RunScan(scanOptions{}); err != nil {
		t.Fatal(err)
	}
	lib.DeletePrefix("a.png")
	source := &lockCheckingReadSeeker{reader: bytes.NewReader([]byte("import-source")), check: checkLock}
	if _, err := lib.ImportFile(source, "imported", "b.png", time.Time{}); err != nil {
		t.Fatal(err)
	}
	if statCalls.Load() == 0 || hashCalls.Load() == 0 || removeCalls.Load() == 0 {
		t.Fatalf("hooks not called: stat=%d hash=%d remove=%d", statCalls.Load(), hashCalls.Load(), removeCalls.Load())
	}
	if lockObserved.Load() {
		t.Fatal("media stat, hash, or thumbnail removal observed writeMu held")
	}
}

func TestCleanupIndexPreservesReimportedFile(t *testing.T) {
	lib := openTestLibrary(t)
	path := filepath.Join(lib.Paths.Root, "a.png")
	if err := os.WriteFile(path, []byte("first"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := lib.UpsertFile(path, "", false); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	original := libraryStat
	defer func() { libraryStat = original }()
	var fresh *UpsertResult
	libraryStat = func(p string) (os.FileInfo, error) {
		info, err := original(p)
		if p == path && os.IsNotExist(err) {
			if e := os.WriteFile(p, []byte("second"), 0600); e != nil {
				t.Fatal(e)
			}
			var e error
			fresh, e = lib.UpsertFile(p, "", false)
			if e != nil {
				t.Fatal(e)
			}
		}
		return info, err
	}
	stats, err := lib.CleanupIndex()
	if err != nil || fresh == nil {
		t.Fatalf("replacement missing: %v", err)
	}
	stored, err := lib.DB.LoadAll()
	if got, ok := lib.Index.HashByLocation("a.png"); !ok || got != fresh.Hash || stats.Removed != 0 || err != nil || len(stored) != 1 || stored[0].ID != fresh.Hash {
		t.Fatalf("cleanup removed fresh import: index=%q db=%d stats=%+v err=%v", got, len(stored), stats, err)
	}
}

func TestFullScanReconcilesConcurrentUnrelatedWrite(t *testing.T) {
	lib := openTestLibrary(t)
	a := filepath.Join(lib.Paths.Root, "a.png")
	b := filepath.Join(lib.Paths.Root, "b.png")
	if err := os.WriteFile(a, []byte("aaaa"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := lib.UpsertFile(a, "", false); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(a)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(a, []byte("xxxx"), 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.Chtimes(a, info.ModTime(), info.ModTime()); err != nil {
		t.Fatal(err)
	}
	expected, err := HashFile(a)
	if err != nil {
		t.Fatal(err)
	}
	lib.setQueueOverflow()
	original := hashMediaFile
	defer func() { hashMediaFile = original }()
	var once sync.Once
	hashMediaFile = func(ctx context.Context, p string) (string, error) {
		h, e := original(ctx, p)
		if p == a {
			once.Do(func() {
				if !lib.QueueOverflowed() {
					t.Error("cleared overflow before completing reconciliation")
				}
				if err := os.WriteFile(b, []byte("bbbb"), 0600); err != nil {
					t.Error(err)
					return
				}
				if _, err := lib.UpsertFile(b, "", false); err != nil {
					t.Error(err)
				}
			})
		}
		return h, e
	}
	if err := lib.RunScan(scanOptions{Full: true}); err != nil {
		t.Fatal(err)
	}
	if got, _ := lib.Index.HashByLocation("a.png"); got != expected {
		t.Fatalf("stale scan reported success: expected %q, got %q", expected, got)
	}
	if _, ok := lib.Index.HashByLocation("b.png"); !ok || lib.QueueOverflowed() {
		t.Fatal("unrelated write lost or recovery incomplete")
	}
}

func TestRepeatedScanConflictDefersFullScanWithoutClearingOverflow(t *testing.T) {
	lib := openTestLibrary(t)
	path := filepath.Join(lib.Paths.Root, "photo.png")
	if err := os.WriteFile(path, []byte("a"), 0600); err != nil {
		t.Fatal(err)
	}
	lib.setQueueOverflow()
	original := hashMediaFile
	defer func() { hashMediaFile = original }()
	hashMediaFile = func(ctx context.Context, p string) (string, error) {
		h, err := original(ctx, p)
		lib.locationGeneration.Add(1)
		return h, err
	}
	if err := lib.RunScan(scanOptions{Full: true}); err != errScanSuperseded {
		t.Fatalf("stale scan status: %v", err)
	}
	if !lib.QueueOverflowed() || lib.LastScanStats() != nil || lib.scanRetry == nil || !lib.scanRetry.Full {
		t.Fatal("lost overflow recovery")
	}
	hashMediaFile = original
	lib.retryInterruptedScan()
	waitForCondition(t, 3*time.Second, func() bool { return lib.SchedulerMetrics().Queues[QueueIndex].Completed == 1 })
	if _, ok := lib.Index.HashByLocation("photo.png"); !ok || lib.QueueOverflowed() {
		t.Fatal("deferred scan did not reconcile")
	}
}
