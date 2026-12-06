package bridge

import (
	"bytes"
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/colonelpanic8/google-messages-multidevice-bridge/internal/provider"
	"github.com/colonelpanic8/google-messages-multidevice-bridge/internal/store"
	"go.mau.fi/mautrix-gmessages/pkg/libgm"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

func TestProviderMessagesPersistButTypingDoesNot(t *testing.T) {
	s, err := store.Open(filepath.Join(t.TempDir(), "bridge.db"), bytes.Repeat([]byte{1}, 32))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	b := New(s)
	sub, unsubscribe := b.Hub.Subscribe()
	defer unsubscribe()
	b.Handle(&libgm.WrappedMessage{Message: &gmproto.Message{MessageID: "m1"}})
	b.Handle(&gmproto.TypingData{ConversationID: "c1"})
	select {
	case e := <-sub.Live:
		if e.Type != "typing" || e.EntityID != "c1" {
			t.Fatalf("typing: %+v", e)
		}
	default:
		t.Fatal("typing not forwarded")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := b.Run(ctx, true, nil, nil); err != nil {
		t.Fatal(err)
	}
	items, err := s.Events(0, 100)
	if err != nil || len(items) != 1 || items[0].Type != "message" {
		t.Fatalf("stored events: %+v %v", items, err)
	}
}

func TestUpdatesWithoutEntityIDAreDroppedNotFatal(t *testing.T) {
	b := testBridge(t)
	for _, event := range []any{
		&gmproto.Conversation{},
		&gmproto.Message{ConversationID: "c1"},
		&libgm.WrappedMessage{Message: &gmproto.Message{}},
		&libgm.WrappedMessage{Message: &gmproto.Message{}, IsOld: true},
		&gmproto.TypingData{},
	} {
		if err := b.Handle(event); err != nil {
			t.Fatalf("%T: %v", event, err)
		}
	}
	if err := b.Handle(&gmproto.Conversation{ConversationID: "c1"}); err != nil {
		t.Fatal(err)
	}
	status := b.Status()
	if b.storageErr != nil || status.State == "storage_failed" {
		t.Fatalf("storage failure: %v %s", b.storageErr, status.State)
	}
	if status.DroppedUpdates != 4 || status.LastDroppedUpdate == nil {
		t.Fatalf("dropped updates: %d %v", status.DroppedUpdates, status.LastDroppedUpdate)
	}
	if status.LastDataReceived == nil {
		t.Fatal("stored conversation did not record data received")
	}
	saved, err := b.Store.LastDataReceived()
	if err != nil || !saved.Equal(*status.LastDataReceived) {
		t.Fatalf("persisted data received %v %v", saved, err)
	}
	items, err := b.Store.Events(0, 100)
	if err != nil || len(items) != 1 || items[0].EntityID != "c1" {
		t.Fatalf("stored events: %+v %v", items, err)
	}
}

func TestInvalidRecordsAreDroppedNotStorageFailures(t *testing.T) {
	b := testBridge(t)
	invalid := provider.Snapshot{Event: store.Event{Type: "message", Data: []byte(`{}`)}}
	if err := b.persist(invalid); err != nil {
		t.Fatal(err)
	}
	if err := b.apply(invalid, 0); err != nil {
		t.Fatal(err)
	}
	status := b.Status()
	if b.storageErr != nil || status.State == "storage_failed" || status.DroppedUpdates != 2 {
		t.Fatalf("status: %v %s dropped=%d", b.storageErr, status.State, status.DroppedUpdates)
	}
}

func TestSlowSubscriberCannotBlockIngestion(t *testing.T) {
	h := NewHub()
	slow, stop := h.Subscribe()
	defer stop()
	for i := 0; i < 33; i++ {
		h.Publish(store.Event{Type: "typing"})
	}
	select {
	case <-slow.Done:
	case <-time.After(time.Second):
		t.Fatal("slow subscriber not disconnected")
	}
	fast, stopFast := h.Subscribe()
	defer stopFast()
	h.Notify()
	h.Notify()
	select {
	case <-fast.Wake:
	default:
		t.Fatal("wake missing")
	}
	h.Publish(store.Event{Type: "typing"})
	select {
	case <-fast.Live:
	default:
		t.Fatal("healthy subscriber blocked")
	}
}

func TestStoppedHandlerCannotWriteAfterDatabaseCloses(t *testing.T) {
	b := testBridge(t)
	b.closeHandler()
	if err := b.Store.Close(); err != nil {
		t.Fatal(err)
	}
	b.Handle(&gmproto.Message{MessageID: "late"})
	select {
	case err := <-b.fatal:
		t.Fatalf("late callback touched storage: %v", err)
	default:
	}
}
