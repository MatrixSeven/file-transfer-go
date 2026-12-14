package database

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"golang.org/x/crypto/bcrypt"
)

func TestBootstrapRandomPasswordAndPersistence(t *testing.T) {
	t.Setenv("CHUAN_ADMIN_PASSWORD", "")
	dir := t.TempDir()
	if err := Init(dir); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(Close)
	contents, err := os.ReadFile(filepath.Join(dir, initialPasswordFile))
	if err != nil {
		t.Fatal(err)
	}
	password := strings.TrimSpace(string(contents))
	if len(password) != 32 {
		t.Fatal("initial password must have 192 bits of random entropy")
	}
	if _, err := ValidateCredentials("admin", "admin"); err == nil {
		t.Fatal("legacy default password must not authenticate")
	}
	if _, err := ValidateCredentials("admin", password); err != nil {
		t.Fatal("generated password does not authenticate")
	}
	info, err := os.Stat(filepath.Join(dir, initialPasswordFile))
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0600 {
		t.Fatal("initial password is not owner-only")
	}
	if err := UpdateSiteConfig("relay_enabled", "false"); err != nil {
		t.Fatal(err)
	}
	Close()
	t.Setenv("CHUAN_ADMIN_PASSWORD", "different-configured-password")
	if err := Init(dir); err != nil {
		t.Fatal(err)
	}
	if _, err := ValidateCredentials("admin", password); err != nil {
		t.Fatal("restart replaced the existing password")
	}
	if value, err := GetSiteConfig("relay_enabled"); err != nil || value != "false" {
		t.Fatal("restart did not preserve configuration")
	}
}

func TestBootstrapConfiguredPasswordAndChangedPasswordArePreserved(t *testing.T) {
	t.Setenv("CHUAN_ADMIN_PASSWORD", "initial-configured-password")
	dir := t.TempDir()
	if err := Init(dir); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(Close)
	id, err := ValidateCredentials("admin", "initial-configured-password")
	if err != nil {
		t.Fatal("configured password does not authenticate")
	}
	if _, err := os.Stat(filepath.Join(dir, initialPasswordFile)); !os.IsNotExist(err) {
		t.Fatal("explicit password must not be copied to a plaintext file")
	}
	if err := ChangeUserPassword(id, "initial-configured-password", "my-changed-password"); err != nil {
		t.Fatal(err)
	}
	Close()
	if err := Init(dir); err != nil {
		t.Fatal(err)
	}
	if _, err := ValidateCredentials("admin", "my-changed-password"); err != nil {
		t.Fatal("restart overwrote an administrator's changed password")
	}
}

func TestLegacyDefaultPasswordMigrationRevokesSessions(t *testing.T) {
	t.Setenv("CHUAN_ADMIN_PASSWORD", "migration-new-password")
	dir := t.TempDir()
	if err := Init(dir); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(Close)
	id, err := ValidateCredentials("admin", "migration-new-password")
	if err != nil {
		t.Fatal(err)
	}
	hash, err := bcrypt.GenerateFromPassword([]byte("admin"), bcrypt.DefaultCost)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := DB.Exec("UPDATE users SET password = ? WHERE id = ?", string(hash), id); err != nil {
		t.Fatal(err)
	}
	token, err := CreateSession(id)
	if err != nil {
		t.Fatal(err)
	}
	Close()
	if err := Init(dir); err != nil {
		t.Fatal(err)
	}
	if _, err := ValidateCredentials("admin", "admin"); err == nil {
		t.Fatal("legacy password still works after migration")
	}
	if _, err := ValidateCredentials("admin", "migration-new-password"); err != nil {
		t.Fatal("replacement password does not authenticate")
	}
	if _, err := ValidateSession(token); err == nil {
		t.Fatal("legacy session remained valid after password migration")
	}
}

func TestBootstrapRejectsWeakConfigurationAndUnsafePasswordFile(t *testing.T) {
	t.Setenv("CHUAN_ADMIN_PASSWORD", "admin")
	if err := Init(t.TempDir()); err == nil {
		Close()
		t.Fatal("weak configured password accepted")
	}
	t.Setenv("CHUAN_ADMIN_PASSWORD", "")
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, initialPasswordFile), 0700); err != nil {
		t.Fatal(err)
	}
	if err := Init(dir); err == nil {
		Close()
		t.Fatal("unsafe initial-password path accepted")
	}
}

func TestBootstrapConfiguredPasswordValidation(t *testing.T) {
	for _, password := range []string{"admin", strings.Repeat("a", 73), strings.Repeat(" ", 12), " leading-password", "trailing-password "} {
		t.Setenv("CHUAN_ADMIN_PASSWORD", password)
		if _, _, err := bootstrapPassword(t.TempDir()); err == nil {
			t.Fatal("invalid configured bootstrap password accepted")
		}
	}
	for _, size := range []int{12, 72} {
		password := strings.Repeat("a", size)
		t.Setenv("CHUAN_ADMIN_PASSWORD", password)
		result, generated, err := bootstrapPassword(t.TempDir())
		if err != nil || generated || result != password {
			t.Fatal("valid configured bootstrap password rejected or changed")
		}
	}
}
