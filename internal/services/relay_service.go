package services

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"sync"
	"time"

	"chuan/internal/database"

	"github.com/gorilla/websocket"
)

// RelayService 处理 WebSocket 数据中继（当 P2P 失败时的降级方案）
type RelayService struct {
	rooms              map[string]*RelayRoom
	roomsMux           sync.RWMutex
	upgrader           websocket.Upgrader
	maxFileBytesLoader func() int64
	// 复用 WebRTCService 来验证房间
	webrtcService *WebRTCService
}

// RelayRoom 中继房间
type RelayRoom struct {
	Code      string
	Sender    *RelayClient
	Receiver  *RelayClient
	CreatedAt time.Time
	mu        sync.Mutex
}

// RelayClient 中继客户端
var errRelayFull = errors.New("中继房间已达并发上限")

type RelayClient struct {
	closed          chan struct{}
	ID              string
	Role            string // "sender" or "receiver"
	ProtocolVersion int
	Token           string
	Connection      *websocket.Conn
	networkHint     serverNetworkHint
	filePolicy      relayFilePolicy
	mu              sync.Mutex
	closeOnce       sync.Once
}

// RelayMessage 中继消息的包装格式
type RelayMessage struct {
	Type    string          `json:"type"`              // "relay-data" | "relay-binary" | "relay-ready" | "relay-ping" | "relay-pong"
	Channel string          `json:"channel,omitempty"` // 逻辑通道：file-transfer, text-transfer
	Payload json.RawMessage `json:"payload,omitempty"` // JSON 消息体
}

const (
	relayWriteTimeout        = 10 * time.Second
	relayMaxMessageBytes     = 256 * 1024
	relayFallbackMaxFileSize = 256 * 1024 * 1024

	relayErrorInvalidCredentials = "invalid-relay-credentials"
	relayErrorRoleOccupied       = "relay-role-occupied"
	relayErrorFilePolicy         = "relay-file-policy-violation"
)

func (client *RelayClient) writeJSON(value interface{}) error {
	if client == nil || client.Connection == nil {
		return nil
	}
	client.mu.Lock()
	defer client.mu.Unlock()
	if err := client.Connection.SetWriteDeadline(time.Now().Add(relayWriteTimeout)); err != nil {
		return err
	}
	return client.Connection.WriteJSON(value)
}

func (client *RelayClient) writeMessage(messageType int, data []byte) error {
	if client == nil || client.Connection == nil {
		return nil
	}
	client.mu.Lock()
	defer client.mu.Unlock()
	if err := client.Connection.SetWriteDeadline(time.Now().Add(relayWriteTimeout)); err != nil {
		return err
	}
	return client.Connection.WriteMessage(messageType, data)
}

func (client *RelayClient) closeWith(code int, reason string) {
	if client == nil || client.Connection == nil {
		return
	}
	client.closeOnce.Do(func() {
		if client.closed != nil {
			close(client.closed)
		}
		client.mu.Lock()
		deadline := time.Now().Add(relayWriteTimeout)
		_ = client.Connection.SetWriteDeadline(deadline)
		_ = client.Connection.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason), deadline)
		client.mu.Unlock()
		_ = client.Connection.Close()
	})
}

func (client *RelayClient) closeTransport() {
	if client == nil || client.Connection == nil {
		return
	}
	client.closeOnce.Do(func() {
		if client.closed != nil {
			close(client.closed)
		}
		_ = client.Connection.Close()
	})
}

func (rs *RelayService) insertRelayClient(code string, client *RelayClient) (*RelayRoom, *RelayClient, *RelayClient, error) {
	if client == nil || (client.Role != "sender" && client.Role != "receiver") {
		return nil, nil, nil, fmt.Errorf("invalid relay role")
	}
	rs.roomsMux.Lock()
	defer rs.roomsMux.Unlock()

	room := rs.rooms[code]
	if room == nil {
		if rs.webrtcService != nil && rs.webrtcService.Ops != nil {
			limit := rs.webrtcService.Ops.policy.Load().Rooms
			if limit > 0 && int64(len(rs.rooms)) >= limit {
				return nil, nil, nil, errRelayFull
			}
		}
		room = &RelayRoom{Code: code, CreatedAt: time.Now()}
		rs.rooms[code] = room
	}

	room.mu.Lock()
	defer room.mu.Unlock()

	var occupied, peer *RelayClient
	if client.Role == "sender" {
		occupied = room.Sender
		peer = room.Receiver
	} else if client.Role == "receiver" {
		occupied = room.Receiver
		peer = room.Sender
	}
	if occupied != nil && (len(occupied.Token) != len(client.Token) || subtle.ConstantTimeCompare([]byte(occupied.Token), []byte(client.Token)) != 1) {
		return room, nil, peer, fmt.Errorf("relay role is occupied by another session")
	}
	if client.Role == "sender" {
		room.Sender = client
	} else {
		room.Receiver = client
	}
	return room, occupied, peer, nil
}

func (rs *RelayService) removeRelayClient(code string, room *RelayRoom, client *RelayClient) (*RelayClient, bool) {
	rs.roomsMux.Lock()
	defer rs.roomsMux.Unlock()
	room.mu.Lock()
	defer room.mu.Unlock()

	if rs.rooms[code] != room {
		return nil, false
	}

	var peer *RelayClient
	removed := false
	if client.Role == "sender" && room.Sender == client {
		room.Sender = nil
		peer = room.Receiver
		removed = true
	} else if client.Role == "receiver" && room.Receiver == client {
		room.Receiver = nil
		peer = room.Sender
		removed = true
	}
	if removed && room.Sender == nil && room.Receiver == nil {
		delete(rs.rooms, code)
	}
	return peer, removed
}

func (rs *RelayService) detachReceiver(code string) {
	rs.roomsMux.RLock()
	room := rs.rooms[code]
	var receiver *RelayClient
	if room != nil {
		room.mu.Lock()
		receiver = room.Receiver
		room.mu.Unlock()
	}
	rs.roomsMux.RUnlock()
	if receiver != nil {
		rs.removeRelayClient(code, room, receiver)
		receiver.closeTransport()
	}
}

func NewRelayService(webrtcService *WebRTCService) *RelayService {
	rs := &RelayService{
		rooms:              make(map[string]*RelayRoom),
		roomsMux:           sync.RWMutex{},
		webrtcService:      webrtcService,
		maxFileBytesLoader: loadRelayMaxFileBytes,
		upgrader: websocket.Upgrader{
			CheckOrigin: func(r *http.Request) bool {
				return true
			},
			ReadBufferSize:  64 * 1024,
			WriteBufferSize: 64 * 1024,
		},
	}
	if webrtcService != nil {
		webrtcService.relay = rs
	}
	return rs
}

func loadRelayMaxFileBytes() int64 {
	value, err := database.GetSiteConfig("relay_max_file_size")
	if err != nil {
		log.Printf("[Relay] 读取文件大小限制失败，使用安全回退值: %v", err)
		return relayFallbackMaxFileSize
	}
	maxBytes, err := parseRelayMaxFileBytes(value)
	if err != nil {
		log.Printf("[Relay] 文件大小限制配置无效，使用安全回退值: %v", err)
		return relayFallbackMaxFileSize
	}
	return maxBytes
}

// HandleRelayWebSocket 处理中继 WebSocket 连接
func (rs *RelayService) HandleRelayWebSocket(w http.ResponseWriter, r *http.Request) {
	logRelayRequest(r)

	// 检查中继服务总开关
	if relayEnabled, err := database.GetSiteConfig("relay_enabled"); err == nil && relayEnabled == "false" {
		log.Printf("[Relay] 中继服务已关闭，拒绝连接")
		http.Error(w, "WS 中继服务已关闭", http.StatusForbidden)
		return
	}

	conn, err := rs.upgrader.Upgrade(w, r, nil)
	if err != nil {
		log.Printf("[Relay] WebSocket 升级失败: %v", err)
		return
	}
	conn.SetReadLimit(relayMaxMessageBytes)

	code := r.URL.Query().Get("code")
	role := r.URL.Query().Get("role")
	protocolText := r.URL.Query().Get("protocol")
	token := r.URL.Query().Get("token")
	clientID := "relay-client-unregistered"
	if rs.webrtcService != nil {
		clientID = rs.webrtcService.generateClientID()
	}
	client := &RelayClient{closed: make(chan struct{}),
		ID:              clientID,
		Role:            role,
		ProtocolVersion: relayProtocolVersion,
		Token:           token,
		Connection:      conn,
	}
	defer client.closeTransport()

	log.Printf("[Relay] 连接参数: code=%s, role=%s", code, role)

	if code == "" || (role != "sender" && role != "receiver") || protocolText != "2" || token == "" {
		log.Printf("[Relay] 连接凭据无效: code=%s, role=%s", code, role)
		rs.rejectRelayClient(client, relayErrorInvalidCredentials, "中继连接凭据无效，请刷新页面后重试")
		return
	}
	if rs.webrtcService == nil {
		log.Printf("[Relay] 中继身份验证失败: code=%s, role=%s", code, role)
		rs.rejectRelayClient(client, relayErrorInvalidCredentials, "中继连接凭据无效或已过期，请刷新页面后重试")
		return
	}
	networkHint, authorized := rs.webrtcService.AuthorizeRelay(code, role, relayProtocolVersion, token)
	if !authorized {
		log.Printf("[Relay] 中继身份验证失败: code=%s, role=%s", code, role)
		rs.rejectRelayClient(client, relayErrorInvalidCredentials, "中继连接凭据无效或已过期，请刷新页面后重试")
		return
	}
	client.networkHint = networkHint

	maxFileBytes := int64(relayFallbackMaxFileSize)
	if rs.maxFileBytesLoader != nil {
		maxFileBytes = rs.maxFileBytesLoader()
	}
	client.filePolicy.maxFileBytes = maxFileBytes

	room, replaced, peer, err := rs.insertRelayClient(code, client)
	if err != nil {
		if errors.Is(err, errRelayFull) {
			rs.rejectRelayClient(client, "relay-full", err.Error())
			return
		}
		log.Printf("[Relay] 中继角色注册失败: code=%s, role=%s", code, role)
		rs.rejectRelayClient(client, relayErrorRoleOccupied, "当前中继角色已由另一会话占用")
		return
	}
	defer func() {
		peer, removed := rs.removeRelayClient(code, room, client)
		if !removed {
			log.Printf("[Relay] 忽略已被替换客户端的过期清理: ID=%s, Room=%s", client.ID, code)
			return
		}
		if peer != nil {
			if err := peer.writeJSON(serverControlMessage("relay-peer-left", map[string]interface{}{
				"peer_role": role,
			})); err != nil {
				log.Printf("[Relay] 通知对方离开失败: Room=%s, Role=%s, err=%v", code, role, err)
			}
		}
		log.Printf("[Relay] 客户端断开中继: ID=%s, Room=%s", client.ID, code)
	}()

	if replaced != nil && replaced != client {
		replaced.closeWith(websocket.CloseGoingAway, "中继连接已被同一会话的新连接替换")
	}
	signalRoom := rs.webrtcService.roomByCode(code)
	if signalRoom == nil || !rs.webrtcService.ValidateRelayAccess(code, role, relayProtocolVersion, token) {
		return
	}
	peerConnected := peer != nil

	log.Printf("[Relay] 客户端加入中继房间: ID=%s, Role=%s, Room=%s, 对方是否在线=%v", client.ID, role, code, peerConnected)

	// 运行日志记录
	if database.IsAuditEnabled() {
		clientIP := rs.webrtcService.ClientIP(r)
		go database.InsertAuditLog(code, clientIP, role, "relay", "", 0, "", "connect")
	}

	if err := client.writeJSON(serverControlMessage("relay-ready", map[string]interface{}{
		"role":              role,
		"peer_connected":    peerConnected,
		"max_message_bytes": relayMaxMessageBytes,
		"network_hint":      client.networkHint,
	})); err != nil {
		log.Printf("[Relay] 通知客户端就绪失败: Room=%s, Role=%s, err=%v", code, role, err)
		return
	}

	if peer != nil {
		if err := peer.writeJSON(serverControlMessage("relay-peer-joined", map[string]interface{}{
			"peer_role":         role,
			"max_message_bytes": relayMaxMessageBytes,
			"network_hint":      peer.networkHint,
		})); err != nil {
			log.Printf("[Relay] 通知对方加入失败: Room=%s, Role=%s, err=%v", code, role, err)
		}
	}

	// 消息转发循环 - 带统计日志
	var textMsgCount, binaryMsgCount int64
	var totalTextBytes, totalBinaryBytes int64
	startTime := time.Now()
	lastLogTime := startTime

	log.Printf("[Relay] ▶ 开始消息转发: Room=%s, Role=%s", code, role)

	defer startHeartbeat(conn, socketPingInterval, socketTimeout)()
	lastRead := time.Now()
	for {
		// A paced frame can block this reader longer than the pong deadline.
		// Give a busy reader time to consume queued control frames on return.
		if time.Since(lastRead) >= socketPingInterval {
			lastRead = time.Now()
			_ = conn.SetReadDeadline(lastRead.Add(socketTimeout))
		}
		msgType, data, err := conn.ReadMessage()
		if err != nil {
			if websocket.IsUnexpectedCloseError(err, websocket.CloseGoingAway, websocket.CloseNormalClosure) {
				log.Printf("[Relay] 读取消息错误: Room=%s, Role=%s, err=%v", code, role, err)
			}
			break
		}
		if msgType == websocket.TextMessage && isReservedRelayPeerText(data) {
			log.Printf("[Relay] 丢弃客户端伪造的服务端控制消息: Room=%s, Role=%s", code, role)
			continue
		}

		dataLen := int64(len(data))
		if role == "sender" {
			var policyErr error
			switch msgType {
			case websocket.TextMessage:
				policyErr = client.filePolicy.acceptText(data)
			case websocket.BinaryMessage:
				policyErr = client.filePolicy.acceptBinary(data)
			}
			if policyErr != nil {
				log.Printf("[Relay] 拒绝文件协议违规: Room=%s, Role=%s, err=%v", code, role, policyErr)
				rs.rejectRelayClient(client, relayErrorFilePolicy, "文件数据不符合中继传输协议")
				break
			}
		}

		business := true
		// 统计消息类型
		if msgType == websocket.TextMessage {
			textMsgCount++
			totalTextBytes += dataLen

			// 解析文本消息类型用于日志
			var peek struct {
				Type    string `json:"type"`
				Channel string `json:"channel"`
			}
			if json.Unmarshal(data, &peek) == nil {
				business = peek.Type != "relay-ping" && peek.Type != "relay-pong" && peek.Type != "ping" && peek.Type != "pong"
				log.Printf("[Relay] 📨 转发文本消息: Room=%s, %s→%s, type=%s, channel=%s, size=%d bytes",
					code, role, peerRole(role), peek.Type, peek.Channel, dataLen)
			} else {
				log.Printf("[Relay] 📨 转发文本消息: Room=%s, %s→%s, size=%d bytes",
					code, role, peerRole(role), dataLen)
			}
		} else if msgType == websocket.BinaryMessage {
			binaryMsgCount++
			totalBinaryBytes += dataLen

			// 热路径只按时间输出聚合摘要；按包数记录会在高速局域网传输时制造大量日志 I/O。
			if time.Since(lastLogTime) >= 5*time.Second {
				log.Printf("[Relay] 📦 转发二进制数据: Room=%s, %s→%s, size=%d bytes (累计: %d 包, %s)",
					code, role, peerRole(role), dataLen, binaryMsgCount, formatBytes(totalBinaryBytes))
				lastLogTime = time.Now()
			}
		}

		peer, active := activeRelayPeer(room, client)
		if !active {
			log.Printf("[Relay] 过期中继客户端停止转发: Room=%s, Role=%s", code, role)
			break
		}

		if peer == nil {
			log.Printf("[Relay] ⚠ 对方不在线，丢弃消息: Room=%s, Role=%s, size=%d bytes", code, role, dataLen)
			continue
		}

		if !rs.forwardFrame(signalRoom, room, client, peer, msgType, data, business) {
			return
		}
	}

	elapsed := time.Since(startTime)
	log.Printf("[Relay] ■ 消息转发结束: Room=%s, Role=%s, 持续=%v, 文本消息=%d(%s), 二进制消息=%d(%s)",
		code, role, elapsed.Round(time.Second),
		textMsgCount, formatBytes(totalTextBytes),
		binaryMsgCount, formatBytes(totalBinaryBytes))
}

// Keep the room alive while a validated frame waits for its share of the
// global rate limit. Never hold a room lock while pacing or writing.
func (rs *RelayService) forwardFrame(signal *WebRTCRoom, room *RelayRoom, client, peer *RelayClient, msgType int, data []byte, business bool) bool {
	if business {
		signal.relayInFlight.Add(1)
		defer signal.relayInFlight.Add(-1)
	}
	var err error
	dataLen := len(data)
	var finish func(bool)
	if ops := rs.webrtcService.Ops; ops != nil {
		if !ops.paceFrame(int64(dataLen), client.closed) {
			return false
		}
		if current, ok := activeRelayPeer(room, client); !ok || current != peer {
			return false
		}
		finish, err = ops.reserve(int64(dataLen))
		if err != nil {
			rs.rejectRelayClient(client, "relay-quota", "中继配额不足或计量不可用")
			return false
		}
	}
	err = peer.writeMessage(msgType, data)
	if finish != nil {
		finish(err == nil)
	}
	if err != nil {
		log.Printf("[Relay] ❌ 转发消息失败: Room=%s, %s→%s, err=%v", room.Code, client.Role, peerRole(client.Role), err)
		return true
	}
	if business {
		signal.lastRelay.Store(time.Now().UnixNano())
	}
	return true
}

func (rs *RelayService) rejectRelayClient(client *RelayClient, code, message string) {
	if err := client.writeJSON(serverControlMessage("error", map[string]interface{}{
		"code":    code,
		"error":   message,
		"message": message,
	})); err != nil {
		log.Printf("[Relay] 发送中继错误失败: code=%s, err=%v", code, err)
	}
	client.closeWith(websocket.ClosePolicyViolation, message)
}

func activeRelayPeer(room *RelayRoom, client *RelayClient) (*RelayClient, bool) {
	room.mu.Lock()
	defer room.mu.Unlock()
	if client.Role == "sender" {
		if room.Sender != client {
			return nil, false
		}
		return room.Receiver, true
	}
	if room.Receiver != client {
		return nil, false
	}
	return room.Sender, true
}

func logRelayRequest(r *http.Request) {
	log.Printf("[Relay] 收到中继 WebSocket 连接请求: path=%s", r.URL.Path)
}

// peerRole 返回对方角色名
func peerRole(role string) string {
	if role == "sender" {
		return "receiver"
	}
	return "sender"
}

// formatBytes 人性化格式化字节数
func formatBytes(b int64) string {
	const (
		KB = 1024
		MB = 1024 * KB
		GB = 1024 * MB
	)
	switch {
	case b >= GB:
		return fmt.Sprintf("%.2f GB", float64(b)/float64(GB))
	case b >= MB:
		return fmt.Sprintf("%.2f MB", float64(b)/float64(MB))
	case b >= KB:
		return fmt.Sprintf("%.2f KB", float64(b)/float64(KB))
	default:
		return fmt.Sprintf("%d B", b)
	}
}
