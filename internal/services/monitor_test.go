package services

import (
	"encoding/json"
	"fmt"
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
	if row().Status != "reconnecting" || row().Speed != 0 || row().LastIssue != "signal-disconnected" {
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

func TestLongLivedMonitorKeepsCountingAndProtectsSlowTransfer(t *testing.T) {
	ws := &WebRTCService{rooms: make(map[string]*WebRTCRoom)}
	code := ws.CreateNewRoom()
	r := ws.rooms[code]
	r.ExpiresAt = time.Time{}
	now := time.Now()
	slow := monitorReport{ID: "large:first", Total: 64 << 30, Bytes: 1 << 30}
	r.recordProgress(slow, now)
	first := r.progress["large"].ID
	var last monitorReport
	for i := 1; i <= 20000; i++ {
		last = monitorReport{ID: fmt.Sprintf("file%d:one", i), Total: 100, Bytes: 100, Done: true}
		if u := r.recordProgress(last, now); u.Files != 1 || u.RTCBytes != 100 || u.FileBytes != 100 {
			t.Fatalf("missing usage at file %d: %+v", i, u)
		}
	}
	ws.cleanupRooms(now.Add(2 * time.Minute))
	if len(r.finishedFiles.index) != monitorHistoryLimit {
		t.Fatal("completion history is not bounded")
	}
	if len(r.progress) != 0 || r.completedFiles != 20000 {
		t.Fatalf("rows=%d completed=%d", len(r.progress), r.completedFiles)
	}
	if u := r.recordProgress(last, now.Add(time.Hour)); u.Files != 0 || u.RTCBytes != 0 {
		t.Fatal("late completion was billed again")
	}
	last.ID = "file20000:resume"
	resume := true
	last.Resume = &resume
	if u := r.recordProgress(last, now.Add(time.Hour)); u.Files != 0 {
		t.Fatal("completion-only resume counted twice")
	}
	resume, last.Done, last.Bytes = false, false, 0
	r.recordProgress(last, now.Add(time.Hour))
	last.Done, last.Bytes = true, 100
	if u := r.recordProgress(last, now.Add(time.Hour)); u.Files != 1 {
		t.Fatal("new download not counted")
	}
	slow.Bytes += 1024
	if u := r.recordProgress(slow, now.Add(time.Hour)); u.RTCBytes != 1024 || r.progress["large"].ID != first {
		t.Fatal("lost slow transfer high-water mark", u)
	}
	ws.cleanupRooms(now.Add(26 * time.Hour))
	if len(r.finishedFiles.index) != 0 || len(r.retiredAttempts.index) != 0 || r.completedFiles != 20001 {
		t.Fatal("deduplication history did not expire independently of totals")
	}
	slow.Bytes += 512
	if u := r.recordProgress(slow, now.Add(26*time.Hour)); u.RTCBytes != 512 {
		t.Fatal("long pause reset progress", u)
	}
}

func TestMonitorManyAttemptsStillResumesFromDurableOffset(t *testing.T) {
	r := &WebRTCRoom{kind: "file_transfer", progress: map[string]Progress{}}
	now := time.Now()
	report := monitorReport{Total: 1 << 35, Start: 100, Bytes: 105}
	for i := 0; i < 10000; i++ {
		report.ID = fmt.Sprintf("file:v%d", i)
		if u := r.recordProgress(report, now); u.RTCBytes != 5 {
			t.Fatalf("attempt %d, usage %+v", i, u)
		}
	}
	if len(r.retiredAttempts.index) != monitorHistoryLimit {
		t.Fatal("unbounded attempt history")
	}
	report.Done, report.Bytes = true, report.Total
	late := report
	late.ID = "file:v9998"
	if u := r.recordProgress(late, now); u.Files != 0 || u.RTCBytes != 0 {
		t.Fatal("retired completion accepted")
	}
	if u := r.recordProgress(report, now); u.Files != 1 || u.RTCBytes != report.Total-105 {
		t.Fatal(u)
	}
}

func TestMonitorSelectedRouteAndEgress(t *testing.T) {
	ws := NewWebRTCService()
	code := ws.CreateTypedRoom("file_transfer")
	client := func(role string) *WebRTCClient {
		c := &WebRTCClient{ID: role, Role: role, Room: code, ProtocolVersion: 2,
			Network: networkObservation{observedClient: netip.MustParseAddr("9.9.9.9"), forwarded: true, forwardedTrusted: true}}
		if _, err := ws.registerClient(code, c); err != nil {
			t.Fatal(err)
		}
		return c
	}
	client("sender")
	receiver := client("receiver")
	report := func(route, local, remote string) RoomInfo {
		ws.monitor(receiver, map[string]any{"route": route, "ice": map[string]any{
			"protocol": "udp", "local": local, "remote": remote, "rttMs": 2.5, "ip": "192.168.1.123",
		}})
		return ws.GetActiveRoomList()[0]
	}
	r := report("p2p-lan", "host", "host")
	if r.Egress != "same" || r.Route != "p2p-likely-lan" || r.ICE == nil || r.ICE.RTT == nil || *r.ICE.RTT != 2.5 {
		t.Fatal(r)
	}
	body, _ := json.Marshal(r.ICE)
	if strings.Contains(string(body), "192.168") {
		t.Fatal("raw address exposed")
	}
	if r = report("p2p-direct", "host", "srflx"); r.Route != "p2p-possible-hairpin" {
		t.Fatal(r)
	}
	if r = report("p2p-turn", "relay", "host"); r.Route != "p2p-turn" || r.ICE == nil {
		t.Fatal(r)
	}
	if r = report("relay-wan", "host", "srflx"); r.ICE != nil {
		t.Fatal("WS kept an old pair")
	}
	if r = report("p2p-direct", "9.9.9.9", "host"); r.ICE != nil {
		t.Fatal("invalid ICE type accepted")
	}
	receiver.Network.observedClient = netip.MustParseAddr("9.8.7.9")
	if r = report("p2p-direct", "host", "srflx"); r.Egress != "different" || r.Route != "p2p-direct" {
		t.Fatal(r)
	}
	receiver.Network.forwardedTrusted = false
	if r = report("p2p-lan", "host", "host"); r.Egress != "unknown" || r.Route != "p2p-direct" {
		t.Fatal(r)
	}
	ws.removeClientFromRoom(code, "receiver")
	if r = ws.GetActiveRoomList()[0]; r.ICE != nil || r.Route != "" || r.Egress != "" {
		t.Fatal("stale route after disconnect")
	}
}

func TestMonitorFileNameMasking(t *testing.T) {
	for raw, want := range map[string]string{
		"目录/项目.zip":                      "**.zip",
		"C:\\test\\张三丰.doc":              "张**.doc",
		"会议纪要":                           "会**要",
		"计划书草稿.pdf":                      "计***稿.pdf",
		"😀中间文档":                          "😀***档",
		"12345678.txt":                   "1******8.txt",
		"1234567890.txt":                 "1***5***9*.txt",
		"abcdefghijklmnopqrstuvwxyz.zip": "a***e***i***m***.zip",
	} {
		if got := MaskFileName(raw); got != want {
			t.Errorf("MaskFileName(%q) = %q, want %q", raw, got, want)
		}
		room := WebRTCRoom{kind: "file_transfer", progress: map[string]Progress{}}
		room.recordProgress(monitorReport{ID: "f", Name: want, Total: 10}, time.Now())
		if got := room.progress["f"].Name; got != want {
			t.Errorf("monitor returned %q, want %q", got, want)
		}
	}
	room := WebRTCRoom{kind: "file_transfer", progress: map[string]Progress{}}
	room.recordProgress(monitorReport{ID: "f", Name: "二月**报告.pdf", Total: 10}, time.Now())
	if got := room.progress["f"].Name; got != "二****告.pdf" {
		t.Errorf("legacy name was not masked: %q", got)
	}
}

func TestMonitorIssueIsScopedAndSanitized(t *testing.T) {
	room := WebRTCRoom{kind: "file_transfer"}
	now := time.Now()
	report := func(v monitorReport) Progress {
		t.Helper()
		room.recordProgress(v, now)
		return room.progress["file"]
	}
	report(monitorReport{ID: "file:a", Total: 100, Bytes: 99})
	report(monitorReport{ID: "file:a", Status: "reconnecting", Issue: "send-timeout"})
	p := report(monitorReport{ID: "file:b", Total: 100, Start: 95, Bytes: 96})
	if p.LastIssue != "send-timeout" || p.Resumes != 1 || p.Bytes != 96 {
		t.Fatal(p)
	}
	if p = report(monitorReport{ID: "file:a", Status: "failed", Issue: "integrity"}); p.LastIssue != "send-timeout" {
		t.Fatal("old failure overwrote live attempt")
	}
	if p = report(monitorReport{ID: "file:b", Status: "failed", Issue: "private/path.zip"}); p.LastIssue != "" {
		t.Fatal("unsafe reason published")
	}
	report(monitorReport{ID: "file:c", Total: 100, Start: 95, Bytes: 100})
	if p = report(monitorReport{ID: "file:c", Status: "failed", Issue: "integrity"}); p.LastIssue != "integrity" || p.Done {
		t.Fatal(p)
	}
	if p = report(monitorReport{ID: "file:d", Total: 100, Start: 95, Bytes: 100, Done: true}); p.LastIssue != "" || !p.Done {
		t.Fatal(p)
	}
}

func TestMonitorDiagnosticsOnlyRecordAcceptedTransitions(t *testing.T) {
	ws := NewWebRTCService()
	ws.Ops = testOps(t)
	if err := database.UpdateSiteConfig("audit_enabled", "true"); err != nil {
		t.Fatal(err)
	}
	code := ws.CreateTypedRoom("file_transfer")
	sender := &WebRTCClient{ID: "s", Room: code, Role: "sender", ProtocolVersion: 2}
	receiver := &WebRTCClient{ID: "r", Room: code, Role: "receiver", ProtocolVersion: 2}
	for _, peer := range []*WebRTCClient{sender, receiver} {
		if _, err := ws.registerClient(code, peer); err != nil {
			t.Fatal(err)
		}
	}
	report := func(v map[string]any) {
		v["route"] = "p2p-direct"
		v["ice"] = map[string]any{"local": "srflx", "remote": "srflx", "protocol": "udp", "rttMs": 79}
		ws.monitor(receiver, v)
	}
	report(map[string]any{"id": "private:a", "total": 100, "bytes": 70, "maskedName": "private.zip", "resume": false})
	interruption := map[string]any{"id": "private:a", "bytes": 80, "status": "reconnecting", "issue": "ack-timeout", "waitMs": 30001, "checkpointMs": 240, "durableBytes": 60}
	report(interruption)
	report(interruption)
	report(map[string]any{"id": "private:b", "resume": true, "resumeKind": "live", "total": 100, "start": 80, "bytes": 80})
	report(interruption)
	report(map[string]any{"id": "private:b", "resume": true, "total": 100, "start": 80, "bytes": 90})
	row := ws.GetActiveRoomList()[0].Transfers[0]
	d := row.Diagnostic
	if row.Resumes != 1 || d == nil || d.Issue != "ack-timeout" || d.WaitMs != 30001 || d.CheckpointMs != 240 || d.Offset != 80 || *d.Start != 80 || *d.DurableBytes != 60 || *d.RTT != 79 || d.ResumeKind != "live" {
		t.Fatal(row, d)
	}
	report(map[string]any{"id": "private:b", "status": "failed", "issue": "private/path.zip"})
	report(map[string]any{"id": "private:c", "total": 100, "start": 60, "bytes": 60, "resume": true, "resumeKind": "disk"})
	report(map[string]any{"id": "private:c", "total": 100, "start": 60, "bytes": 100, "resume": true, "done": true})
	logs, n, err := database.GetAuditLogs(database.AuditLogQuery{Category: "diagnostics"})
	if err != nil || n != 3 || len(logs) != 3 {
		t.Fatal(logs, n, err)
	}
	if logs[0].Diagnostic.Offset-*logs[0].Diagnostic.Start != 30 || logs[1].Diagnostic.ResumeKind != "live" || logs[2].Action != "transfer_issue" || logs[2].Diagnostic.Start != nil {
		t.Fatal(logs)
	}
	data, _ := json.Marshal(logs)
	if strings.Contains(string(data), "private") {
		t.Fatal("diagnostics leaked user-controlled text")
	}
	if ws.GetActiveRoomList()[0].Completed != 1 {
		t.Fatal("diagnostics changed completion count")
	}
	totals, err := database.History(ws.Ops.db, time.Now(), 1)
	if err != nil || totals[0].RTCBytes != 130 || totals[0].Files != 1 || totals[0].FileBytes != 100 {
		t.Fatal(totals, err)
	}
}

func TestInvalidDiagnosticValuesDoNotReachHistory(t *testing.T) {
	r := &WebRTCRoom{kind: "file_transfer"}
	r.recordProgress(monitorReport{ID: "f:1", Bytes: 10, Total: 50}, time.Now())
	bad := int64(9000)
	d := r.recordProgress(monitorReport{ID: "f:1", Status: "reconnecting", Issue: "queue-full", WaitMs: -1, CheckpointMs: 1 << 45, DurableBytes: &bad}, time.Now()).diagnostic
	if d == nil || d.DurableBytes != nil || d.WaitMs != 0 || d.CheckpointMs != 0 {
		t.Fatal(d)
	}
	resume := true
	d = r.recordProgress(monitorReport{ID: "f:2", Start: 10, Bytes: 10, Total: 50, Resume: &resume, ResumeKind: "private"}, time.Now()).diagnostic
	if d == nil || d.ResumeKind != "unknown" {
		t.Fatal(d)
	}
}

func TestCheckpointSaveVisibilityAndAccounting(t *testing.T) {
	room := &WebRTCRoom{kind: "file_transfer"}
	now := time.Now()
	durable := int64(50)
	report := monitorReport{ID: "test:a", Total: 150, Bytes: 100, DurableBytes: &durable, CheckpointWaitMs: 109000}
	if usage := room.recordProgress(report, now); usage.RTCBytes != 100 {
		t.Fatal("missing bytes", usage)
	}
	p := room.progress["test"]
	at := now.Add(70 * time.Second)
	visible, ok := p.visibleAt(at)
	if !ok || visible.Saving == nil || visible.Saving.ElapsedMs != 70000 || !p.activeAt(at) || visible.Saving.DurableBytes != 50 {
		t.Fatal("save should remain visible", visible)
	}
	if usage := room.recordProgress(report, at); usage.RTCBytes != 0 || room.progress["test"].Updated != now {
		t.Fatal("a duplicate must not extend the deadline or double count")
	}
	if expired, ok := p.visibleAt(now.Add(110 * time.Second)); !ok || expired.Status != "paused" || expired.Saving != nil {
		t.Fatal("expired save", expired)
	}
	report.CheckpointWaitMs = 0
	if usage := room.recordProgress(report, at); usage.RTCBytes != 0 || room.progress["test"].Saving != nil {
		t.Fatal("reopened at the same offset", usage)
	}
	report.Done, report.Bytes = true, 150
	if usage := room.recordProgress(report, at); usage.RTCBytes != 50 || usage.Files != 1 {
		t.Fatal("completion", usage)
	}
}
