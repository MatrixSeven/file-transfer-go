package handlers

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"

	"chuan/internal/database"
)

func TestGetPublicFeaturesReturnsOnlyNonSecretConfig(t *testing.T) {
	if err := database.Init(t.TempDir()); err != nil {
		t.Fatalf("initialize test database: %v", err)
	}
	t.Cleanup(database.Close)

	configured := map[string]string{
		"relay_enabled":                   "false",
		"relay_auto_fallback":             "false",
		"relay_max_file_size":             "42",
		"wechat_enabled":                  "false",
		"wechat_qr_url":                   "https://example.test/public.png",
		"wechat_title":                    "Public title",
		"wechat_subtitle":                 "Public subtitle",
		"security_password_enabled":       "true",
		"security_password_global":        "global-secret",
		"security_password_file_transfer": "file-secret",
		"security_password_text_transfer": "text-secret",
		"security_password_desktop_share": "desktop-secret",
		"ice_servers":                     `[{"urls":"turn:private.example.test","username":"turn-user","credential":"turn-secret"}]`,
	}
	for key, value := range configured {
		if err := database.UpdateSiteConfig(key, value); err != nil {
			t.Fatalf("configure %s: %v", key, err)
		}
	}

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/features", nil)
	new(DashboardHandler).GetPublicFeatures(recorder, request)

	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d", recorder.Code, http.StatusOK)
	}
	var response struct {
		Success bool              `json:"success"`
		Config  map[string]string `json:"config"`
	}
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if !response.Success {
		t.Fatal("public features response was not successful")
	}

	want := map[string]string{
		"relay_enabled":       "false",
		"relay_auto_fallback": "false",
		"relay_max_file_size": "42",
		"wechat_enabled":      "false",
		"wechat_qr_url":       "https://example.test/public.png",
		"wechat_title":        "Public title",
		"wechat_subtitle":     "Public subtitle",
	}
	if !reflect.DeepEqual(response.Config, want) {
		t.Fatalf("public config = %#v, want %#v", response.Config, want)
	}
}
