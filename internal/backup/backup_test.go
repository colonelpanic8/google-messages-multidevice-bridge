package backup

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/colonelpanic8/google-messages-multidevice-bridge/internal/store"
)

func TestWriteSnapshotsLiveStoreAndKeepsNewest(t *testing.T) {
	key := bytes.Repeat([]byte{3}, 32)
	s, err := store.Open(filepath.Join(t.TempDir(), "bridge.db"), key)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	dir := filepath.Join(t.TempDir(), "backups")
	start := time.Date(2026, 12, 1, 3, 0, 0, 0, time.UTC)
	var newest string
	for i := range 3 {
		if err := s.SaveSession([]byte{byte(i)}); err != nil {
			t.Fatal(err)
		}
		if newest, err = Write(s, dir, 2, start.Add(time.Duration(i)*time.Hour)); err != nil {
			t.Fatal(err)
		}
	}
	entries, _ := os.ReadDir(dir)
	var names []string
	for _, e := range entries {
		names = append(names, e.Name())
	}
	want := []string{"bridge-20261201T040000Z.db", "bridge-20261201T050000Z.db"}
	if len(names) != 2 || names[0] != want[0] || names[1] != want[1] {
		t.Fatalf("kept %v, want %v", names, want)
	}
	if info, err := os.Stat(newest); err != nil || info.Mode().Perm() != 0600 {
		t.Fatalf("snapshot mode: %v %v", info, err)
	}
	restored, err := store.Open(newest, key)
	if err != nil {
		t.Fatal(err)
	}
	defer restored.Close()
	if session, err := restored.Session(); err != nil || !bytes.Equal(session, []byte{2}) {
		t.Fatalf("restored session %v, %v", session, err)
	}
}

func TestUntilDueFollowsNewestSnapshot(t *testing.T) {
	dir := t.TempDir()
	s := Schedule{Dir: dir, Interval: 24 * time.Hour, Keep: 7}
	now := time.Date(2026, 12, 3, 12, 0, 0, 0, time.UTC)
	if d, err := s.untilDue(now); err != nil || d != 0 {
		t.Fatalf("empty directory: %v %v", d, err)
	}
	for _, name := range []string{"bridge-20261203T020000Z.db", "bridge-20261201T020000Z.db", "notes.db", "bridge-latest.db"} {
		if err := os.WriteFile(filepath.Join(dir, name), nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	if d, err := s.untilDue(now); err != nil || d != 14*time.Hour {
		t.Fatalf("due in %v, %v; want 14h", d, err)
	}
	if d, _ := s.untilDue(now.Add(-48 * time.Hour)); d != 24*time.Hour {
		t.Fatalf("future snapshot should cap the wait at one interval, got %v", d)
	}
	if d, _ := s.untilDue(now.Add(30 * time.Hour)); d > 0 {
		t.Fatalf("overdue snapshot should run now, got %v", d)
	}
}
