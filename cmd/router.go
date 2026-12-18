package main

import (
	"encoding/json"
	"log"
	"net/http"

	"chuan/internal/handlers"
	authMw "chuan/internal/middleware"
	"chuan/internal/web"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"
	"github.com/go-chi/cors"
)

const redactedQueryValue = "[REDACTED]"

type redactingLogFormatter struct {
	delegate middleware.LogFormatter
}

func (formatter redactingLogFormatter) NewLogEntry(r *http.Request) middleware.LogEntry {
	return formatter.delegate.NewLogEntry(requestForLogging(r))
}

func requestForLogging(r *http.Request) *http.Request {
	query := r.URL.Query()
	changed := false
	for _, key := range []string{"token", "keyword", "room_code", "client_ip"} {
		if query.Has(key) {
			query.Set(key, redactedQueryValue)
			changed = true
		}
	}
	if !changed {
		return r
	}

	urlCopy := *r.URL
	urlCopy.RawQuery = query.Encode()
	requestCopy := r.Clone(r.Context())
	requestCopy.URL = &urlCopy
	requestCopy.RequestURI = urlCopy.RequestURI()
	return requestCopy
}

func requestLogger() func(http.Handler) http.Handler {
	return middleware.RequestLogger(redactingLogFormatter{
		delegate: &middleware.DefaultLogFormatter{
			Logger:  log.Default(),
			NoColor: true,
		},
	})
}

// setupRouter 设置路由和中间件
func setupRouter() (http.Handler, func()) {
	// 初始化处理器
	h := handlers.NewHandler()
	dh := handlers.NewDashboardHandler(h.WebRTCService())

	router := chi.NewRouter()

	// 设置中间件
	setupMiddleware(router)
	ops, err := h.WebRTCService().EnableOperations()
	if err != nil {
		log.Fatalf("运营配置加载失败: %v", err)
	}
	router.Use(ops.Guard)
	router.Post("/api/presence", ops.Presence)

	// 设置API路由
	setupAPIRoutes(router, h)

	// 设置Dashboard路由
	setupDashboardRoutes(router, dh)
	setupWebsiteRoutes(router)

	// 设置前端路由
	router.Handle("/*", web.CreateFrontendHandler())

	return router, ops.Maintain()
}

// setupMiddleware 设置中间件
func setupMiddleware(r *chi.Mux) {
	r.Use(requestLogger())
	r.Use(middleware.Recoverer)
	r.Use(middleware.Compress(5))

	// CORS 配置
	r.Use(cors.Handler(cors.Options{
		AllowedOrigins:   []string{"*"},
		AllowedMethods:   []string{"GET", "POST", "PUT", "DELETE", "OPTIONS"},
		AllowedHeaders:   []string{"Accept", "Authorization", "Content-Type", "X-CSRF-Token"},
		ExposedHeaders:   []string{"Link"},
		AllowCredentials: true,
		MaxAge:           300,
	}))
}

// setupAPIRoutes 设置API路由
func setupAPIRoutes(r *chi.Mux, h *handlers.Handler) {
	// WebRTC信令WebSocket路由
	r.Get("/api/ws/webrtc", h.HandleWebRTCWebSocket)
	r.Get("/ws/webrtc", h.HandleWebRTCWebSocket)

	// WebSocket 数据中继路由（P2P降级方案）
	r.Get("/api/ws/relay", h.HandleRelayWebSocket)
	r.Get("/ws/relay", h.HandleRelayWebSocket)

	// WebRTC房间API
	r.Post("/api/create-room", h.CreateRoomHandler)
	r.Post("/api/close-room", h.CloseRoomHandler)
	r.Get("/api/room-info", h.WebRTCRoomStatusHandler)
	r.Get("/api/webrtc-room-status", h.WebRTCRoomStatusHandler)

	// ICE 服务器配置（公共接口）
	r.Get("/api/ice-servers", h.GetIceServersHandler)

	// 安全配置（公共接口，仅返回是否需要密码）
	r.Get("/api/security-config", h.GetSecurityConfigHandler)

	// 审计上报（公共接口，前端上报传输元数据）
	r.Post("/api/audit/report", h.ReportAuditHandler)
}

// setupDashboardRoutes 设置管理后台路由
func setupDashboardRoutes(r *chi.Mux, dh *handlers.DashboardHandler) {
	// 公共接口：获取功能开关状态（无需认证）
	r.Get("/api/appearance", dh.Appearance)
	r.Get("/api/features", dh.GetPublicFeatures)

	// 演示模式状态接口（公开）
	r.Get("/api/demo-mode", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]interface{}{
			"demo_mode": authMw.DemoModeEnabled,
		})
	})

	r.Route("/api/dashboard", func(r chi.Router) {
		// 登录接口（无需认证）
		r.Post("/login", dh.Login)

		// 需要认证的接口
		r.Group(func(r chi.Router) {
			r.Use(authMw.AuthMiddleware)
			r.Use(authMw.DemoGuard)
			r.Post("/logout", dh.Logout)
			r.Get("/me", dh.GetCurrentUser)
			r.Post("/change-password", dh.ChangePassword)
			r.Get("/features", dh.GetFeatures)
			r.Put("/features/{key}", dh.UpdateFeature)
			r.Get("/config", dh.GetSiteConfig)
			r.Put("/appearance", dh.Appearance)
			r.Put("/config", dh.UpdateSiteConfig)
			r.Get("/stats", dh.GetStats)
			r.Get("/rooms", dh.GetActiveRooms)
			r.Delete("/rooms/{id}", dh.CloseRoom)
			r.Get("/audit-logs", dh.GetAuditLogs)
			r.Delete("/audit-logs", dh.ClearAuditLogs)
		})
	})
}
