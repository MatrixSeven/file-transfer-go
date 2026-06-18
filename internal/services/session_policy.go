package services

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"fmt"
	"time"
)

const (
	legacyProtocolVersion  = 1
	currentProtocolVersion = 2
	relayTokenBytes        = 32

	signalingErrorInvalidProtocol         = "invalid-protocol-version"
	signalingErrorProtocolVersionMismatch = "protocol-version-mismatch"
	signalingErrorRoleOccupied            = "role-occupied"
	signalingErrorRoomNotFound            = "room-not-found"
	signalingErrorRoomExpired             = "room-expired"
	signalingErrorInvalidRole             = "invalid-role"
)

type signalingError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

func (e *signalingError) Error() string {
	return e.Message
}

func parseProtocolVersion(value string) (int, error) {
	switch value {
	case "":
		return legacyProtocolVersion, nil
	case "1":
		return legacyProtocolVersion, nil
	case "2":
		return currentProtocolVersion, nil
	default:
		return 0, fmt.Errorf("unsupported protocol version %q", value)
	}
}

func generateRelayToken() (string, error) {
	randomBytes := make([]byte, relayTokenBytes)
	if _, err := rand.Read(randomBytes); err != nil {
		return "", fmt.Errorf("generate relay token: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(randomBytes), nil
}

func (ws *WebRTCService) registerClient(code string, client *WebRTCClient) (*WebRTCClient, *signalingError) {
	ws.roomsMux.Lock()
	defer ws.roomsMux.Unlock()

	room := ws.rooms[code]
	if room == nil {
		return nil, &signalingError{Code: signalingErrorRoomNotFound, Message: "房间不存在或已过期"}
	}
	if !room.ExpiresAt.IsZero() && time.Now().After(room.ExpiresAt) && room.Sender == nil {
		return nil, &signalingError{Code: signalingErrorRoomExpired, Message: "房间已过期"}
	}
	if client.Role != "sender" && client.Role != "receiver" {
		return nil, &signalingError{Code: signalingErrorInvalidRole, Message: "连接角色无效"}
	}
	if room.ProtocolVersion != 0 && room.ProtocolVersion != client.ProtocolVersion {
		return nil, &signalingError{
			Code:    signalingErrorProtocolVersionMismatch,
			Message: "协议版本不一致，请双方刷新页面后重试",
		}
	}

	var occupied, peer *WebRTCClient
	if client.Role == "sender" {
		occupied = room.Sender
		peer = room.Receiver
	} else {
		occupied = room.Receiver
		peer = room.Sender
	}
	if occupied != nil && occupied.ID != client.ID {
		return nil, &signalingError{
			Code:    signalingErrorRoleOccupied,
			Message: "当前角色已连接，请关闭旧页面后重试",
		}
	}

	if room.ProtocolVersion == 0 {
		room.ProtocolVersion = client.ProtocolVersion
	}
	if client.Role == "sender" {
		room.Sender = client
	} else {
		room.Receiver = client
	}
	return peer, nil
}

func (ws *WebRTCService) ValidateRelayAccess(code, role string, protocol int, token string) bool {
	if token == "" {
		return false
	}

	ws.roomsMux.RLock()
	defer ws.roomsMux.RUnlock()

	room := ws.rooms[code]
	if room == nil || room.ProtocolVersion != protocol {
		return false
	}

	var client *WebRTCClient
	if role == "sender" {
		client = room.Sender
	} else if role == "receiver" {
		client = room.Receiver
	} else {
		return false
	}
	if client == nil || client.ProtocolVersion != protocol || len(client.RelayToken) != len(token) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(client.RelayToken), []byte(token)) == 1
}
