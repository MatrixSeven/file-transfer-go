package database

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"strings"
	"time"
)

// Older releases stored Go timestamp strings including the zone and a monotonic
// suffix. Normalize those as well as SQLite / RFC3339 timestamps to Beijing time.
const auditStamp = `datetime(CASE WHEN substr(created_at,1,10) GLOB '????-??-??' AND instr(substr(created_at,20),' +')>0
 THEN substr(created_at,1,19)||substr(created_at,instr(created_at,' +')+1,3)||':'||substr(created_at,instr(created_at,' +')+4,2)
 WHEN instr(substr(created_at,20),' -')>0 THEN substr(created_at,1,19)||substr(created_at,instr(created_at,' -')+1,3)||':'||substr(created_at,instr(created_at,' -')+4,2)
 ELSE created_at END,'+8 hours')`

type AuditStorage struct {
	Size    int64 `json:"size"`
	Used    int64 `json:"used"`
	Limit   int64 `json:"limit"`
	Days    int   `json:"days"`
	Enabled bool  `json:"enabled"`
	Count   int64 `json:"count"`
}

func pageUsage(db *sql.DB) (s AuditStorage, err error) {
	err = db.QueryRow(`SELECT page_count*page_size,(page_count-freelist_count)*page_size
 FROM pragma_page_count,pragma_page_size,pragma_freelist_count`).Scan(&s.Size, &s.Used)
	return
}
func AuditStatus() (AuditStorage, error) {
	s, err := pageUsage(auditReader)
	if err != nil {
		return s, err
	}
	err = auditReader.QueryRow(`SELECT (SELECT count(*) FROM audit_logs),
 (SELECT config_value='true' FROM site_config WHERE config_key='audit_enabled'),
 (SELECT CAST(config_value AS INTEGER) FROM site_config WHERE config_key='audit_days'),
 (SELECT CAST(config_value AS INTEGER)*1048576 FROM site_config WHERE config_key='audit_max_mib')`).Scan(&s.Count, &s.Enabled, &s.Days, &s.Limit)
	return s, err
}

// Retention only reclaims audit rows. Free pages count as reusable space.
// Compact once when the file exceeds its target, never just to resize WAL.
func RetainAudit(db *sql.DB, now time.Time, days int, limit int64) error {
	if days > 0 {
		cutoff := now.Add(-time.Duration(days) * 24 * time.Hour).In(ReportingZone).Format(time.DateTime)
		if _, err := db.Exec("DELETE FROM audit_logs WHERE "+auditStamp+" < ?", cutoff); err != nil {
			return err
		}
	}
	if limit <= 0 {
		return nil
	}
	s, err := pageUsage(db)
	if err != nil {
		return err
	}
	if s.Size <= limit {
		return nil
	}
	// Bound each maintenance pass so a large backlog cannot monopolize SQLite.
	deleted := int64(0)
	for i := 0; s.Used > limit && i < 64; i++ {
		n := min(int64(2048), max(int64(8), (s.Used-limit)/4096))
		res, err := db.Exec("DELETE FROM audit_logs WHERE id IN (SELECT id FROM audit_logs ORDER BY "+auditStamp+",id LIMIT ?)", n)
		if err != nil {
			return err
		}
		count, err := res.RowsAffected()
		if err != nil {
			return err
		}
		deleted += count
		if count == 0 {
			break
		}
		s, err = pageUsage(db)
		if err != nil {
			return err
		}
	}
	if s.Size > s.Used && (s.Used <= limit || deleted > 0) {
		if _, err = db.Exec("VACUUM"); err != nil {
			return err
		}
		_, err = db.Exec("PRAGMA wal_checkpoint(TRUNCATE)")
	}
	return err
}

// Only server-assigned IDs, allowlisted codes and bounded measurements.
// Diagnostics share the audit switch, retention limits and room timeline.
type TransferDiagnostic struct {
	Transfer     string   `json:"transfer"`
	Issue        string   `json:"issue,omitempty"`
	ResumeKind   string   `json:"resumeKind,omitempty"`
	Offset       int64    `json:"offset"`
	DurableBytes *int64   `json:"durableBytes,omitempty"`
	Start        *int64   `json:"start,omitempty"`
	WaitMs       int64    `json:"waitMs,omitempty"`
	CheckpointMs int64    `json:"checkpointMs,omitempty"`
	Route        string   `json:"route,omitempty"`
	RTT          *float64 `json:"rttMs,omitempty"`
}

func RecordTransferDiagnostic(db *sql.DB, room string, total int64, d TransferDiagnostic) error {
	action := "transfer_issue"
	if d.ResumeKind != "" {
		action = "transfer_resume"
	}
	data, err := json.Marshal(d)
	if err != nil {
		return err
	}
	_, err = db.Exec(`INSERT INTO audit_logs(room_code,role,feature_type,file_size,action,diagnostic,created_at)
        SELECT ?, 'receiver','file_transfer',?,?,?,? WHERE EXISTS
        (SELECT 1 FROM site_config WHERE config_key='audit_enabled' AND config_value='true')`,
		room, total, action, string(data), time.Now().UTC().Format(time.RFC3339Nano))
	return err
}

type AuditGroup struct {
	ID          int64  `json:"id"`
	Room        string `json:"room"`
	Day         string `json:"day"`
	Latest      string `json:"latest"`
	Events      int    `json:"events"`
	Files       int    `json:"files"`
	Bytes       int64  `json:"bytes"`
	Messages    int    `json:"messages"`
	Failures    int    `json:"failures"`
	Diagnostics int    `json:"diagnostics"`
	Relay       bool   `json:"relay"`
	Shared      bool   `json:"shared"`
	Name        string `json:"name"`
}

func (q AuditLogQuery) where() (string, []any) {
	var conditions []string
	var args []any
	add := func(expr string, values ...any) {
		conditions = append(conditions, expr)
		args = append(args, values...)
	}
	if q.GroupID > 0 {
		add("(room_code,"+auditStampDay+")=(SELECT room_code,"+auditStampDay+" FROM audit_logs WHERE id=?)", q.GroupID)
	}
	if v := strings.TrimSpace(q.RoomCode); v != "" {
		add("room_code = ?", v)
	}
	if q.Action != "" {
		add("action = ?", q.Action)
	}
	if q.Feature != "" {
		add("feature_type = ?", q.Feature)
	}
	if v := strings.TrimSpace(q.ClientIP); v != "" {
		add("instr(client_ip,?)>0", v)
	}
	if v := strings.TrimSpace(q.Keyword); v != "" {
		add("(instr(lower(file_name),lower(?))>0 OR instr(lower(room_code),lower(?))>0 OR instr(client_ip,?)>0)", v, v, v)
	}
	if q.StartTime != "" {
		add(auditStamp+" >= ?", strings.ReplaceAll(q.StartTime, "T", " "))
	}
	if q.EndTime != "" {
		add(auditStamp+" <= ?", strings.ReplaceAll(q.EndTime, "T", " "))
	}
	switch q.Category {
	case "files":
		add("action IN ('file_send','file_receive')")
	case "diagnostics":
		add("action IN ('transfer_issue','transfer_resume')")
	case "connections":
		add("action IN ('connect','p2p_success','p2p_failed','ws_fallback_success')")
	case "collaboration":
		add("action IN ('text_send','text_receive','desktop_share_start')")
	case "failures":
		add("action='p2p_failed'")
	}
	if len(conditions) == 0 {
		return "", args
	}
	return " WHERE " + strings.Join(conditions, " AND "), args
}

const auditStampDay = "substr(" + auditStamp + ",1,10)"

func GetAuditGroups(q AuditLogQuery) ([]AuditGroup, int, error) {
	return GetAuditGroupsContext(context.Background(), q)
}

func GetAuditGroupsContext(ctx context.Context, q AuditLogQuery) ([]AuditGroup, int, error) {
	where, args := q.where()
	const key = auditStampDay + ",room_code"
	const groupBy = " GROUP BY " + key
	offset := (q.Page - 1) * q.PageSize
	var total int
	if err := auditReader.QueryRowContext(ctx, "SELECT count(*) FROM (SELECT 1 FROM audit_logs"+where+groupBy+")", args...).Scan(&total); err != nil {
		return nil, 0, err
	}
	if offset >= total {
		return []AuditGroup{}, total, nil
	}
	// Find the newest room-days using only the expression index. Read file
	// metadata and calculate summaries for the requested page only.
	prefix, limit := "", " LIMIT ? OFFSET ?"
	if where == "" {
		prefix = "WITH recent(day,room) AS MATERIALIZED (SELECT " + key + " FROM audit_logs" + groupBy +
			" ORDER BY " + auditStampDay + " DESC,max(" + auditStamp + ") DESC,max(id) DESC" + limit + ") "
		where = " WHERE (" + key + ") IN (SELECT day,room FROM recent)"
		limit = ""
	}
	rows, err := auditReader.QueryContext(ctx, prefix+`SELECT max(id),room_code,`+auditStampDay+`,max(`+auditStamp+`),count(*),
 sum(action='file_receive'),total(CASE WHEN action='file_receive' THEN file_size ELSE 0 END),
 sum(action='text_receive'),sum(action='p2p_failed'),sum(action IN ('transfer_issue','transfer_resume')),max(feature_type='relay' OR action='ws_fallback_success'),
 max(feature_type='desktop_share'),coalesce(max(nullif(file_name,'')),'') FROM audit_logs`+where+groupBy+
		" ORDER BY 4 DESC,1 DESC"+limit, append(args, q.PageSize, offset)...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	out := []AuditGroup{}
	for rows.Next() {
		var g AuditGroup
		var size float64
		if err := rows.Scan(&g.ID, &g.Room, &g.Day, &g.Latest, &g.Events, &g.Files, &size, &g.Messages, &g.Failures, &g.Diagnostics, &g.Relay, &g.Shared, &g.Name); err != nil {
			return nil, 0, fmt.Errorf("audit group: %w", err)
		}
		g.Bytes = int64(size)
		out = append(out, g)
	}
	return out, total, rows.Err()
}
