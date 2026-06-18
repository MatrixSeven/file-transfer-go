package services

import (
	"database/sql"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"chuan/internal/database"

	"github.com/gorilla/websocket"
)

func TestParseProtocolVersion(t *testing.T) {
	tests := []struct {
		name  string
		value string
		want  int
	}{
		{name: "missing is legacy version", value: "", want: 1},
		{name: "explicit legacy version", value: "1", want: 1},
		{name: "current version", value: "2", want: 2},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := parseProtocolVersion(tt.value)
			if err != nil {
				t.Fatalf("parseProtocolVersion(%q) returned error: %v", tt.value, err)
			}
			if got != tt.want {
				t.Fatalf("parseProtocolVersion(%q) = %d, want %d", tt.value, got, tt.want)
			}
		})
	}
}

func TestParseProtocolVersionRejectsInvalidValues(t *testing.T) {
	for _, value := range []string{"0", "3", "v2", " 2", "2 ", "-1", "01", "+1", "2.0"} {
		t.Run(value, func(t *testing.T) {
			if _, err := parseProtocolVersion(value); err == nil {
				t.Fatalf("parseProtocolVersion(%q) returned nil error", value)
			}
		})
	}
}

func TestGenerateRelayTokenUsesThirtyTwoRandomBytes(t *testing.T) {
	first, err := generateRelayToken()
	if err != nil {
		t.Fatalf("generateRelayToken() returned error: %v", err)
	}
	second, err := generateRelayToken()
	if err != nil {
		t.Fatalf("generateRelayToken() returned error: %v", err)
	}
	if first == second {
		t.Fatal("generateRelayToken() returned the same token twice")
	}

	decoded, err := base64.RawURLEncoding.DecodeString(first)
	if err != nil {
		t.Fatalf("token is not unpadded base64url: %v", err)
	}
	if len(decoded) != 32 {
		t.Fatalf("decoded token length = %d, want 32", len(decoded))
	}
}

func TestRegisterClientAcceptsPeersUsingSameProtocol(t *testing.T) {
	for _, tt := range []struct {
		name    string
		version int
	}{
		{name: "legacy peers", version: 1},
		{name: "current peers", version: 2},
	} {
		t.Run(tt.name, func(t *testing.T) {
			service := newPolicyTestService("SAME")
			sender := &WebRTCClient{ID: "sender-1", Role: "sender", Room: "SAME", ProtocolVersion: tt.version, RelayToken: "sender-token"}
			receiver := &WebRTCClient{ID: "receiver-1", Role: "receiver", Room: "SAME", ProtocolVersion: tt.version, RelayToken: "receiver-token"}

			peer, registrationErr := service.registerClient("SAME", sender)
			if registrationErr != nil {
				t.Fatalf("register sender returned error: %v", registrationErr)
			}
			if peer != nil {
				t.Fatalf("first client peer = %#v, want nil", peer)
			}
			peer, registrationErr = service.registerClient("SAME", receiver)
			if registrationErr != nil {
				t.Fatalf("register receiver returned error: %v", registrationErr)
			}
			if peer != sender {
				t.Fatalf("receiver peer = %#v, want original sender", peer)
			}

			service.roomsMux.RLock()
			room := service.rooms["SAME"]
			defer service.roomsMux.RUnlock()
			if room.ProtocolVersion != tt.version {
				t.Fatalf("room protocol = %d, want %d", room.ProtocolVersion, tt.version)
			}
			if room.Sender != sender || room.Receiver != receiver {
				t.Fatalf("room clients = (%p, %p), want (%p, %p)", room.Sender, room.Receiver, sender, receiver)
			}
		})
	}
}

func TestRegisterClientRejectsMixedProtocolWithoutRegistration(t *testing.T) {
	service := newPolicyTestService("MIXED")
	legacy := &WebRTCClient{ID: "legacy", Role: "sender", Room: "MIXED", ProtocolVersion: 1, RelayToken: "legacy-token"}
	current := &WebRTCClient{ID: "current", Role: "receiver", Room: "MIXED", ProtocolVersion: 2, RelayToken: "current-token"}

	if _, err := service.registerClient("MIXED", legacy); err != nil {
		t.Fatalf("register legacy sender returned error: %v", err)
	}
	_, registrationErr := service.registerClient("MIXED", current)
	if registrationErr == nil || registrationErr.Code != signalingErrorProtocolVersionMismatch {
		t.Fatalf("mixed protocol error = %#v, want code %q", registrationErr, signalingErrorProtocolVersionMismatch)
	}

	service.roomsMux.RLock()
	defer service.roomsMux.RUnlock()
	room := service.rooms["MIXED"]
	if room.ProtocolVersion != 1 {
		t.Fatalf("room protocol = %d, want first client's version 1", room.ProtocolVersion)
	}
	if room.Receiver != nil {
		t.Fatalf("mismatched receiver was registered: %#v", room.Receiver)
	}
}

func TestRegisterClientRejectsOccupiedRoleWithoutOverwrite(t *testing.T) {
	service := newPolicyTestService("OCCUPIED")
	active := &WebRTCClient{ID: "active", Role: "sender", Room: "OCCUPIED", ProtocolVersion: 2, RelayToken: "active-token"}
	replacement := &WebRTCClient{ID: "replacement", Role: "sender", Room: "OCCUPIED", ProtocolVersion: 2, RelayToken: "replacement-token"}

	if _, err := service.registerClient("OCCUPIED", active); err != nil {
		t.Fatalf("register active sender returned error: %v", err)
	}
	_, registrationErr := service.registerClient("OCCUPIED", replacement)
	if registrationErr == nil || registrationErr.Code != signalingErrorRoleOccupied {
		t.Fatalf("occupied role error = %#v, want code %q", registrationErr, signalingErrorRoleOccupied)
	}

	service.roomsMux.RLock()
	defer service.roomsMux.RUnlock()
	if service.rooms["OCCUPIED"].Sender != active {
		t.Fatalf("active sender was overwritten with %#v", service.rooms["OCCUPIED"].Sender)
	}
}

func TestRegisterClientRejectsDistinctClientWithSameID(t *testing.T) {
	service := newPolicyTestService("SAME-ID")
	active := &WebRTCClient{ID: "shared-id", Role: "sender", Room: "SAME-ID", ProtocolVersion: 2, RelayToken: "active-token"}
	replacement := &WebRTCClient{ID: "shared-id", Role: "sender", Room: "SAME-ID", ProtocolVersion: 2, RelayToken: "replacement-token"}

	if _, err := service.registerClient("SAME-ID", active); err != nil {
		t.Fatalf("register active sender returned error: %v", err)
	}
	_, registrationErr := service.registerClient("SAME-ID", replacement)
	if registrationErr == nil || registrationErr.Code != signalingErrorRoleOccupied {
		t.Fatalf("same-ID occupied role error = %#v, want code %q", registrationErr, signalingErrorRoleOccupied)
	}

	service.roomsMux.RLock()
	defer service.roomsMux.RUnlock()
	if service.rooms["SAME-ID"].Sender != active {
		t.Fatalf("active sender was overwritten by distinct same-ID client: %#v", service.rooms["SAME-ID"].Sender)
	}
}

func TestValidateRelayAccessMatchesActiveSignalingIdentity(t *testing.T) {
	service := newPolicyTestService("ACCESS")
	sender := &WebRTCClient{ID: "sender", Role: "sender", Room: "ACCESS", ProtocolVersion: 2, RelayToken: "sender-token"}
	receiver := &WebRTCClient{ID: "receiver", Role: "receiver", Room: "ACCESS", ProtocolVersion: 2, RelayToken: "receiver-token"}
	if _, err := service.registerClient("ACCESS", sender); err != nil {
		t.Fatalf("register sender returned error: %v", err)
	}
	if _, err := service.registerClient("ACCESS", receiver); err != nil {
		t.Fatalf("register receiver returned error: %v", err)
	}

	tests := []struct {
		name     string
		code     string
		role     string
		protocol int
		token    string
		want     bool
	}{
		{name: "sender exact identity", code: "ACCESS", role: "sender", protocol: 2, token: "sender-token", want: true},
		{name: "receiver exact identity", code: "ACCESS", role: "receiver", protocol: 2, token: "receiver-token", want: true},
		{name: "unknown room", code: "OTHER", role: "sender", protocol: 2, token: "sender-token"},
		{name: "different role", code: "ACCESS", role: "receiver", protocol: 2, token: "sender-token"},
		{name: "different protocol", code: "ACCESS", role: "sender", protocol: 1, token: "sender-token"},
		{name: "different token", code: "ACCESS", role: "sender", protocol: 2, token: "wrong-token"},
		{name: "empty token", code: "ACCESS", role: "sender", protocol: 2, token: ""},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := service.ValidateRelayAccess(tt.code, tt.role, tt.protocol, tt.token); got != tt.want {
				t.Fatalf("ValidateRelayAccess(%q, %q, %d, %q) = %v, want %v", tt.code, tt.role, tt.protocol, tt.token, got, tt.want)
			}
		})
	}
}

func TestHandleWebSocketRejectsProtocolMismatchWithStructuredError(t *testing.T) {
	prepareWebSocketTestDatabase(t)
	service, serverURL := startWebSocketTestServer(t, "MISMATCH")

	sender := dialWebSocketTestClient(t, serverURL, "MISMATCH", "sender", "1")
	var ready signalingTestMessage
	if err := sender.ReadJSON(&ready); err != nil {
		t.Fatalf("read sender session-ready: %v", err)
	}
	if ready.Type != "session-ready" {
		t.Fatalf("first sender message type = %q, want session-ready", ready.Type)
	}

	receiver := dialWebSocketTestClient(t, serverURL, "MISMATCH", "receiver", "2")
	var rejection signalingTestMessage
	if err := receiver.ReadJSON(&rejection); err != nil {
		t.Fatalf("read mismatch rejection: %v", err)
	}
	if rejection.Type != "error" {
		t.Fatalf("mismatch message type = %q, want error", rejection.Type)
	}
	if rejection.Code != signalingErrorProtocolVersionMismatch {
		t.Fatalf("mismatch error code = %q, want %q", rejection.Code, signalingErrorProtocolVersionMismatch)
	}
	if rejection.Error == "" || rejection.Message == "" {
		t.Fatalf("mismatch error is not structured with user message: %#v", rejection)
	}

	service.roomsMux.RLock()
	defer service.roomsMux.RUnlock()
	if service.rooms["MISMATCH"].Receiver != nil {
		t.Fatalf("mismatched receiver was registered: %#v", service.rooms["MISMATCH"].Receiver)
	}
}

func TestHandleWebSocketSendsSessionReadyBeforePeerNotification(t *testing.T) {
	prepareWebSocketTestDatabase(t)
	_, serverURL := startWebSocketTestServer(t, "READY")

	sender := dialWebSocketTestClient(t, serverURL, "READY", "sender", "2")
	var senderReady signalingTestMessage
	if err := sender.ReadJSON(&senderReady); err != nil {
		t.Fatalf("read sender session-ready: %v", err)
	}
	assertSessionReadyMessage(t, senderReady)

	receiver := dialWebSocketTestClient(t, serverURL, "READY", "receiver", "2")
	var receiverReady signalingTestMessage
	if err := receiver.ReadJSON(&receiverReady); err != nil {
		t.Fatalf("read receiver session-ready: %v", err)
	}
	assertSessionReadyMessage(t, receiverReady)
	if receiverReady.Payload.RelayToken == senderReady.Payload.RelayToken {
		t.Fatal("sender and receiver received the same relay token")
	}

	var peerJoined signalingTestMessage
	if err := sender.ReadJSON(&peerJoined); err != nil {
		t.Fatalf("read sender peer-joined: %v", err)
	}
	if peerJoined.Type != "peer-joined" {
		t.Fatalf("message after session-ready = %q, want peer-joined", peerJoined.Type)
	}
	if peerJoined.Payload.RelayToken != "" {
		t.Fatalf("peer notification exposed relay token: %#v", peerJoined.Payload)
	}
	if peerJoined.RelayToken != "" {
		t.Fatalf("peer notification exposed top-level relay token: %#v", peerJoined)
	}
}

type signalingTestMessage struct {
	Type            string `json:"type"`
	Code            string `json:"code"`
	Error           string `json:"error"`
	Message         string `json:"message"`
	RelayToken      string `json:"relayToken"`
	ProtocolVersion int    `json:"protocolVersion"`
	Payload         struct {
		ProtocolVersion int    `json:"protocolVersion"`
		RelayToken      string `json:"relayToken"`
		Role            string `json:"role"`
	} `json:"payload"`
}

var websocketTestDatabaseMux sync.Mutex

func prepareWebSocketTestDatabase(t *testing.T) {
	t.Helper()
	websocketTestDatabaseMux.Lock()
	t.Cleanup(websocketTestDatabaseMux.Unlock)
	originalDB := database.DB
	testDB, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatalf("open test database: %v", err)
	}
	if _, err := testDB.Exec(`CREATE TABLE site_config (config_key TEXT PRIMARY KEY, config_value TEXT NOT NULL)`); err != nil {
		testDB.Close()
		t.Fatalf("create test site_config table: %v", err)
	}
	if _, err := testDB.Exec(`INSERT INTO site_config (config_key, config_value) VALUES ('audit_enabled', 'false')`); err != nil {
		testDB.Close()
		t.Fatalf("disable audit logging: %v", err)
	}
	database.DB = testDB
	t.Cleanup(func() {
		database.DB = originalDB
		testDB.Close()
	})
}

func startWebSocketTestServer(t *testing.T, code string) (*WebRTCService, string) {
	t.Helper()
	service := &WebRTCService{
		rooms: map[string]*WebRTCRoom{
			code: {
				Code:      code,
				CreatedAt: time.Now(),
				ExpiresAt: time.Now().Add(time.Hour),
			},
		},
		upgrader: websocket.Upgrader{
			CheckOrigin: func(*http.Request) bool { return true },
		},
	}
	var activeHandlers sync.WaitGroup
	var handlerAdmission sync.Mutex
	closing := false
	trackedHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		handlerAdmission.Lock()
		if closing {
			handlerAdmission.Unlock()
			http.Error(w, "test server is closing", http.StatusServiceUnavailable)
			return
		}
		activeHandlers.Add(1)
		handlerAdmission.Unlock()
		defer activeHandlers.Done()
		service.HandleWebSocket(w, r)
	})
	server := httptest.NewServer(trackedHandler)
	t.Cleanup(func() {
		handlerAdmission.Lock()
		closing = true
		handlerAdmission.Unlock()
		server.Close()
		activeHandlers.Wait()
	})
	return service, "ws" + strings.TrimPrefix(server.URL, "http")
}

func dialWebSocketTestClient(t *testing.T, serverURL, code, role, protocol string) *websocket.Conn {
	t.Helper()
	url := serverURL + "?code=" + code + "&role=" + role + "&protocol=" + protocol
	conn, response, err := websocket.DefaultDialer.Dial(url, nil)
	if err != nil {
		if response != nil {
			t.Fatalf("dial WebSocket: status=%s err=%v", response.Status, err)
		}
		t.Fatalf("dial WebSocket: %v", err)
	}
	if err := conn.SetReadDeadline(time.Now().Add(2 * time.Second)); err != nil {
		conn.Close()
		t.Fatalf("set WebSocket read deadline: %v", err)
	}
	t.Cleanup(func() { conn.Close() })
	return conn
}

func assertSessionReadyMessage(t *testing.T, message signalingTestMessage) {
	t.Helper()
	if message.Type != "session-ready" {
		t.Fatalf("first message type = %q, want session-ready", message.Type)
	}
	if message.Code != "" || message.Error != "" || message.Message != "" {
		t.Fatalf("session-ready unexpectedly contains error fields: %#v", message)
	}
	if message.RelayToken != "" || message.ProtocolVersion != 0 {
		t.Fatalf("session-ready credentials must be nested in payload: %#v", message)
	}
	if message.Payload.ProtocolVersion != 2 {
		t.Fatalf("session-ready protocol = %d, want 2", message.Payload.ProtocolVersion)
	}
	decoded, err := base64.RawURLEncoding.DecodeString(message.Payload.RelayToken)
	if err != nil {
		t.Fatalf("session-ready relay token is not unpadded base64url: %v", err)
	}
	if len(decoded) != 32 {
		t.Fatalf("session-ready decoded relay token length = %d, want 32", len(decoded))
	}
}

func newPolicyTestService(code string) *WebRTCService {
	return &WebRTCService{
		rooms: map[string]*WebRTCRoom{
			code: {
				Code: code,
			},
		},
	}
}
