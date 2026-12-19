package web

import (
	"net/http/httptest"
	"testing"
	"testing/fstest"
)

func TestEmbeddedDashboardRoomIndex(t *testing.T) {
	handler := &spaHandler{fs: fstest.MapFS{
		"index.html":                 {Data: []byte("home")},
		"dashboard/rooms/index.html": {Data: []byte("rooms")},
	}}
	for path, want := range map[string]string{
		"/": "home", "/missing/": "home",
		"/dashboard/rooms": "rooms", "/dashboard/rooms/": "rooms",
	} {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest("GET", path, nil))
		if rec.Code != 200 || rec.Body.String() != want {
			t.Errorf("GET %s = %d %q, want 200 %q", path, rec.Code, rec.Body.String(), want)
		}
	}
}
