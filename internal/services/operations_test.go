package services

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"chuan/internal/database"
	"github.com/gorilla/websocket"
)

func testOps(t *testing.T) *Operations {
	t.Helper()
	if err := database.Init(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(database.Close)
	o, err := NewOperations(database.DB, networkScopeConfig{})
	if err != nil {
		t.Fatal(err)
	}
	return o
}

func TestUsagePresenceExpiryAndLogRetention(t *testing.T) {
	o := testOps(t)
	for _, view := range []string{"true", "false", "true"} {
		w := httptest.NewRecorder()
		o.Presence(w, httptest.NewRequest("POST", "/api/presence", strings.NewReader(`{"id":"0123456789abcdef","view":`+view+`}`)))
		if w.Code != 204 {
			t.Fatal(w.Code)
		}
	}
	now := time.Now()
	rows, err := database.History(o.db, now, 30)
	if err != nil || len(rows) != 30 || rows[29].Views != 2 || rows[29].Visitors != 1 {
		t.Fatal(rows, err)
	}
	if o.prune(now).unknown != 1 || o.prune(now.Add(time.Minute*2)) != (presenceCounts{}) {
		t.Fatal("bad online count")
	}
	for _, d := range []int{0, 5} {
		if err := database.InsertAuditLog("test", "::1", "sender", "webrtc", "", 0, "", "connect"); err != nil {
			t.Fatal(err)
		}
		if _, err := o.db.Exec("UPDATE audit_logs SET created_at=? WHERE id=(SELECT max(id) FROM audit_logs)", now.AddDate(0, 0, -d)); err != nil {
			t.Fatal(err)
		}
	}
	for _, tc := range []struct{ days, want int }{{0, 2}, {2, 1}} {
		if err := database.PurgeExpired(o.db, now, tc.days); err != nil {
			t.Fatal(err)
		}
		var n int
		if err := o.db.QueryRow("SELECT count(*) FROM audit_logs").Scan(&n); err != nil || n != tc.want {
			t.Fatal(n, err)
		}
	}
}

func TestIPPolicyUsesTrustedHopAndSeparateLoginBudget(t *testing.T) {
	o := testOps(t)
	cfg, err := parseNetworkScopeConfig("auto", "10.0.0.0/8")
	if err != nil {
		t.Fatal(err)
	}
	o.network = cfg
	if _, err := ParsePolicy(map[string]string{"ip_allow": "typo"}); err == nil {
		t.Fatal("accepted invalid prefix")
	}
	p, err := ParsePolicy(map[string]string{"ip_allow": "192.168.1.0/24", "ip_deny": "192.168.1.5", "create_rpm": "1", "ip_rpm": "3", "login_rpm": "1"})
	if err != nil {
		t.Fatal(err)
	}
	o.Apply(p)
	h := o.Guard(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }))
	check := func(remote, chain, path string, want int) {
		t.Helper()
		req := httptest.NewRequest("POST", path, nil)
		req.RemoteAddr = remote + ":1111"
		req.Header.Set("X-Forwarded-For", chain)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != want {
			t.Fatalf("%s: %d, want %d", path, w.Code, want)
		}
	}
	check("192.168.1.5", "192.168.1.2", "/api/create-room", 403)
	check("10.1.1.1", "192.168.1.2, 192.168.1.5", "/api/ws/relay", 403)
	check("10.1.1.1", "192.168.1.2", "/api/create-room", 204)
	check("192.168.1.2", "", "/api/create-room", 429)
	check("192.168.1.2", "", "/api/features", 204)
	check("192.168.1.2", "", "/api/features", 429)
	check("192.168.1.2", "", "/api/dashboard/login", 204)
	check("192.168.1.2", "", "/api/dashboard/login", 429)
	check("192.168.1.2", "", "/api/dashboard/config", 204)
}

func TestLiveProgressCountsReceiverOnceAndResumesFromOffset(t *testing.T) {
	o := testOps(t)
	ws := NewWebRTCService()
	ws.Ops = o
	code := ws.CreateTypedRoom("file_transfer")
	r := ws.roomByCode(code)
	a := &WebRTCClient{Room: code, Role: "sender", ProtocolVersion: 2}
	b := &WebRTCClient{Room: code, Role: "receiver", ProtocolVersion: 2}
	if _, e := ws.registerClient(code, a); e != nil {
		t.Fatal(e)
	}
	if ws.GetActiveRoomStats()["online"] != 1 {
		t.Fatal("single connection miscount")
	}
	if _, e := ws.registerClient(code, b); e != nil {
		t.Fatal(e)
	}
	packet := map[string]any{"id": "1", "total": 100, "route": "p2p-direct", "start": 30, "bytes": 60, "speed": 50}
	ws.monitor(a, packet)
	if len(r.progress) != 0 {
		t.Fatal("sender counted")
	}
	ws.monitor(b, packet)
	if ws.GetActiveRoomList()[0].Transfers[0].Bytes != 60 {
		t.Fatal("progress")
	}
	packet["done"] = true
	packet["bytes"] = 100
	ws.monitor(b, packet)
	ws.monitor(b, packet)
	packet["id"] = "2"
	packet["route"] = "relay"
	ws.monitor(b, packet)
	u, err := database.History(o.db, time.Now(), 1)
	if err != nil || u[0].Files != 2 || u[0].FileBytes != 200 || u[0].RTCBytes != 70 {
		t.Fatal(u, err)
	}
	if ws.CloseRoom(code) || !ws.CloseRoom(r.monitorID) || ws.CloseRoom(r.monitorID) {
		t.Fatal("wrong close id")
	}
}

func TestRelayAccountingAndLimits(t *testing.T) {
	o := testOps(t)
	rs, url := startRelayWebSocketTestServer(t, "ABC123", "left", "right")
	rs.webrtcService.Ops = o
	msg := []byte(`{"type":"chat-text","content":"hello"}`)
	n := int64(len(msg))
	o.Apply(Policy{Rooms: 1, Quota: n, Rate: n * 10})
	a, b := dialRelayPair(t, url, "ABC123", "left", "right")
	if _, _, _, err := rs.insertRelayClient("ABC124", &RelayClient{Role: "sender"}); err != errRelayFull {
		t.Fatal("room limit missing")
	}
	started := time.Now()
	if err := a.WriteMessage(websocket.TextMessage, msg); err != nil {
		t.Fatal(err)
	}
	if _, got, err := b.ReadMessage(); err != nil || string(got) != string(msg) || time.Since(started) < 90*time.Millisecond {
		t.Fatal("pacing failed", err)
	}
	if err := a.WriteMessage(websocket.TextMessage, msg); err != nil {
		t.Fatal(err)
	}
	assertRelayMessageType(t, a, "error")
	snapshot, err := o.Snapshot(7)
	if err != nil || snapshot["history"].([]database.Usage)[6].WSBytes != n {
		t.Fatal(snapshot, err)
	}
	fresh, err := NewOperations(o.db, networkScopeConfig{})
	if err != nil {
		t.Fatal(err)
	}
	fresh.Apply(Policy{Quota: n + 1})
	if _, err := fresh.reserve(2); err == nil {
		t.Fatal("lost quota after restart")
	}
	refund, err := fresh.reserve(1)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fresh.reserve(1); err == nil {
		t.Fatal("overbooked quota")
	}
	refund(false)
	if err := fresh.Flush(); err != nil {
		t.Fatal(err)
	}
	if _, err := fresh.reserve(1); err != nil {
		t.Fatal("refund missing")
	}
}
