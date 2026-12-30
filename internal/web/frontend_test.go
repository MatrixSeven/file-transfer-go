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

func TestEmbeddedAssetResponses(t *testing.T) {
	handler := &spaHandler{fs: fstest.MapFS{
		"index.html":                           {Data: []byte("home")},
		"_next/static/chunks/page-12345678.js": {Data: []byte("abcdefghij")},
		"favicon.ico":                          {Data: []byte("icon")},
		"swift.svg":                            {Data: []byte("bird")},
	}}
	const chunk = "/_next/static/chunks/page-12345678.js"
	const longCache = "public, max-age=31536000"
	for _, tt := range []struct {
		method, path, byteRange string
		status                  int
		body, size, mime, cache string
	}{
		{"GET", chunk, "", 200, "abcdefghij", "10", "application/javascript; charset=utf-8", longCache},
		{"HEAD", chunk, "", 200, "", "10", "application/javascript; charset=utf-8", longCache},
		{"GET", chunk, "bytes=2-4", 206, "cde", "3", "application/javascript; charset=utf-8", longCache},
		{"GET", "/favicon.ico", "", 200, "icon", "4", "image/x-icon", "no-cache"},
		{"GET", "/swift.svg", "", 200, "bird", "4", "image/svg+xml", "no-cache"},
		{"GET", "/_next/static/missing.js", "", 200, "home", "4", "text/html; charset=utf-8", "no-cache"},
	} {
		t.Run(tt.method+" "+tt.path+" "+tt.byteRange, func(t *testing.T) {
			req := httptest.NewRequest(tt.method, tt.path, nil)
			if tt.byteRange != "" {
				req.Header.Set("Range", tt.byteRange)
			}
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			if rec.Code != tt.status || rec.Body.String() != tt.body {
				t.Fatalf("response = %d %q, want %d %q", rec.Code, rec.Body.String(), tt.status, tt.body)
			}
			for key, want := range map[string]string{"Content-Length": tt.size, "Content-Type": tt.mime, "Cache-Control": tt.cache} {
				if got := rec.Header().Get(key); got != want {
					t.Errorf("%s = %q, want %q", key, got, want)
				}
			}
			if tt.status == 206 && rec.Header().Get("Content-Range") != "bytes 2-4/10" {
				t.Errorf("Content-Range = %q", rec.Header().Get("Content-Range"))
			}
		})
	}
}

func BenchmarkEmbeddedAsset(b *testing.B) {
	const name = "_next/static/chunks/page-12345678.js"
	handler := &spaHandler{fs: fstest.MapFS{name: {Data: make([]byte, 384<<10)}}}
	for _, method := range []string{"GET", "HEAD"} {
		b.Run(method, func(b *testing.B) {
			req := httptest.NewRequest(method, "/"+name, nil)
			b.ReportAllocs()
			for b.Loop() {
				rec := httptest.NewRecorder()
				rec.Body = nil // 不把测试端缓存响应的开销算进服务端。
				handler.ServeHTTP(rec, req)
				if rec.Code != 200 {
					b.Fatal(rec.Code)
				}
			}
		})
	}
}
