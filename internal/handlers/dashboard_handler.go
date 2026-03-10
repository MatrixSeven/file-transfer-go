package handlers

import (
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"chuan/internal/database"
	"chuan/internal/middleware"
	"chuan/internal/services"

	"github.com/go-chi/chi/v5"
)

// DashboardHandler 管理后台处理器
type DashboardHandler struct {
	webrtcService *services.WebRTCService
	startTime     time.Time
}

// NewDashboardHandler 创建管理后台处理器
func NewDashboardHandler(ws *services.WebRTCService) *DashboardHandler {
	return &DashboardHandler{
		webrtcService: ws,
		startTime:     time.Now(),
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

// GetFeatures 获取所有功能设置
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

	json.NewEncoder(w).Encode(map[string]interface{}{
		"success":  true,
		"features": features,
	})
}

// UpdateFeature 更新功能开关
func (dh *DashboardHandler) UpdateFeature(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	key := chi.URLParam(r, "key")
	if key == "" {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"message": "缺少功能标识",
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

	json.NewEncoder(w).Encode(map[string]interface{}{
		"success":        true,
		"uptime":         uptime.String(),
		"uptime_seconds": int(uptime.Seconds()),
		"rooms":          roomStats,
	})
}

// GetActiveRooms 获取活跃房间列表
func (dh *DashboardHandler) GetActiveRooms(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	rooms := dh.webrtcService.GetActiveRoomList()
	json.NewEncoder(w).Encode(map[string]interface{}{
		"success": true,
		"rooms":   rooms,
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

	// 只返回启用状态，不暴露管理信息
	result := make(map[string]bool)
	for _, f := range features {
		result[f.Key] = f.Enabled
	}

	// 同时返回公共配置
	configMap, err := database.GetSiteConfigMap()
	if err != nil {
		configMap = make(map[string]string)
	}

	json.NewEncoder(w).Encode(map[string]interface{}{
		"success":  true,
		"features": result,
		"config":   configMap,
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

	if err := database.BatchUpdateSiteConfig(req.Configs); err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]interface{}{
			"success": false,
			"message": "更新配置失败",
		})
		return
	}

	json.NewEncoder(w).Encode(map[string]interface{}{
		"success": true,
		"message": "配置已更新",
	})
}
