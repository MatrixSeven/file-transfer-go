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
