package handlers

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"chuan/internal/database"

	"github.com/gorilla/websocket"
)

func TestActiveRoomsMasksBothEndpoints(t *testing.T) {
	t.Setenv("TRUSTED_PROXY_CIDRS", "127.0.0.1/32")
	if err := database.Init(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(database.Close)
	h := NewHandler()
	h.WebRTCService().CreateRoom("123456")
	server := httptest.NewServer(http.HandlerFunc(h.HandleWebRTCWebSocket))
	t.Cleanup(server.Close)
	for _, peer := range []struct{ role, ip string }{
		{"sender", "192.0.2.30"},
		{"receiver", "203.0.113.9"},
	} {
		url := "ws" + strings.TrimPrefix(server.URL, "http") + "/api/ws/webrtc?code=123456&protocol=2&role=" + peer.role
		conn, _, err := websocket.DefaultDialer.Dial(url, http.Header{"X-Forwarded-For": {peer.ip}})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { conn.Close() })
		conn.SetReadDeadline(time.Now().Add(3 * time.Second))
		var ready struct{ Type string }
		if err := conn.ReadJSON(&ready); err != nil || ready.Type != "session-ready" {
			t.Fatalf("connect %s: %s, %v", peer.role, ready.Type, err)
		}
	}
	rec := httptest.NewRecorder()
	NewDashboardHandler(h.WebRTCService()).GetActiveRooms(rec, httptest.NewRequest("GET", "/api/dashboard/rooms", nil))
	var result struct {
		Rooms []struct {
			Sender   string `json:"sender_ip"`
			Receiver string `json:"receiver_ip"`
		}
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil || len(result.Rooms) != 1 {
		t.Fatalf("unexpected rooms response: %v", err)
	}
	if room := result.Rooms[0]; room.Sender != "192.*.*.30" || room.Receiver != "203.*.*.9" {
		t.Fatalf("unexpected endpoint masks: %+v", room)
	}
}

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
	if _, err := database.DB.Exec(
		"INSERT INTO feature_settings (feature_key, feature_name, description, enabled, sort_order) VALUES (?, ?, ?, ?, ?)",
		"internal_debug", "Internal sentinel", "must not be public", 1, 99,
	); err != nil {
		t.Fatalf("insert internal feature sentinel: %v", err)
	}

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/features", nil)
	new(DashboardHandler).GetPublicFeatures(recorder, request)

	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d", recorder.Code, http.StatusOK)
	}
	body := recorder.Body.Bytes()
	for _, sentinel := range []string{
		"global-secret",
		"file-secret",
		"text-secret",
		"desktop-secret",
		"turn-secret",
		"turn-user",
		"internal_debug",
		"voice_chat",
	} {
		if strings.Contains(string(body), sentinel) {
			t.Fatalf("public response exposed sentinel %q: %s", sentinel, body)
		}
	}

	var response struct {
		Success  bool              `json:"success"`
		Features map[string]bool   `json:"features"`
		Config   map[string]string `json:"config"`
	}
	if err := json.NewDecoder(bytes.NewReader(body)).Decode(&response); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if !response.Success {
		t.Fatal("public features response was not successful")
	}
	wantFeatures := map[string]bool{
		"file_transfer": true,
		"text_transfer": true,
		"desktop_share": true,
	}
	if !reflect.DeepEqual(response.Features, wantFeatures) {
		t.Fatalf("public features = %#v, want %#v", response.Features, wantFeatures)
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

func TestGetIceServersRequiresExactSessionCredential(t *testing.T) {
	if err := database.Init(t.TempDir()); err != nil {
		t.Fatalf("initialize test database: %v", err)
	}
	t.Cleanup(database.Close)
	const iceServers = `[{"urls":"turn:private.example.test","username":"turn-user","credential":"turn-secret","type":"turn"}]`
	if err := database.UpdateSiteConfig("ice_servers", iceServers); err != nil {
		t.Fatalf("configure ICE servers: %v", err)
	}

	handler := NewHandler()
	const roomCode = "ICEAUTH"
	handler.webrtcService.CreateRoom(roomCode)
	mux := http.NewServeMux()
	mux.HandleFunc("/api/ws/webrtc", handler.HandleWebRTCWebSocket)
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)

	wsURL := "ws" + strings.TrimPrefix(server.URL, "http") +
		"/api/ws/webrtc?code=" + roomCode + "&role=sender&protocol=2"
	signaling, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("connect signaling client: %v", err)
	}
	t.Cleanup(func() { signaling.Close() })
	var ready struct {
		Type    string `json:"type"`
		Payload struct {
			ProtocolVersion int    `json:"protocolVersion"`
			RelayToken      string `json:"relayToken"`
		} `json:"payload"`
	}
	if err := signaling.ReadJSON(&ready); err != nil {
		t.Fatalf("read session-ready: %v", err)
	}
	if ready.Type != "session-ready" || ready.Payload.ProtocolVersion != 2 || ready.Payload.RelayToken == "" {
		t.Fatalf("invalid session-ready payload: %#v", ready)
	}

	tests := []struct {
		name          string
		query         string
		authorization string
		wantStatus    int
		wantServers   bool
	}{
		{name: "missing credentials", wantStatus: http.StatusUnauthorized},
		{
			name:       "missing bearer token",
			query:      "?code=" + roomCode + "&role=sender&protocol=2",
			wantStatus: http.StatusUnauthorized,
		},
		{
			name:          "wrong token",
			query:         "?code=" + roomCode + "&role=sender&protocol=2",
			authorization: "Bearer wrong-token",
			wantStatus:    http.StatusForbidden,
		},
		{
			name:          "wrong role",
			query:         "?code=" + roomCode + "&role=receiver&protocol=2",
			authorization: "Bearer " + ready.Payload.RelayToken,
			wantStatus:    http.StatusForbidden,
		},
		{
			name:          "non canonical protocol",
			query:         "?code=" + roomCode + "&role=sender&protocol=02",
			authorization: "Bearer " + ready.Payload.RelayToken,
			wantStatus:    http.StatusUnauthorized,
		},
		{
			name:          "exact active session",
			query:         "?code=" + roomCode + "&role=sender&protocol=2",
			authorization: "Bearer " + ready.Payload.RelayToken,
			wantStatus:    http.StatusOK,
			wantServers:   true,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			request := httptest.NewRequest(http.MethodGet, "/api/ice-servers"+tt.query, nil)
			if tt.authorization != "" {
				request.Header.Set("Authorization", tt.authorization)
			}
			recorder := httptest.NewRecorder()
			handler.GetIceServersHandler(recorder, request)

			if recorder.Code != tt.wantStatus {
				t.Fatalf("status = %d, want %d; body=%s", recorder.Code, tt.wantStatus, recorder.Body.Bytes())
			}
			if got := recorder.Header().Get("Cache-Control"); got != "no-store" {
				t.Fatalf("Cache-Control = %q, want no-store", got)
			}
			body := recorder.Body.String()
			if tt.wantServers {
				if !strings.Contains(body, "turn-secret") || !strings.Contains(body, "turn-user") {
					t.Fatalf("authorized response omitted configured ICE server: %s", body)
				}
			} else if strings.Contains(body, "servers") || strings.Contains(body, "turn-secret") || strings.Contains(body, "turn-user") {
				t.Fatalf("unauthorized response exposed ICE server data: %s", body)
			}
		})
	}
}
