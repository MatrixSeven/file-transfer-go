package services

import (
	"errors"
	"fmt"
	"net"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"chuan/internal/database"
	"github.com/gorilla/websocket"
)

func TestPresenceTracksPagesWithoutCountingExtraBrowsers(t *testing.T) {
	o := testOps(t)
	post := func(fields string) {
		t.Helper()
		w := httptest.NewRecorder()
		o.Presence(w, httptest.NewRequest("POST", "/api/presence", strings.NewReader(`{"id":"0123456789abcdef",`+fields+`}`)))
		if w.Code != 204 {
			t.Fatal(w.Code)
		}
	}
	post(`"tab":"aaaaaaaaaaaaaaaa","seq":1,"view":true,"hidden":true`)
	post(`"tab":"bbbbbbbbbbbbbbbb","seq":1,"view":true,"hidden":false`)
	if counts := o.prune(time.Now()); counts != (presenceCounts{foreground: 1}) {
		t.Fatal(counts)
	}
	post(`"tab":"bbbbbbbbbbbbbbbb","seq":3,"leave":true`)
	post(`"tab":"bbbbbbbbbbbbbbbb","seq":2,"hidden":false`)
	snapshot, err := o.Snapshot(1)
	if err != nil || snapshot["online"] != 0 || snapshot["foreground"] != 0 || snapshot["background"] != 1 {
		t.Fatal(snapshot, err)
	}
	post(`"tab":"aaaaaaaaaaaaaaaa","seq":2,"leave":true`)
	if o.prune(time.Now()) != (presenceCounts{}) {
		t.Fatal("last page left")
	}
	post(`"tab":"bbbbbbbbbbbbbbbb","seq":4,"hidden":false`) // pageshow from back-forward cache
	if o.prune(time.Now()).foreground != 1 || o.prune(time.Now().Add(66*time.Second)) != (presenceCounts{}) {
		t.Fatal("incorrect restore or heartbeat expiry")
	}
	rows, err := database.History(o.db, time.Now(), 1)
	if err != nil || rows[0].Views != 2 || rows[0].Visitors != 1 {
		t.Fatal(rows, err)
	}
}

func TestOnlineRequiresVisiblePage(t *testing.T) {
	o := testOps(t)
	post := func(id, seq int, state string) {
		t.Helper()
		body := fmt.Sprintf(`{"id":"browser-%08d","seq":%d,%s}`, id, seq, state)
		w := httptest.NewRecorder()
		o.Presence(w, httptest.NewRequest("POST", "/api/presence", strings.NewReader(body)))
		if w.Code != 204 {
			t.Fatal(w.Code)
		}
	}
	const visible = `"tab":"aaaaaaaaaaaaaaaa","hidden":false`
	const hidden = `"tab":"aaaaaaaaaaaaaaaa","hidden":true`
	for i := 0; i < 5; i++ {
		post(i, 1, visible)
	}
	for i := 5; i < 29; i++ {
		post(i, 1, hidden)
	}
	post(29, 1, `"view":false`)
	post(30, 1, `"tab":"aaaaaaaaaaaaaaaa"`)
	post(31, 1, `"hidden":false`)
	stats, err := o.Snapshot(1)
	if err != nil || stats["online"] != 5 || stats["foreground"] != 5 || stats["background"] != 24 || stats["unknown"] != 3 {
		t.Fatal(stats, err)
	}
	post(0, 3, hidden)
	post(0, 2, visible) // delayed before the visibility change
	if got := o.prune(time.Now()).foreground; got != 4 {
		t.Fatal(got)
	}
	post(5, 2, visible)
	post(5, 3, hidden)
	post(5, 4, visible)
	rows, err := database.History(o.db, time.Now(), 1)
	if err != nil || rows[0].Visitors != 6 || rows[0].Views != 0 {
		t.Fatal(rows, err)
	}
}

func TestHeartbeatPongsAndSilentPeer(t *testing.T) {
	server, peer := newSignalingWebSocketPair(t)
	stop := startHeartbeat(server, 15*time.Millisecond, 250*time.Millisecond)
	defer stop()
	// A real WebSocket reader automatically answers pings for longer than
	// one deadline, then goes silent without sending a close frame.
	go func() {
		_ = peer.SetReadDeadline(time.Now().Add(450 * time.Millisecond))
		_, _, _ = peer.ReadMessage()
	}()
	started := time.Now()
	_, _, err := server.ReadMessage()
	var timeout net.Error
	if !errors.As(err, &timeout) || !timeout.Timeout() || time.Since(started) < 500*time.Millisecond {
		t.Fatalf("expected a timeout only after pongs stopped, got %v after %v", err, time.Since(started))
	}
}

func TestRoomDeadlines(t *testing.T) {
	for _, tc := range []struct {
		name  string
		first string
		leave string
	}{
		{"never-connected", "", ""},
		{"sender-alone", "sender", ""},
		{"receiver-alone", "receiver", ""},
		{"sender-left", "sender", "sender"},
		{"receiver-left", "sender", "receiver"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ws := &WebRTCService{rooms: make(map[string]*WebRTCRoom)}
			code := ws.CreateNewRoom()
			r := ws.rooms[code]
			join := func(role string) {
				t.Helper()
				if _, err := ws.registerClient(code, &WebRTCClient{ID: role, Role: role, ProtocolVersion: 2}); err != nil {
					t.Fatal(err)
				}
			}
			expiry := r.CreatedAt.Add(time.Minute)
			if tc.first != "" {
				join(tc.first)
				if tc.leave != "" {
					// Pair just before the original deadline. Neither the old
					// deadline nor the age of the room may end a live pair.
					r.ExpiresAt = time.Now().Add(time.Second)
					join("receiver")
					ws.cleanupRooms(time.Now().Add(24 * time.Hour))
					if ws.rooms[code] != r || !r.ExpiresAt.IsZero() {
						t.Fatal("both peers online must cancel the deadline")
					}
					ws.removeClientFromRoom(code, tc.leave)
				}
				expiry = r.lastActivity.Add(30 * time.Minute)
				r.lastActivity = expiry.Add(-time.Second)
				r.lastRelay.Store(expiry.Add(-time.Second).UnixNano())
			}
			ws.cleanupRooms(expiry.Add(-time.Nanosecond))
			if ws.rooms[code] != r || !r.ExpiresAt.Equal(expiry) {
				t.Fatal("incorrect grace period")
			}
			ws.cleanupRooms(expiry)
			if ws.rooms[code] != nil {
				t.Fatal("room survived deadline")
			}
		})
	}
}

func TestWaitingSenderReceivesTimeoutAndRoomIsReleased(t *testing.T) {
	prepareWebSocketTestDatabase(t)
	ws, url := startWebSocketTestServer(t, "ABC123")
	a := dialWebSocketTestClient(t, url, "ABC123", "sender", "2")
	readSignalingTestMessage(t, a)
	row := ws.GetActiveRoomList()[0]
	if row.ExpiresAt == nil {
		t.Fatal("waiting sender missing deadline")
	}
	ws.cleanupRooms(*row.ExpiresAt)
	_, _, err := a.ReadMessage()
	var closed *websocket.CloseError
	if !errors.As(err, &closed) || closed.Code != 4004 || closed.Text != "房间超时已清理" {
		t.Fatalf("unexpected close: %v", err)
	}
	if ws.roomByCode("ABC123") != nil || ws.GetActiveRoomStats()["online"] != 0 {
		t.Fatal("expired room still online")
	}
}

func TestSenderGraceExpiresAndClosesReceiver(t *testing.T) {
	prepareWebSocketTestDatabase(t)
	ws, url := startWebSocketTestServer(t, "ABC123")
	a := dialWebSocketTestClient(t, url, "ABC123", "sender", "2")
	readSignalingTestMessage(t, a)
	b := dialWebSocketTestClient(t, url, "ABC123", "receiver", "2")
	readSignalingTestMessage(t, b)
	for _, want := range []string{"peer-joined", "network-hint"} {
		if m, _ := readSignalingTestMessage(t, a); m.Type != want {
			t.Fatal(m.Type)
		}
	}
	readSignalingTestMessage(t, b)
	a.Close()
	if m, _ := readSignalingTestMessage(t, b); m.Type != "disconnection" {
		t.Fatal(m.Type)
	}

	// After the deadline but before the next cleanup tick, no late join can revive the room.
	ws.roomsMux.Lock()
	ws.rooms["ABC123"].ExpiresAt = time.Now().Add(-time.Millisecond)
	ws.roomsMux.Unlock()
	late := dialWebSocketTestClient(t, url, "ABC123", "sender", "2")
	if m, _ := readSignalingTestMessage(t, late); m.Code != signalingErrorRoomExpired {
		t.Fatal(m.Code)
	}
	ws.cleanupRooms(time.Now())
	_, _, err := b.ReadMessage()
	if !websocket.IsCloseError(err, 4004) || ws.GetActiveRoomStats()["online"] != 0 {
		t.Fatalf("receiver still connected after grace: %v", err)
	}
}

func TestLastPeerReleasesRoomImmediately(t *testing.T) {
	for _, roles := range [][]string{{"sender"}, {"sender", "receiver"}, {"receiver", "sender"}} {
		ws := &WebRTCService{rooms: make(map[string]*WebRTCRoom)}
		code := ws.CreateNewRoom()
		for _, role := range roles {
			if _, err := ws.registerClient(code, &WebRTCClient{ID: role, Role: role, ProtocolVersion: 2}); err != nil {
				t.Fatal(err)
			}
		}
		for _, role := range roles {
			ws.removeClientFromRoom(code, role)
		}
		if ws.rooms[code] != nil {
			t.Fatal("last socket left", roles)
		}
	}
}

func TestSenderResumeAndExplicitClose(t *testing.T) {
	prepareWebSocketTestDatabase(t)
	ws, url := startWebSocketTestServer(t, "ABC123")
	read := func(c *websocket.Conn, want string) signalingTestMessage {
		t.Helper()
		m, _ := readSignalingTestMessage(t, c)
		if m.Type != want {
			t.Fatalf("want %s, got %s", want, m.Type)
		}
		return m
	}
	a := dialWebSocketTestClient(t, url, "ABC123", "sender", "2")
	first := read(a, "session-ready").Payload
	b := dialWebSocketTestClient(t, url, "ABC123", "receiver", "2")
	if first.ResumeToken == "" || first.ResumeToken == first.RelayToken || read(b, "session-ready").Payload.ResumeToken != "" {
		t.Fatal("bad credential scope")
	}
	read(a, "peer-joined")
	read(a, "network-hint")
	read(b, "network-hint")
	if err := b.WriteJSON(map[string]string{"type": "room-close"}); err != nil {
		t.Fatal(err)
	}
	a.Close()
	read(b, "disconnection")
	if ws.CloseSenderRoom("ABC123", "wrong") || ws.GetActiveRoomList()[0].Status != "reconnecting" {
		t.Fatal("wrong room owner or status")
	}
	imposter := dialWebSocketTestClient(t, url, "ABC123", "sender", "2")
	if read(imposter, "error").Code != "invalid-resume" {
		t.Fatal("code alone reclaimed sender")
	}
	resume := func(token string) *websocket.Conn {
		c, _, err := websocket.DefaultDialer.Dial(url+"?code=ABC123&role=sender&protocol=2&resume=1", nil)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { c.Close() })
		c.SetReadDeadline(time.Now().Add(2 * time.Second))
		if err := c.WriteJSON(map[string]string{"type": "sender-resume", "token": token}); err != nil {
			t.Fatal(err)
		}
		return c
	}
	if read(resume(first.RelayToken), "error").Code != "invalid-resume" {
		t.Fatal("relay credential reclaimed sender")
	}
	c := resume(first.ResumeToken)
	if read(c, "session-ready").Payload.RelayToken == first.RelayToken {
		t.Fatal("reused relay access")
	}
	read(b, "peer-joined")
	read(c, "peer-joined")
	read(b, "network-hint")
	read(c, "network-hint")
	ws.cleanupRooms(time.Now().Add(24 * time.Hour))
	if err := c.WriteJSON(map[string]string{"type": "room-close"}); err != nil {
		t.Fatal(err)
	}
	_, _, err := b.ReadMessage()
	if !websocket.IsCloseError(err, 4005) || ws.roomByCode("ABC123") != nil {
		t.Fatalf("explicit close failed: %v", err)
	}
}

func TestConnectedRoomProtectsLargeTransferAndResume(t *testing.T) {
	ws := &WebRTCService{rooms: make(map[string]*WebRTCRoom)}
	code := ws.CreateNewRoom()
	r := ws.rooms[code]
	join := func(id, role string) *WebRTCClient {
		c := &WebRTCClient{ID: id, Role: role, Room: code, ProtocolVersion: 2}
		if _, err := ws.registerClient(code, c); err != nil {
			t.Fatal(err)
		}
		return c
	}
	status := func(want string) {
		t.Helper()
		list := ws.GetActiveRoomList()
		if len(list) != 1 || list[0].Status != want {
			t.Fatalf("want %s, got %+v", want, list)
		}
	}
	sender := join("a", "sender")
	status("waiting")
	receiver := join("b", "receiver")
	status("idle")
	// One file spanning hours, with gaps far longer than the monitor's
	// visibility window. No dependence on page-presence heartbeats.
	now := time.Now()
	r.CreatedAt = now.Add(-5 * time.Hour)
	v := monitorReport{Route: "p2p-direct", ID: "large:a", Total: 32 << 30}
	for i := 12; i >= 0; i-- {
		v.Bytes += 1 << 30
		at := now.Add(-time.Duration(i) * 20 * time.Minute)
		r.recordProgress(v, at)
		if i > 0 {
			// Advance through the gap before the next report, never past the last one.
			ws.cleanupRooms(at.Add(19 * time.Minute))
		}
		if ws.rooms[code] != r {
			t.Fatal("long transfer was expired")
		}
	}
	status("transferring")
	if ws.GetActiveRoomStats()["active"] != 1 {
		t.Fatal("missing active room")
	}
	ws.removeClientFromRoom(code, receiver.ID)
	status("disconnected")
	ws.cleanupRooms(r.lastActivity.Add(29 * time.Minute))
	status("disconnected")
	row := ws.GetActiveRoomList()[0]
	if row.ExpiresAt == nil || !row.ExpiresAt.Equal(r.lastActivity.Add(30*time.Minute)) || !row.HasSender || row.HasReceiver || ws.GetActiveRoomStats()["online"] != 1 {
		t.Fatal("receiver loss must give the sender a fresh 30 minute window")
	}
	receiver = join("c", "receiver")
	if !r.ExpiresAt.IsZero() {
		t.Fatal("receiver rejoin did not cancel timeout")
	}
	v.ID = "large:b"
	v.Start = v.Bytes
	ws.monitor(receiver, v)
	if r.progress["large"].Resumes != 1 || r.progress["large"].Bytes != v.Start {
		t.Fatal("checkpoint lost")
	}
	v.Bytes, v.Done = v.Total, true
	ws.monitor(receiver, v)
	status("idle")
	if r.completedFiles != 1 || ws.GetActiveRoomStats()["active"] != 0 {
		t.Fatal("completion not idle")
	}
	last := r.activityAt()
	ws.monitor(receiver, monitorReport{Route: "webrtc"})
	ws.monitor(sender, monitorReport{Route: "webrtc", Active: true, ID: "fake:a", Done: true})
	ws.monitor(receiver, v)
	if r.activityAt() != last {
		t.Fatal("heartbeat or duplicate completion refreshed room")
	}
	ws.cleanupRooms(last.Add(24 * time.Hour))
	if ws.rooms[code] != r {
		t.Fatal("connected pair lost idle room")
	}
}

func TestStalledProgressDoesNotExpireLiveRoom(t *testing.T) {
	ws := &WebRTCService{rooms: make(map[string]*WebRTCRoom)}
	code := ws.CreateNewRoom()
	r := ws.rooms[code]
	r.ExpiresAt = time.Time{}
	r.Sender, r.Receiver = &WebRTCClient{Room: code}, &WebRTCClient{Room: code}
	old := time.Now().Add(-time.Hour)
	v := monitorReport{Route: "webrtc", ID: "file:a", Bytes: 98, Total: 100}
	r.recordProgress(v, old)
	ws.monitor(r.Receiver, v)
	if r.activityAt() != old {
		t.Fatal("replayed progress at 98% refreshed activity")
	}
	v.Status = "reconnecting"
	r.recordProgress(v, old)
	ws.monitor(r.Receiver, v)
	if r.activityAt() != old {
		t.Fatal("duplicate reconnect status refreshed activity")
	}
	ws.monitor(r.Sender, monitorReport{Route: "webrtc", Active: true})
	ws.cleanupRooms(time.Now())
	checkpoint, ok := r.pausedFiles.get("file")
	if ws.rooms[code] == nil || !ok || checkpoint.Updated != old || checkpoint.Bytes != 98 {
		t.Fatal("data must renew room without updating progress")
	}
	ws.cleanupRooms(time.Now().Add(time.Hour))
	if ws.rooms[code] != r || r.status(time.Now()) != "idle" {
		t.Fatal("stale progress is not an active transfer")
	}
}

func TestRelayPacingAndLastPeerClosesBothSockets(t *testing.T) {
	o := testOps(t)
	rs, url := startRelayWebSocketTestServer(t, "ABC123", "left", "right")
	ws := rs.webrtcService
	ws.Ops = o
	o.Apply(Policy{Rate: 1024})
	a, b := dialRelayPair(t, url, "ABC123", "left", "right")
	r := ws.roomByCode("ABC123")
	o.pace.Lock()
	if err := a.WriteMessage(websocket.TextMessage, []byte(`{"type":"chat-text"}`)); err != nil {
		o.pace.Unlock()
		t.Fatal(err)
	}
	deadline := time.Now().Add(time.Second)
	for r.relayInFlight.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	ws.cleanupRooms(time.Now().Add(time.Hour))
	o.pace.Unlock()
	if _, _, err := b.ReadMessage(); err != nil {
		t.Fatal("paced frame interrupted", err)
	}
	deadline = time.Now().Add(time.Second)
	for r.relayInFlight.Load() > 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if r.lastRelay.Load() == 0 {
		t.Fatal("missing relay activity")
	}
	ws.removeClientFromRoom("ABC123", "signaling-sender")
	ws.removeClientFromRoom("ABC123", "signaling-receiver")
	if ws.RelayCount() != 0 || ws.roomByCode("ABC123") != nil {
		t.Fatal("orphan relay survived")
	}
	for _, c := range []*websocket.Conn{a, b} {
		_, _, err := c.ReadMessage()
		var timeout net.Error
		if err == nil || (errors.As(err, &timeout) && timeout.Timeout()) {
			t.Fatal("server should close both clients", err)
		}
	}
}

func TestReceiverSignalingLossFreesOldRelaySlot(t *testing.T) {
	prepareRelayWebSocketTestDatabase(t, "0")
	rs, url := startRelayWebSocketTestServer(t, "ABC123", "left", "right")
	a, b := dialRelayPair(t, url, "ABC123", "left", "right")
	ws := rs.webrtcService
	ws.removeClientFromRoom("ABC123", "signaling-receiver")
	replacement := &WebRTCClient{ID: "new", Room: "ABC123", Role: "receiver", ProtocolVersion: 2, RelayToken: "another"}
	if _, err := ws.registerClient("ABC123", replacement); err != nil {
		t.Fatal(err)
	}
	c := dialRelayWebSocketTestClient(t, url, "ABC123", "receiver", "2", replacement.RelayToken)
	assertRelayMessageType(t, c, "relay-ready")
	assertRelayMessageType(t, a, "relay-peer-joined")
	if _, _, err := b.ReadMessage(); err == nil {
		t.Fatal("old receiver still connected")
	}
	if err := a.WriteMessage(websocket.TextMessage, []byte(`{"type":"chat-text"}`)); err != nil {
		t.Fatal(err)
	}
	if _, data, err := c.ReadMessage(); err != nil || string(data) != `{"type":"chat-text"}` {
		t.Fatal("replacement receiver could not receive", err)
	}
}

func TestAdminClosesBothSignalingSockets(t *testing.T) {
	prepareWebSocketTestDatabase(t)
	ws, url := startWebSocketTestServer(t, "ABC123")
	ws.rooms["ABC123"].monitorID = newMonitorID()
	sender := dialWebSocketTestClient(t, url, "ABC123", "sender", "2")
	readSignalingTestMessage(t, sender)
	receiver := dialWebSocketTestClient(t, url, "ABC123", "receiver", "2")
	readSignalingTestMessage(t, receiver)
	readSignalingTestMessage(t, sender) // peer-joined
	readSignalingTestMessage(t, sender) // network-hint
	readSignalingTestMessage(t, receiver)
	if !ws.CloseRoom(ws.GetActiveRoomList()[0].ID) || ws.roomByCode("ABC123") != nil {
		t.Fatal("room still active after admin close")
	}
	for _, client := range []*websocket.Conn{sender, receiver} {
		_, _, err := client.ReadMessage()
		if !websocket.IsCloseError(err, 4003) {
			t.Fatalf("missing terminal admin close: %v", err)
		}
	}
}
