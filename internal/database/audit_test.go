package database

import (
	"context"
	"errors"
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

func TestAuditGroupPagesAndIsolation(t *testing.T) {
	if err := Init(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	defer Close()
	// Mixed legacy and UTC rows. ID order differs from time order, and
	// the same code appears on both sides of Beijing midnight.
	_, err := DB.Exec(`INSERT INTO audit_logs(room_code,action,file_name,file_size,created_at) VALUES
	 ('A','file_receive','a.zip',42,'2026-12-18T16:05:00Z'),
	 ('A','connect','',0,'2026-12-18T16:00:00Z'),
	 ('B','file_receive','b.zip',99,'2026-12-19 00:05:00 +0800 CST'),
	 ('A','connect','',0,'2026-12-18T15:59:59Z')`)
	if err != nil {
		t.Fatal(err)
	}
	for i, id := range []int64{3, 2, 4} {
		rows, n, err := GetAuditGroups(AuditLogQuery{Page: i + 1, PageSize: 1})
		if err != nil || n != 3 || len(rows) != 1 || rows[0].ID != id {
			t.Fatalf("page %d: %v %d %v", i+1, rows, n, err)
		}
		if id == 2 && (rows[0].Events != 2 || rows[0].Bytes != 42 || rows[0].Latest != "2026-12-19 00:05:00") {
			t.Fatal(rows)
		}
	}
	rows, n, err := GetAuditGroups(AuditLogQuery{Page: 4, PageSize: 1})
	if err != nil || n != 3 || len(rows) != 0 {
		t.Fatal(rows, n, err)
	}
	rows, n, err = GetAuditGroups(AuditLogQuery{Page: 1, PageSize: 10, Category: "files"})
	if err != nil || n != 2 || len(rows) != 2 || rows[1].Events != 1 || rows[1].ID != 1 {
		t.Fatal(rows, n, err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, _, err = GetAuditGroupsContext(ctx, AuditLogQuery{Page: 1, PageSize: 1}); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	if _, err = auditReader.Exec("DELETE FROM audit_logs WHERE 0"); err == nil {
		t.Fatal("audit reader can write")
	}
	// A dashboard scan holding a cursor must not monopolize the writer.
	cursor, err := auditReader.Query("SELECT id FROM audit_logs")
	if err != nil {
		t.Fatal(err)
	}
	defer cursor.Close()
	if !cursor.Next() {
		t.Fatal("no rows")
	}
	ctx, stop := context.WithTimeout(context.Background(), time.Second)
	defer stop()
	if _, err = DB.ExecContext(ctx, "INSERT INTO audit_logs(room_code) VALUES ('C')"); err != nil {
		t.Fatal(err)
	}
}

func TestAuditDiagnosticMigrationAndRetention(t *testing.T) {
	if err := Init(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	defer Close()
	if _, err := DB.Exec("ALTER TABLE audit_logs DROP COLUMN diagnostic; INSERT INTO audit_logs(room_code) VALUES ('old')"); err != nil {
		t.Fatal(err)
	}
	if err := createTables(); err != nil {
		t.Fatal(err)
	}
	if err := createTables(); err != nil {
		t.Fatal(err)
	}
	d := TransferDiagnostic{Transfer: "sample", Issue: "file-read", Offset: 123}
	if err := RecordTransferDiagnostic(DB, "room", 150, d); err != nil {
		t.Fatal(err)
	}
	if logs, n, err := GetAuditLogs(AuditLogQuery{}); err != nil || n != 1 || logs[0].Diagnostic != nil || logs[0].RoomCode != "old" {
		t.Fatal(logs, n, err)
	}
	if err := UpdateSiteConfig("audit_enabled", "true"); err != nil {
		t.Fatal(err)
	}
	if err := RecordTransferDiagnostic(DB, "room", 150, d); err != nil {
		t.Fatal(err)
	}
	q := AuditLogQuery{Page: 1, PageSize: 10, Category: "diagnostics"}
	if g, n, err := GetAuditGroups(q); err != nil || n != 1 || g[0].Diagnostics != 1 || g[0].Files != 0 || g[0].Bytes != 0 {
		t.Fatal(g, n, err)
	}
	if err := RetainAudit(DB, time.Now().AddDate(0, 0, 10), 1, 0); err != nil {
		t.Fatal(err)
	}
	if _, n, err := GetAuditLogs(q); err != nil || n != 0 {
		t.Fatal(n, err)
	}
}
