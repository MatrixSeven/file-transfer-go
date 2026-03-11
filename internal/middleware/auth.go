package middleware

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"

	"chuan/internal/database"
)

type contextKey string

const UserIDKey contextKey = "userID"

// AuthMiddleware Dashboard 认证中间件
func AuthMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
token := extractToken(r)
if token == "" {
writeUnauthorized(w)
return
}

userID, err := database.ValidateSession(token)
if err != nil {
writeUnauthorized(w)
return
}

ctx := context.WithValue(r.Context(), UserIDKey, userID)
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

func extractToken(r *http.Request) string {
	auth := r.Header.Get("Authorization")
	if strings.HasPrefix(auth, "Bearer ") {
		return strings.TrimPrefix(auth, "Bearer ")
	}
	return ""
}

func writeUnauthorized(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusUnauthorized)
	json.NewEncoder(w).Encode(map[string]interface{}{
"success": false,
"message": "未授权，请先登录",
})
}

// GetUserID 从请求上下文获取用户 ID
func GetUserID(r *http.Request) int64 {
	if userID, ok := r.Context().Value(UserIDKey).(int64); ok {
		return userID
	}
	return 0
}

// DemoModeEnabled 全局演示模式标志
var DemoModeEnabled bool

// DemoGuard 演示模式中间件，拦截写操作
func DemoGuard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if DemoModeEnabled && (r.Method == "PUT" || r.Method == "POST" || r.Method == "DELETE" || r.Method == "PATCH") {
			// 允许登录和登出
			if strings.HasSuffix(r.URL.Path, "/login") || strings.HasSuffix(r.URL.Path, "/logout") {
				next.ServeHTTP(w, r)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusForbidden)
			json.NewEncoder(w).Encode(map[string]interface{}{
				"success":   false,
				"message":   "当前为演示环境，不允许修改配置",
				"demo_mode": true,
			})
			return
		}
		next.ServeHTTP(w, r)
	})
}
