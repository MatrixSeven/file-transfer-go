package services

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"fmt"
	"log"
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

func invalidResume() *signalingError {
	return &signalingError{Code: "invalid-resume", Message: "发送方会话已失效，请重新创建房间"}
}

func (room *WebRTCRoom) ownsSender(token string) bool {
	return token != "" && subtle.ConstantTimeCompare([]byte(room.senderToken), []byte(token)) == 1
}

func (ws *WebRTCService) CloseSenderRoom(code, token string) bool {
	ws.roomsMux.Lock()
	room := ws.rooms[code]
	if room == nil || !room.ownsSender(token) {
		ws.roomsMux.Unlock()
		return false
	}
	delete(ws.rooms, code)
	ws.roomsMux.Unlock()
	ws.closeRoomConnections(room, 4005, "发送方已关闭房间")
	return true
}

func (ws *WebRTCService) registerClient(code string, client *WebRTCClient) (*WebRTCClient, *signalingError) {
	room := ws.roomByCode(code)
	if room == nil {
		return nil, &signalingError{Code: signalingErrorRoomNotFound, Message: "房间不存在或已过期"}
	}
	room.signalingMux.Lock()
	defer room.signalingMux.Unlock()
	ws.roomsMux.Lock()
	defer ws.roomsMux.Unlock()
	if ws.rooms[code] != room {
		return nil, &signalingError{Code: signalingErrorRoomNotFound, Message: "房间不存在或已过期"}
	}
	if room.expired(time.Now()) {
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
	if occupied != nil && occupied != client {
		return nil, &signalingError{
			Code:    signalingErrorRoleOccupied,
			Message: "当前角色已连接，请关闭旧页面后重试",
		}
	}

	if client.Role == "sender" {
		if room.senderToken == "" && client.resumeToken == "" {
			token, err := generateRelayToken()
			if err != nil {
				return nil, &signalingError{Code: "credential-generation-failed", Message: "连接初始化失败，请重试"}
			}
			room.senderToken = token
		} else if !room.ownsSender(client.resumeToken) {
			return nil, invalidResume()
		}
		client.resumeToken = room.senderToken
	}
	if room.ProtocolVersion == 0 {
		room.ProtocolVersion = client.ProtocolVersion
	}
	room.lastActivity = time.Now()
	room.ExpiresAt = time.Time{}
	client.ready = false
	if client.Role == "sender" {
		room.Sender = client
	} else {
		room.receiverLeft = false
		room.Receiver = client
		if room.Sender == nil {
			room.ExpiresAt = room.lastActivity.Add(senderReconnectTimeout)
		}
	}
	return peer, nil
}

func (ws *WebRTCService) ValidateRelayAccess(code, role string, protocol int, token string) bool {
	_, ok := ws.AuthorizeRelay(code, role, protocol, token)
	return ok
}

func (ws *WebRTCService) AuthorizeRelay(code, role string, protocol int, token string) (serverNetworkHint, bool) {
	if token == "" {
		return serverNetworkHint{}, false
	}

	ws.roomsMux.RLock()
	defer ws.roomsMux.RUnlock()

	room := ws.rooms[code]
	if room == nil || room.expired(time.Now()) || room.ProtocolVersion != protocol {
		return serverNetworkHint{}, false
	}

	var client *WebRTCClient
	if role == "sender" {
		client = room.Sender
	} else if role == "receiver" {
		client = room.Receiver
	} else {
		return serverNetworkHint{}, false
	}
	if client == nil || client.Role != role || client.ProtocolVersion != protocol || len(client.RelayToken) != len(token) {
		return serverNetworkHint{}, false
	}
	if subtle.ConstantTimeCompare([]byte(client.RelayToken), []byte(token)) != 1 {
		return serverNetworkHint{}, false
	}

	hint := serverNetworkHint{
		RelayScope: relayNetworkScopeUnknown,
		Confidence: networkConfidenceUnknown,
	}
	if room.Sender != nil && room.Receiver != nil {
		hint = buildServerNetworkHint(ws.networkConfig, room.Sender.Network, room.Receiver.Network)
	}
	return hint, true
}

func (ws *WebRTCService) withCurrentReadyPair(code string, client *WebRTCClient, publish func(*WebRTCClient, serverNetworkHint)) bool {
	room := ws.roomByCode(code)
	if room == nil {
		return false
	}
	room.signalingMux.Lock()
	ws.roomsMux.RLock()
	if ws.rooms[code] != room {
		ws.roomsMux.RUnlock()
		room.signalingMux.Unlock()
		return false
	}

	var peer *WebRTCClient
	if client.Role == "sender" && room.Sender == client {
		peer = room.Receiver
	} else if client.Role == "receiver" && room.Receiver == client {
		peer = room.Sender
	}
	if peer == nil || !peer.ready {
		ws.roomsMux.RUnlock()
		room.signalingMux.Unlock()
		return false
	}
	hint := buildServerNetworkHint(ws.networkConfig, room.Sender.Network, room.Receiver.Network)
	ws.roomsMux.RUnlock()

	publish(peer, hint)
	client.ready = true
	room.signalingMux.Unlock()
	return true
}

func (ws *WebRTCService) completeClientRegistration(code string, client *WebRTCClient) bool {
	room := ws.roomByCode(code)
	if room == nil {
		return false
	}
	room.signalingMux.Lock()
	ws.roomsMux.Lock()
	if ws.rooms[code] != room {
		ws.roomsMux.Unlock()
		room.signalingMux.Unlock()
		return false
	}

	var peer *WebRTCClient
	if client.Role == "sender" && room.Sender == client {
		peer = room.Receiver
	} else if client.Role == "receiver" && room.Receiver == client {
		peer = room.Sender
	} else {
		room.signalingMux.Unlock()
		ws.roomsMux.Unlock()
		return false
	}
	if client.ready {
		room.signalingMux.Unlock()
		ws.roomsMux.Unlock()
		return true
	}
	if peer == nil || !peer.ready {
		client.ready = true
		room.signalingMux.Unlock()
		ws.roomsMux.Unlock()
		return true
	}
	room.signalingMux.Unlock()
	ws.roomsMux.Unlock()

	published := ws.withCurrentReadyPair(code, client, func(peer *WebRTCClient, networkHint serverNetworkHint) {
		// Send this on peer-joined as well: the first peer starts gathering
		// immediately, before the subsequent network-hint can arrive.
		preferHost := !room.pairedOnce && room.kind == "file_transfer" && (networkHint.SameEgress ||
			(isDirectLocalObservation(peer.Network) && isDirectLocalObservation(client.Network)))
		room.pairedOnce = true
		peerJoinedMsg := serverControlMessage("peer-joined", map[string]interface{}{
			"preferHost": preferHost,
			"from":       client.ID,
			"payload": map[string]interface{}{
				"role": client.Role,
			},
		})
		if err := peer.writeJSON(peerJoinedMsg); err != nil {
			log.Printf("通知WebRTC对方加入失败: room=%s, role=%s, err=%v", code, peer.Role, err)
		}
		// The sender initiates negotiation, even when it rejoins second.
		if client.Role == "sender" {
			if err := client.writeJSON(serverControlMessage("peer-joined", map[string]interface{}{
				"from": peer.ID, "payload": map[string]interface{}{"role": peer.Role}, "preferHost": preferHost,
			})); err != nil {
				log.Printf("通知重连发送方失败: room=%s, err=%v", code, err)
			}
		}
		networkHintMessage := serverControlMessage("network-hint", map[string]interface{}{
			"payload": networkHint, "preferHost": preferHost,
		})
		if err := peer.writeJSON(networkHintMessage); err != nil {
			log.Printf("发送WebRTC网络提示失败: room=%s, role=%s, err=%v", code, peer.Role, err)
		}
		if err := client.writeJSON(networkHintMessage); err != nil {
			log.Printf("发送WebRTC网络提示失败: room=%s, role=%s, err=%v", code, client.Role, err)
		}
	})
	if published {
		return true
	}

	room = ws.roomByCode(code)
	if room == nil {
		return false
	}
	room.signalingMux.Lock()
	defer room.signalingMux.Unlock()
	ws.roomsMux.RLock()
	defer ws.roomsMux.RUnlock()
	if ws.rooms[code] != room {
		return false
	}
	if (client.Role == "sender" && room.Sender == client) ||
		(client.Role == "receiver" && room.Receiver == client) {
		client.ready = true
		return true
	}
	return false
}

func (ws *WebRTCService) roomByCode(code string) *WebRTCRoom {
	ws.roomsMux.RLock()
	room := ws.rooms[code]
	ws.roomsMux.RUnlock()
	return room
}
