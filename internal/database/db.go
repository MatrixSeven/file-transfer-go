package database

import (
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"log"
	"os"
	"path/filepath"
	"time"

	"golang.org/x/crypto/bcrypt"
	_ "modernc.org/sqlite"
)

var DB *sql.DB

// Init 初始化数据库
func Init(dataDir string) error {
	if err := os.MkdirAll(dataDir, 0755); err != nil {
		return err
	}

	dbPath := filepath.Join(dataDir, "chuan.db")
	var err error
	DB, err = sql.Open("sqlite", dbPath)
	if err != nil {
		return err
	}

	// SQLite 优化
	DB.Exec("PRAGMA journal_mode=WAL")
	DB.Exec("PRAGMA busy_timeout=5000")
	DB.SetMaxOpenConns(1) // SQLite 单写

	if err := createTables(); err != nil {
		return err
	}

	seedDefaultData()

	go cleanupSessionsLoop()

	log.Printf("📦 数据库初始化完成: %s", dbPath)
	return nil
}

// Close 关闭数据库连接
func Close() {
	if DB != nil {
		DB.Close()
	}
}

func createTables() error {
	queries := []string{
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
	}

	for _, q := range queries {
		if _, err := DB.Exec(q); err != nil {
			return err
		}
	}
	return nil
}

func seedDefaultData() {
	// 创建默认管理员
	var count int
	DB.QueryRow("SELECT COUNT(*) FROM users").Scan(&count)
	if count == 0 {
		hash, err := bcrypt.GenerateFromPassword([]byte("admin"), bcrypt.DefaultCost)
		if err != nil {
			log.Printf("❌ 创建默认密码失败: %v", err)
			return
		}
		DB.Exec("INSERT INTO users (username, password) VALUES (?, ?)", "admin", string(hash))
		log.Println("📝 创建默认管理员账户: admin/admin")
	}

	// 初始化功能开关
	features := []struct {
		Key, Name, Desc string
		Order           int
	}{
		{"file_transfer", "文件传输", "P2P 文件传输功能，支持大文件分块传输", 1},
		{"text_transfer", "文本传输", "实时文本和图片传输功能", 2},
		{"desktop_share", "桌面共享", "远程桌面共享与观看功能", 3},
		{"voice_chat", "语音通话", "基于 WebRTC 的实时语音通话", 4},
	}

	for _, f := range features {
		DB.Exec(
			"INSERT OR IGNORE INTO feature_settings (feature_key, feature_name, description, sort_order) VALUES (?, ?, ?, ?)",
			f.Key, f.Name, f.Desc, f.Order,
		)
	}

	// 初始化站点配置
	configs := []struct {
		Key, Value, Desc string
	}{
		// 中继设置
		{"relay_enabled", "true", "WebSocket 中继服务总开关"},
		{"relay_auto_fallback", "true", "文件/文本传输是否支持自动 WS 降级"},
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
	}

	for _, c := range configs {
		DB.Exec(
			"INSERT OR IGNORE INTO site_config (config_key, config_value, description) VALUES (?, ?, ?)",
			c.Key, c.Value, c.Desc,
		)
	}
}

func cleanupSessionsLoop() {
	ticker := time.NewTicker(30 * time.Minute)
	defer ticker.Stop()
	for range ticker.C {
		DB.Exec("DELETE FROM sessions WHERE expires_at < ?", time.Now())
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
