package services

import (
	"bytes"
	"encoding/json"
	"log"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"chuan/internal/database"

	"github.com/gorilla/websocket"
)

func TestLogRelayRequestDoesNotExposeToken(t *testing.T) {
	const sentinelToken = "SENTINEL-RELAY-BEARER-TOKEN"
	request := httptest.NewRequest("GET", "/api/ws/relay?code=ABC123&role=sender&protocol=2&token="+sentinelToken, nil)

	var captured bytes.Buffer
	originalWriter := log.Writer()
	log.SetOutput(&captured)
	t.Cleanup(func() {
		log.SetOutput(originalWriter)
	})

	logRelayRequest(request)

	got := captured.String()
	if strings.Contains(got, sentinelToken) {
		t.Fatalf("relay request log exposed bearer token: %q", got)
	}
	if !strings.Contains(got, "/api/ws/relay") {
		t.Fatalf("relay request log omitted sanitized request path: %q", got)
	}
}

func TestRelayWebSocketRejectsInvalidCredentialsWithoutCreatingRoom(t *testing.T) {
	prepareRelayWebSocketTestDatabase(t, "0")

	tests := []struct {
		name     string
		role     string
		protocol string
		token    string
	}{
		{name: "missing token", role: "sender", protocol: "2"},
		{name: "wrong token", role: "sender", protocol: "2", token: "wrong-token"},
		{name: "different role token", role: "sender", protocol: "2", token: "receiver-token"},
		{name: "missing protocol", role: "sender", token: "sender-token"},
		{name: "legacy protocol", role: "sender", protocol: "1", token: "sender-token"},
		{name: "non canonical protocol", role: "sender", protocol: "02", token: "sender-token"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			relay, serverURL := startRelayWebSocketTestServer(t, "AUTH", "sender-token", "receiver-token")
			conn := dialRelayWebSocketTestClient(t, serverURL, "AUTH", tt.role, tt.protocol, tt.token)

			var rejection relayTestMessage
			if err := conn.ReadJSON(&rejection); err != nil {
				t.Fatalf("read relay rejection: %v", err)
			}
			if rejection.Type != "error" || rejection.Code == "" || rejection.Error == "" || rejection.Message == "" {
				t.Fatalf("relay rejection is not structured: %#v", rejection)
			}
			if rejection.NetworkHint != (serverNetworkHint{}) {
				t.Fatalf("invalid credentials received network hint: %#v", rejection.NetworkHint)
			}

			relay.roomsMux.RLock()
			roomCount := len(relay.rooms)
			relay.roomsMux.RUnlock()
			if roomCount != 0 {
				t.Fatalf("invalid credentials created %d relay room(s)", roomCount)
			}
		})
	}
}

func TestRelayWebSocketRejectsDifferentTokenReplacement(t *testing.T) {
	prepareRelayWebSocketTestDatabase(t, "0")
	relay, serverURL := startRelayWebSocketTestServer(t, "REPLACE", "old-token", "receiver-token")
	oldSender := dialRelayWebSocketTestClient(t, serverURL, "REPLACE", "sender", "2", "old-token")
	assertRelayMessageType(t, oldSender, "relay-ready")

	relay.webrtcService.roomsMux.Lock()
	relay.webrtcService.rooms["REPLACE"].Sender.RelayToken = "new-token"
	relay.webrtcService.roomsMux.Unlock()

	newSender := dialRelayWebSocketTestClient(t, serverURL, "REPLACE", "sender", "2", "new-token")
	var rejection relayTestMessage
	if err := newSender.ReadJSON(&rejection); err != nil {
		t.Fatalf("read replacement rejection: %v", err)
	}
	if rejection.Type != "error" || rejection.Code != relayErrorRoleOccupied {
		t.Fatalf("different-token replacement result = %#v", rejection)
	}
	if rejection.NetworkHint != (serverNetworkHint{}) {
		t.Fatalf("rejected replacement received network hint: %#v", rejection.NetworkHint)
	}

	relay.roomsMux.RLock()
	room := relay.rooms["REPLACE"]
	relay.roomsMux.RUnlock()
	if room == nil {
		t.Fatal("replacement rejection deleted active relay room")
	}
	room.mu.Lock()
	active := room.Sender
	room.mu.Unlock()
	if active == nil || active.Token != "old-token" {
		t.Fatalf("different-token replacement changed active sender: %#v", active)
	}
}

func TestRelayReadyRejectsReplacedTokenWithoutNetworkHint(t *testing.T) {
	prepareRelayWebSocketTestDatabase(t, "0")
	relay, serverURL := startRelayWebSocketTestServer(t, "STALE", "old-sender-token", "receiver-token")
	relay.webrtcService.roomsMux.Lock()
	relay.webrtcService.rooms["STALE"].Sender.RelayToken = "new-sender-token"
	relay.webrtcService.roomsMux.Unlock()

	stale := dialRelayWebSocketTestClient(t, serverURL, "STALE", "sender", "2", "old-sender-token")
	var rejection relayTestMessage
	if err := stale.ReadJSON(&rejection); err != nil {
		t.Fatalf("read stale-token rejection: %v", err)
	}
	if rejection.Type != "error" || rejection.Code != relayErrorInvalidCredentials {
		t.Fatalf("stale-token result = %#v, want invalid credentials", rejection)
	}
	if rejection.NetworkHint != (serverNetworkHint{}) {
		t.Fatalf("stale token received network hint: %#v", rejection.NetworkHint)
	}

	relay.roomsMux.RLock()
	roomCount := len(relay.rooms)
	relay.roomsMux.RUnlock()
	if roomCount != 0 {
		t.Fatalf("stale token created %d relay room(s)", roomCount)
	}
}

func TestRelayReadyAndPeerJoinedRepeatBoundNetworkHint(t *testing.T) {
	prepareRelayWebSocketTestDatabase(t, "0")
	relay, serverURL := startRelayWebSocketTestServer(t, "BOUND", "sender-token", "receiver-token")
	sharedEgress := netip.MustParseAddr("9.9.9.9")
	relay.webrtcService.networkConfig = networkScopeConfig{DeclaredScope: relayNetworkScopeAuto}
	relay.webrtcService.roomsMux.Lock()
	relay.webrtcService.rooms["BOUND"].Sender.Network = networkObservation{observedClient: sharedEgress}
	relay.webrtcService.rooms["BOUND"].Receiver.Network = networkObservation{observedClient: sharedEgress}
	relay.webrtcService.roomsMux.Unlock()

	sender := dialRelayWebSocketTestClient(t, serverURL, "BOUND", "sender", "2", "sender-token")
	senderReady := assertRelayMessageType(t, sender, "relay-ready")
	senderHint := serverNetworkHint{
		SameEgress: true,
		RelayScope: relayNetworkScopeUnknown,
		Confidence: networkConfidenceLikely,
	}
	if senderReady.NetworkHint != senderHint {
		t.Fatalf("sender relay-ready network hint = %#v, want %#v", senderReady.NetworkHint, senderHint)
	}

	// Change the signaling evidence after sender admission. The accepted sender
	// socket must keep its authenticated hint rather than recomputing it later.
	relay.webrtcService.roomsMux.Lock()
	relay.webrtcService.rooms["BOUND"].Receiver.Network = networkObservation{observedClient: netip.MustParseAddr("1.1.1.1")}
	relay.webrtcService.roomsMux.Unlock()

	receiver := dialRelayWebSocketTestClient(t, serverURL, "BOUND", "receiver", "2", "receiver-token")
	receiverReady := assertRelayMessageType(t, receiver, "relay-ready")
	receiverHint := serverNetworkHint{RelayScope: relayNetworkScopeUnknown, Confidence: networkConfidenceUnknown}
	if receiverReady.NetworkHint != receiverHint {
		t.Fatalf("receiver relay-ready network hint = %#v, want %#v", receiverReady.NetworkHint, receiverHint)
	}

	senderJoined := assertRelayMessageType(t, sender, "relay-peer-joined")
	if senderJoined.NetworkHint != senderHint {
		t.Fatalf("sender relay-peer-joined network hint = %#v, want bound %#v", senderJoined.NetworkHint, senderHint)
	}
}

func TestRelayWebSocketSameTokenReconnectDoesNotEmitStalePeerLeft(t *testing.T) {
	prepareRelayWebSocketTestDatabase(t, "0")
	relay, serverURL := startRelayWebSocketTestServer(t, "RECONNECT", "same-token", "receiver-token")
	oldSender := dialRelayWebSocketTestClient(t, serverURL, "RECONNECT", "sender", "2", "same-token")
	assertRelayMessageType(t, oldSender, "relay-ready")
	receiver := dialRelayWebSocketTestClient(t, serverURL, "RECONNECT", "receiver", "2", "receiver-token")
	assertRelayMessageType(t, receiver, "relay-ready")
	assertRelayMessageType(t, oldSender, "relay-peer-joined")

	replacement := dialRelayWebSocketTestClient(t, serverURL, "RECONNECT", "sender", "2", "same-token")
	assertRelayMessageType(t, replacement, "relay-ready")
	assertRelayMessageType(t, receiver, "relay-peer-joined")

	if err := receiver.SetReadDeadline(time.Now().Add(200 * time.Millisecond)); err != nil {
		t.Fatalf("set stale-cleanup read deadline: %v", err)
	}
	var unexpected relayTestMessage
	err := receiver.ReadJSON(&unexpected)
	if err == nil {
		t.Fatalf("stale sender cleanup emitted an unexpected message: %#v", unexpected)
	}
	if netErr, ok := err.(interface{ Timeout() bool }); !ok || !netErr.Timeout() {
		t.Fatalf("waiting for absence of peer-left returned non-timeout error: %v", err)
	}

	relay.roomsMux.RLock()
	room := relay.rooms["RECONNECT"]
	relay.roomsMux.RUnlock()
	if room == nil {
		t.Fatal("stale sender cleanup deleted active relay room")
	}
	room.mu.Lock()
	active := room.Sender
	room.mu.Unlock()
	if active == nil || active.Token != "same-token" {
		t.Fatalf("stale sender cleanup cleared replacement: %#v", active)
	}
}

func TestRelayWebSocketRejectsOversizedFileMetadataWithoutForwarding(t *testing.T) {
	prepareRelayWebSocketTestDatabase(t, "1")
	_, serverURL := startRelayWebSocketTestServer(t, "LIMIT", "sender-token", "receiver-token")
	sender, receiver := dialRelayPair(t, serverURL, "LIMIT", "sender-token", "receiver-token")

	metadata := validRelayMetadata("too_large", 1024*1024+1, 18)
	if err := sender.WriteMessage(websocket.TextMessage, relayMetadataMessage(t, metadata)); err != nil {
		t.Fatalf("send oversized metadata: %v", err)
	}
	var rejection relayTestMessage
	if err := sender.ReadJSON(&rejection); err != nil {
		t.Fatalf("read oversized metadata rejection: %v", err)
	}
	if rejection.Type != "error" || rejection.Code != relayErrorFilePolicy {
		t.Fatalf("oversized metadata rejection = %#v", rejection)
	}

	messageType, data, err := receiver.ReadMessage()
	if err != nil {
		t.Fatalf("read peer notification after oversized metadata rejection: %v", err)
	}
	if messageType != websocket.TextMessage {
		t.Fatalf("peer notification type = %d, want text", messageType)
	}
	var peerNotification relayTestMessage
	if err := json.Unmarshal(data, &peerNotification); err != nil {
		t.Fatalf("decode peer notification: %v", err)
	}
	if peerNotification.Type != "relay-peer-left" {
		t.Fatalf("oversized metadata was forwarded instead of only peer-left: %s", data)
	}
}

func TestRelayWebSocketForwardsValidDeclaredFileFrame(t *testing.T) {
	prepareRelayWebSocketTestDatabase(t, "1")
	_, serverURL := startRelayWebSocketTestServer(t, "FILE", "sender-token", "receiver-token")
	sender, receiver := dialRelayPair(t, serverURL, "FILE", "sender-token", "receiver-token")

	metadata := relayMetadataMessage(t, validRelayMetadata("file_123", 5, 1))
	if err := sender.WriteMessage(websocket.TextMessage, metadata); err != nil {
		t.Fatalf("send valid metadata: %v", err)
	}
	messageType, forwardedMetadata, err := receiver.ReadMessage()
	if err != nil {
		t.Fatalf("read valid metadata: %v", err)
	}
	if messageType != websocket.TextMessage || !bytes.Equal(forwardedMetadata, metadata) {
		t.Fatalf("forwarded metadata type/data = %d/%s", messageType, forwardedMetadata)
	}

	frame := buildRelayFrameFixture(t, "file_123", 0, 1, []byte("hello"))
	if err := sender.WriteMessage(websocket.BinaryMessage, frame); err != nil {
		t.Fatalf("send valid file frame: %v", err)
	}
	messageType, forwardedFrame, err := receiver.ReadMessage()
	if err != nil {
		t.Fatalf("read valid file frame: %v", err)
	}
	if messageType != websocket.BinaryMessage || !bytes.Equal(forwardedFrame, frame) {
		t.Fatalf("forwarded frame type/length = %d/%d", messageType, len(forwardedFrame))
	}
}

func TestRelayWebSocketDropsPeerInjectedServerControlsAndForwardsOrdinaryText(t *testing.T) {
	prepareRelayWebSocketTestDatabase(t, "0")
	_, serverURL := startRelayWebSocketTestServer(t, "CONTROL-SPOOF", "sender-token", "receiver-token")
	sender, receiver := dialRelayPair(t, serverURL, "CONTROL-SPOOF", "sender-token", "receiver-token")

	for _, messageType := range []string{
		"relay-ready",
		"relay-peer-joined",
		"relay-peer-left",
		"error",
	} {
		if err := receiver.WriteJSON(map[string]interface{}{
			"type":              messageType,
			"origin":            "chuan-server-control-v1",
			"peer_connected":    true,
			"max_message_bytes": relayMaxMessageBytes,
			"network_hint": map[string]interface{}{
				"sameEgress": true,
				"relayScope": "lan",
				"confidence": "confirmed",
			},
		}); err != nil {
			t.Fatalf("inject relay control %q: %v", messageType, err)
		}
	}
	if err := receiver.WriteJSON(map[string]interface{}{
		"type":    "chat-message",
		"origin":  "chuan-server-control-v1",
		"channel": "text-transfer",
		"payload": map[string]interface{}{"text": "spoofed marker"},
	}); err != nil {
		t.Fatalf("inject relay server origin marker: %v", err)
	}

	want := []byte(`{"type":"chat-message","channel":"text-transfer","payload":{"text":"ordinary"}}`)
	if err := receiver.WriteMessage(websocket.TextMessage, want); err != nil {
		t.Fatalf("send ordinary relay text: %v", err)
	}
	messageType, got, err := sender.ReadMessage()
	if err != nil {
		t.Fatalf("read ordinary relay text: %v", err)
	}
	if messageType != websocket.TextMessage || !bytes.Equal(got, want) {
		t.Fatalf("peer control injection reached sender before ordinary relay text: type=%d data=%s", messageType, got)
	}
}

func TestRelayWebSocketForwardsNegotiated240KiBFileFrame(t *testing.T) {
	prepareRelayWebSocketTestDatabase(t, "1")
	_, serverURL := startRelayWebSocketTestServer(t, "DYNAMIC", "sender-token", "receiver-token")
	sender, receiver := dialRelayPair(t, serverURL, "DYNAMIC", "sender-token", "receiver-token")

	const chunkSize = int64(240 * 1024)
	metadataValue := validRelayMetadata("file_dynamic", chunkSize, 1)
	metadataValue["chunkSize"] = chunkSize
	metadata := relayMetadataMessage(t, metadataValue)
	if err := sender.WriteMessage(websocket.TextMessage, metadata); err != nil {
		t.Fatalf("send dynamic metadata: %v", err)
	}
	if messageType, forwarded, err := receiver.ReadMessage(); err != nil {
		t.Fatalf("read dynamic metadata: %v", err)
	} else if messageType != websocket.TextMessage || !bytes.Equal(forwarded, metadata) {
		t.Fatalf("forwarded dynamic metadata type/data = %d/%s", messageType, forwarded)
	}

	frame := buildRelayFrameFixture(t, "file_dynamic", 0, 1, make([]byte, chunkSize))
	if len(frame) >= relayMaxMessageBytes {
		t.Fatalf("dynamic frame size = %d, must remain below relay ceiling %d", len(frame), relayMaxMessageBytes)
	}
	if err := sender.WriteMessage(websocket.BinaryMessage, frame); err != nil {
		t.Fatalf("send dynamic frame: %v", err)
	}
	if messageType, forwarded, err := receiver.ReadMessage(); err != nil {
		t.Fatalf("read dynamic frame: %v", err)
	} else if messageType != websocket.BinaryMessage || !bytes.Equal(forwarded, frame) {
		t.Fatalf("forwarded dynamic frame type/length = %d/%d", messageType, len(forwarded))
	}
}

type relayTestMessage struct {
	Type            string            `json:"type"`
	Origin          string            `json:"origin"`
	Code            string            `json:"code"`
	Error           string            `json:"error"`
	Message         string            `json:"message"`
	PeerConnected   bool              `json:"peer_connected"`
	MaxMessageBytes int               `json:"max_message_bytes"`
	NetworkHint     serverNetworkHint `json:"network_hint"`
}

func prepareRelayWebSocketTestDatabase(t *testing.T, maxFileSize string) {
	t.Helper()
	prepareWebSocketTestDatabase(t)
	for key, value := range map[string]string{
		"relay_enabled":       "true",
		"relay_max_file_size": maxFileSize,
	} {
		if _, err := database.DB.Exec(`INSERT INTO site_config (config_key, config_value) VALUES (?, ?)`, key, value); err != nil {
			t.Fatalf("insert relay config %s: %v", key, err)
		}
	}
}

func startRelayWebSocketTestServer(t *testing.T, code, senderToken, receiverToken string) (*RelayService, string) {
	t.Helper()
	signaling := &WebRTCService{
		rooms: map[string]*WebRTCRoom{
			code: {
				Code:            code,
				ProtocolVersion: 2,
				CreatedAt:       time.Now(),
				ExpiresAt:       time.Now().Add(time.Hour),
				Sender: &WebRTCClient{
					ID:              "signaling-sender",
					Role:            "sender",
					ProtocolVersion: 2,
					RelayToken:      senderToken,
				},
				Receiver: &WebRTCClient{
					ID:              "signaling-receiver",
					Role:            "receiver",
					ProtocolVersion: 2,
					RelayToken:      receiverToken,
				},
			},
		},
	}
	relay := NewRelayService(signaling)

	var activeHandlers sync.WaitGroup
	var handlerAdmission sync.Mutex
	closing := false
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		handlerAdmission.Lock()
		if closing {
			handlerAdmission.Unlock()
			http.Error(w, "test server is closing", http.StatusServiceUnavailable)
			return
		}
		activeHandlers.Add(1)
		handlerAdmission.Unlock()
		defer activeHandlers.Done()
		relay.HandleRelayWebSocket(w, r)
	})
	server := httptest.NewServer(handler)
	t.Cleanup(func() {
		handlerAdmission.Lock()
		closing = true
		handlerAdmission.Unlock()
		server.Close()
		activeHandlers.Wait()
	})
	return relay, "ws" + strings.TrimPrefix(server.URL, "http")
}

func dialRelayWebSocketTestClient(t *testing.T, serverURL, code, role, protocol, token string) *websocket.Conn {
	t.Helper()
	query := url.Values{"code": {code}, "role": {role}}
	if protocol != "" {
		query.Set("protocol", protocol)
	}
	if token != "" {
		query.Set("token", token)
	}
	conn, response, err := websocket.DefaultDialer.Dial(serverURL+"?"+query.Encode(), nil)
	if err != nil {
		if response != nil {
			t.Fatalf("dial relay WebSocket: status=%s err=%v", response.Status, err)
		}
		t.Fatalf("dial relay WebSocket: %v", err)
	}
	if err := conn.SetReadDeadline(time.Now().Add(2 * time.Second)); err != nil {
		conn.Close()
		t.Fatalf("set relay WebSocket read deadline: %v", err)
	}
	t.Cleanup(func() { conn.Close() })
	return conn
}

func dialRelayPair(t *testing.T, serverURL, code, senderToken, receiverToken string) (*websocket.Conn, *websocket.Conn) {
	t.Helper()
	sender := dialRelayWebSocketTestClient(t, serverURL, code, "sender", "2", senderToken)
	assertRelayMessageType(t, sender, "relay-ready")
	receiver := dialRelayWebSocketTestClient(t, serverURL, code, "receiver", "2", receiverToken)
	assertRelayMessageType(t, receiver, "relay-ready")
	assertRelayMessageType(t, sender, "relay-peer-joined")
	return sender, receiver
}

func assertRelayMessageType(t *testing.T, conn *websocket.Conn, want string) relayTestMessage {
	t.Helper()
	var message relayTestMessage
	if err := conn.ReadJSON(&message); err != nil {
		t.Fatalf("read relay %s: %v", want, err)
	}
	if message.Type != want {
		t.Fatalf("relay message type = %q, want %q (%#v)", message.Type, want, message)
	}
	assertServerControlOrigin(t, message.Origin)
	if (want == "relay-ready" || want == "relay-peer-joined") && message.MaxMessageBytes != relayMaxMessageBytes {
		t.Fatalf("relay %s max message bytes = %d, want %d", want, message.MaxMessageBytes, relayMaxMessageBytes)
	}
	return message
}
