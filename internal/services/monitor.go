package services

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"log"
	"net/http"
	"sort"
	"time"

	"chuan/internal/database"
	"github.com/gorilla/websocket"
)

func (ws *WebRTCService) EnableOperations() (*Operations, error) {
	o, err := NewOperations(database.DB, ws.networkConfig)
	if err == nil {
		ws.Ops = o
	}
	return o, err
}

func (ws *WebRTCService) ClientIP(r *http.Request) string {
	return requestAddress(r, ws.networkConfig).String()
}

func newMonitorID() string {
	var b [16]byte
	rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

type Progress struct {
	ID      string    `json:"id"`
	Bytes   int64     `json:"bytes"`
	Total   int64     `json:"total"`
	Speed   int64     `json:"speed"`
	Done    bool      `json:"done"`
	Updated time.Time `json:"updated"`
}

func (ws *WebRTCService) monitor(client *WebRTCClient, payload any) {
	data, err := json.Marshal(payload)
	if err != nil || len(data) > 1024 {
		return
	}
	var v struct {
		Progress
		Route string `json:"route"`
		Start int64  `json:"start"`
	}
	if json.Unmarshal(data, &v) != nil {
		return
	}
	ws.roomsMux.Lock()
	room := ws.rooms[client.Room]
	if room == nil || room.Receiver != client || room.Sender == nil {
		ws.roomsMux.Unlock()
		return
	}
	switch v.Route {
	case "p2p-lan", "p2p-direct", "p2p-turn", "webrtc", "relay-lan", "relay-wan", "relay", "unknown":
		room.route = v.Route
	default:
		ws.roomsMux.Unlock()
		return
	}
	if v.ID == "" || len(v.ID) > 256 || v.Total > 1<<50 || v.Start < 0 || v.Bytes < v.Start || v.Bytes > v.Total || v.Speed < 0 || v.Done && v.Bytes != v.Total || room.kind != "file_transfer" {
		ws.roomsMux.Unlock()
		return
	}
	prev, exists := room.progress[v.ID]
	if exists && (prev.Done || prev.Bytes > v.Bytes || prev.Total != v.Total) || !exists && len(room.progress) >= 8192 {
		ws.roomsMux.Unlock()
		return
	}
	now := time.Now()
	u := database.Usage{Day: database.Day(now)}
	if v.Done {
		u.Files = 1
		u.FileBytes = v.Total
		v.Speed = 0
	}
	if room.route != "relay" && room.route != "relay-lan" && room.route != "relay-wan" {
		u.RTCBytes = v.Bytes - max(prev.Bytes, v.Start)
	}
	v.Updated = now
	room.progress[v.ID] = v.Progress
	ws.roomsMux.Unlock()
	if u.Files+u.RTCBytes > 0 && ws.Ops != nil {
		if err := database.AddUsage(ws.Ops.db, u); err != nil {
			log.Print(err)
		}
	}
}

func (ws *WebRTCService) CloseRoom(id string) bool {
	ws.roomsMux.Lock()
	var room *WebRTCRoom
	for _, r := range ws.rooms {
		if id != "" && r.monitorID == id {
			room = r
			break
		}
	}
	if room == nil {
		ws.roomsMux.Unlock()
		return false
	}
	delete(ws.rooms, room.Code)
	ws.roomsMux.Unlock()
	if ws.relay != nil {
		ws.relay.disconnectRoom(room.Code)
	}
	for _, c := range []*WebRTCClient{room.Sender, room.Receiver} {
		if c != nil && c.Connection != nil {
			_ = c.Connection.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(4003, "管理员已关闭房间"), time.Now().Add(time.Second))
			_ = c.Connection.Close()
		}
	}
	return true
}

func (rs *RelayService) disconnectRoom(code string) {
	rs.roomsMux.Lock()
	room := rs.rooms[code]
	if room == nil {
		rs.roomsMux.Unlock()
		return
	}
	delete(rs.rooms, code)
	room.mu.Lock()
	a, b := room.Sender, room.Receiver
	room.Sender = nil
	room.Receiver = nil
	room.mu.Unlock()
	rs.roomsMux.Unlock()
	a.closeTransport()
	b.closeTransport()
}

func (ws *WebRTCService) RelayCount() int {
	if ws.relay == nil {
		return 0
	}
	ws.relay.roomsMux.RLock()
	defer ws.relay.roomsMux.RUnlock()
	return len(ws.relay.rooms)
}

func (ws *WebRTCService) GetActiveRoomList() []RoomInfo {
	ws.roomsMux.RLock()
	rooms := make([]RoomInfo, 0, len(ws.rooms))
	for _, room := range ws.rooms {
		row := RoomInfo{
			ID: room.monitorID, Code: maskRoomCode(room.Code), Kind: room.kind, Route: room.route,
			HasSender: room.Sender != nil, HasReceiver: room.Receiver != nil,
			CreatedAt: room.CreatedAt, ExpiresAt: room.ExpiresAt,
		}
		if room.Sender != nil {
			row.SenderIP = room.Sender.IP
		}
		if room.Receiver != nil {
			row.ReceiverIP = room.Receiver.IP
		}
		for _, progress := range room.progress {
			if progress.Done {
				row.Completed++
			}
			if time.Since(progress.Updated) > 5*time.Second {
				progress.Speed = 0
			}
			if !progress.Done || time.Since(progress.Updated) < 12*time.Second {
				row.Transfers = append(row.Transfers, progress)
			}
		}
		rooms = append(rooms, row)
	}
	ws.roomsMux.RUnlock()
	for _, room := range rooms {
		sort.Slice(room.Transfers, func(i, j int) bool { return room.Transfers[i].ID < room.Transfers[j].ID })
	}
	sort.Slice(rooms, func(i, j int) bool { return rooms[i].CreatedAt.After(rooms[j].CreatedAt) })
	return rooms
}
