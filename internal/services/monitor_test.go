package services

import (
	"encoding/json"
	"net/netip"
	"strings"
	"testing"
	"time"

	"chuan/internal/database"
)

func TestMonitorKeepsLatestFileAttempt(t *testing.T) {
	ws := NewWebRTCService()
	ws.Ops = testOps(t)
	code := ws.CreateTypedRoom("file_transfer")
	sender := &WebRTCClient{ID: "a", Room: code, Role: "sender", ProtocolVersion: 2}
	receiver := &WebRTCClient{ID: "b", Room: code, Role: "receiver", ProtocolVersion: 2}
	for _, peer := range []*WebRTCClient{sender, receiver} {
		if _, err := ws.registerClient(code, peer); err != nil {
			t.Fatal(err)
		}
	}
	report := func(id string, start, bytes int64, done bool) {
		ws.monitor(receiver, map[string]any{
			"route": "p2p-lan", "id": id, "maskedName": "测****例.zip",
			"start": start, "bytes": bytes, "total": 100, "speed": 4, "done": done,
		})
	}
	row := func() Progress {
		t.Helper()
		room := ws.GetActiveRoomList()[0]
		if len(room.Transfers) != 1 || room.HasReceiver && room.Route != "p2p-direct" {
			t.Fatalf("unexpected room: %+v", room)
		}
		return room.Transfers[0]
	}
	report("file:a", 0, 1, false)
	first := row()
	report("file:b", 1, 18, false)
	report("file:c", 18, 28, false)
	report("file:d", 28, 73, false)
	report("file:d", 28, 70, false)
	report("file:b", 1, 100, true)
	ws.monitor(receiver, map[string]any{"route": "p2p-direct", "id": "file:c", "status": "failed"})
	got := row()
	if first.ID != got.ID || got.Resumes != 3 || got.Bytes != 73 || got.Status != "transferring" || got.Name != "测****例.zip" {
		t.Fatal(got)
	}
	body, err := json.Marshal(got)
	if err != nil || strings.Contains(string(body), "file:") {
		t.Fatal("exposed wire ID", err)
	}
	ws.removeClientFromRoom(code, receiver.ID)
	if row().Status != "reconnecting" || row().Speed != 0 {
		t.Fatal("disconnect should retain paused progress")
	}
	receiver = &WebRTCClient{ID: "c", Room: code, Role: "receiver", ProtocolVersion: 2}
	if _, err := ws.registerClient(code, receiver); err != nil {
		t.Fatal(err)
	}
	// The receiver rolled back to a durable checkpoint. Count the three
	// retransmitted bytes as traffic, but count the completed file only once.
	report("file:e", 70, 70, false)
	if got := row(); got.Bytes != 70 || got.Resumes != 4 || got.ID != first.ID {
		t.Fatal(got)
	}
	report("file:e", 70, 100, true)
	report("file:e", 70, 100, true)
	report("file:f", 100, 100, true)
	if row().Status != "completed" || ws.GetActiveRoomList()[0].Completed != 1 {
		t.Fatal("completion was not idempotent")
	}
	u, err := database.History(ws.Ops.db, time.Now(), 1)
	if err != nil || u[0].Files != 1 || u[0].FileBytes != 100 || u[0].RTCBytes != 103 {
		t.Fatalf("unexpected usage %v, %v", u, err)
	}
	report("another:a", 0, 20, false)
	if len(ws.GetActiveRoomList()[0].Transfers) != 2 {
		t.Fatal("different files with matching sizes must remain separate")
	}
}

func TestMonitorStatusAndExpiry(t *testing.T) {
	room := WebRTCRoom{kind: "file_transfer", progress: map[string]Progress{}}
	now := time.Now()
	v := monitorReport{ID: "doc:a", Name: "private.pdf", Total: 100, Bytes: 40, Speed: 2}
	room.recordProgress(v, now)
	p := room.progress["doc"]
	if p.Name != "" {
		t.Fatal("unmasked name accepted")
	}
	if got, visible := p.visibleAt(now.Add(9 * time.Second)); !visible || got.Status != "paused" || got.Speed != 0 {
		t.Fatal(got)
	}
	if _, visible := p.visibleAt(now.Add(time.Minute)); visible {
		t.Fatal("idle transfer did not expire")
	}
	v.Bytes = 60
	room.recordProgress(v, now.Add(2*time.Minute))
	p = room.progress["doc"]
	if p.Bytes != 60 || p.Status != "transferring" || p.Resumes != 0 {
		t.Fatal(p)
	}
	room.recordProgress(monitorReport{ID: v.ID, Status: "failed"}, p.Updated)
	got := room.progress["doc"]
	if got.Status != "failed" || got.Speed != 0 || got.Bytes != 60 {
		t.Fatal(got)
	}
	v.ID = "doc:b"
	v.Start = 60
	room.recordProgress(v, p.Updated)
	if got := room.progress["doc"]; got.Status != "transferring" || got.Resumes != 1 {
		t.Fatal(got)
	}
	v.Bytes, v.Done = 100, true
	room.recordProgress(v, p.Updated)
	if _, visible := room.progress["doc"].visibleAt(p.Updated.Add(12 * time.Second)); visible {
		t.Fatal("completed file still in active list")
	}
}

func TestMonitorLANRequiresLocalEvidenceFromBothPeers(t *testing.T) {
	local := networkObservation{
		directClient:       netip.MustParseAddr("192.168.1.12"),
		localServer:        netip.MustParseAddr("192.168.1.10"),
		literalRequestHost: netip.MustParseAddr("192.168.1.10"),
	}
	room := WebRTCRoom{Sender: &WebRTCClient{Network: local}, Receiver: &WebRTCClient{Network: local}}
	if room.monitorRoute("p2p-lan") != "p2p-lan" {
		t.Fatal("direct LAN clients not recognized")
	}
	room.Receiver.Network.forwarded = true
	if room.monitorRoute("p2p-lan") != "p2p-direct" {
		t.Fatal("proxy mistaken for LAN")
	}
	room.Receiver.Network = local
	room.Receiver.Network.directClient = netip.MustParseAddr("2001:db8::42")
	if room.monitorRoute("p2p-lan") != "p2p-direct" {
		t.Fatal("host candidates alone do not prove a LAN")
	}
	for _, route := range []string{"p2p-turn", "relay-lan", "relay-wan", "webrtc"} {
		if room.monitorRoute(route) != route {
			t.Fatal(route)
		}
	}
}
