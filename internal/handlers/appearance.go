package handlers

import (
	"chuan/internal/database"
	"encoding/json"
	"net/http"
)

func (dh *DashboardHandler) Appearance(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	fail := func(status int, message string) {
		w.WriteHeader(status)
		json.NewEncoder(w).Encode(map[string]any{"success": false, "message": message})
	}
	var a database.Appearance
	var err error
	if r.Method == http.MethodPut {
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024*1024))
		dec.DisallowUnknownFields()
		if dec.Decode(&a) != nil {
			fail(400, "外观配置格式不正确或内容过大")
			return
		}
		if err := a.Validate(); err != nil {
			fail(400, err.Error())
			return
		}
		err = database.SaveAppearance(a)
	} else {
		a, err = database.ReadAppearance()
	}
	if err != nil {
		fail(500, "无法读取或保存站点外观")
		return
	}
	json.NewEncoder(w).Encode(map[string]any{"success": true, "appearance": a})
}
