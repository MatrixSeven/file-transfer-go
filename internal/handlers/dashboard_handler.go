package handlers

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"chuan/internal/database"
	"chuan/internal/middleware"
	"chuan/internal/services"

	"github.com/go-chi/chi/v5"
)

// DashboardHandler 管理后台处理器
type DashboardHandler struct {
	webrtcService *services.WebRTCService
	configMu      sync.Mutex
	startTime     time.Time
	ipRegionCache map[string]string
	ipRegionMu    sync.RWMutex
}

var publicSiteConfigKeys = [...]string{
	"relay_enabled",
	"relay_auto_fallback",
	"relay_max_file_size",
	"wechat_enabled",
	"wechat_qr_url",
	"wechat_title",
	"wechat_subtitle",
}

var publicFeatureKeys = []string{
	"file_transfer",
	"text_transfer",
	"desktop_share",
}

// NewDashboardHandler 创建管理后台处理器
func NewDashboardHandler(ws *services.WebRTCService) *DashboardHandler {
	return &DashboardHandler{
		webrtcService: ws,
		startTime:     time.Now(),
		ipRegionCache: make(map[string]string),
	}
}

// Login 管理员登录
func (dh *DashboardHandler) Login(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	var req struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"message": "请求格式错误",
		})
		return
	}

	if req.Username == "" || req.Password == "" {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"message": "用户名和密码不能为空",
		})
		return
	}

	userID, err := database.ValidateCredentials(req.Username, req.Password)
	if err != nil {
		w.WriteHeader(http.StatusUnauthorized)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"message": "用户名或密码错误",
		})
		return
	}

	token, err := database.CreateSession(userID)
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"message": "创建会话失败",
		})
		return
	}

	json.NewEncoder(w).Encode(map[string]interface{}{
		"success":  true,
		"token":    token,
		"username": req.Username,
	})
}

// Logout 管理员登出
func (dh *DashboardHandler) Logout(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	auth := r.Header.Get("Authorization")
	if strings.HasPrefix(auth, "Bearer ") {
		token := strings.TrimPrefix(auth, "Bearer ")
		database.DeleteSession(token)
	}

	json.NewEncoder(w).Encode(map[string]interface{}{
		"success": true,
		"message": "已退出登录",
	})
}

// GetCurrentUser 获取当前用户信息
func (dh *DashboardHandler) GetCurrentUser(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	userID := middleware.GetUserID(r)
	username, err := database.GetUserByID(userID)
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"message": "获取用户信息失败",
		})
		return
	}

	json.NewEncoder(w).Encode(map[string]interface{}{
		"success":  true,
		"username": username,
	})
}

// ChangePassword 修改当前管理员密码
func (dh *DashboardHandler) ChangePassword(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	var req struct {
		CurrentPassword string `json:"current_password"`
		NewPassword     string `json:"new_password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"message": "请求格式错误",
		})
		return
	}

	req.CurrentPassword = strings.TrimSpace(req.CurrentPassword)
	req.NewPassword = strings.TrimSpace(req.NewPassword)

	if req.CurrentPassword == "" || req.NewPassword == "" {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"message": "当前密码和新密码不能为空",
		})
		return
	}

	if len(req.NewPassword) < 6 {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"message": "新密码长度不能少于 6 位",
		})
		return
	}

	if req.CurrentPassword == req.NewPassword {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"message": "新密码不能与当前密码相同",
		})
		return
	}

	userID := middleware.GetUserID(r)
	if err := database.ChangeUserPassword(userID, req.CurrentPassword, req.NewPassword); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"message": "当前密码错误或修改失败",
		})
		return
	}

	json.NewEncoder(w).Encode(map[string]interface{}{
		"success": true,
		"message": "密码修改成功，请重新登录",
	})
}

// GetFeatures 只展示前台使用的开关，忽略旧库中的废弃配置。
func (dh *DashboardHandler) GetFeatures(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	features, err := database.GetAllFeatures()
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"message": "获取功能列表失败",
		})
		return
	}

	features = slices.DeleteFunc(features, func(f database.FeatureSetting) bool {
		return !slices.Contains(publicFeatureKeys, f.Key)
	})
	json.NewEncoder(w).Encode(map[string]interface{}{
		"success":  true,
		"features": features,
	})
}

// UpdateFeature 更新功能开关
func (dh *DashboardHandler) UpdateFeature(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	key := chi.URLParam(r, "key")
	if !slices.Contains(publicFeatureKeys, key) {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"message": "无效的功能标识",
		})
		return
	}

	var req struct {
		Enabled bool `json:"enabled"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"message": "请求格式错误",
		})
		return
	}

	if err := database.UpdateFeatureEnabled(key, req.Enabled); err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"message": "更新失败",
		})
		return
	}

	json.NewEncoder(w).Encode(map[string]interface{}{
		"success": true,
		"message": "更新成功",
	})
}

// GetStats 获取系统统计信息
func (dh *DashboardHandler) GetStats(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	roomStats := dh.webrtcService.GetActiveRoomStats()
	uptime := time.Since(dh.startTime)
	qualityStats, _ := database.GetConnectionQualityStats()
	days, _ := strconv.Atoi(r.URL.Query().Get("days"))
	if days != 7 && days != 30 && days != 90 {
		days = 7
	}
	metrics, err := dh.webrtcService.Ops.Snapshot(days)
	if err != nil {
		http.Error(w, "统计数据不可用", 500)
		return
	}
	metrics["relays"] = dh.webrtcService.RelayCount()
	var topIPs []database.IPCountStat
	if r.URL.Query().Get("regions") == "1" {
		topIPs, _ = database.GetTopClientIPs(8)
	}

	ipRegions := make([]map[string]interface{}, 0, len(topIPs))
	for _, row := range topIPs {
		ipRegions = append(ipRegions, map[string]interface{}{
			"ip":     maskIP(row.IP),
			"count":  row.Count,
			"region": dh.resolveIPRegion(row.IP),
		})
	}

	json.NewEncoder(w).Encode(map[string]interface{}{
		"success":        true,
		"uptime":         uptime.String(),
		"uptime_seconds": int(uptime.Seconds()),
		"rooms":          roomStats, "usage": metrics, "audit": database.IsAuditEnabled(),
		"connection_quality": qualityStats,
		"ip_regions":         ipRegions,
	})
}

func (dh *DashboardHandler) resolveIPRegion(ip string) string {
	if ip == "" {
		return "未知"
	}

	dh.ipRegionMu.RLock()
	if cached, ok := dh.ipRegionCache[ip]; ok {
		dh.ipRegionMu.RUnlock()
		return cached
	}
	dh.ipRegionMu.RUnlock()

	parsed := net.ParseIP(ip)
	region := "未知"
	if parsed != nil {
		if parsed.IsLoopback() {
			region = "本机"
		} else if parsed.IsPrivate() {
			region = "内网"
		} else {
			region = dh.fetchIPRegionOnline(ip)
		}
	}

	dh.ipRegionMu.Lock()
	dh.ipRegionCache[ip] = region
	dh.ipRegionMu.Unlock()
	return region
}

func (dh *DashboardHandler) fetchIPRegionOnline(ip string) string {
	client := &http.Client{Timeout: 1500 * time.Millisecond}
	url := fmt.Sprintf("http://ip-api.com/json/%s?lang=zh-CN&fields=status,country,regionName,city", ip)
	resp, err := client.Get(url)
	if err != nil {
		return "未知"
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return "未知"
	}

	var data struct {
		Status     string `json:"status"`
		Country    string `json:"country"`
		RegionName string `json:"regionName"`
		City       string `json:"city"`
	}
	if err := json.Unmarshal(body, &data); err != nil {
		return "未知"
	}
	if data.Status != "success" {
		return "未知"
	}

	parts := make([]string, 0, 3)
	if data.Country != "" {
		parts = append(parts, data.Country)
	}
	if data.RegionName != "" {
		parts = append(parts, data.RegionName)
	}
	if data.City != "" {
		parts = append(parts, data.City)
	}
	if len(parts) == 0 {
		return "未知"
	}
	return strings.Join(parts, " · ")
}

// GetActiveRooms 获取活跃房间列表
func (dh *DashboardHandler) GetActiveRooms(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	rooms := dh.webrtcService.GetActiveRoomList()
	for i := range rooms {
		rooms[i].SenderIP = maskIP(rooms[i].SenderIP)
		rooms[i].ReceiverIP = maskIP(rooms[i].ReceiverIP)
	}
	json.NewEncoder(w).Encode(map[string]interface{}{
		"success":   true,
		"rooms":     rooms,
		"can_close": !middleware.DemoModeEnabled,
	})
}

// GetPublicFeatures 公共接口：获取已启用的功能列表（无需认证）
func (dh *DashboardHandler) GetPublicFeatures(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	features, err := database.GetAllFeatures()
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"message": "获取功能列表失败",
		})
		return
	}

	// 只返回前端实际消费的公开开关，未知/内部功能默认不公开。
	allFeatures := make(map[string]bool, len(features))
	for _, f := range features {
		allFeatures[f.Key] = f.Enabled
	}
	result := make(map[string]bool, len(publicFeatureKeys))
	for _, key := range publicFeatureKeys {
		if enabled, ok := allFeatures[key]; ok {
			result[key] = enabled
		}
	}

	// 同时返回公共配置
	allConfig, err := database.GetSiteConfigMap()
	if err != nil {
		allConfig = make(map[string]string)
	}
	configMap := make(map[string]string, len(publicSiteConfigKeys))
	for _, key := range publicSiteConfigKeys {
		if value, ok := allConfig[key]; ok {
			configMap[key] = value
		}
	}

	json.NewEncoder(w).Encode(map[string]interface{}{
		"success":  true,
		"features": result,
		"config":   configMap,
	})
}

// GetAuditLogs 获取运行日志列表
func (dh *DashboardHandler) GetAuditLogs(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	page, _ := strconv.Atoi(r.URL.Query().Get("page"))
	pageSize, _ := strconv.Atoi(r.URL.Query().Get("page_size"))
	if page < 1 {
		page = 1
	}
	if pageSize < 1 || pageSize > 100 {
		pageSize = 20
	}

	w.Header().Set("Cache-Control", "no-store")
	groupID, _ := strconv.ParseInt(r.URL.Query().Get("group_id"), 10, 64)
	query := database.AuditLogQuery{
		GroupID: groupID, Category: r.URL.Query().Get("category"),
		Page:      page,
		PageSize:  pageSize,
		RoomCode:  r.URL.Query().Get("room_code"),
		Action:    r.URL.Query().Get("action"),
		Feature:   r.URL.Query().Get("feature"),
		ClientIP:  r.URL.Query().Get("client_ip"),
		Keyword:   r.URL.Query().Get("keyword"),
		StartTime: r.URL.Query().Get("start_time"),
		EndTime:   r.URL.Query().Get("end_time"),
	}

	storage, err := database.AuditStatus()
	if err != nil {
		http.Error(w, "日志容量读取失败", 500)
		return
	}
	if r.URL.Query().Get("view") == "rooms" {
		groups, total, err := database.GetAuditGroupsContext(r.Context(), query)
		if err != nil {
			http.Error(w, "房间日志读取失败", 500)
			return
		}
		for i := range groups {
			groups[i].Room = maskMiddle(groups[i].Room)
			groups[i].Name = services.MaskFileName(groups[i].Name)
		}
		json.NewEncoder(w).Encode(map[string]any{"success": true, "storage": storage, "groups": groups, "total": total, "page": page, "page_size": pageSize})
		return
	}
	logs, total, err := database.GetAuditLogsContext(r.Context(), query)
	for i := range logs {
		maskEvent(&logs[i])
	}
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"message": "获取运行日志失败",
		})
		return
	}

	json.NewEncoder(w).Encode(map[string]interface{}{
		"success": true,
		"logs":    logs, "storage": storage,
		"total":     total,
		"page":      page,
		"page_size": pageSize,
	})
}

// ClearAuditLogs 清空运行日志
func (dh *DashboardHandler) ClearAuditLogs(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	if err := database.ClearAuditLogs(); err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"message": "清空运行日志失败",
		})
		return
	}

	json.NewEncoder(w).Encode(map[string]interface{}{
		"success": true,
		"message": "运行日志已清空",
	})
}

// GetSiteConfig 获取所有站点配置（管理接口）
func (dh *DashboardHandler) GetSiteConfig(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	items, err := database.GetAllSiteConfig()
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"message": "获取配置失败",
		})
		return
	}

	json.NewEncoder(w).Encode(map[string]interface{}{
		"success": true,
		"configs": items,
	})
}

// UpdateSiteConfig 批量更新站点配置
func (dh *DashboardHandler) UpdateSiteConfig(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	var req struct {
		Configs map[string]string `json:"configs"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"message": "请求格式错误",
		})
		return
	}

	if len(req.Configs) == 0 {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"message": "配置不能为空",
		})
		return
	}

	dh.configMu.Lock()
	defer dh.configMu.Unlock()
	merged, err := database.GetSiteConfigMap()
	if err != nil {
		http.Error(w, "读取配置失败", 500)
		return
	}
	for k, v := range req.Configs {
		merged[k] = v
	}
	policy, err := services.ParsePolicy(merged)
	if err != nil {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]any{"success": false, "message": err.Error()})
		return
	}
	if err := database.BatchUpdateSiteConfig(req.Configs); err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"message": "更新配置失败",
		})
		return
	}

	if dh.webrtcService != nil && dh.webrtcService.Ops != nil {
		dh.webrtcService.Ops.Apply(policy)
	}
	json.NewEncoder(w).Encode(map[string]interface{}{
		"success": true,
		"message": "配置已更新",
	})
}

func (dh *DashboardHandler) CloseRoom(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	if !dh.webrtcService.CloseRoom(chi.URLParam(r, "id")) {
		w.WriteHeader(404)
		json.NewEncoder(w).Encode(map[string]any{"success": false, "message": "房间已结束"})
		return
	}
	json.NewEncoder(w).Encode(map[string]any{"success": true})
}
