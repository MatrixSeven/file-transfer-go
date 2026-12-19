package services

import (
	"container/list"
	"sort"
	"time"
)

// Keep only recent deduplication keys and inactive file checkpoints. These
// indexes never gate new transfers. A flood of completed files cannot evict
// a paused large file. Callers hold roomsMux for all mutations.
const (
	monitorHistoryLimit = 8192
	monitorHistoryTTL   = 24 * time.Hour
)

type completionMarker struct {
	attempt string
	total   int64
}

type monitorCache[T any] struct {
	index map[string]*list.Element
	order list.List
}

type monitorEntry[T any] struct {
	key   string
	value T
	at    time.Time
}

func (c *monitorCache[T]) get(key string) (T, bool) {
	if item := c.index[key]; item != nil {
		return item.Value.(monitorEntry[T]).value, true
	}
	var zero T
	return zero, false
}

func (c *monitorCache[T]) remove(key string) {
	if item := c.index[key]; item != nil {
		c.order.Remove(item)
		delete(c.index, key)
	}
}

func (c *monitorCache[T]) expire(now time.Time) {
	for item := c.order.Front(); item != nil; item = c.order.Front() {
		entry := item.Value.(monitorEntry[T])
		if now.Sub(entry.at) < monitorHistoryTTL {
			break
		}
		c.remove(entry.key)
	}
	if len(c.index) == 0 {
		c.index = nil
	}
}

func (c *monitorCache[T]) remember(key string, value T, now time.Time) {
	if c.index == nil {
		c.index = make(map[string]*list.Element)
	}
	c.remove(key)
	if len(c.index) >= monitorHistoryLimit {
		c.remove(c.order.Front().Value.(monitorEntry[T]).key)
	}
	c.index[key] = c.order.PushBack(monitorEntry[T]{key, value, now})
}

func (room *WebRTCRoom) archiveProgress(id string, p Progress, now time.Time) {
	delete(room.progress, id)
	if !p.Done {
		// A long pause must not reset byte accounting or the resume count.
		room.pausedFiles.remember(id, p, now)
	}
}

// Normal sweeps follow the dashboard visibility windows. For bursts of tiny
// files, compact terminal rows early rather than rejecting new reports.
func (room *WebRTCRoom) sweepProgress(now time.Time) {
	room.nextProgressSweep = time.Time{}
	room.finishedFiles.expire(now)
	room.retiredAttempts.expire(now)
	full := len(room.progress) >= monitorHistoryLimit
	for id, p := range room.progress {
		if _, visible := p.visibleAt(now); !visible || full && (p.Done || p.Status == "failed") {
			room.archiveProgress(id, p, now)
		}
	}
	if full && len(room.progress) > monitorHistoryLimit/2 {
		// Even a room with thousands of concurrent attempts must admit new
		// progress. Keep the least recently updated half as checkpoints.
		keys := make([]string, 0, len(room.progress))
		for id := range room.progress {
			keys = append(keys, id)
		}
		sort.Slice(keys, func(i, j int) bool { return room.progress[keys[i]].Updated.Before(room.progress[keys[j]].Updated) })
		for _, id := range keys[:len(keys)/2] {
			room.archiveProgress(id, room.progress[id], now)
		}
	}
	if len(room.progress) > 0 {
		room.nextProgressSweep = now.Add(5 * time.Second)
	} else {
		room.progress = nil
		if len(room.finishedFiles.index)+len(room.retiredAttempts.index) > 0 {
			room.nextProgressSweep = now.Add(time.Minute)
		}
	}
}

func (room *WebRTCRoom) storeProgress(id string, p Progress, now time.Time) {
	if _, live := room.progress[id]; !live && len(room.progress) >= monitorHistoryLimit {
		room.sweepProgress(now)
	}
	if p.Done {
		room.finishedFiles.remember(id, completionMarker{p.attempt, p.Total}, now)
	} else {
		room.finishedFiles.remove(id)
	}
	room.pausedFiles.remove(id)
	if room.progress == nil {
		room.progress = make(map[string]Progress)
	}
	room.progress[id] = p
	if next := now.Add(5 * time.Second); room.nextProgressSweep.IsZero() || room.nextProgressSweep.After(next) {
		room.nextProgressSweep = next
	}
}
