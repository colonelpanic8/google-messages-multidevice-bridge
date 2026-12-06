package store

import (
	"encoding/binary"
	"time"

	bolt "go.etcd.io/bbolt"
)

var lastDataKey = []byte("last-data-received")

// MarkDataReceived records when provider data last changed the store.
func (s *Store) MarkDataReceived(t time.Time) error {
	return s.db.Update(func(tx *bolt.Tx) error {
		v := make([]byte, 8)
		binary.BigEndian.PutUint64(v, uint64(t.UnixNano()))
		return tx.Bucket([]byte("meta")).Put(lastDataKey, v)
	})
}

func (s *Store) LastDataReceived() (time.Time, error) {
	var t time.Time
	err := s.db.View(func(tx *bolt.Tx) error {
		if v := tx.Bucket([]byte("meta")).Get(lastDataKey); len(v) == 8 {
			t = time.Unix(0, int64(binary.BigEndian.Uint64(v))).UTC()
		}
		return nil
	})
	return t, err
}
