package services

import (
	"time"

	"github.com/gorilla/websocket"
)

const (
	socketPingInterval     = 30 * time.Second
	socketTimeout          = 90 * time.Second
	initialJoinTimeout     = time.Minute
	senderReconnectTimeout = 2 * time.Minute
)

// The read loop owns the read deadline and processes control frames. Only
// WriteControl may run concurrently with the application's normal writer.
func startHeartbeat(conn *websocket.Conn, interval, timeout time.Duration) func() {
	renew := func(string) error { return conn.SetReadDeadline(time.Now().Add(timeout)) }
	_ = renew("")
	conn.SetPongHandler(renew)
	stop := make(chan struct{})
	go func() {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-stop:
				return
			case <-ticker.C:
				if conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(max(signalingWriteTimeout, relayWriteTimeout)+time.Second)) != nil {
					_ = conn.Close()
					return
				}
			}
		}
	}()
	return func() { close(stop) }
}

// Called under roomsMux. Relay forwarding records activity independently to
// avoid taking a global room lock on every binary frame.
func (room *WebRTCRoom) activityAt() time.Time {
	last := room.lastActivity
	if last.IsZero() {
		last = room.CreatedAt
	}
	if ns := room.lastRelay.Load(); ns != 0 && (last.IsZero() || ns > last.UnixNano()) {
		return time.Unix(0, ns)
	}
	return last
}

// A connected sender keeps the room open, including between receiver sessions.
// WS read deadlines detect lost peers independently of transfer progress.
func (room *WebRTCRoom) expired(now time.Time) bool {
	return !room.ExpiresAt.IsZero() && !now.Before(room.ExpiresAt)
}

func (room *WebRTCRoom) status(now time.Time) string {
	if room.Sender == nil {
		if room.Receiver == nil {
			return "pending"
		}
		return "reconnecting"
	}
	if room.Receiver == nil {
		if room.receiverLeft {
			return "disconnected"
		}
		return "waiting"
	}
	if room.relayInFlight.Load() > 0 || (room.kind != "file_transfer" && !room.lastData.IsZero() && now.Sub(room.lastData) <= monitorIdle) {
		return "transferring"
	}
	for _, p := range room.progress {
		if p.Status == "transferring" && now.Sub(p.Updated) <= monitorIdle {
			return "transferring"
		}
	}
	return "idle"
}

func (ws *WebRTCService) cleanupExpiredRooms() {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for now := range ticker.C {
		ws.cleanupRooms(now)
	}
}

func (ws *WebRTCService) cleanupRooms(now time.Time) {
	ws.roomsMux.RLock()
	var candidates, sweeps []*WebRTCRoom
	for _, r := range ws.rooms {
		if r.expired(now) {
			candidates = append(candidates, r)
		} else if !r.nextProgressSweep.IsZero() && !now.Before(r.nextProgressSweep) {
			sweeps = append(sweeps, r)
		}
	}
	ws.roomsMux.RUnlock()
	// Progress is protected by roomsMux alone. A slow signaling writer
	// must not block the cleanup loop for unrelated rooms.
	for _, r := range sweeps {
		ws.roomsMux.Lock()
		if ws.rooms[r.Code] == r && !now.Before(r.nextProgressSweep) {
			r.sweepProgress(now)
		}
		ws.roomsMux.Unlock()
	}
	for _, r := range candidates {
		r.signalingMux.Lock()
		ws.roomsMux.Lock()
		expired := ws.rooms[r.Code] == r && r.expired(now)
		if expired {
			delete(ws.rooms, r.Code)
		}
		ws.roomsMux.Unlock()
		r.signalingMux.Unlock()
		if expired {
			ws.closeRoomConnections(r, 4004, "房间重连超时，请重新创建")
		}
	}
}
