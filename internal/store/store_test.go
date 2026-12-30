package store

import (
	"bytes"
	"encoding/json"
	"errors"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/colonelpanic8/google-messages-multidevice-bridge/internal/model"
	bolt "go.etcd.io/bbolt"
)

func TestRecoveryEncryptionAndDeduplication(t *testing.T) {
	path := filepath.Join(t.TempDir(), "bridge.db")
	key := bytes.Repeat([]byte{7}, 32)
	s, err := Open(path, key)
	if err != nil {
		t.Fatal(err)
	}
	secret := []byte(`{"cookie":"private-session-cookie"}`)
	if err := s.SaveSession(secret); err != nil {
		t.Fatal(err)
	}
	a := Event{Type: "message", EntityID: "m1", Data: json.RawMessage(`{"body":"private-message-body","read":false}`)}
	for i, want := range []bool{true, false} {
		added, err := s.Append(a)
		if err != nil || added != want {
			t.Fatalf("append %d: %v, %v", i, added, err)
		}
	}
	b := a
	b.Data = json.RawMessage(`{"body":"private-message-body","read":true}`)
	if added, err := s.Append(b); !added || err != nil {
		t.Fatalf("changed status: %v %v", added, err)
	}
	if added, err := s.Append(a); !added || err != nil {
		t.Fatalf("return to prior state: %v %v", added, err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	file, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, text := range []string{"private-session-cookie", "private-message-body"} {
		if bytes.Contains(file, []byte(text)) {
			t.Fatalf("plaintext leaked: %s", text)
		}
	}
	if wrong, err := Open(path, bytes.Repeat([]byte{8}, 32)); err == nil {
		wrong.Close()
		t.Fatal("wrong key accepted")
	}
	s, err = Open(path, key)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	loaded, err := s.Session()
	if err != nil || !bytes.Equal(secret, loaded) {
		t.Fatalf("session recovery: %s %v", loaded, err)
	}
	batch, err := s.Events(1, 1)
	if err != nil || len(batch) != 1 || batch[0].ID != 2 {
		t.Fatalf("cursor: %+v %v", batch, err)
	}
	batch, err = s.Events(2, 100)
	if err != nil || len(batch) != 1 || batch[0].ID != 3 {
		t.Fatalf("next page: %+v %v", batch, err)
	}
	batch, err = s.Events(math.MaxUint64, 10)
	if err != nil || len(batch) != 0 {
		t.Fatal("cursor overflow")
	}
}

func TestAuthenticationRejectsTampering(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "bridge.db"), bytes.Repeat([]byte{1}, 32))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	ciphertext := s.encrypt([]byte("secret"), "session")
	if _, err := s.decrypt(ciphertext, "another-record"); err == nil {
		t.Fatal("record substitution accepted")
	}
	ciphertext[len(ciphertext)-1] ^= 1
	if _, err := s.decrypt(ciphertext, "session"); err == nil {
		t.Fatal("tampered payload accepted")
	}
}

func TestConversationMessagesIndex(t *testing.T) {
	path := filepath.Join(t.TempDir(), "index.db")
	key := bytes.Repeat([]byte{7}, 32)
	s, err := Open(path, key)
	if err != nil {
		t.Fatal(err)
	}
	put := func(id, conversation string) {
		t.Helper()
		data := json.RawMessage(`{"schema":1,"id":"` + id + `","conversation_id":"` + conversation + `","text":"x"}`)
		if _, err := s.Append(Event{Type: "message", EntityID: id, Data: data}); err != nil {
			t.Fatal(err)
		}
	}
	put("a1", "a")
	put("b1", "b")
	put("a2", "a")
	if err := s.db.Update(func(tx *bolt.Tx) error { return tx.DeleteBucket([]byte(messageIndexBucket)) }); err != nil {
		t.Fatal(err)
	}
	s.Close()
	s, err = Open(path, key)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	put("a3", "a")
	records, _, err := s.ConversationMessages("a")
	if err != nil {
		t.Fatal(err)
	}
	ids := make([]string, 0, len(records))
	for _, record := range records {
		var m model.Message
		if err := json.Unmarshal(record.Data, &m); err != nil {
			t.Fatal(err)
		}
		if m.ConversationID != "a" || !record.Current {
			t.Fatalf("unexpected record %+v current=%v", m, record.Current)
		}
		ids = append(ids, m.ID)
	}
	if len(ids) != 3 {
		t.Fatalf("index rebuilt incompletely: %v", ids)
	}
	if records, _, err = s.ConversationMessages("missing"); err != nil || len(records) != 0 {
		t.Fatalf("unknown conversation: %v %v", records, err)
	}
}

func TestWalkMessages(t *testing.T) {
	path := filepath.Join(t.TempDir(), "walk.db")
	key := bytes.Repeat([]byte{7}, 32)
	s, err := Open(path, key)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { s.Close() }()
	start := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	put := func(id, conversation string, at time.Time) {
		t.Helper()
		data, _ := json.Marshal(model.Message{Schema: 1, ID: id, ConversationID: conversation, Time: at})
		if _, err := s.Append(Event{Type: "message", EntityID: id, Data: data}); err != nil {
			t.Fatal(err)
		}
	}
	walk := func(q MessageQuery, limit int) string {
		t.Helper()
		var ids []string
		if _, err := s.WalkMessages(q, func(record SnapshotRecord) (bool, error) {
			var m model.Message
			err := json.Unmarshal(record.Data, &m)
			ids = append(ids, m.ID)
			return len(ids) < limit, err
		}); err != nil {
			t.Fatal(err)
		}
		return strings.Join(ids, ",")
	}
	put("z", "a", start)
	put("m", "a", start.Add(time.Nanosecond))
	put("n", "a", start.Add(time.Nanosecond))
	put("b", "a", start.Add(time.Hour))
	put("moved", "a", start.Add(2*time.Hour))
	put("moved", "other", start.Add(2*time.Hour))
	check := func() {
		t.Helper()
		for _, test := range []struct {
			q     MessageQuery
			limit int
			want  string
		}{
			{MessageQuery{ConversationID: "a"}, 9, "b,n,m,z"},
			{MessageQuery{ConversationID: "a"}, 2, "b,n"},
			{MessageQuery{ConversationID: "a", Before: "n"}, 9, "m,z"},
			{MessageQuery{ConversationID: "other"}, 9, "moved"},
			{MessageQuery{}, 9, "moved,b,n,m,z"},
			{MessageQuery{Since: start.Add(time.Hour)}, 9, "moved,b"},
		} {
			if got := walk(test.q, test.limit); got != test.want {
				t.Errorf("%+v limit %d: got %s want %s", test.q, test.limit, got, test.want)
			}
		}
	}
	check()
	if _, err = s.WalkMessages(MessageQuery{ConversationID: "a", Before: "moved"}, nil); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unknown before: %v", err)
	}

	// Older versions wrote no times and left moved messages in both places.
	if err = s.db.Update(func(tx *bolt.Tx) error {
		index := tx.Bucket([]byte(messageIndexBucket))
		for _, k := range []string{"a\x00b", "a\x00z", "a\x00moved", "other\x00moved"} {
			if err := index.Put([]byte(k), nil); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	s.Close()
	if s, err = Open(path, key); err != nil {
		t.Fatal(err)
	}
	check()
}

func TestQueuedFollowsStateAndSurvivesOlderWriters(t *testing.T) {
	path := filepath.Join(t.TempDir(), "queued.db")
	key := bytes.Repeat([]byte{7}, 32)
	s, err := Open(path, key)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { s.Close() }()
	queued := func(kind string) int {
		t.Helper()
		records, err := s.Queued(kind)
		if err != nil {
			t.Fatal(err)
		}
		return len(records)
	}
	for _, id := range []string{"one", "two"} {
		if _, _, err = s.Enqueue(id, "txn-"+id, model.SendRequest{ConversationID: "c", Text: id}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err = s.QueueHistory(model.HistoryJob{ID: "messages:c", Kind: "messages"}, false); err != nil {
		t.Fatal(err)
	}
	if _, err = s.ClaimQueued("one"); err != nil {
		t.Fatal(err)
	}
	if queued("outbox") != 1 || queued("history") != 1 {
		t.Fatalf("queued: outbox=%d history=%d", queued("outbox"), queued("history"))
	}
	if _, err = s.PauseHistory("messages:c"); err != nil {
		t.Fatal(err)
	}
	if queued("history") != 0 {
		t.Fatal("a paused import is still queued")
	}
	if err = s.db.Update(func(tx *bolt.Tx) error {
		return tx.Bucket([]byte(queuedBucket)).Delete([]byte("outbox:two"))
	}); err != nil {
		t.Fatal(err)
	}
	s.Close()
	if s, err = Open(path, key); err != nil {
		t.Fatal(err)
	}
	if queued("outbox") != 1 {
		t.Fatal("reopening lost a queued send")
	}
}
