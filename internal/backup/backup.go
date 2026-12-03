// Package backup keeps rotating, point-in-time copies of the live database.
package backup

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

const (
	prefix      = "bridge-"
	suffix      = ".db"
	stampLayout = "20060102T150405Z"
)

type Source interface {
	Backup(io.Writer) error
}

type Schedule struct {
	Dir      string
	Interval time.Duration
	Keep     int
}

func (s Schedule) Validate() error {
	if s.Dir == "" {
		return errors.New("backup directory is empty")
	}
	if s.Interval < time.Minute {
		return errors.New("backup interval must be at least 1m")
	}
	if s.Keep < 1 {
		return errors.New("backup keep count must be at least 1")
	}
	return nil
}

// Run writes a snapshot whenever the newest one in the directory is at least
// one interval old, so restarts neither skip nor repeat a due backup.
func Run(ctx context.Context, src Source, s Schedule, logf func(string, ...any)) {
	for {
		delay, err := s.untilDue(time.Now())
		if err == nil && delay <= 0 {
			var path string
			if path, err = Write(src, s.Dir, s.Keep, time.Now()); err == nil {
				logf("database snapshot written to %s", path)
				continue
			}
		}
		if err != nil {
			logf("database snapshot failed: %v", err)
			delay = min(s.Interval, time.Hour)
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}

func (s Schedule) untilDue(now time.Time) (time.Duration, error) {
	snapshots, err := list(s.Dir)
	if err != nil || len(snapshots) == 0 {
		return 0, err
	}
	newest, _ := stamp(snapshots[len(snapshots)-1])
	return min(newest.Add(s.Interval).Sub(now), s.Interval), nil
}

// Write stores a snapshot named for now in dir, then deletes all but the
// newest keep snapshots.
func Write(src Source, dir string, keep int, now time.Time) (string, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return "", err
	}
	name := prefix + now.UTC().Format(stampLayout) + suffix
	tmp, err := os.CreateTemp(dir, "."+name+".*.part")
	if err != nil {
		return "", err
	}
	defer os.Remove(tmp.Name())
	if err := src.Backup(tmp); err != nil {
		tmp.Close()
		return "", err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return "", err
	}
	if err := tmp.Close(); err != nil {
		return "", err
	}
	path := filepath.Join(dir, name)
	if err := os.Rename(tmp.Name(), path); err != nil {
		return "", err
	}
	if d, err := os.Open(dir); err == nil {
		_ = d.Sync()
		d.Close()
	}
	if err := prune(dir, keep); err != nil {
		return path, fmt.Errorf("prune old snapshots: %w", err)
	}
	return path, nil
}

func prune(dir string, keep int) error {
	snapshots, err := list(dir)
	if err != nil {
		return err
	}
	for _, name := range snapshots[:max(len(snapshots)-keep, 0)] {
		if err := os.Remove(filepath.Join(dir, name)); err != nil {
			return err
		}
	}
	return nil
}

// list returns snapshot names oldest first; the timestamp layout sorts lexically.
func list(dir string) ([]string, error) {
	entries, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var names []string
	for _, e := range entries {
		if _, ok := stamp(e.Name()); ok && e.Type().IsRegular() {
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)
	return names, nil
}

func stamp(name string) (time.Time, bool) {
	if !strings.HasPrefix(name, prefix) || !strings.HasSuffix(name, suffix) {
		return time.Time{}, false
	}
	t, err := time.Parse(stampLayout, strings.TrimSuffix(strings.TrimPrefix(name, prefix), suffix))
	return t, err == nil
}
