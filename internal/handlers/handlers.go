package handlers

import (
	"encoding/json"
	"log"
	"net/http"
	"path/filepath"
	"strings"

	"chuan/internal/database"
	"chuan/internal/services"
)

type Handler struct {
	webrtcService *services.WebRTCService
	relayService  *services.RelayService
}

func NewHandler() *Handler {
	webrtcService := services.NewWebRTCService()
	return &Handler{
		webrtcService: webrtcService,
		relayService:  services.NewRelayService(webrtcService),
	}
}

// WebRTCService 暴露 WebRTC 服务实例（供 Dashboard 使用）
func (h *Handler) WebRTCService() *services.WebRTCService {
	return h.webrtcService
}

// HandleRelayWebSocket 处理数据中继WebSocket连接（P2P失败时的降级方案）
func (h *Handler) HandleRelayWebSocket(w http.ResponseWriter, r *http.Request) {
	h.relayService.HandleRelayWebSocket(w, r)
}

// HandleWebRTCWebSocket 处理WebRTC信令WebSocket连接
func (h *Handler) HandleWebRTCWebSocket(w http.ResponseWriter, r *http.Request) {
	h.webrtcService.HandleWebSocket(w, r)
}

// CloseRoomHandler lets the original sender cancel during a signaling outage.
func (h *Handler) CloseRoomHandler(w http.ResponseWriter, r *http.Request) {
	var req struct{ Code, ResumeToken string }
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024)).Decode(&req) != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	if !h.webrtcService.CloseSenderRoom(req.Code, req.ResumeToken) {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// CreateRoomHandler 创建房间API - 支持密码验证
func (h *Handler) CreateRoomHandler(w http.ResponseWriter, r *http.Request) {
	// 设置响应为JSON格式
	w.Header().Set("Content-Type", "application/json")

	if r.Method != http.MethodPost {
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"message": "方法不允许",
		})
		return
	}

	// 解析请求体（可能包含密码和类型）
	var req struct {
		Password string `json:"password"`
		Type     string `json:"type"` // file_transfer, text_transfer, desktop_share
	}
	// 忽略解析错误，兼容空body
	json.NewDecoder(r.Body).Decode(&req)

	// 检查是否启用了安全密码
	configMap, err := database.GetSiteConfigMap()
	if err == nil && configMap["security_password_enabled"] == "true" {
		// 确定需要验证的密码：优先使用类型专用密码，否则使用全局密码
		expectedPassword := ""
		if req.Type != "" {
			typeKey := "security_password_" + req.Type
			if pw, ok := configMap[typeKey]; ok && pw != "" {
				expectedPassword = pw
			}
		}
		if expectedPassword == "" {
			expectedPassword = configMap["security_password_global"]
		}

		// 如果设置了密码则需要验证
		if expectedPassword != "" {
			if req.Password == "" {
				w.WriteHeader(http.StatusForbidden)
				json.NewEncoder(w).Encode(map[string]interface{}{
					"success":           false,
					"message":           "出于安全考虑，管理员已设置创建房间需要输入密码验证身份",
					"password_required": true,
				})
				return
			}
			if req.Password != expectedPassword {
				w.WriteHeader(http.StatusForbidden)
				json.NewEncoder(w).Encode(map[string]interface{}{
					"success":           false,
					"message":           "密码错误，请重新输入",
					"password_required": true,
				})
				return
			}
		}
	}

	// 创建新房间
	code := h.webrtcService.CreateTypedRoom(req.Type)
	log.Printf("创建房间成功: %s", code)

	// 构建响应
	response := map[string]interface{}{
		"success": true,
		"code":    code,
		"message": "房间创建成功",
	}

	json.NewEncoder(w).Encode(response)
}

// GetIceServersHandler 获取当前信令会话可用的 ICE 服务器配置。
func (h *Handler) GetIceServersHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")

	code := r.URL.Query().Get("code")
	role := r.URL.Query().Get("role")
	protocol := r.URL.Query().Get("protocol")
	authorization := r.Header.Get("Authorization")
	if code == "" || (role != "sender" && role != "receiver") || protocol != "2" ||
		!strings.HasPrefix(authorization, "Bearer ") {
		w.WriteHeader(http.StatusUnauthorized)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"message": "缺少有效的会话凭据",
		})
		return
	}
	token := strings.TrimPrefix(authorization, "Bearer ")
	if token == "" || strings.ContainsAny(token, " \t\r\n") {
		w.WriteHeader(http.StatusUnauthorized)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"message": "缺少有效的会话凭据",
		})
		return
	}
	if h.webrtcService == nil || !h.webrtcService.ValidateRelayAccess(code, role, 2, token) {
		w.WriteHeader(http.StatusForbidden)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"message": "会话凭据无效或已过期",
		})
		return
	}

	iceServersJSON, err := database.GetSiteConfig("ice_servers")
	if err != nil || iceServersJSON == "" {
		// 返回默认配置
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": true,
			"servers": []map[string]string{
				{"urls": "stun:stun.l.google.com:19302", "type": "stun"},
				{"urls": "stun:stun1.l.google.com:19302", "type": "stun"},
			},
		})
		return
	}

	// 解析 JSON 并返回
	var servers []interface{}
	if err := json.Unmarshal([]byte(iceServersJSON), &servers); err != nil {
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": true,
			"servers": []map[string]string{
				{"urls": "stun:stun.l.google.com:19302", "type": "stun"},
			},
		})
		return
	}

	json.NewEncoder(w).Encode(map[string]interface{}{
		"success": true,
		"servers": servers,
	})
}

// GetSecurityConfigHandler 获取安全配置（公共接口，仅返回是否需要密码）
func (h *Handler) GetSecurityConfigHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	configMap, err := database.GetSiteConfigMap()
	if err != nil {
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success":          true,
			"password_enabled": false,
		})
		return
	}

	enabled := configMap["security_password_enabled"] == "true"
	if !enabled {
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success":          true,
			"password_enabled": false,
		})
		return
	}

	// 返回各类型是否需要密码（不暴露密码本身）
	result := map[string]interface{}{
		"success":          true,
		"password_enabled": true,
		"types": map[string]bool{
			"file_transfer": configMap["security_password_file_transfer"] != "" || configMap["security_password_global"] != "",
			"text_transfer": configMap["security_password_text_transfer"] != "" || configMap["security_password_global"] != "",
			"desktop_share": configMap["security_password_desktop_share"] != "" || configMap["security_password_global"] != "",
		},
	}

	json.NewEncoder(w).Encode(result)
}

// WebRTCRoomStatusHandler WebRTC房间状态API
func (h *Handler) WebRTCRoomStatusHandler(w http.ResponseWriter, r *http.Request) {
	// 设置响应为JSON格式
	w.Header().Set("Content-Type", "application/json")

	if r.Method != http.MethodGet {
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"message": "方法不允许",
		})
		return
	}

	// 从查询参数获取房间代码
	code := r.URL.Query().Get("code")
	if code == "" {
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"message": "缺少房间代码",
		})
		return
	}

	// 获取房间状态
	status := h.webrtcService.GetRoomStatus(code)

	json.NewEncoder(w).Encode(status)
}

// GetRoomStatusHandler 获取房间状态API
func (h *Handler) GetRoomStatusHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	if r.Method != http.MethodGet {
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"message": "方法不允许",
		})
		return
	}

	// 获取房间码
	code := r.URL.Query().Get("code")
	if code == "" {
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"message": "房间码不能为空",
		})
		return
	}

	// 获取房间状态
	status := h.webrtcService.GetRoomStatus(code)
	json.NewEncoder(w).Encode(status)
}

// ReportAuditHandler 公共接口：前端上报传输审计元数据（无需认证）
func (h *Handler) ReportAuditHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		json.NewEncoder(w).Encode(map[string]interface{}{"success": false, "message": "方法不允许"})
		return
	}

	if !database.IsAuditEnabled() {
		json.NewEncoder(w).Encode(map[string]interface{}{"success": true})
		return
	}

	var req struct {
		RoomCode    string `json:"room_code"`
		Role        string `json:"role"`
		FeatureType string `json:"feature_type"`
		FileName    string `json:"file_name"`
		FileSize    int64  `json:"file_size"`
		FileType    string `json:"file_type"`
		Action      string `json:"action"`
	}

	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&req); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]interface{}{"success": false, "message": "请求格式错误"})
		return
	}

	// 基本校验
	if req.RoomCode == "" || req.Action == "" {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]interface{}{"success": false, "message": "参数不完整"})
		return
	}

	// 验证 action 白名单
	allowedActions := map[string]bool{
		"file_send": true, "file_receive": true,
		"text_send": true, "text_receive": true,
		"desktop_share_start": true,
		"p2p_success":         true, "p2p_failed": true,
		"ws_fallback_success": true,
	}
	if !allowedActions[req.Action] {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]interface{}{"success": false, "message": "不允许的操作类型"})
		return
	}

	if req.Role != "sender" && req.Role != "receiver" {
		req.Role = "unknown"
	}

	if req.FeatureType == "" {
		switch {
		case req.Action == "desktop_share_start":
			req.FeatureType = "desktop_share"
		case req.Action == "connect":
			req.FeatureType = "webrtc"
		case strings.HasPrefix(req.Action, "file_"):
			req.FeatureType = "file_transfer"
		case strings.HasPrefix(req.Action, "text_"):
			req.FeatureType = "text_transfer"
		default:
			req.FeatureType = "webrtc"
		}
	}

	if req.FileType == "" && req.FileName != "" {
		req.FileType = strings.TrimPrefix(filepath.Ext(req.FileName), ".")
	}

	// 提取客户端 IP
	clientIP := h.webrtcService.ClientIP(r)

	go database.InsertAuditLog(
		req.RoomCode, clientIP, req.Role, req.FeatureType,
		req.FileName, req.FileSize, req.FileType, req.Action,
	)

	json.NewEncoder(w).Encode(map[string]interface{}{"success": true})
}
