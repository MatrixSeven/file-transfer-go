package database

import (
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/crypto/bcrypt"
)

const initialPasswordFile = "initial-admin-password"

// Never replace an existing non-default password. Also retire legacy admin/admin
// installations, invalidating their sessions in the same database transaction.
func ensureAdminAccount(db *sql.DB, dataDir string) error {
	var count int
	if err := db.QueryRow("SELECT COUNT(*) FROM users").Scan(&count); err != nil {
		return err
	}
	var adminID int64
	if count > 0 {
		var hash string
		err := db.QueryRow("SELECT id, password FROM users WHERE username = ?", "admin").Scan(&adminID, &hash)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if bcrypt.CompareHashAndPassword([]byte(hash), []byte("admin")) != nil {
			return nil
		}
	}

	password, generated, err := bootstrapPassword(dataDir)
	if err != nil {
		return fmt.Errorf("初始化管理员密码: %w", err)
	}
	hash, err := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
	if err != nil {
		return err
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if count == 0 {
		_, err = tx.Exec("INSERT INTO users (username, password) VALUES (?, ?)", "admin", string(hash))
	} else {
		_, err = tx.Exec("UPDATE users SET password = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?", string(hash), adminID)
		if err == nil {
			_, err = tx.Exec("DELETE FROM sessions WHERE user_id = ?", adminID)
		}
	}
	if err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	if count > 0 {
		log.Println("🔐 已更换旧版默认管理员密码，并注销旧会话")
	}
	if generated {
		log.Printf("🔐 管理员 admin 的随机初始密码保存在 %s（仅文件所有者可读）", filepath.Join(dataDir, initialPasswordFile))
	} else {
		log.Println("🔐 已使用 CHUAN_ADMIN_PASSWORD 初始化管理员 admin")
	}
	return nil
}

func bootstrapPassword(dataDir string) (string, bool, error) {
	if password := os.Getenv("CHUAN_ADMIN_PASSWORD"); password != "" {
		if len(password) < 12 || len(password) > 72 || strings.TrimSpace(password) != password {
			return "", false, errors.New("CHUAN_ADMIN_PASSWORD 必须为 12–72 字节且首尾不能有空白")
		}
		return password, false, nil
	}
	passwordPath := filepath.Join(dataDir, initialPasswordFile)
	if info, err := os.Lstat(passwordPath); err == nil {
		if !info.Mode().IsRegular() {
			return "", false, errors.New("初始密码路径不是普通文件")
		}
		if err := os.Chmod(passwordPath, 0600); err != nil {
			return "", false, err
		}
		contents, err := os.ReadFile(passwordPath)
		password := strings.TrimSpace(string(contents))
		if err != nil {
			return "", false, err
		}
		if len(password) < 32 || len(password) > 72 {
			return "", false, errors.New("初始密码文件无效，请设置 CHUAN_ADMIN_PASSWORD 后重试")
		}
		return password, true, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", false, err
	}
	bytes := make([]byte, 24)
	if _, err := rand.Read(bytes); err != nil {
		return "", false, err
	}
	password := base64.RawURLEncoding.EncodeToString(bytes)
	file, err := os.OpenFile(passwordPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return "", false, err
	}
	_, writeErr := file.WriteString(password + "\n")
	syncErr := file.Sync()
	closeErr := file.Close()
	if err := errors.Join(writeErr, syncErr, closeErr); err != nil {
		return "", false, err
	}
	return password, true, nil
}
