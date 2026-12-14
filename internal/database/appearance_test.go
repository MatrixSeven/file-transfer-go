package database

import (
	"database/sql"
	"path/filepath"
	"testing"
)

func TestUpgradeAppearancePreservesLogoAndFooter(t *testing.T) {
	dir := t.TempDir()
	old, err := sql.Open("sqlite", filepath.Join(dir, "chuan.db"))
	if err != nil {
		t.Fatal(err)
	}
	_, err = old.Exec(`CREATE TABLE ui_configs(id INTEGER PRIMARY KEY, logo TEXT,show_footer INTEGER,footer_text TEXT);
	INSERT INTO ui_configs VALUES(1, '/logo.png', 1, '原页脚')`)
	old.Close()
	if err != nil {
		t.Fatal(err)
	}

	want := Appearance{Logo: "/logo.png", Footer: true, FooterText: "原页脚"}
	for _, colors := range []string{"#012345,#56789a,#bcdef0", ""} {
		if err := Init(dir); err != nil {
			t.Fatal(err)
		}
		if got, err := ReadAppearance(); err != nil || got != want {
			Close()
			t.Fatalf("configuration after restart: %+v, %v", got, err)
		}
		want.Gradient = colors
		if err := SaveAppearance(want); err != nil {
			Close()
			t.Fatal(err)
		}
		got, err := ReadAppearance()
		Close()
		if err != nil || got != want {
			t.Fatalf("configuration after save: %+v, %v", got, err)
		}
	}
}
