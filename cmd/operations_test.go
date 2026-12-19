package main

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"

	"chuan/internal/database"
	"chuan/internal/middleware"
)

func TestDashboardPoliciesAndRoomControl(t *testing.T) {
	t.Setenv("TRUSTED_PROXY_CIDRS", "")
	if err := database.Init(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	router, stop := setupRouter()
	defer stop()
	token, err := database.CreateSession(1)
	if err != nil {
		t.Fatal(err)
	}
	call := func(method, path, body string, admin bool, want int) []byte {
		t.Helper()
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.RemoteAddr = "192.0.2.7:3211"
		if admin {
			r.Header.Set("Authorization", "Bearer "+token)
		}
		w := httptest.NewRecorder()
		router.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%s %s returned %d expected %d", method, path, w.Code, want)
		}
		return w.Body.Bytes()
	}
	// An upgraded database can still contain the retired voice switch.
	if _, err := database.DB.Exec("INSERT INTO feature_settings (feature_key, feature_name) VALUES ('voice_chat', '语音通话')"); err != nil {
		t.Fatal(err)
	}
	var settings struct{ Features []database.FeatureSetting }
	if err := json.Unmarshal(call("GET", "/api/dashboard/features", "", true, 200), &settings); err != nil || len(settings.Features) != 3 || settings.Features[0].Key != "file_transfer" || settings.Features[1].Key != "text_transfer" || settings.Features[2].Key != "desktop_share" {
		t.Fatal("unexpected dashboard switches", settings.Features, err)
	}
	call("PUT", "/api/dashboard/features/voice_chat", `{"enabled":false}`, true, 400)
	call("PUT", "/api/dashboard/features/desktop_share", `{"enabled":true}`, true, 200)
	call("PUT", "/api/dashboard/appearance", "{}", false, 401)
	for _, body := range []string{`{"logo":"javascript:alert(1)"}`, `{"name":"品牌"}`, `{"color":"#123456"}`, `{"css":"body{}"}`, `{"gradient":"#123456,#abcdef"}`, `{"gradient":"#123456,#abcdef,url(x)"}`} {
		call("PUT", "/api/dashboard/appearance", body, true, 400)
	}
	call("PUT", "/api/dashboard/appearance", `{"logo":"/logo.png","footer":true,"footer_text":"演示","gradient":"#123456,#789abc,#DEF012"}`, true, 200)
	var res struct{ Appearance map[string]any }
	if err := json.Unmarshal(call("GET", "/api/appearance", "", false, 200), &res); err != nil || len(res.Appearance) != 4 || res.Appearance["gradient"] != "#123456,#789abc,#DEF012" || res.Appearance["logo"] != "/logo.png" || res.Appearance["footer"] != true || res.Appearance["footer_text"] != "演示" {
		t.Fatal("unexpected appearance configuration", err)
	}
	if err := database.InsertAuditLog("987654", "192.0.2.7", "sender", "file_transfer", "folder/二月隐私报告.pdf", 77, "", "file_send"); err != nil {
		t.Fatal(err)
	}
	for _, view := range []string{"rooms", "events"} {
		body := string(call("GET", "/api/dashboard/audit-logs?keyword=987654&view="+view, "", true, 200))
		if strings.Contains(body, "987654") || strings.Contains(body, "192.0.2.7") || strings.Contains(body, "folder") || !strings.Contains(body, "二****告.pdf") {
			t.Fatal("missing masked audit log")
		}
	}
	call("POST", "/api/create-room", `{"type":"desktop_share"}`, false, 200)
	var rooms struct {
		Rooms []struct{ ID, Code, Kind string }
	}
	if err := json.Unmarshal(call("GET", "/api/dashboard/rooms", "", true, 200), &rooms); err != nil || len(rooms.Rooms) != 1 {
		t.Fatal("rooms", err)
	}
	room := rooms.Rooms[0]
	if room.Kind != "desktop_share" || room.ID == "" || !strings.Contains(room.Code, "*") {
		t.Fatal("room identity")
	}
	target := "/api/dashboard/rooms/" + room.ID
	call("DELETE", target, "", false, 401)
	previous := middleware.DemoModeEnabled
	defer func() { middleware.DemoModeEnabled = previous }()
	assertClosePermission := func(want bool) {
		t.Helper()
		var response struct {
			CanClose *bool `json:"can_close"`
			Rooms    []struct{ ID string }
		}
		if err := json.Unmarshal(call("GET", "/api/dashboard/rooms", "", true, 200), &response); err != nil ||
			response.CanClose == nil || *response.CanClose != want || len(response.Rooms) != 1 || response.Rooms[0].ID != room.ID {
			t.Fatalf("wrong close capability or demo close changed room: %v", err)
		}
	}
	middleware.DemoModeEnabled = true
	assertClosePermission(false)
	call("DELETE", target, "", true, 403)
	middleware.DemoModeEnabled = false
	assertClosePermission(true)
	call("DELETE", target, "", true, 200)
	call("DELETE", target, "", true, 404)
	call("PUT", "/api/dashboard/config", `{"configs":{"ip_deny":"192.0.2.0/24","audit_days":"-1"}}`, true, 400)
	call("GET", "/api/features", "", false, 200)
	call("PUT", "/api/dashboard/config", `{"configs":{"ip_deny":"192.0.2.0/24","audit_enabled":"true"}}`, true, 200)
	call("GET", "/api/features", "", false, 403)
	call("GET", "/ws/webrtc", "", false, 403)
	call("PUT", "/api/dashboard/config", `{"configs":{"ip_deny":""}}`, true, 200)
	if !database.IsAuditEnabled() {
		t.Fatal("audit flag overwritten")
	}
	call("GET", "/api/features", "", false, 200)
	var stats struct {
		Usage struct{ History []database.Usage }
	}
	if err := json.Unmarshal(call("GET", "/api/dashboard/stats?days=90", "", true, 200), &stats); err != nil || len(stats.Usage.History) != 90 {
		t.Fatal("history", err)
	}
}
