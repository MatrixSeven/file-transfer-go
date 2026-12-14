package database

import (
	"crypto/sha256"
	"database/sql"
	"time"
)

var ReportingZone = time.FixedZone("UTC+8", 8*3600)

func Day(t time.Time) string { return t.In(ReportingZone).Format(time.DateOnly) }

type Usage struct {
	Day       string `json:"day"`
	Views     int64  `json:"views"`
	Visitors  int64  `json:"visitors"`
	Files     int64  `json:"files"`
	FileBytes int64  `json:"file_bytes"`
	RTCBytes  int64  `json:"rtc_bytes"`
	WSBytes   int64  `json:"ws_bytes"`
}

func RecordVisit(db *sql.DB, day, id string, view bool) error {
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	digest := sha256.Sum256([]byte(day + id))
	res, err := tx.Exec("INSERT OR IGNORE INTO daily_visitors VALUES (?,?)", day, digest[:])
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	_, err = tx.Exec(`INSERT INTO daily_usage(day,views,visitors) VALUES (?,?,?)
 ON CONFLICT(day) DO UPDATE SET views=views+excluded.views,visitors=visitors+excluded.visitors`, day, view, n)
	if err != nil {
		return err
	}
	return tx.Commit()
}

func AddUsage(db *sql.DB, u Usage) error {
	_, err := db.Exec(`INSERT INTO daily_usage(day,files,file_bytes,rtc_bytes,ws_bytes) VALUES(?,?,?,?,?)
 ON CONFLICT(day) DO UPDATE SET files=files+excluded.files,file_bytes=file_bytes+excluded.file_bytes,
 rtc_bytes=rtc_bytes+excluded.rtc_bytes,ws_bytes=ws_bytes+excluded.ws_bytes`, u.Day, u.Files, u.FileBytes, u.RTCBytes, u.WSBytes)
	return err
}

func History(db *sql.DB, now time.Time, days int) ([]Usage, error) {
	start := now.In(ReportingZone).AddDate(0, 0, 1-days)
	rows, err := db.Query("SELECT day,views,visitors,files,file_bytes,rtc_bytes,ws_bytes FROM daily_usage WHERE day BETWEEN ? AND ?", Day(start), Day(now))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	data := map[string]Usage{}
	for rows.Next() {
		var u Usage
		if err := rows.Scan(&u.Day, &u.Views, &u.Visitors, &u.Files, &u.FileBytes, &u.RTCBytes, &u.WSBytes); err != nil {
			return nil, err
		}
		data[u.Day] = u
	}
	out := make([]Usage, days)
	for i := range out {
		day := Day(start.AddDate(0, 0, i))
		out[i] = data[day]
		out[i].Day = day
	}
	return out, rows.Err()
}

func PurgeExpired(db *sql.DB, now time.Time, days int, limits ...int64) error {
	if _, err := db.Exec("DELETE FROM daily_visitors WHERE day < ?", Day(now)); err != nil {
		return err
	}
	var limit int64
	if len(limits) > 0 {
		limit = limits[0]
	}
	return RetainAudit(db, now, days, limit)
}
