package services

import (
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/netip"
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

func TestAuthorizeRelayReturnsHintOnlyForExactActiveCredentials(t *testing.T) {
	const code = "AUTHORIZE"
	sharedEgress := netip.MustParseAddr("9.9.9.9")
	service := &WebRTCService{
		rooms: map[string]*WebRTCRoom{
			code: {
				Code:            code,
				ProtocolVersion: 2,
				Sender: &WebRTCClient{
					ID:              "sender",
					Role:            "sender",
					ProtocolVersion: 2,
					RelayToken:      "sender-token",
					Network:         networkObservation{observedClient: sharedEgress},
				},
				Receiver: &WebRTCClient{
					ID:              "receiver",
					Role:            "receiver",
					ProtocolVersion: 2,
					RelayToken:      "receiver-token",
					Network:         networkObservation{observedClient: sharedEgress},
				},
			},
		},
		networkConfig: networkScopeConfig{DeclaredScope: relayNetworkScopeAuto},
	}

	want := serverNetworkHint{
		SameEgress: true,
		RelayScope: relayNetworkScopeUnknown,
		Confidence: networkConfidenceLikely,
	}
	if got, ok := service.AuthorizeRelay(code, "sender", 2, "sender-token"); !ok || got != want {
		t.Fatalf("AuthorizeRelay exact sender = (%#v, %v), want (%#v, true)", got, ok, want)
	}
	if got, ok := service.AuthorizeRelay(code, "receiver", 2, "receiver-token"); !ok || got != want {
		t.Fatalf("AuthorizeRelay exact receiver = (%#v, %v), want (%#v, true)", got, ok, want)
	}

	invalid := []struct {
		name     string
		code     string
		role     string
		protocol int
		token    string
	}{
		{name: "unknown room", code: "OTHER", role: "sender", protocol: 2, token: "sender-token"},
		{name: "wrong role", code: code, role: "receiver", protocol: 2, token: "sender-token"},
		{name: "invalid role", code: code, role: "other", protocol: 2, token: "sender-token"},
		{name: "wrong protocol", code: code, role: "sender", protocol: 1, token: "sender-token"},
		{name: "same length wrong token", code: code, role: "sender", protocol: 2, token: "wrong--token"},
		{name: "empty token", code: code, role: "sender", protocol: 2, token: ""},
	}
	for _, tt := range invalid {
		t.Run(tt.name, func(t *testing.T) {
			if got, ok := service.AuthorizeRelay(tt.code, tt.role, tt.protocol, tt.token); ok || got != (serverNetworkHint{}) {
				t.Fatalf("AuthorizeRelay invalid credentials = (%#v, %v), want (zero, false)", got, ok)
			}
		})
	}
	service.roomsMux.Lock()
	service.rooms[code].Sender.Role = "receiver"
	service.roomsMux.Unlock()
	if got, ok := service.AuthorizeRelay(code, "sender", 2, "sender-token"); ok || got != (serverNetworkHint{}) {
		t.Fatalf("AuthorizeRelay misbound role = (%#v, %v), want (zero, false)", got, ok)
	}
	service.roomsMux.Lock()
	service.rooms[code].Sender.Role = "sender"
	service.roomsMux.Unlock()

	service.roomsMux.Lock()
	service.rooms[code].Sender = &WebRTCClient{
		ID:              "replacement-sender",
		Role:            "sender",
		ProtocolVersion: 2,
		RelayToken:      "replacement-token",
		Network:         networkObservation{observedClient: netip.MustParseAddr("1.1.1.1")},
	}
	service.roomsMux.Unlock()

	if got, ok := service.AuthorizeRelay(code, "sender", 2, "sender-token"); ok || got != (serverNetworkHint{}) {
		t.Fatalf("AuthorizeRelay stale token = (%#v, %v), want (zero, false)", got, ok)
	}
	if got, ok := service.AuthorizeRelay(code, "sender", 2, "replacement-token"); !ok || got != (serverNetworkHint{RelayScope: relayNetworkScopeUnknown, Confidence: networkConfidenceUnknown}) {
		t.Fatalf("AuthorizeRelay replacement token = (%#v, %v), want current two-role hint", got, ok)
	}
	if service.ValidateRelayAccess(code, "sender", 2, "sender-token") {
		t.Fatal("ValidateRelayAccess accepted stale token")
	}
	if !service.ValidateRelayAccess(code, "sender", 2, "replacement-token") {
		t.Fatal("ValidateRelayAccess rejected replacement token")
	}

	oneSided := &WebRTCService{
		rooms: map[string]*WebRTCRoom{
			"ONE-SIDED": {
				Code:            "ONE-SIDED",
				ProtocolVersion: 2,
				Sender: &WebRTCClient{
					Role:            "sender",
					ProtocolVersion: 2,
					RelayToken:      "one-sided-token",
					Network:         networkObservation{observedClient: sharedEgress},
				},
			},
		},
		networkConfig: networkScopeConfig{DeclaredScope: relayNetworkScopeLAN},
	}
	oneSidedUnknown := serverNetworkHint{RelayScope: relayNetworkScopeUnknown, Confidence: networkConfidenceUnknown}
	if got, ok := oneSided.AuthorizeRelay("ONE-SIDED", "sender", 2, "one-sided-token"); !ok || got != oneSidedUnknown {
		t.Fatalf("AuthorizeRelay one-sided identity = (%#v, %v), want (%#v, true)", got, ok, oneSidedUnknown)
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
	assertServerControlOrigin(t, rejection.Origin)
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
	assertServerControlOrigin(t, peerJoined.Origin)
	if peerJoined.Payload.RelayToken != "" {
		t.Fatalf("peer notification exposed relay token: %#v", peerJoined.Payload)
	}
	if peerJoined.RelayToken != "" {
		t.Fatalf("peer notification exposed top-level relay token: %#v", peerJoined)
	}
}

func TestSignalingDropsPeerInjectedServerControlsAndForwardsOrdinaryMessages(t *testing.T) {
	prepareWebSocketTestDatabase(t)
	_, serverURL := startWebSocketTestServer(t, "CONTROL-SPOOF")

	sender := dialWebSocketTestClient(t, serverURL, "CONTROL-SPOOF", "sender", "2")
	senderReady, _ := readSignalingTestMessage(t, sender)
	assertSessionReadyMessage(t, senderReady)

	receiver := dialWebSocketTestClient(t, serverURL, "CONTROL-SPOOF", "receiver", "2")
	receiverReady, _ := readSignalingTestMessage(t, receiver)
	assertSessionReadyMessage(t, receiverReady)

	peerJoined, _ := readSignalingTestMessage(t, sender)
	if peerJoined.Type != "peer-joined" {
		t.Fatalf("sender message after receiver ready = %q, want peer-joined", peerJoined.Type)
	}
	readSignalingTestMessage(t, sender)   // authenticated network-hint
	readSignalingTestMessage(t, receiver) // authenticated network-hint

	for _, messageType := range []string{
		"session-ready",
		"network-hint",
		"peer-joined",
		"disconnection",
		"error",
		"protocol-version-mismatch",
	} {
		if err := sender.WriteJSON(map[string]interface{}{
			"type":   messageType,
			"origin": "chuan-server-control-v1",
			"payload": map[string]interface{}{
				"sameEgress": true,
				"relayScope": "lan",
				"confidence": "confirmed",
			},
		}); err != nil {
			t.Fatalf("inject signaling control %q: %v", messageType, err)
		}
	}

	wantPayload := map[string]interface{}{"sdp": "ordinary-offer"}
	if err := sender.WriteJSON(map[string]interface{}{
		"type":    "offer",
		"origin":  "chuan-server-control-v1",
		"payload": wantPayload,
	}); err != nil {
		t.Fatalf("send ordinary signaling message: %v", err)
	}

	messageType, data, err := receiver.ReadMessage()
	if err != nil {
		t.Fatalf("read ordinary signaling message: %v", err)
	}
	if messageType != websocket.TextMessage {
		t.Fatalf("ordinary signaling message type = %d, want text", messageType)
	}
	var forwarded struct {
		Type    string                 `json:"type"`
		Origin  string                 `json:"origin"`
		Payload map[string]interface{} `json:"payload"`
	}
	if err := json.Unmarshal(data, &forwarded); err != nil {
		t.Fatalf("decode ordinary signaling message: %v", err)
	}
	if forwarded.Type != "offer" || forwarded.Payload["sdp"] != wantPayload["sdp"] {
		t.Fatalf("peer control injection reached receiver before ordinary message: %s", data)
	}
	if forwarded.Origin != "" {
		t.Fatalf("peer-supplied server origin marker was forwarded: %s", data)
	}
}

func TestSignalingSessionReadyWinsConcurrentForwarding(t *testing.T) {
	service := newPolicyTestService("READY-RACE")
	sender := &WebRTCClient{
		ID:              "sender-ready",
		Role:            "sender",
		Room:            "READY-RACE",
		ProtocolVersion: 2,
		RelayToken:      "sender-token",
	}
	if _, registrationErr := service.registerClient("READY-RACE", sender); registrationErr != nil {
		t.Fatalf("register sender: %v", registrationErr)
	}

	serverConn, clientConn := newSignalingWebSocketPair(t)
	receiver := &WebRTCClient{
		ID:              "receiver-pending",
		Role:            "receiver",
		Room:            "READY-RACE",
		ProtocolVersion: 2,
		RelayToken:      "receiver-token",
		Connection:      serverConn,
	}
	registered := make(chan struct{})
	allowReady := make(chan struct{})
	readyWritten := make(chan error, 1)
	go func() {
		_, registrationErr := service.registerClient("READY-RACE", receiver)
		if registrationErr != nil {
			readyWritten <- registrationErr
			return
		}
		close(registered)
		<-allowReady
		readyWritten <- receiver.writeJSON(map[string]interface{}{
			"type": "session-ready",
		})
	}()

	<-registered
	service.forwardMessage("READY-RACE", sender.ID, &WebRTCMessage{Type: "offer"})
	close(allowReady)
	if err := <-readyWritten; err != nil {
		t.Fatalf("write session-ready: %v", err)
	}

	first, _ := readSignalingTestMessage(t, clientConn)
	if first.Type != "session-ready" {
		t.Fatalf("first message during registration race = %q, want session-ready", first.Type)
	}
}

func TestSignalingPairHintPublicationSerializesConcurrentRemoval(t *testing.T) {
	service := newPolicyTestService("PAIR-RACE")
	sender := &WebRTCClient{
		ID:              "sender-current",
		Role:            "sender",
		Room:            "PAIR-RACE",
		ProtocolVersion: 2,
		RelayToken:      "sender-token",
		ready:           true,
	}
	receiver := &WebRTCClient{
		ID:              "receiver-current",
		Role:            "receiver",
		Room:            "PAIR-RACE",
		ProtocolVersion: 2,
		RelayToken:      "receiver-token",
		ready:           true,
	}
	service.roomsMux.Lock()
	service.rooms["PAIR-RACE"].Sender = sender
	service.rooms["PAIR-RACE"].Receiver = receiver
	service.rooms["PAIR-RACE"].ProtocolVersion = 2
	service.roomsMux.Unlock()

	publicationStarted := make(chan struct{})
	releasePublication := make(chan struct{})
	var releaseOnce sync.Once
	t.Cleanup(func() { releaseOnce.Do(func() { close(releasePublication) }) })
	publishedMessages := make(chan string, 2)
	publicationDone := make(chan bool, 1)
	go func() {
		publicationDone <- service.withCurrentReadyPair("PAIR-RACE", receiver, func(peer *WebRTCClient, hint serverNetworkHint) {
			close(publicationStarted)
			<-releasePublication
			publishedMessages <- "peer-network-hint:" + peer.ID
			publishedMessages <- "client-network-hint:" + receiver.ID
		})
	}()

	<-publicationStarted
	removalDone := make(chan struct{})
	go func() {
		service.removeClientFromRoom("PAIR-RACE", receiver.ID)
		close(removalDone)
	}()
	select {
	case <-removalDone:
		t.Fatal("pair membership changed before both network hints were published")
	case <-time.After(100 * time.Millisecond):
	}
	unrelatedReadDone := make(chan struct{})
	go func() {
		service.roomsMux.RLock()
		_ = service.rooms["unrelated-room"]
		service.roomsMux.RUnlock()
		close(unrelatedReadDone)
	}()
	select {
	case <-unrelatedReadDone:
	case <-time.After(100 * time.Millisecond):
		t.Fatal("same-room removal held the global rooms lock while pair publication was blocked")
	}

	releaseOnce.Do(func() { close(releasePublication) })
	if published := <-publicationDone; !published {
		t.Fatal("current ready pair was not published")
	}
	if first, second := <-publishedMessages, <-publishedMessages; first != "peer-network-hint:sender-current" || second != "client-network-hint:receiver-current" {
		t.Fatalf("published messages = (%q, %q), want exact current pair", first, second)
	}
	select {
	case <-removalDone:
	case <-time.After(2 * time.Second):
		t.Fatal("concurrent removal did not resume after pair publication")
	}

	service.roomsMux.RLock()
	activeReceiver := service.rooms["PAIR-RACE"].Receiver
	service.roomsMux.RUnlock()
	if activeReceiver != nil {
		t.Fatalf("receiver remained registered after serialized removal: %#v", activeReceiver)
	}
}

func TestSignalingPublishesAuthenticatedNetworkHintsWithoutAddresses(t *testing.T) {
	prepareWebSocketTestDatabase(t)
	service, serverURL := startWebSocketTestServer(t, "HINTS")
	service.rooms["HINTS"].kind = "file_transfer"
	service.networkConfig = networkScopeConfig{
		DeclaredScope: relayNetworkScopeAuto,
		TrustedProxies: []netip.Prefix{
			netip.MustParsePrefix("127.0.0.0/8"),
		},
	}
	headers := http.Header{"X-Forwarded-For": {"9.9.9.9"}}

	sender := dialWebSocketTestClientWithHeader(t, serverURL, "HINTS", "sender", "2", headers)
	senderReady, senderReadyJSON := readSignalingTestMessage(t, sender)
	assertSessionReadyMessage(t, senderReady)
	assertSignalingJSONHasNoAddresses(t, senderReadyJSON)

	rejected := dialWebSocketTestClientWithHeader(t, serverURL, "HINTS", "sender", "2", http.Header{
		"X-Forwarded-For": {"1.1.1.1"},
	})
	rejection, rejectionJSON := readSignalingTestMessage(t, rejected)
	if rejection.Type != "error" || rejection.Code != signalingErrorRoleOccupied {
		t.Fatalf("occupied signaling role result = %#v, want role-occupied error", rejection)
	}
	if rejection.Payload.NetworkHint != (serverNetworkHint{}) {
		t.Fatalf("rejected signaling connection received network hint: %#v", rejection.Payload.NetworkHint)
	}
	assertSignalingJSONHasNoAddresses(t, rejectionJSON)
	if _, _, err := rejected.ReadMessage(); err == nil {
		t.Fatal("rejected signaling connection remained open for a network hint")
	}

	receiver := dialWebSocketTestClientWithHeader(t, serverURL, "HINTS", "receiver", "2", headers)
	receiverReady, receiverReadyJSON := readSignalingTestMessage(t, receiver)
	assertSessionReadyMessage(t, receiverReady)
	assertSignalingJSONHasNoAddresses(t, receiverReadyJSON)

	peerJoined, peerJoinedJSON := readSignalingTestMessage(t, sender)
	if peerJoined.Type != "peer-joined" {
		t.Fatalf("sender message after receiver session-ready = %q, want peer-joined", peerJoined.Type)
	}
	assertServerControlOrigin(t, peerJoined.Origin)
	assertSignalingJSONHasNoAddresses(t, peerJoinedJSON)

	senderHint, senderHintJSON := readSignalingTestMessage(t, sender)
	receiverHint, receiverHintJSON := readSignalingTestMessage(t, receiver)
	want := serverNetworkHint{
		SameEgress: true,
		RelayScope: relayNetworkScopeUnknown,
		Confidence: networkConfidenceLikely,
	}
	if senderHint.Type != "network-hint" || senderHint.Payload.hint() != want {
		t.Fatalf("sender network hint = %#v, want %#v", senderHint, want)
	}
	if receiverHint.Type != "network-hint" || receiverHint.Payload.hint() != want {
		t.Fatalf("receiver network hint = %#v, want %#v", receiverHint, want)
	}
	assertServerControlOrigin(t, senderHint.Origin)
	assertServerControlOrigin(t, receiverHint.Origin)
	if senderHint.Payload.hint() != receiverHint.Payload.hint() {
		t.Fatalf("paired signaling hints differ: sender=%#v receiver=%#v", senderHint.Payload.hint(), receiverHint.Payload.hint())
	}
	assertSignalingJSONHasNoAddresses(t, senderHintJSON)
	assertSignalingJSONHasNoAddresses(t, receiverHintJSON)
	if !peerJoined.PreferHost || !senderHint.PreferHost || !receiverHint.PreferHost {
		t.Fatal("same egress initial pair must prioritize host candidates")
	}
	receiver.Close()
	left, _ := readSignalingTestMessage(t, sender)
	if left.Type != "disconnection" {
		t.Fatal(left.Type)
	}
	again := dialWebSocketTestClientWithHeader(t, serverURL, "HINTS", "receiver", "2", headers)
	readSignalingTestMessage(t, again)
	rejoined, _ := readSignalingTestMessage(t, sender)
	resumedHint, _ := readSignalingTestMessage(t, again)
	if rejoined.Type != "peer-joined" || rejoined.PreferHost || resumedHint.PreferHost || !resumedHint.Payload.SameEgress {
		t.Fatal("rejoin must skip host delay but keep egress hints")
	}

}

type signalingTestMessage struct {
	PreferHost      bool                 `json:"preferHost"`
	Type            string               `json:"type"`
	Origin          string               `json:"origin"`
	Code            string               `json:"code"`
	Error           string               `json:"error"`
	Message         string               `json:"message"`
	RelayToken      string               `json:"relayToken"`
	ProtocolVersion int                  `json:"protocolVersion"`
	Payload         signalingTestPayload `json:"payload"`
}

type signalingTestPayload struct {
	ResumeToken     string            `json:"resumeToken"`
	ProtocolVersion int               `json:"protocolVersion"`
	RelayToken      string            `json:"relayToken"`
	Role            string            `json:"role"`
	NetworkHint     serverNetworkHint `json:"networkHint"`
	SameEgress      bool              `json:"sameEgress"`
	RelayScope      relayNetworkScope `json:"relayScope"`
	Confidence      networkConfidence `json:"confidence"`
}

func (payload signalingTestPayload) hint() serverNetworkHint {
	return serverNetworkHint{
		SameEgress: payload.SameEgress,
		RelayScope: payload.RelayScope,
		Confidence: payload.Confidence,
	}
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
	return dialWebSocketTestClientWithHeader(t, serverURL, code, role, protocol, nil)
}

func dialWebSocketTestClientWithHeader(t *testing.T, serverURL, code, role, protocol string, headers http.Header) *websocket.Conn {
	t.Helper()
	url := serverURL + "?code=" + code + "&role=" + role + "&protocol=" + protocol
	conn, response, err := websocket.DefaultDialer.Dial(url, headers)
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

func newSignalingWebSocketPair(t *testing.T) (*websocket.Conn, *websocket.Conn) {
	t.Helper()
	serverConnection := make(chan *websocket.Conn, 1)
	releaseHandler := make(chan struct{})
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		serverConnection <- conn
		<-releaseHandler
	}))
	clientConn, response, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"), nil)
	if err != nil {
		server.Close()
		if response != nil {
			t.Fatalf("dial signaling pair: status=%s err=%v", response.Status, err)
		}
		t.Fatalf("dial signaling pair: %v", err)
	}
	serverConn := <-serverConnection
	if err := clientConn.SetReadDeadline(time.Now().Add(2 * time.Second)); err != nil {
		clientConn.Close()
		serverConn.Close()
		close(releaseHandler)
		server.Close()
		t.Fatalf("set signaling pair read deadline: %v", err)
	}
	t.Cleanup(func() {
		clientConn.Close()
		serverConn.Close()
		close(releaseHandler)
		server.Close()
	})
	return serverConn, clientConn
}

func readSignalingTestMessage(t *testing.T, conn *websocket.Conn) (signalingTestMessage, []byte) {
	t.Helper()
	messageType, data, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("read signaling message: %v", err)
	}
	if messageType != websocket.TextMessage {
		t.Fatalf("signaling message type = %d, want text", messageType)
	}
	var message signalingTestMessage
	if err := json.Unmarshal(data, &message); err != nil {
		t.Fatalf("decode signaling message: %v", err)
	}
	return message, data
}

func assertSignalingJSONHasNoAddresses(t *testing.T, data []byte) {
	t.Helper()
	for _, address := range []string{"9.9.9.9", "1.1.1.1", "127.0.0.1"} {
		if strings.Contains(string(data), address) {
			t.Fatalf("signaling JSON exposed source address %q: %s", address, data)
		}
	}
}

func assertSessionReadyMessage(t *testing.T, message signalingTestMessage) {
	t.Helper()
	if message.Type != "session-ready" {
		t.Fatalf("first message type = %q, want session-ready", message.Type)
	}
	assertServerControlOrigin(t, message.Origin)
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
	wantHint := serverNetworkHint{RelayScope: relayNetworkScopeUnknown, Confidence: networkConfidenceUnknown}
	if message.Payload.NetworkHint != wantHint {
		t.Fatalf("session-ready one-sided network hint = %#v, want %#v", message.Payload.NetworkHint, wantHint)
	}
}

func assertServerControlOrigin(t *testing.T, origin string) {
	t.Helper()
	if origin != "chuan-server-control-v1" {
		t.Fatalf("server control origin = %q, want %q", origin, "chuan-server-control-v1")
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
