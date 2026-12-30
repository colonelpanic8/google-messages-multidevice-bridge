package store

import (
	"bytes"
	"cmp"
	"encoding/binary"
	"encoding/json"
	"errors"
	"slices"
	"time"

	"github.com/colonelpanic8/google-messages-multidevice-bridge/internal/model"
	bolt "go.etcd.io/bbolt"
)

var ErrConflict = errors.New("idempotency key already used for a different request")
var ErrNotFound = errors.New("record not found")

// HistoryWatermark tracks observations, including identical live snapshots.
// It is intentionally separate from the public durable-event cursor.
func (s *Store) HistoryWatermark() (uint64, error) {
	var n uint64
	err := s.db.View(func(tx *bolt.Tx) error { n = tx.Bucket([]byte("versions")).Sequence(); return nil })
	return n, err
}
func (s *Store) Watermark() (uint64, error) {
	var n uint64
	err := s.db.View(func(tx *bolt.Tx) error { n = tx.Bucket([]byte("events")).Sequence(); return nil })
	return n, err
}
func (s *Store) Latest(kind string) ([]json.RawMessage, error) {
	result, _, err := s.Snapshot(kind)
	return result, err
}

// EachLatest visits the latest record of every entity of a kind without holding
// them all in memory, and returns the event watermark they were read at. visit
// must not write to the store or keep the record, whose buffer is reused.
func (s *Store) EachLatest(kind string, visit func(json.RawMessage) error) (uint64, error) {
	var watermark uint64
	err := s.db.View(func(tx *bolt.Tx) error {
		watermark = tx.Bucket([]byte("events")).Sequence()
		c := tx.Bucket([]byte("latest")).Cursor()
		prefix := []byte(kind + ":")
		var buffer []byte
		for k, v := c.Seek(prefix); k != nil && bytes.HasPrefix(k, prefix); k, v = c.Next() {
			plain, err := s.decryptInto(buffer, v, string(k))
			if err != nil {
				return err
			}
			buffer = plain
			if err = visit(plain); err != nil {
				return err
			}
		}
		return nil
	})
	return watermark, err
}

// queuedBucket names the outbox and history records waiting for a worker, so
// polling for work does not read every operation ever made.
const queuedBucket = "queued"

func indexQueued(tx *bolt.Tx, key, data []byte) error {
	var record struct {
		State string `json:"state"`
	}
	if err := json.Unmarshal(data, &record); err != nil {
		return err
	}
	if record.State == "queued" {
		return tx.Bucket([]byte(queuedBucket)).Put(key, []byte{})
	}
	return tx.Bucket([]byte(queuedBucket)).Delete(key)
}

// rebuildQueuedIndex runs at every open: a version without the index may have
// written since, and a queued message missing from it would never be sent.
func (s *Store) rebuildQueuedIndex(tx *bolt.Tx) error {
	if tx.Bucket([]byte(queuedBucket)) != nil {
		if err := tx.DeleteBucket([]byte(queuedBucket)); err != nil {
			return err
		}
	}
	if _, err := tx.CreateBucket([]byte(queuedBucket)); err != nil {
		return err
	}
	for _, kind := range []string{"history:", "outbox:"} {
		prefix := []byte(kind)
		c := tx.Bucket([]byte("latest")).Cursor()
		for k, v := c.Seek(prefix); k != nil && bytes.HasPrefix(k, prefix); k, v = c.Next() {
			plain, err := s.decrypt(v, string(k))
			if err != nil {
				return err
			}
			if err = indexQueued(tx, k, plain); err != nil {
				return err
			}
		}
	}
	return nil
}

// Queued returns the outbox or history records waiting to be worked on.
func (s *Store) Queued(kind string) ([]json.RawMessage, error) {
	var result []json.RawMessage
	err := s.db.View(func(tx *bolt.Tx) error {
		latest := tx.Bucket([]byte("latest"))
		c := tx.Bucket([]byte(queuedBucket)).Cursor()
		prefix := []byte(kind + ":")
		for k, _ := c.Seek(prefix); k != nil && bytes.HasPrefix(k, prefix); k, _ = c.Next() {
			plain, err := s.decrypt(latest.Get(k), string(k))
			if err != nil {
				return err
			}
			result = append(result, plain)
		}
		return nil
	})
	return result, err
}
func (s *Store) Record(kind, id string) (json.RawMessage, error) {
	return s.get("latest", kind+":"+id)
}
func recordContext(bucket, key string) string {
	if bucket == "latest" {
		return key
	}
	return bucket + ":" + key
}
func (s *Store) get(bucket, key string) ([]byte, error) {
	var result []byte
	err := s.db.View(func(tx *bolt.Tx) error {
		v := tx.Bucket([]byte(bucket)).Get([]byte(key))
		if v == nil {
			return ErrNotFound
		}
		var err error
		result, err = s.decrypt(v, recordContext(bucket, key))
		return err
	})
	return result, err
}
func (s *Store) PutPrivate(id string, data []byte) error { return s.put("private", id, data) }
func (s *Store) Private(id string) ([]byte, error)       { return s.get("private", id) }
func (s *Store) Media(id string) ([]byte, error)         { return s.get("media", id) }
func (s *Store) PutMedia(id string, data []byte) error   { return s.put("media", id, data) }
func (s *Store) put(bucket, key string, data []byte) error {
	return s.db.Update(func(tx *bolt.Tx) error {
		return tx.Bucket([]byte(bucket)).Put([]byte(key), s.encrypt(data, recordContext(bucket, key)))
	})
}
func (s *Store) readOutbox(tx *bolt.Tx, key []byte) (model.Outbox, error) {
	var o model.Outbox
	v := tx.Bucket([]byte("outbox")).Get(key)
	if v == nil {
		return o, ErrNotFound
	}
	p, err := s.decrypt(v, "outbox:"+string(key))
	if err != nil {
		return o, err
	}
	err = json.Unmarshal(p, &o)
	return o, err
}
func (s *Store) writeOutbox(tx *bolt.Tx, o model.Outbox) error {
	data, err := json.Marshal(o)
	if err != nil {
		return err
	}
	if err = tx.Bucket([]byte("outbox")).Put([]byte(o.ID), s.encrypt(data, "outbox:"+o.ID)); err != nil {
		return err
	}
	_, err = s.appendTx(tx, Event{Type: "outbox", EntityID: o.ID, Data: data})
	return err
}
func (s *Store) Enqueue(id, transactionID string, req model.SendRequest) (model.Outbox, bool, error) {
	var o model.Outbox
	created := false
	err := s.db.Update(func(tx *bolt.Tx) error {
		var err error
		o, err = s.readOutbox(tx, []byte(id))
		if err == nil {
			if !o.Request.Equal(req) {
				return ErrConflict
			}
			return nil
		}
		if !errors.Is(err, ErrNotFound) {
			return err
		}
		now := time.Now().UTC()
		o = model.Outbox{Schema: model.Schema, SessionEpoch: epoch(tx), ID: id, Request: req, TransactionID: transactionID, State: "queued", Created: now, Updated: now}
		created = true
		if err := tx.Bucket([]byte("outbox-txn")).Put([]byte(transactionID), []byte(id)); err != nil {
			return err
		}
		return s.writeOutbox(tx, o)
	})
	return o, created, err
}

// Claim commits sending before any provider operation. Only queued records are eligible.
func (s *Store) Claim() (*model.Outbox, error) {
	var result *model.Outbox
	err := s.db.Update(func(tx *bolt.Tx) error {
		c := tx.Bucket([]byte("outbox")).Cursor()
		var oldest *model.Outbox
		for k, _ := c.First(); k != nil; k, _ = c.Next() {
			o, err := s.readOutbox(tx, k)
			if err != nil {
				return err
			}
			if o.State == "queued" && (oldest == nil || o.Created.Before(oldest.Created)) {
				oldest = &o
			}
		}
		if oldest == nil {
			return nil
		}
		oldest.State, oldest.Updated = "sending", time.Now().UTC()
		if err := s.writeOutbox(tx, *oldest); err != nil {
			return err
		}
		result = oldest
		return nil
	})
	return result, err
}
func (s *Store) Finish(id, state, detail string) error {
	if state != "accepted" && state != "rejected" && state != "ambiguous" {
		return errors.New("invalid send result state")
	}
	return s.db.Update(func(tx *bolt.Tx) error {
		o, err := s.readOutbox(tx, []byte(id))
		if err != nil {
			return err
		}
		if o.State != "sending" {
			return nil
		} // A matching echo may already have arrived.
		o.State, o.Detail, o.Updated = state, detail, time.Now().UTC()
		return s.writeOutbox(tx, o)
	})
}
func (s *Store) RecoverSending() error {
	return s.db.Update(func(tx *bolt.Tx) error {
		var records []model.Outbox
		err := tx.Bucket([]byte("outbox")).ForEach(func(k, v []byte) error {
			o, err := s.readOutbox(tx, k)
			if err != nil {
				return err
			}
			if err := tx.Bucket([]byte("outbox-txn")).Put([]byte(o.TransactionID), []byte(o.ID)); err != nil {
				return err
			}
			if o.State == "sending" {
				o.State = "ambiguous"
				o.Detail = "Service stopped during send; inspect phone before sending again"
				o.Updated = time.Now().UTC()
				records = append(records, o)
			}
			return nil
		})
		if err != nil {
			return err
		}
		for _, o := range records {
			if err := s.writeOutbox(tx, o); err != nil {
				return err
			}
		}
		return nil
	})
}
func (s *Store) confirmSendTx(tx *bolt.Tx, m model.Message) (bool, error) {
	if m.TransactionID == "" || m.ID == "" {
		return false, nil
	}
	id := tx.Bucket([]byte("outbox-txn")).Get([]byte(m.TransactionID))
	if id == nil {
		return false, nil
	}
	o, err := s.readOutbox(tx, id)
	if err != nil {
		return false, err
	}
	if o.SessionEpoch != epoch(tx) || (o.Request.Kind != "" && o.Request.Kind != "message") || o.Request.ConversationID != m.ConversationID || o.State == "queued" || o.State == "canceled" || o.State == "confirmed" {
		return false, nil
	}
	o.State, o.MessageID, o.Detail, o.Updated = "confirmed", m.ID, "Observed in Google history; see message status for delivery", time.Now().UTC()
	return true, s.writeOutbox(tx, o)
}
func (s *Store) Outbox(id string) (model.Outbox, error) {
	var o model.Outbox
	err := s.db.View(func(tx *bolt.Tx) error { var err error; o, err = s.readOutbox(tx, []byte(id)); return err })
	return o, err
}
func (s *Store) CancelQueued(id string) (model.Outbox, error) {
	var o model.Outbox
	err := s.db.Update(func(tx *bolt.Tx) error {
		var err error
		o, err = s.readOutbox(tx, []byte(id))
		if err != nil {
			return err
		}
		if o.State == "canceled" {
			return nil
		}
		if o.State != "queued" {
			return ErrConflict
		}
		o.State, o.Updated = "canceled", time.Now().UTC()
		return s.writeOutbox(tx, o)
	})
	return o, err
}

// Snapshot and its cursor are from one read transaction. Clients apply events
// after this cursor to avoid missing updates while loading their initial view.
func (s *Store) Snapshot(kind string) ([]json.RawMessage, uint64, error) {
	result := make([]json.RawMessage, 0)
	var watermark uint64
	err := s.db.View(func(tx *bolt.Tx) error {
		watermark = tx.Bucket([]byte("events")).Sequence()
		c := tx.Bucket([]byte("latest")).Cursor()
		prefix := []byte(kind + ":")
		for k, v := c.Seek(prefix); k != nil && bytes.HasPrefix(k, prefix); k, v = c.Next() {
			plain, err := s.decrypt(v, string(k))
			if err != nil {
				return err
			}
			result = append(result, plain)
		}
		return nil
	})
	return result, watermark, err
}

// Snapshot records annotated with whether they belong to the current pairing.
type SnapshotRecord struct {
	Data    json.RawMessage
	Current bool
}

func entityCurrentTx(tx *bolt.Tx, kind, id string) bool {
	currentEpoch := epoch(tx)
	if currentEpoch == 0 {
		return true
	}
	b := tx.Bucket([]byte("entity-epochs"))
	if b == nil {
		return false
	}
	v := b.Get([]byte(kind + ":" + id))
	return len(v) == 8 && binary.BigEndian.Uint64(v) == currentEpoch
}

// SnapshotCurrent is Snapshot plus the per-record pairing check, all from one
// read transaction.
func (s *Store) SnapshotCurrent(kind string) ([]SnapshotRecord, uint64, error) {
	result := make([]SnapshotRecord, 0)
	var watermark uint64
	err := s.db.View(func(tx *bolt.Tx) error {
		watermark = tx.Bucket([]byte("events")).Sequence()
		c := tx.Bucket([]byte("latest")).Cursor()
		prefix := []byte(kind + ":")
		for k, v := c.Seek(prefix); k != nil && bytes.HasPrefix(k, prefix); k, v = c.Next() {
			plain, err := s.decrypt(v, string(k))
			if err != nil {
				return err
			}
			result = append(result, SnapshotRecord{Data: plain, Current: entityCurrentTx(tx, kind, string(k[len(prefix):]))})
		}
		return nil
	})
	return result, watermark, err
}

const messageIndexBucket = "message-conversations"

func messageIndexKey(conversationID, messageID string) []byte {
	return []byte(conversationID + "\x00" + messageID)
}

// indexMessage files a message under its conversation. The entry holds the
// message's encrypted time, so a page can be ordered without decoding every
// message in the conversation. previous is the snapshot being replaced, if any:
// the phone occasionally moves a message to another conversation.
func (s *Store) indexMessage(tx *bolt.Tx, data, previous []byte) error {
	type header struct {
		ID             string    `json:"id"`
		ConversationID string    `json:"conversation_id"`
		Time           time.Time `json:"time"`
	}
	var m, old header
	if err := json.Unmarshal(data, &m); err != nil {
		return err
	}
	if m.ID == "" || m.ConversationID == "" {
		return nil
	}
	if previous != nil && json.Unmarshal(previous, &old) == nil && old.ConversationID != "" && old.ConversationID != m.ConversationID {
		if err := tx.Bucket([]byte(messageIndexBucket)).Delete(messageIndexKey(old.ConversationID, m.ID)); err != nil {
			return err
		}
	}
	key := messageIndexKey(m.ConversationID, m.ID)
	value := make([]byte, 12)
	binary.BigEndian.PutUint64(value, uint64(m.Time.Unix()))
	binary.BigEndian.PutUint32(value[8:], uint32(m.Time.Nanosecond()))
	return tx.Bucket([]byte(messageIndexBucket)).Put(key, s.encrypt(value, recordContext(messageIndexBucket, string(key))))
}

// ensureMessageIndex completes the conversation index for stores written by
// versions that had no index or left the time out of it. Entries without a time
// are filed again from their messages, which drops those left behind in a
// conversation the message has since moved out of.
func (s *Store) ensureMessageIndex(tx *bolt.Tx) error {
	latest := tx.Bucket([]byte("latest"))
	index := tx.Bucket([]byte(messageIndexBucket))
	var missing []string
	if index != nil {
		var untimed [][]byte
		if err := index.ForEach(func(k, v []byte) error {
			if len(v) == 0 {
				_, id, _ := bytes.Cut(k, []byte{0})
				missing = append(missing, "message:"+string(id))
				untimed = append(untimed, bytes.Clone(k))
			}
			return nil
		}); err != nil {
			return err
		}
		for _, k := range untimed {
			if err := index.Delete(k); err != nil {
				return err
			}
		}
	} else {
		if _, err := tx.CreateBucket([]byte(messageIndexBucket)); err != nil {
			return err
		}
		c := latest.Cursor()
		prefix := []byte("message:")
		for k, _ := c.Seek(prefix); k != nil && bytes.HasPrefix(k, prefix); k, _ = c.Next() {
			missing = append(missing, string(k))
		}
	}
	for _, key := range missing {
		v := latest.Get([]byte(key))
		if v == nil {
			continue
		}
		plain, err := s.decrypt(v, key)
		if err != nil {
			return err
		}
		if err := s.indexMessage(tx, plain, nil); err != nil {
			return err
		}
	}
	return nil
}

// MessageQuery selects stored messages. Empty fields select everything.
type MessageQuery struct {
	ConversationID string
	// Before is the ID of the message to continue after, towards older ones.
	Before string
	Since  time.Time
}

// WalkMessages visits matching messages newest first, decrypting each only as
// it is reached, until visit returns false. It returns the event watermark they
// were read at, or ErrNotFound for an unknown Before. visit must not write to
// the store or keep the record's data, whose buffer is reused.
func (s *Store) WalkMessages(q MessageQuery, visit func(SnapshotRecord) (bool, error)) (uint64, error) {
	type entry struct {
		id      []byte
		seconds int64
		nanos   uint32
	}
	var watermark uint64
	err := s.db.View(func(tx *bolt.Tx) error {
		watermark = tx.Bucket([]byte("events")).Sequence()
		var prefix, buffer []byte
		if q.ConversationID != "" {
			prefix = messageIndexKey(q.ConversationID, "")
		}
		var entries []entry
		c := tx.Bucket([]byte(messageIndexBucket)).Cursor()
		for k, v := c.Seek(prefix); k != nil && bytes.HasPrefix(k, prefix); k, v = c.Next() {
			at, err := s.decryptInto(buffer, v, recordContext(messageIndexBucket, string(k)))
			if err != nil {
				return err
			}
			buffer = at
			seconds, nanos := int64(binary.BigEndian.Uint64(at)), binary.BigEndian.Uint32(at[8:])
			if !q.Since.IsZero() && time.Unix(seconds, int64(nanos)).Before(q.Since) {
				continue
			}
			_, id, _ := bytes.Cut(k, []byte{0})
			entries = append(entries, entry{id, seconds, nanos})
		}
		slices.SortFunc(entries, func(a, b entry) int {
			return cmp.Or(cmp.Compare(b.seconds, a.seconds), cmp.Compare(b.nanos, a.nanos), bytes.Compare(b.id, a.id))
		})
		if q.Before != "" {
			at := slices.IndexFunc(entries, func(e entry) bool { return string(e.id) == q.Before })
			if at < 0 {
				return ErrNotFound
			}
			entries = entries[at+1:]
		}
		latest := tx.Bucket([]byte("latest"))
		for _, e := range entries {
			key := "message:" + string(e.id)
			v := latest.Get([]byte(key))
			if v == nil {
				continue
			}
			plain, err := s.decryptInto(buffer, v, key)
			if err != nil {
				return err
			}
			buffer = plain
			more, err := visit(SnapshotRecord{Data: plain, Current: entityCurrentTx(tx, "message", string(e.id))})
			if err != nil || !more {
				return err
			}
		}
		return nil
	})
	return watermark, err
}

// ConversationMessages lists the stored messages of one conversation using the
// conversation index rather than scanning every message.
func (s *Store) ConversationMessages(conversationID string) ([]SnapshotRecord, uint64, error) {
	result := make([]SnapshotRecord, 0)
	var watermark uint64
	err := s.db.View(func(tx *bolt.Tx) error {
		watermark = tx.Bucket([]byte("events")).Sequence()
		latest := tx.Bucket([]byte("latest"))
		c := tx.Bucket([]byte(messageIndexBucket)).Cursor()
		prefix := messageIndexKey(conversationID, "")
		for k, _ := c.Seek(prefix); k != nil && bytes.HasPrefix(k, prefix); k, _ = c.Next() {
			id := string(k[len(prefix):])
			key := "message:" + id
			v := latest.Get([]byte(key))
			if v == nil {
				continue
			}
			plain, err := s.decrypt(v, key)
			if err != nil {
				return err
			}
			result = append(result, SnapshotRecord{Data: plain, Current: entityCurrentTx(tx, "message", id)})
		}
		return nil
	})
	return result, watermark, err
}

// ClaimQueued is the mutation boundary after read-only provider preparation.
func (s *Store) ClaimQueued(id string) (model.Outbox, error) {
	var o model.Outbox
	err := s.db.Update(func(tx *bolt.Tx) error {
		var err error
		o, err = s.readOutbox(tx, []byte(id))
		if err != nil {
			return err
		}
		if o.State != "queued" {
			return ErrConflict
		}
		o.State, o.Updated = "sending", time.Now().UTC()
		return s.writeOutbox(tx, o)
	})
	return o, err
}
func (s *Store) RejectQueued(id, detail string) error {
	return s.db.Update(func(tx *bolt.Tx) error {
		o, err := s.readOutbox(tx, []byte(id))
		if err != nil {
			return err
		}
		if o.State != "queued" {
			return ErrConflict
		}
		o.State, o.Detail, o.Updated = "rejected", detail, time.Now().UTC()
		return s.writeOutbox(tx, o)
	})
}
