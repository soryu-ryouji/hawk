package library

import (
	"database/sql"
	"path/filepath"
	"testing"
)

func TestSQLiteMediaMigrationAndRoundTrip(t *testing.T) {
	file := filepath.Join(t.TempDir(), "metadata.db")
	db, err := sql.Open("sqlite", file)
	if err != nil {
		t.Fatal(err)
	}
	statements := []string{
		"CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
		"INSERT INTO meta VALUES ('schema_version', '3')",
		`CREATE TABLE items (hash TEXT PRIMARY KEY, url TEXT, star INTEGER NOT NULL DEFAULT 0,
		 annotation TEXT, source_mtime INTEGER NOT NULL DEFAULT 0, width INTEGER NOT NULL DEFAULT 0,
		 height INTEGER NOT NULL DEFAULT 0, palette TEXT)`,
		"CREATE TABLE paths (hash TEXT NOT NULL, path TEXT NOT NULL, size INTEGER NOT NULL, mtime INTEGER NOT NULL, PRIMARY KEY (hash, path))",
		"INSERT INTO items (hash) VALUES ('video')",
		"INSERT INTO paths VALUES ('video', 'clip.mp4', 10, 1)",
	}
	for _, statement := range statements {
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	metadata, err := OpenMetadataDB(file)
	if err != nil {
		t.Fatal(err)
	}
	defer metadata.Close()
	var version string
	if err := metadata.db.QueryRow("SELECT value FROM meta WHERE key='schema_version'").Scan(&version); err != nil || version != "4" {
		t.Fatalf("schema version = %q, %v", version, err)
	}
	items, err := metadata.LoadAll()
	if err != nil || len(items) != 1 || items[0].Media == nil || items[0].Media.Status != MediaPending {
		t.Fatalf("migrated items = %+v, %v", items, err)
	}
	items[0].Media.Status = MediaReady
	items[0].Media.DurationMS = 4567
	items[0].Media.VideoCodec = "hevc"
	items[0].Media.HasAudio = true
	items[0].Media.AudioCodec = "aac"
	if err := metadata.Save(items[0]); err != nil {
		t.Fatal(err)
	}
	reloaded, err := metadata.LoadAll()
	if err != nil || len(reloaded) != 1 || reloaded[0].Media.DurationMS != 4567 ||
		reloaded[0].Media.VideoCodec != "hevc" || !reloaded[0].Media.HasAudio {
		t.Fatalf("round trip = %+v, %v", reloaded, err)
	}
}
