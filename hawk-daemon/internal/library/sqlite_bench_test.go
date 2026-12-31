package library

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

const benchmarkSQLiteItems = 1024

func benchmarkSQLiteItem(id string) *Item {
	item := newItem(id)
	item.Locations = []PathEntry{{Path: "folder/" + id + ".png", Size: 128, ModificationTime: 1234}}
	item.Tags = []string{"tag-a", "tag-b"}
	item.Categories = []string{"category-a"}
	item.Width = 64
	item.Height = 32
	return item
}

func benchmarkSQLiteItemsFrom(offset int) []*Item {
	items := make([]*Item, benchmarkSQLiteItems)
	for i := range items {
		items[i] = benchmarkSQLiteItem(fmt.Sprintf("item-%06d", offset+i))
	}
	return items
}

func benchmarkSQLiteChunks[T any](items []T, size int) [][]T {
	chunks := make([][]T, 0, (len(items)+size-1)/size)
	for start := 0; start < len(items); start += size {
		chunks = append(chunks, items[start:min(start+size, len(items))])
	}
	return chunks
}

func BenchmarkSQLiteSaveBatchSize(b *testing.B) {
	for _, size := range []int{1, 16, 64, 256, 1024} {
		b.Run(fmt.Sprintf("size=%d", size), func(b *testing.B) {
			db, err := OpenMetadataDB(filepath.Join(b.TempDir(), "metadata.db"))
			if err != nil {
				b.Fatal(err)
			}
			defer db.Close()
			items := benchmarkSQLiteItemsFrom(0)
			chunks := benchmarkSQLiteChunks(items, size)
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				for _, chunk := range chunks {
					if err := db.SaveBatch(chunk); err != nil {
						b.Fatal(err)
					}
				}
			}
		})
	}
}

func BenchmarkSQLiteDeleteBatchSize(b *testing.B) {
	for _, size := range []int{1, 16, 64, 256, 1024} {
		b.Run(fmt.Sprintf("size=%d", size), func(b *testing.B) {
			db, err := OpenMetadataDB(filepath.Join(b.TempDir(), "metadata.db"))
			if err != nil {
				b.Fatal(err)
			}
			defer db.Close()
			b.StopTimer()
			for i := 0; i < b.N; i++ {
				items := benchmarkSQLiteItemsFrom(i * benchmarkSQLiteItems)
				if err := db.SaveBatch(items); err != nil {
					b.Fatal(err)
				}
				ids := make([]string, len(items))
				for j, item := range items {
					ids[j] = item.ID
				}
				chunks := benchmarkSQLiteChunks(ids, size)
				b.StartTimer()
				for _, chunk := range chunks {
					if err := db.DeleteBatch(chunk); err != nil {
						b.Fatal(err)
					}
				}
				b.StopTimer()
			}
		})
	}
}

type deleteContentionObservation struct {
	waits  int
	waitNS int64
}

func BenchmarkDeletePrefixContention(b *testing.B) {
	for _, count := range []int{256, 1024} {
		b.Run(fmt.Sprintf("items=%d", count), func(b *testing.B) {
			dir := b.TempDir()
			root := filepath.Join(dir, "lib")
			if err := os.MkdirAll(root, 0o755); err != nil {
				b.Fatal(err)
			}
			lib, err := OpenLibrary(root, filepath.Join(dir, "cache"))
			if err != nil {
				b.Fatal(err)
			}
			defer lib.Close()
			var totalWaits, totalWaitNS int64
			b.StopTimer()
			for i := 0; i < b.N; i++ {
				items := benchmarkSQLiteItemsFrom(i * count)[:count]
				if err := lib.DB.SaveBatch(items); err != nil {
					b.Fatal(err)
				}
				lib.Index.Hydrate(items)
				stop := make(chan struct{})
				started := make(chan struct{})
				observed := make(chan deleteContentionObservation, 1)
				b.StartTimer()
				go func() {
					observation := deleteContentionObservation{}
					close(started)
					for {
						select {
						case <-stop:
							observed <- observation
							return
						default:
							start := time.Now()
							lib.lockWrite()
							observation.waitNS += time.Since(start).Nanoseconds()
							observation.waits++
							lib.unlockWrite()
							runtime.Gosched()
							time.Sleep(50 * time.Microsecond)
						}
					}
				}()
				<-started
				lib.DeletePrefix("folder")
				close(stop)
				observation := <-observed
				b.StopTimer()
				totalWaits += int64(observation.waits)
				totalWaitNS += observation.waitNS
			}
			b.ReportMetric(float64(totalWaitNS)/float64(b.N)/1000, "wait_us/op")
			b.ReportMetric(float64(totalWaits)/float64(b.N), "acquisitions/op")
		})
	}
}
