package services

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"log"
	"net/http"
	"regexp"
	"sort"
	"strings"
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

type CheckpointSave struct {
	WaitMs       int64 `json:"waitMs"`
	ElapsedMs    int64 `json:"elapsedMs"`
	DurableBytes int64 `json:"durableBytes"`
}

type Progress struct {
	Saving     *CheckpointSave              `json:"saving,omitempty"`
	Diagnostic *database.TransferDiagnostic `json:"diagnostic,omitempty"`
	LastIssue  string                       `json:"lastIssue,omitempty"`
	ID         string                       `json:"id"`
	Name       string                       `json:"name,omitempty"`
	Status     string                       `json:"status"`
	Resumes    int                          `json:"resumes"`
	Bytes      int64                        `json:"bytes"`
	Total      int64                        `json:"total"`
	Speed      int64                        `json:"speed"`
	Done       bool                         `json:"done"`
	Updated    time.Time                    `json:"updated"`

	attempt string // Wire ID (file:generation), never exposed to the dashboard.
}

// Only publish the receiver's selected pair. Never forward raw RTC stats,
// candidate strings, IPs, ports or ICE server URLs to the dashboard.
type MonitorICE struct {
	Local       string   `json:"local"`
	Remote      string   `json:"remote"`
	Protocol    string   `json:"protocol,omitempty"`
	RTT         *float64 `json:"rttMs,omitempty"`
	PrivatePair bool     `json:"privatePair,omitempty"`
}

func validCandidateType(kind string) bool {
	switch kind {
	case "host", "srflx", "prflx", "relay":
		return true
	}
	return false
}

func (ice *MonitorICE) validFor(route string) bool {
	if ice == nil || !validCandidateType(ice.Local) || !validCandidateType(ice.Remote) ||
		(ice.Protocol != "udp" && ice.Protocol != "tcp" && ice.Protocol != "") ||
		(ice.RTT != nil && (*ice.RTT < 0 || *ice.RTT > 120000)) {
		return false
	}
	if ice.Local == "relay" || ice.Remote == "relay" {
		return route == "p2p-turn"
	}
	return route == "p2p-direct" || route == "p2p-lan"
}

type monitorReport struct {
	CheckpointWaitMs int64       `json:"checkpointWaitMs"`
	ResumeKind       string      `json:"resumeKind"`
	WaitMs           int64       `json:"waitMs"`
	CheckpointMs     int64       `json:"checkpointMs"`
	DurableBytes     *int64      `json:"durableBytes"`
	Issue            string      `json:"issue,omitempty"`
	ICE              *MonitorICE `json:"ice,omitempty"`
	Active           bool        `json:"active"`
	Route            string      `json:"route"`
	ID               string      `json:"id"`
	Name             string      `json:"maskedName"`
	Status           string      `json:"status"`
	Resume           *bool       `json:"resume"`
	Start            int64       `json:"start"`
	Bytes            int64       `json:"bytes"`
	Total            int64       `json:"total"`
	Speed            int64       `json:"speed"`
	Done             bool        `json:"done"`
}

var monitorIDPattern = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}(:[a-zA-Z0-9_-]{1,128})?$`)
var legacyMaskedNamePattern = regexp.MustCompile(`^[^*/\\\p{C}]{0,2}\*{1,4}[^*/\\\p{C}]{0,2}(\.[a-zA-Z0-9]{1,8})?$`)

const monitorIdle = 8 * time.Second

// A host/host UDP pair alone is only a hint (e.g. public IPv6). Require
// independent local observations from both peers to claim a LAN connection.
func (room *WebRTCRoom) monitorRoute(route string) string {
	switch route {
	case "p2p-lan":
		if !isDirectLocalObservation(room.Sender.Network) || !isDirectLocalObservation(room.Receiver.Network) {
			return "p2p-direct"
		}
	case "p2p-direct", "p2p-turn", "webrtc", "relay-lan", "relay-wan", "relay", "unknown":
	default:
		return ""
	}
	return route
}

type progressUpdate struct {
	database.Usage
	diagnostic *database.TransferDiagnostic
	total      int64
}

func diagnosticTime(ms int64) int64 {
	if ms < 0 || ms > 3600000 {
		return 0
	}
	return ms
}

func (room *WebRTCRoom) recordProgress(v monitorReport, now time.Time) progressUpdate {
	var usage progressUpdate
	if room.kind != "file_transfer" || !monitorIDPattern.MatchString(v.ID) {
		return usage
	}
	fileID, _, _ := strings.Cut(v.ID, ":")
	p, exists := room.progress[fileID]
	if !exists {
		p, exists = room.pausedFiles.get(fileID)
	}
	if !exists {
		if marker, ok := room.finishedFiles.get(fileID); ok {
			p, exists = Progress{Done: true, Total: marker.total, attempt: marker.attempt}, true
		}
	}
	if v.Status == "failed" || v.Status == "reconnecting" {
		if exists && !p.Done && p.Status != "failed" && p.Status != v.Status && p.attempt == v.ID {
			room.lastActivity = now
			p.Status, p.Speed, p.Updated = v.Status, 0, now
			p.Saving = nil
			// Never publish arbitrary client errors (they may contain paths or filenames).
			p.Diagnostic = nil
			switch v.Issue {
			case "send-timeout", "ack-timeout", "integrity", "retry-limit", "sender-abort", "receive-failed", "recovery-failed",
				"queue-full", "frame-send", "file-read", "channel-closed", "receive-write", "checkpoint-save", "checkpoint-reopen", "resume-rejected":
				p.LastIssue = v.Issue
				// The interruption can arrive between two one-second reports.
				offset := p.Bytes
				if v.Bytes > offset && v.Bytes <= p.Total {
					if !strings.HasPrefix(v.Route, "relay") {
						usage.Day, usage.RTCBytes = database.Day(now), v.Bytes-offset
					}
					offset = v.Bytes
					p.Bytes = offset
				}
				d := &database.TransferDiagnostic{Transfer: p.ID, Issue: v.Issue, Offset: offset, Route: v.Route,
					WaitMs: diagnosticTime(v.WaitMs), CheckpointMs: diagnosticTime(v.CheckpointMs)}
				if v.DurableBytes != nil && *v.DurableBytes >= 0 && *v.DurableBytes <= offset {
					d.DurableBytes = v.DurableBytes
				}
				if v.ICE != nil {
					d.RTT = v.ICE.RTT
				}
				p.Diagnostic, usage.diagnostic, usage.total = d, d, p.Total
			default:
				p.LastIssue = ""
			}
			room.storeProgress(fileID, p, now)
		}
		return usage
	}
	if v.Status != "" || v.Total > 1<<50 || v.Start < 0 || v.Bytes < v.Start || v.Bytes > v.Total || v.Speed < 0 || v.Done && v.Bytes != v.Total {
		return usage
	}
	if _, retired := room.retiredAttempts.get(v.ID); retired || exists && p.Total != v.Total {
		return usage
	}

	offset := v.Start
	if p.attempt == v.ID {
		// Reopening finishes at the same offset. Accept that transition once,
		// without counting the bytes again or renewing duplicate save notices.
		reopened := p.Saving != nil && v.CheckpointWaitMs == 0
		if p.Done || p.Status == "failed" || v.Bytes < p.Bytes || (v.Bytes == p.Bytes && !v.Done && !reopened) {
			return usage
		}
		offset = max(offset, p.Bytes)
	} else {
		if exists {
			// A completed file can be downloaded again, but a replayed
			// completion or a completion-only resume must not count twice.
			if p.Done && (v.Resume == nil || *v.Resume || v.Bytes != 0 || v.Done) {
				return usage
			}
			room.retiredAttempts.remember(p.attempt, struct{}{}, now)
		}
		if !exists || p.Done || (v.Resume != nil && !*v.Resume) {
			p = Progress{ID: newMonitorID(), Total: v.Total}
			if v.Start > 0 || v.Resume != nil && *v.Resume {
				p.Resumes = 1
			}
		} else {
			p.Resumes++
		}
		if v.Resume != nil && *v.Resume {
			kind := v.ResumeKind
			switch kind {
			case "live", "disk", "receipt":
			default:
				kind = "unknown"
			}
			d := database.TransferDiagnostic{Transfer: p.ID, Offset: p.Bytes, Route: v.Route, Issue: p.LastIssue}
			if !exists {
				d.Offset = v.Start
			}
			if v.ICE != nil {
				d.RTT = v.ICE.RTT
			}
			// Only link an interruption from the immediately preceding attempt.
			if p.Diagnostic != nil && p.Diagnostic.Start == nil {
				d = *p.Diagnostic
			} else if p.Status != "reconnecting" && p.Status != "failed" {
				d.Issue = ""
				p.LastIssue = ""
			}
			start := v.Start
			d.Start, d.ResumeKind = &start, kind
			p.Diagnostic, usage.diagnostic, usage.total = &d, &d, p.Total
		}
		p.attempt = v.ID
	}
	if v.Name != "" {
		// Older clients exposed up to two characters at each end.
		masked := MaskFileName(v.Name)
		if masked == v.Name || legacyMaskedNamePattern.MatchString(v.Name) {
			p.Name = masked
		}
	}
	room.lastActivity = now
	p.Bytes, p.Speed, p.Done, p.Updated = v.Bytes, v.Speed, v.Done, now
	p.Status = "transferring"
	p.Saving = nil
	if !v.Done && v.Bytes < v.Total && v.CheckpointWaitMs >= 60000 && v.CheckpointWaitMs <= 600000 &&
		v.DurableBytes != nil && *v.DurableBytes >= 0 && *v.DurableBytes < v.Bytes {
		p.Saving = &CheckpointSave{WaitMs: v.CheckpointWaitMs, DurableBytes: *v.DurableBytes}
		p.Speed = 0
	}
	usage.Day = database.Day(now)
	if v.Done {
		room.completedFiles++
		p.Status, p.Speed, p.LastIssue = "completed", 0, ""
		usage.Files, usage.FileBytes = 1, v.Total
	}
	room.route, room.ice = v.Route, v.ICE
	if !strings.HasPrefix(v.Route, "relay") {
		usage.RTCBytes = v.Bytes - offset
	}
	room.storeProgress(fileID, p, now)
	return usage
}

func (p Progress) activeAt(now time.Time) bool {
	age := now.Sub(p.Updated)
	return p.Status == "transferring" && (age <= monitorIdle || p.Saving != nil && age.Milliseconds() < p.Saving.WaitMs)
}

func (p Progress) visibleAt(now time.Time) (Progress, bool) {
	age := now.Sub(p.Updated)
	switch p.Status {
	case "completed":
		return p, age < 12*time.Second
	case "failed":
		return p, age < time.Minute
	}
	if p.Saving != nil {
		if p.activeAt(now) {
			saving := *p.Saving
			saving.ElapsedMs = max(0, age.Milliseconds())
			p.Saving = &saving
			return p, true
		}
		age -= time.Duration(p.Saving.WaitMs) * time.Millisecond
		p.Saving, p.Status = nil, "paused"
	}
	if age > monitorIdle {
		p.Status, p.Speed = "paused", 0
	}
	return p, age < time.Minute
}

func (ws *WebRTCService) monitor(client *WebRTCClient, payload any) {
	data, err := json.Marshal(payload)
	if err != nil || len(data) > 1024 {
		return
	}
	var v monitorReport
	if json.Unmarshal(data, &v) != nil {
		return
	}
	ws.roomsMux.Lock()
	room := ws.rooms[client.Room]
	if room == nil || room.Receiver == nil || room.Sender == nil ||
		(room.Receiver != client && (room.Sender != client || v.ID != "")) {
		ws.roomsMux.Unlock()
		return
	}
	if !v.ICE.validFor(v.Route) {
		v.ICE = nil
	}
	v.Route = room.monitorRoute(v.Route)
	if v.Route == "" {
		ws.roomsMux.Unlock()
		return
	}
	if v.ID == "" {
		// Data-channel sends and live screen tracks update dashboard activity only.
		// Neither these nor route heartbeats can advance file progress.
		if v.Active {
			room.lastActivity = time.Now()
			room.lastData = room.lastActivity
		}
		if room.Receiver == client {
			room.route, room.ice = v.Route, v.ICE
		}
		ws.roomsMux.Unlock()
		return
	}
	u := room.recordProgress(v, time.Now())
	code := room.Code
	ws.roomsMux.Unlock()
	if u.diagnostic != nil && ws.Ops != nil {
		if err := database.RecordTransferDiagnostic(ws.Ops.db, code, u.total, *u.diagnostic); err != nil {
			log.Print(err)
		}
	}
	if u.Files+u.RTCBytes > 0 && ws.Ops != nil {
		if err := database.AddUsage(ws.Ops.db, u.Usage); err != nil {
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
	ws.closeRoomConnections(room, 4003, "管理员已关闭房间")
	return true
}

func (ws *WebRTCService) closeRoomConnections(room *WebRTCRoom, code int, reason string) {
	if ws.relay != nil {
		ws.relay.disconnectRoom(room.Code)
	}
	for _, c := range []*WebRTCClient{room.Sender, room.Receiver} {
		if c != nil && c.Connection != nil {
			_ = c.Connection.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason), time.Now().Add(time.Second))
			_ = c.Connection.Close()
		}
	}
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
	now := time.Now()
	rooms := make([]RoomInfo, 0, len(ws.rooms))
	for _, room := range ws.rooms {
		last := room.activityAt()
		row := RoomInfo{
			ID: room.monitorID, Code: maskRoomCode(room.Code), Kind: room.kind, Route: room.route,
			HasSender: room.Sender != nil, HasReceiver: room.Receiver != nil,
			CreatedAt: room.CreatedAt,
			Status:    room.status(now), LastActivity: last,
		}
		if !room.ExpiresAt.IsZero() {
			deadline := room.ExpiresAt
			row.ExpiresAt = &deadline
		}
		if room.Sender != nil {
			row.SenderIP = room.Sender.IP
		}
		if room.Receiver != nil {
			row.ReceiverIP = room.Receiver.IP
		}
		if room.Sender != nil && room.Receiver != nil {
			row.Egress = publicEgressRelation(room.Sender.Network, room.Receiver.Network)
			row.ICE = room.ice
			if ice := row.ICE; ice != nil && row.Route == "p2p-direct" {
				switch {
				case ice.Local == "host" && ice.Remote == "host" && ice.Protocol == "udp" && (ice.PrivatePair || row.Egress == "same"):
					row.Route = "p2p-likely-lan"
				case row.Egress == "same" && (ice.Local == "srflx" || ice.Remote == "srflx" || ice.Local == "prflx" || ice.Remote == "prflx"):
					row.Route = "p2p-possible-hairpin"
				}
			}
		}
		row.Completed = room.completedFiles
		for _, progress := range room.progress {
			if visible, ok := progress.visibleAt(now); ok {
				row.Transfers = append(row.Transfers, visible)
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
