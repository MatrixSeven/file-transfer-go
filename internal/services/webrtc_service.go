package services

import (
	"fmt"
	"log"
	"math/rand"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"chuan/internal/database"

	"github.com/gorilla/websocket"
)

type WebRTCService struct {
	Ops           *Operations
	relay         *RelayService
	rooms         map[string]*WebRTCRoom
	roomsMux      sync.RWMutex
	upgrader      websocket.Upgrader
	networkConfig networkScopeConfig
}

type WebRTCRoom struct {
	monitorID, kind, route string
	progress               map[string]Progress
	Code                   string
	Sender                 *WebRTCClient
	Receiver               *WebRTCClient
	ProtocolVersion        int
	CreatedAt              time.Time
	ExpiresAt              time.Time // 添加过期时间
	// signalingMux pins room membership and readiness while the paired
	// signaling handshake is written. Acquire it before roomsMux when both
	// locks are needed so blocked socket writes never block unrelated rooms.
	signalingMux sync.Mutex
}

type WebRTCClient struct {
	IP              string
	ID              string
	Role            string // "sender" or "receiver"
	ProtocolVersion int
	RelayToken      string
	Connection      *websocket.Conn
	Room            string
	Network         networkObservation
	ready           bool // guarded by the containing room's signalingMux
	writeMux        sync.Mutex
}

const signalingWriteTimeout = 10 * time.Second

func (client *WebRTCClient) writeJSON(value interface{}) error {
	if client == nil || client.Connection == nil {
		return nil
	}
	client.writeMux.Lock()
	defer client.writeMux.Unlock()
	if err := client.Connection.SetWriteDeadline(time.Now().Add(signalingWriteTimeout)); err != nil {
		return err
	}
	return client.Connection.WriteJSON(value)
}

func NewWebRTCService() *WebRTCService {
	networkConfig, err := parseNetworkScopeConfig(
		os.Getenv("RELAY_NETWORK_SCOPE"),
		os.Getenv("TRUSTED_PROXY_CIDRS"),
	)
	if err != nil {
		log.Print("WebRTC network scope configuration is invalid; using auto with no trusted proxies")
	}

	service := &WebRTCService{
		rooms:         make(map[string]*WebRTCRoom),
		roomsMux:      sync.RWMutex{},
		networkConfig: networkConfig,
		upgrader: websocket.Upgrader{
			CheckOrigin: func(r *http.Request) bool {
				return true // 允许所有来源，生产环境应当限制
			},
		},
	}

	// 启动房间清理任务
	go service.cleanupExpiredRooms()

	return service
}

type WebRTCMessage struct {
	Type    string      `json:"type"`
	From    string      `json:"from"`
	To      string      `json:"to"`
	Payload interface{} `json:"payload"`
}

// HandleWebSocket 处理WebRTC信令WebSocket连接
func (ws *WebRTCService) HandleWebSocket(w http.ResponseWriter, r *http.Request) {
	log.Printf("收到WebRTC WebSocket连接请求: %s", r.URL.String())
	network := observeRequestNetwork(r, ws.networkConfig)

	conn, err := ws.upgrader.Upgrade(w, r, nil)
	if err != nil {
		log.Printf("WebRTC WebSocket升级失败: %v", err)
		return
	}
	defer conn.Close()
	conn.SetReadLimit(256 * 1024)

	// 获取房间码和角色
	code := r.URL.Query().Get("code")
	role := r.URL.Query().Get("role")

	clientIP := ws.ClientIP(r)
	protocolVersion, protocolErr := parseProtocolVersion(r.URL.Query().Get("protocol"))

	log.Printf("WebRTC连接参数: code=%s, role=%s", code, role)

	if protocolErr != nil {
		writeSignalingError(conn, &signalingError{
			Code:    signalingErrorInvalidProtocol,
			Message: "不支持的协议版本，请刷新页面后重试",
		})
		return
	}

	if code == "" || (role != "sender" && role != "receiver") {
		log.Printf("WebRTC连接参数无效: code=%s, role=%s", code, role)
		writeSignalingError(conn, &signalingError{Code: "invalid-parameters", Message: "连接参数无效"})
		return
	}

	// 生成客户端ID
	clientID := ws.generateClientID()
	relayToken, err := generateRelayToken()
	if err != nil {
		log.Printf("生成WebRTC中继凭据失败: %v", err)
		writeSignalingError(conn, &signalingError{Code: "credential-generation-failed", Message: "连接初始化失败，请重试"})
		return
	}
	client := &WebRTCClient{
		IP:              clientIP,
		ID:              clientID,
		Role:            role,
		ProtocolVersion: protocolVersion,
		RelayToken:      relayToken,
		Connection:      conn,
		Room:            code,
		Network:         network,
	}

	log.Printf("WebRTC客户端已创建: ID=%s, Role=%s, Room=%s", clientID, role, code)

	_, registrationErr := ws.registerClient(code, client)
	if registrationErr != nil {
		log.Printf("WebRTC客户端注册失败: room=%s, role=%s, code=%s", code, role, registrationErr.Code)
		writeSignalingError(conn, registrationErr)
		return
	}
	if err := client.writeJSON(serverControlMessage("session-ready", map[string]interface{}{
		"payload": map[string]interface{}{
			"protocolVersion": protocolVersion,
			"relayToken":      relayToken,
			"networkHint": serverNetworkHint{
				RelayScope: relayNetworkScopeUnknown,
				Confidence: networkConfidenceUnknown,
			},
		},
	})); err != nil {
		log.Printf("发送WebRTC会话凭据失败: room=%s, role=%s, err=%v", code, role, err)
		ws.removeClientFromRoom(code, clientID)
		return
	}
	if !ws.completeClientRegistration(code, client) {
		ws.removeClientFromRoom(code, clientID)
		return
	}
	log.Printf("WebRTC %s连接到房间: %s (客户端ID: %s)", role, code, clientID)

	// 运行日志记录
	if database.IsAuditEnabled() {
		featureType := "webrtc"
		if room := ws.roomByCode(code); room != nil && room.kind != "" {
			featureType = room.kind
		}
		go database.InsertAuditLog(code, clientIP, role, featureType, "", 0, "", "connect")
	}

	// 连接关闭时清理
	defer func() {
		ws.markClientNotReady(code, clientID)
		// 通知房间内其他客户端对方已断开连接
		ws.notifyRoomDisconnection(code, clientID, client.Role)

		ws.removeClientFromRoom(code, clientID)
		log.Printf("WebRTC客户端断开连接: %s (房间: %s)", clientID, code)
	}()

	// 处理消息
	for {
		var msg WebRTCMessage
		err := conn.ReadJSON(&msg)
		if err != nil {
			log.Printf("读取WebRTC WebSocket消息失败: %v", err)
			break
		}

		if msg.Type == "transfer-monitor" {
			ws.monitor(client, msg.Payload)
			continue
		}
		msg.From = clientID
		log.Printf("收到WebRTC信令: 类型=%s, 来自=%s, 房间=%s", msg.Type, clientID, code)
		if isReservedSignalingControlType(msg.Type) {
			log.Printf("丢弃客户端伪造的WebRTC服务端控制消息: room=%s, role=%s", code, role)
			continue
		}

		// 转发信令消息给对方
		ws.forwardMessage(code, clientID, &msg)
	}
}

// 从房间移除客户端
func (ws *WebRTCService) removeClientFromRoom(code string, clientID string) {
	room := ws.roomByCode(code)
	if room == nil {
		return
	}
	room.signalingMux.Lock()
	defer room.signalingMux.Unlock()
	ws.roomsMux.Lock()
	if ws.rooms[code] != room {
		ws.roomsMux.Unlock()
		return
	}

	senderLeft := false
	if room.Sender != nil && room.Sender.ID == clientID {
		senderLeft = true
	}

	if room.Sender != nil && room.Sender.ID == clientID {
		room.Sender = nil
	}
	if room.Receiver != nil && room.Receiver.ID == clientID {
		room.Receiver = nil
		room.route = ""
		for id, v := range room.progress {
			if !v.Done {
				delete(room.progress, id)
			}
		}
	}

	var receiverConnToClose *websocket.Conn
	if senderLeft {
		// 策略：发送方退出即清空房间
		if room.Receiver != nil {
			receiverConnToClose = room.Receiver.Connection
			room.Receiver = nil
		}
		delete(ws.rooms, code)
		ws.roomsMux.Unlock()
		if ws.relay != nil {
			ws.relay.disconnectRoom(code)
		}
		if receiverConnToClose != nil {
			if err := receiverConnToClose.Close(); err != nil {
				log.Printf("关闭接收方连接失败: room=%s, err=%v", code, err)
			}
		}
		log.Printf("发送方已退出，立即清理WebRTC房间: %s", code)
		return
	}

	// 如果房间为空，删除房间
	if room.Sender == nil && room.Receiver == nil {
		delete(ws.rooms, code)
		ws.roomsMux.Unlock()
		log.Printf("清理WebRTC房间: %s", code)
		return
	}

	ws.roomsMux.Unlock()
}

// 转发信令消息
func (ws *WebRTCService) forwardMessage(roomCode string, fromClientID string, msg *WebRTCMessage) {
	room := ws.roomByCode(roomCode)
	if room == nil {
		return
	}
	room.signalingMux.Lock()
	ws.roomsMux.RLock()
	if ws.rooms[roomCode] != room {
		ws.roomsMux.RUnlock()
		room.signalingMux.Unlock()
		return
	}

	var targetClient *WebRTCClient
	if room.Sender != nil && room.Sender.ID == fromClientID {
		// 消息来自sender，转发给receiver
		if room.Receiver != nil && room.Receiver.ready {
			targetClient = room.Receiver
		}
	} else if room.Receiver != nil && room.Receiver.ID == fromClientID {
		// 消息来自receiver，转发给sender
		if room.Sender != nil && room.Sender.ready {
			targetClient = room.Sender
		}
	}
	ws.roomsMux.RUnlock()
	room.signalingMux.Unlock()

	if targetClient != nil && targetClient.Connection != nil {
		msg.To = targetClient.ID
		err := targetClient.writeJSON(msg)
		if err != nil {
			log.Printf("转发WebRTC信令失败: %v", err)
		} else {
			log.Printf("转发WebRTC信令: 类型=%s, 从=%s到=%s", msg.Type, fromClientID, targetClient.ID)
		}
	} else {
		log.Printf("目标客户端不在线，消息类型=%s", msg.Type)
	}
}

// CreateRoom 创建或获取房间
func (ws *WebRTCService) CreateRoom(code string) {
	ws.roomsMux.Lock()
	defer ws.roomsMux.Unlock()

	if _, exists := ws.rooms[code]; !exists {
		ws.rooms[code] = &WebRTCRoom{monitorID: newMonitorID(), kind: "file_transfer", progress: map[string]Progress{},
			Code:      code,
			CreatedAt: time.Now(),
			ExpiresAt: time.Now().Add(time.Hour), // 1小时后过期
		}
		log.Printf("创建WebRTC房间: %s", code)
	}
}

// CreateNewRoom 创建新房间并返回房间码 - 确保不重复
func (ws *WebRTCService) CreateNewRoom() string { return ws.CreateTypedRoom("file_transfer") }
func (ws *WebRTCService) CreateTypedRoom(kind string) string {
	if kind != "desktop_share" && kind != "text_transfer" {
		kind = "file_transfer"
	}
	ws.roomsMux.Lock()
	defer ws.roomsMux.Unlock()
	for {
		code := ws.generatePickupCode()
		if ws.rooms[code] != nil {
			continue
		}
		now := time.Now()
		ws.rooms[code] = &WebRTCRoom{Code: code, monitorID: newMonitorID(), kind: kind, progress: map[string]Progress{}, CreatedAt: now, ExpiresAt: now.Add(time.Hour)}
		return code
	}
}

// generatePickupCode 生成6位取件码 - 统一规则：只使用大写字母和数字，排除0和O避免混淆
func (ws *WebRTCService) generatePickupCode() string {
	// 只使用大写字母和数字，排除容易混淆的字符：数字0和字母O
	chars := "123456789ABCDEFGHIJKLMNPQRSTUVWXYZ"
	source := rand.NewSource(time.Now().UnixNano())
	rng := rand.New(source)

	result := make([]byte, 6)
	for i := 0; i < 6; i++ {
		result[i] = chars[rng.Intn(len(chars))]
	}
	return string(result)
}

// cleanupExpiredRooms 定期清理过期房间
func (ws *WebRTCService) cleanupExpiredRooms() {
	ticker := time.NewTicker(5 * time.Minute)
	defer ticker.Stop()

	for range ticker.C {
		now := time.Now()
		ws.roomsMux.RLock()
		rooms := make(map[string]*WebRTCRoom, len(ws.rooms))
		for code, room := range ws.rooms {
			rooms[code] = room
		}
		ws.roomsMux.RUnlock()
		for code, room := range rooms {
			room.signalingMux.Lock()
			ws.roomsMux.Lock()
			if ws.rooms[code] != room {
				ws.roomsMux.Unlock()
				room.signalingMux.Unlock()
				continue
			}
			// 策略：发送方在线时房间不过期
			if room.Sender != nil {
				ws.roomsMux.Unlock()
				room.signalingMux.Unlock()
				continue
			}

			// 无发送方时按 TTL 清理；空房间也清理
			if now.After(room.ExpiresAt) || (room.Sender == nil && room.Receiver == nil) {
				delete(ws.rooms, code)
				log.Printf("清理过期WebRTC房间: %s", code)
			}
			ws.roomsMux.Unlock()
			room.signalingMux.Unlock()
		}
	}
}

// generateClientID 生成客户端ID
func (ws *WebRTCService) generateClientID() string {
	return fmt.Sprintf("webrtc_client_%d", rand.Int63())
}

// 通知房间内客户端有人断开连接
func (ws *WebRTCService) notifyRoomDisconnection(roomCode string, disconnectedClientID string, disconnectedRole string) {
	room := ws.roomByCode(roomCode)
	if room == nil {
		return
	}
	room.signalingMux.Lock()
	ws.roomsMux.RLock()
	if ws.rooms[roomCode] != room {
		ws.roomsMux.RUnlock()
		room.signalingMux.Unlock()
		return
	}

	// 如果该角色的位置已经被新客户端占据（快速重连场景），
	// 不再发送 disconnection 通知，避免干扰新建连接。
	if disconnectedRole == "sender" && room.Sender != nil && room.Sender.ID != disconnectedClientID {
		log.Printf("发送方已被新客户端替换，跳过 disconnection 通知: room=%s", roomCode)
		ws.roomsMux.RUnlock()
		room.signalingMux.Unlock()
		return
	}
	if disconnectedRole == "receiver" && room.Receiver != nil && room.Receiver.ID != disconnectedClientID {
		log.Printf("接收方已被新客户端替换，跳过 disconnection 通知: room=%s", roomCode)
		ws.roomsMux.RUnlock()
		room.signalingMux.Unlock()
		return
	}

	var targets []*WebRTCClient
	if room.Sender != nil && room.Sender.ready && room.Sender.ID != disconnectedClientID {
		targets = append(targets, room.Sender)
	}
	if room.Receiver != nil && room.Receiver.ready && room.Receiver.ID != disconnectedClientID {
		targets = append(targets, room.Receiver)
	}
	ws.roomsMux.RUnlock()
	room.signalingMux.Unlock()

	// 构建断开连接通知消息
	disconnectionMsg := serverControlMessage("disconnection", map[string]interface{}{
		"from": disconnectedClientID,
		"payload": map[string]interface{}{
			"role":    disconnectedRole,
			"message": "对方已停止传输",
		},
	})

	for _, target := range targets {
		err := target.writeJSON(disconnectionMsg)
		if err != nil {
			log.Printf("通知%s断开连接失败: %v", target.Role, err)
		} else {
			log.Printf("已通知%s: 对方已断开连接", target.Role)
		}
	}
}

func writeSignalingError(conn *websocket.Conn, signalingErr *signalingError) {
	if err := conn.SetWriteDeadline(time.Now().Add(signalingWriteTimeout)); err != nil {
		log.Printf("设置WebRTC错误消息写入期限失败: code=%s, err=%v", signalingErr.Code, err)
		return
	}
	if err := conn.WriteJSON(serverControlMessage("error", map[string]interface{}{
		"code":    signalingErr.Code,
		"error":   signalingErr.Message,
		"message": signalingErr.Message,
	})); err != nil {
		log.Printf("发送WebRTC错误消息失败: code=%s, err=%v", signalingErr.Code, err)
	}
}

func (ws *WebRTCService) GetRoomStatus(code string) map[string]interface{} {
	ws.roomsMux.RLock()
	defer ws.roomsMux.RUnlock()

	room := ws.rooms[code]
	if room == nil {
		return map[string]interface{}{
			"success": false,
			"exists":  false,
			"message": "房间不存在或已过期",
		}
	}

	// 检查房间是否已满（两个连接都已存在）
	isRoomFull := room.Sender != nil && room.Receiver != nil

	return map[string]interface{}{
		"success":         true,
		"exists":          true,
		"sender_online":   room.Sender != nil,
		"receiver_online": room.Receiver != nil,
		"is_room_full":    isRoomFull,
		"created_at":      room.CreatedAt,
	}
}

// RoomInfo 房间信息（用于 Dashboard 展示）
type RoomInfo struct {
	ID          string     `json:"id"`
	Kind        string     `json:"kind"`
	Route       string     `json:"route"`
	SenderIP    string     `json:"sender_ip"`
	ReceiverIP  string     `json:"receiver_ip"`
	Transfers   []Progress `json:"transfers"`
	Completed   int        `json:"completed"`
	Code        string     `json:"code"`
	HasSender   bool       `json:"has_sender"`
	HasReceiver bool       `json:"has_receiver"`
	CreatedAt   time.Time  `json:"created_at"`
	ExpiresAt   time.Time  `json:"expires_at"`
}

func maskRoomCode(code string) string {
	if code == "" {
		return ""
	}
	if len(code) <= 2 {
		return strings.Repeat("*", len(code))
	}
	if len(code) <= 4 {
		return code[:1] + strings.Repeat("*", len(code)-2) + code[len(code)-1:]
	}

	return code[:2] + strings.Repeat("*", len(code)-4) + code[len(code)-2:]
}

// GetActiveRoomStats 获取活跃房间统计
func (ws *WebRTCService) GetActiveRoomStats() map[string]interface{} {
	ws.roomsMux.RLock()
	defer ws.roomsMux.RUnlock()

	total := len(ws.rooms)
	online := 0
	active := 0
	for _, room := range ws.rooms {
		if room.Sender != nil {
			online++
		}
		if room.Receiver != nil {
			online++
		}
		if room.Sender != nil || room.Receiver != nil {
			active++
		}
	}

	return map[string]interface{}{
		"total":  total,
		"online": online,
		"active": active,
	}
}
