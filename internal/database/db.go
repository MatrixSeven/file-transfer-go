package database

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"

	"time"

	"golang.org/x/crypto/bcrypt"
	_ "modernc.org/sqlite"
)

var DB *sql.DB
var auditReader *sql.DB
var sessionCleanupStop chan struct{}

// Init 初始化数据库
func Init(dataDir string) (err error) {
	if err := os.MkdirAll(dataDir, 0750); err != nil {
		return err
	}

	dbPath := filepath.Join(dataDir, "chuan.db")
	DB, err = sql.Open("sqlite", dbPath)
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			DB.Close()
			DB = nil
		}
	}()

	// SQLite 优化
	DB.SetMaxOpenConns(1) // SQLite 单写
	for _, pragma := range []string{"PRAGMA journal_mode=WAL", "PRAGMA busy_timeout=5000"} {
		if _, err := DB.Exec(pragma); err != nil {
			return err
		}
	}

	if err := createTables(); err != nil {
		return err
	}

	if err := ensureAdminAccount(DB, dataDir); err != nil {
		return err
	}
	if err := seedDefaultData(); err != nil {
		return err
	}

	// Heavy audit reads must not queue authentication, signaling and configuration
	// behind a dashboard scan. Keep the writer single-connection in WAL mode.
	auditReader, err = sql.Open("sqlite", dbPath+"?_pragma=query_only(1)&_pragma=busy_timeout(5000)")
	if err != nil {
		return err
	}
	auditReader.SetMaxOpenConns(2)
	sessionCleanupStop = make(chan struct{})
	go cleanupSessionsLoop(DB, sessionCleanupStop)

	log.Printf("📦 数据库初始化完成: %s", dbPath)
	return nil
}

// Close 关闭数据库连接
func Close() {
	if auditReader != nil {
		auditReader.Close()
		auditReader = nil
	}
	if sessionCleanupStop != nil {
		close(sessionCleanupStop)
		sessionCleanupStop = nil
	}
	if DB != nil {
		DB.Close()
	}
}

func createTables() error {
	queries := []string{
		`CREATE TABLE IF NOT EXISTS ui_configs (
			id INTEGER PRIMARY KEY CHECK(id=1),
			logo TEXT NOT NULL DEFAULT '',
			show_footer INTEGER NOT NULL DEFAULT 1,
			footer_text TEXT NOT NULL DEFAULT '',
			gradient TEXT NOT NULL DEFAULT ''
		)`,
		`INSERT OR IGNORE INTO ui_configs(id) VALUES(1)`,
		`CREATE TABLE IF NOT EXISTS daily_usage (
            day TEXT PRIMARY KEY, views INTEGER NOT NULL DEFAULT 0, visitors INTEGER NOT NULL DEFAULT 0,
            files INTEGER NOT NULL DEFAULT 0, file_bytes INTEGER NOT NULL DEFAULT 0,
            rtc_bytes INTEGER NOT NULL DEFAULT 0, ws_bytes INTEGER NOT NULL DEFAULT 0)`,
		`CREATE TABLE IF NOT EXISTS daily_visitors (day TEXT, digest BLOB, PRIMARY KEY(day,digest)) WITHOUT ROWID`,
		`CREATE TABLE IF NOT EXISTS users (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			username TEXT UNIQUE NOT NULL,
			password TEXT NOT NULL,
			created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
			updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
		)`,
		`CREATE TABLE IF NOT EXISTS sessions (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			user_id INTEGER NOT NULL,
			token TEXT UNIQUE NOT NULL,
			expires_at DATETIME NOT NULL,
			created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
			FOREIGN KEY (user_id) REFERENCES users(id)
		)`,
		`CREATE TABLE IF NOT EXISTS feature_settings (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			feature_key TEXT UNIQUE NOT NULL,
			feature_name TEXT NOT NULL,
			description TEXT DEFAULT '',
			enabled INTEGER DEFAULT 1,
			sort_order INTEGER DEFAULT 0,
			updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
		)`,
		`CREATE TABLE IF NOT EXISTS site_config (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			config_key TEXT UNIQUE NOT NULL,
			config_value TEXT NOT NULL DEFAULT '',
			description TEXT DEFAULT '',
			updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
		)`,
		`CREATE TABLE IF NOT EXISTS audit_logs (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			room_code TEXT NOT NULL,
			client_ip TEXT NOT NULL DEFAULT '',
			role TEXT NOT NULL DEFAULT '',
			feature_type TEXT NOT NULL DEFAULT '',
			file_name TEXT DEFAULT '',
			file_size INTEGER DEFAULT 0,
			file_type TEXT DEFAULT '',
			action TEXT NOT NULL DEFAULT 'connect',
			diagnostic TEXT,
			created_at DATETIME DEFAULT CURRENT_TIMESTAMP
		)`,
		`CREATE INDEX IF NOT EXISTS idx_audit_when ON audit_logs(` + auditStamp + `,id)`,
		`CREATE INDEX IF NOT EXISTS idx_audit_day_room ON audit_logs(` + auditStampDay + ` DESC,room_code,` + auditStamp + ` DESC,id DESC)`,
		`CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_logs(action)`,
		`CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at)`,
		`CREATE INDEX IF NOT EXISTS idx_audit_logs_room_code ON audit_logs(room_code)`,
	}

	for _, q := range queries {
		if _, err := DB.Exec(q); err != nil {
			return err
		}
	}

	var hasDiagnostic bool
	if err := DB.QueryRow("SELECT EXISTS(SELECT 1 FROM pragma_table_info('audit_logs') WHERE name='diagnostic')").Scan(&hasDiagnostic); err != nil {
		return err
	}
	if !hasDiagnostic {
		if _, err := DB.Exec("ALTER TABLE audit_logs ADD COLUMN diagnostic TEXT"); err != nil {
			return err
		}
	}

	// Preserve the Logo and footer in databases created before gradient settings.
	var hasGradient bool
	if err := DB.QueryRow("SELECT EXISTS(SELECT 1 FROM pragma_table_info('ui_configs') WHERE name='gradient')").Scan(&hasGradient); err != nil {
		return err
	}
	if !hasGradient {
		_, err := DB.Exec("ALTER TABLE ui_configs ADD COLUMN gradient TEXT NOT NULL DEFAULT ''")
		return err
	}
	return nil
}

func seedDefaultData() error {
	// 初始化功能开关
	features := []struct {
		Key, Name, Desc string
		Order           int
	}{
		{"file_transfer", "文件传输", "P2P 文件传输功能，支持大文件分块传输", 1},
		{"text_transfer", "文本传输", "实时文本和图片传输功能", 2},
		{"desktop_share", "桌面共享", "远程桌面共享与观看功能", 3},
	}

	for _, f := range features {
		if _, err := DB.Exec(
			"INSERT OR IGNORE INTO feature_settings (feature_key, feature_name, description, sort_order) VALUES (?, ?, ?, ?)",
			f.Key, f.Name, f.Desc, f.Order,
		); err != nil {
			return fmt.Errorf("初始化功能设置: %w", err)
		}
	}

	// 初始化站点配置
	configs := []struct {
		Key, Value, Desc string
	}{
		// 中继设置
		{"relay_enabled", "true", "WebSocket 中继服务总开关"},
		{"relay_auto_fallback", "true", "文件/文本首次 P2P 建连失败时是否自动使用 WS"},
		{"relay_max_file_size", "0", "WS 降级时允许传输的最大文件大小(MB)，0 表示不限制"},
		// ICE 服务器配置
		{"ice_servers", `[{"urls":"stun:stun.l.google.com:19302","type":"stun"},{"urls":"stun:stun1.l.google.com:19302","type":"stun"},{"urls":"stun:stun.miwifi.com:3478","type":"stun"},{"urls":"stun:stun.easyvoip.com:3478","type":"stun"},{"urls":"stun:global.stun.twilio.com:3478","type":"stun"}]`, "默认 ICE (STUN/TURN) 服务器列表，JSON 格式"},
		// 安全设置
		{"security_password_enabled", "false", "是否启用房间创建密码验证"},
		{"security_password_global", "", "全局房间创建密码（对所有类型生效）"},
		{"security_password_file_transfer", "", "文件传输房间创建密码（留空则使用全局密码）"},
		{"security_password_text_transfer", "", "文本传输房间创建密码（留空则使用全局密码）"},
		{"security_password_desktop_share", "", "桌面共享房间创建密码（留空则使用全局密码）"},
		// 微信群配置
		{"wechat_enabled", "true", "是否显示微信群 Tab"},
		{"wechat_qr_url", "https://cdn-img.luxika.cc//i/2025/09/04/68b8f0d135edc.png", "微信群二维码图片 URL"},
		{"wechat_title", "加入微信交流群", "微信群标题"},
		{"wechat_subtitle", "佬们有意见/建议/bug反馈或者奇思妙想想来交流，可以扫码加入", "微信群副标题"},
		{"relay_kib_s", "0", "全站 WS 出站限速 KiB/s"},
		{"relay_daily_mib", "0", "每日 WS 出站配额 MiB"},
		{"relay_rooms", "0", "最大并发中继房间数"},
		{"audit_max_mib", "0", "SQLite 容量目标 MiB，仅清理最早的运行日志"},
		{"audit_days", "0", "运行日志保留天数"},
		{"ip_allow", "", "允许访问的 IP 或网段"},
		{"ip_deny", "", "禁止访问的 IP 或网段"},
		{"login_rpm", "0", "每 IP 每分钟后台登录请求数"},
		{"ip_rpm", "0", "每 IP 每分钟公共接口请求数"},
		{"create_rpm", "0", "每 IP 每分钟创建房间请求数"},
		// 审计设置
		{"audit_enabled", "false", "是否启用运行日志记录"},
	}

	for _, c := range configs {
		if _, err := DB.Exec(
			"INSERT OR IGNORE INTO site_config (config_key, config_value, description) VALUES (?, ?, ?)",
			c.Key, c.Value, c.Desc,
		); err != nil {
			return fmt.Errorf("初始化站点设置: %w", err)
		}
	}
	return nil
}

func cleanupSessionsLoop(db *sql.DB, stop <-chan struct{}) {
	ticker := time.NewTicker(30 * time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-stop:
			return
		case <-ticker.C:
			db.Exec("DELETE FROM sessions WHERE expires_at < ?", time.Now())
		}
	}
}

// === 用户认证 ===

// ValidateCredentials 验证用户凭据
func ValidateCredentials(username, password string) (int64, error) {
	var id int64
	var hash string
	err := DB.QueryRow("SELECT id, password FROM users WHERE username = ?", username).Scan(&id, &hash)
	if err != nil {
		return 0, err
	}
	if err := bcrypt.CompareHashAndPassword([]byte(hash), []byte(password)); err != nil {
		return 0, err
	}
	return id, nil
}

// CreateSession 创建会话
func CreateSession(userID int64) (string, error) {
	bytes := make([]byte, 32)
	if _, err := rand.Read(bytes); err != nil {
		return "", err
	}
	token := hex.EncodeToString(bytes)
	expiresAt := time.Now().Add(24 * time.Hour)

	_, err := DB.Exec(
		"INSERT INTO sessions (user_id, token, expires_at) VALUES (?, ?, ?)",
		userID, token, expiresAt,
	)
	return token, err
}

// ValidateSession 验证会话 token
func ValidateSession(token string) (int64, error) {
	var userID int64
	err := DB.QueryRow(
		"SELECT user_id FROM sessions WHERE token = ? AND expires_at > ?",
		token, time.Now(),
	).Scan(&userID)
	return userID, err
}

// DeleteSession 删除会话
func DeleteSession(token string) error {
	_, err := DB.Exec("DELETE FROM sessions WHERE token = ?", token)
	return err
}

// GetUserByID 根据 ID 获取用户名
func GetUserByID(id int64) (string, error) {
	var username string
	err := DB.QueryRow("SELECT username FROM users WHERE id = ?", id).Scan(&username)
	return username, err
}

// ChangeUserPassword 修改用户密码，并清理该用户的所有会话
func ChangeUserPassword(userID int64, currentPassword, newPassword string) error {
	var storedHash string
	if err := DB.QueryRow("SELECT password FROM users WHERE id = ?", userID).Scan(&storedHash); err != nil {
		return err
	}

	if err := bcrypt.CompareHashAndPassword([]byte(storedHash), []byte(currentPassword)); err != nil {
		return err
	}

	newHash, err := bcrypt.GenerateFromPassword([]byte(newPassword), bcrypt.DefaultCost)
	if err != nil {
		return err
	}

	tx, err := DB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	if _, err := tx.Exec(
		"UPDATE users SET password = ?, updated_at = ? WHERE id = ?",
		string(newHash), time.Now(), userID,
	); err != nil {
		return err
	}

	if _, err := tx.Exec("DELETE FROM sessions WHERE user_id = ?", userID); err != nil {
		return err
	}

	return tx.Commit()
}

// === 功能管理 ===

// FeatureSetting 功能设置
type FeatureSetting struct {
	Key         string `json:"key"`
	Name        string `json:"name"`
	Description string `json:"description"`
	Enabled     bool   `json:"enabled"`
	SortOrder   int    `json:"sort_order"`
}

// GetAllFeatures 获取所有功能设置
func GetAllFeatures() ([]FeatureSetting, error) {
	rows, err := DB.Query(
		"SELECT feature_key, feature_name, description, enabled, sort_order FROM feature_settings ORDER BY sort_order",
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var features []FeatureSetting
	for rows.Next() {
		var f FeatureSetting
		var enabled int
		if err := rows.Scan(&f.Key, &f.Name, &f.Description, &enabled, &f.SortOrder); err != nil {
			continue
		}
		f.Enabled = enabled == 1
		features = append(features, f)
	}
	return features, nil
}

// UpdateFeatureEnabled 更新功能启用状态
func UpdateFeatureEnabled(key string, enabled bool) error {
	val := 0
	if enabled {
		val = 1
	}
	result, err := DB.Exec(
		"UPDATE feature_settings SET enabled = ?, updated_at = ? WHERE feature_key = ?",
		val, time.Now(), key,
	)
	if err != nil {
		return err
	}
	rows, _ := result.RowsAffected()
	if rows == 0 {
		return sql.ErrNoRows
	}
	return nil
}

// === 站点配置 ===

// SiteConfigItem 站点配置项
type SiteConfigItem struct {
	Key         string `json:"key"`
	Value       string `json:"value"`
	Description string `json:"description"`
}

// GetAllSiteConfig 获取所有站点配置
func GetAllSiteConfig() ([]SiteConfigItem, error) {
	rows, err := DB.Query("SELECT config_key, config_value, description FROM site_config ORDER BY id")
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var items []SiteConfigItem
	for rows.Next() {
		var item SiteConfigItem
		if err := rows.Scan(&item.Key, &item.Value, &item.Description); err != nil {
			continue
		}
		items = append(items, item)
	}
	return items, nil
}

// GetSiteConfigMap 获取站点配置为 map
func GetSiteConfigMap() (map[string]string, error) {
	items, err := GetAllSiteConfig()
	if err != nil {
		return nil, err
	}
	m := make(map[string]string, len(items))
	for _, item := range items {
		m[item.Key] = item.Value
	}
	return m, nil
}

// GetSiteConfig 获取单个站点配置
func GetSiteConfig(key string) (string, error) {
	var value string
	err := DB.QueryRow("SELECT config_value FROM site_config WHERE config_key = ?", key).Scan(&value)
	return value, err
}

// UpdateSiteConfig 更新站点配置
func UpdateSiteConfig(key, value string) error {
	result, err := DB.Exec(
		"UPDATE site_config SET config_value = ?, updated_at = ? WHERE config_key = ?",
		value, time.Now(), key,
	)
	if err != nil {
		return err
	}
	rows, _ := result.RowsAffected()
	if rows == 0 {
		return sql.ErrNoRows
	}
	return nil
}

// BatchUpdateSiteConfig 批量更新站点配置
func BatchUpdateSiteConfig(configs map[string]string) error {
	tx, err := DB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	stmt, err := tx.Prepare("UPDATE site_config SET config_value = ?, updated_at = ? WHERE config_key = ?")
	if err != nil {
		return err
	}
	defer stmt.Close()

	now := time.Now()
	for key, value := range configs {
		if _, err := stmt.Exec(value, now, key); err != nil {
			return err
		}
	}

	return tx.Commit()
}

// === 运行日志 ===

// AuditLog 运行日志记录
type AuditLog struct {
	Diagnostic  *TransferDiagnostic `json:"diagnostic,omitempty"`
	ID          int64               `json:"id"`
	RoomCode    string              `json:"room_code"`
	ClientIP    string              `json:"client_ip"`
	Role        string              `json:"role"`
	FeatureType string              `json:"feature_type"`
	FileName    string              `json:"file_name,omitempty"`
	FileSize    int64               `json:"file_size,omitempty"`
	FileType    string              `json:"file_type,omitempty"`
	Action      string              `json:"action"`
	CreatedAt   string              `json:"created_at"`
}

type AuditLogQuery struct {
	GroupID   int64
	Category  string
	Page      int
	PageSize  int
	RoomCode  string
	Action    string
	Feature   string
	ClientIP  string
	Keyword   string
	StartTime string
	EndTime   string
}

type ConnectionQualityStats struct {
	P2PSuccess        int `json:"p2p_success"`
	P2PFailed         int `json:"p2p_failed"`
	WSFallbackSuccess int `json:"ws_fallback_success"`
	P2PSuccessRate    int `json:"p2p_success_rate"`
}

type IPCountStat struct {
	IP    string `json:"ip"`
	Count int    `json:"count"`
}

// IsAuditEnabled 检查审计功能是否启用
func IsAuditEnabled() bool {
	val, err := GetSiteConfig("audit_enabled")
	if err != nil {
		return false
	}
	return val == "true"
}

// InsertAuditLog 插入运行日志
func InsertAuditLog(roomCode, clientIP, role, featureType, fileName string, fileSize int64, fileType, action string) error {
	_, err := DB.Exec(
		`INSERT INTO audit_logs (room_code, client_ip, role, feature_type, file_name, file_size, file_type, action, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		roomCode, clientIP, role, featureType, fileName, fileSize, fileType, action, time.Now().UTC().Format(time.RFC3339Nano),
	)
	return err
}

// GetAuditLogs 分页查询运行日志
func GetAuditLogs(q AuditLogQuery) ([]AuditLog, int, error) {
	return GetAuditLogsContext(context.Background(), q)
}

func GetAuditLogsContext(ctx context.Context, q AuditLogQuery) ([]AuditLog, int, error) {
	if q.Page < 1 {
		q.Page = 1
	}
	if q.PageSize < 1 || q.PageSize > 100 {
		q.PageSize = 20
	}

	whereSQL, args := q.where()
	countSQL := "SELECT COUNT(*) FROM audit_logs" + whereSQL
	var total int
	if err := auditReader.QueryRowContext(ctx, countSQL, args...).Scan(&total); err != nil {
		return nil, 0, err
	}

	offset := (q.Page - 1) * q.PageSize
	querySQL := `SELECT id, room_code, client_ip, role, feature_type, file_name, file_size, file_type, action, coalesce(diagnostic,''), replace(` + auditStamp + `,' ','T')||'+08:00'
 FROM audit_logs` + whereSQL + " ORDER BY " + auditStamp + " DESC,id DESC LIMIT ? OFFSET ?"
	queryArgs := append(args, q.PageSize, offset)

	rows, err := auditReader.QueryContext(ctx, querySQL, queryArgs...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()

	var logs []AuditLog
	for rows.Next() {
		var l AuditLog
		var diagnostic string
		if err := rows.Scan(&l.ID, &l.RoomCode, &l.ClientIP, &l.Role, &l.FeatureType, &l.FileName, &l.FileSize, &l.FileType, &l.Action, &diagnostic, &l.CreatedAt); err != nil {
			continue
		}
		if diagnostic != "" {
			var d TransferDiagnostic
			if json.Unmarshal([]byte(diagnostic), &d) == nil {
				l.Diagnostic = &d
			}
		}
		logs = append(logs, l)
	}
	return logs, total, rows.Err()
}

// ClearAuditLogs 清空运行日志
func ClearAuditLogs() error {
	_, err := DB.Exec("DELETE FROM audit_logs")
	return err
}

func GetConnectionQualityStats() (ConnectionQualityStats, error) {
	stats := ConnectionQualityStats{}

	if err := DB.QueryRow("SELECT COUNT(*) FROM audit_logs WHERE action = ?", "p2p_success").Scan(&stats.P2PSuccess); err != nil {
		return stats, err
	}
	if err := DB.QueryRow("SELECT COUNT(*) FROM audit_logs WHERE action = ?", "p2p_failed").Scan(&stats.P2PFailed); err != nil {
		return stats, err
	}
	if err := DB.QueryRow("SELECT COUNT(*) FROM audit_logs WHERE action = ?", "ws_fallback_success").Scan(&stats.WSFallbackSuccess); err != nil {
		return stats, err
	}

	total := stats.P2PSuccess + stats.P2PFailed
	if total > 0 {
		stats.P2PSuccessRate = int(float64(stats.P2PSuccess) / float64(total) * 100)
	}

	return stats, nil
}

func GetTopClientIPs(limit int) ([]IPCountStat, error) {
	if limit <= 0 {
		limit = 10
	}

	rows, err := DB.Query(`
		SELECT client_ip, COUNT(*) as cnt
		FROM audit_logs
		WHERE client_ip != ''
		GROUP BY client_ip
		ORDER BY cnt DESC
		LIMIT ?
	`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	result := make([]IPCountStat, 0, limit)
	for rows.Next() {
		var row IPCountStat
		if err := rows.Scan(&row.IP, &row.Count); err != nil {
			continue
		}
		result = append(result, row)
	}
	return result, nil
}
