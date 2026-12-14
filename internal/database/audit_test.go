package database

import (
	"testing"
	"time"
)

func TestAuditLegacyGroupsAndExpiry(t *testing.T) {
	if err := Init(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	defer Close()
	_, err := DB.Exec(`INSERT INTO audit_logs(room_code,action,created_at,file_size) VALUES
	 ('ABC','file_send','2026-03-11 16:05:19.792958879 +0800 CST m=+331.810016496',42),
	 ('ABC','file_receive','2026-03-11T08:06:00Z',42),
	 ('ABC','connect','2026-03-11T16:00:00Z',0)`)
	if err != nil {
		t.Fatal(err)
	}
	g, n, err := GetAuditGroups(AuditLogQuery{Page: 1, PageSize: 10, StartTime: "2026-03-11", EndTime: "2026-03-11 23:59:59"})
	if err != nil || n != 1 || len(g) != 1 || g[0].Events != 2 || g[0].Files != 1 || g[0].Bytes != 42 {
		t.Fatal(g, n, err)
	}
	rows, n, err := GetAuditLogs(AuditLogQuery{GroupID: g[0].ID})
	if err != nil || n != 2 || len(rows) != 2 || rows[1].CreatedAt != "2026-03-11T16:05:19+08:00" {
		t.Fatal(rows, n, err)
	}
	if err := RetainAudit(DB, time.Date(2026, 3, 13, 0, 0, 0, 0, ReportingZone), 1, 0); err != nil {
		t.Fatal(err)
	}
	rows, n, err = GetAuditLogs(AuditLogQuery{})
	if err != nil || n != 1 || len(rows) != 1 || rows[0].Action != "connect" {
		t.Fatal(rows, n, err)
	}
}

func TestAuditSizePreservesRecentRecordsAndSettings(t *testing.T) {
	if err := Init(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	defer Close()
	site, err := ReadAppearance()
	if err != nil {
		t.Fatal(err)
	}
	_, err = DB.Exec(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<1200)
	INSERT INTO audit_logs(room_code,file_name,created_at)
	SELECT 'ABC', hex(zeroblob(850)), CASE WHEN i=1 THEN '2026-10-01' ELSE '2026-01-01' END FROM seq`)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	if err := RetainAudit(DB, now, 0, 0); err != nil {
		t.Fatal(err)
	}
	before, err := AuditStatus()
	if err != nil || before.Count != 1200 || before.Used <= 1<<20 {
		t.Fatal(before, err)
	}
	if err := RetainAudit(DB, now, 0, 1<<20); err != nil {
		t.Fatal(err)
	}
	after, err := AuditStatus()
	if err != nil || after.Size > 1<<20 || after.Count < 2 || after.Count >= before.Count {
		t.Fatal(after, err)
	}
	rows, _, err := GetAuditLogs(AuditLogQuery{})
	if err != nil || len(rows) == 0 || rows[0].ID != 1 {
		t.Fatal("newest log not preserved", err)
	}
	if got, err := ReadAppearance(); err != nil || got != site {
		t.Fatal("settings changed", err)
	}
}
