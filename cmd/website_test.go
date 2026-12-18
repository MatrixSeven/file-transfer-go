package main

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/go-chi/chi/v5"
)

func TestWebsiteRedirects(t *testing.T) {
	t.Setenv("CHUAN_WEBSITE_URL", "https://docs.example.org/site")
	router := chi.NewRouter()
	setupWebsiteRoutes(router)
	for _, method := range []string{"GET", "HEAD"} {
		for path, want := range map[string]string{
			"/official":                    "https://docs.example.org/site/",
			"/official/":                   "https://docs.example.org/site/",
			"/official/help?token=ignored": "https://docs.example.org/site/help/",
			"/official/help/":              "https://docs.example.org/site/help/",
			"/help":                        "https://docs.example.org/site/help/",
			"/help/":                       "https://docs.example.org/site/help/",
		} {
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, httptest.NewRequest(method, path, nil))
			if rec.Code != http.StatusFound || rec.Header().Get("Location") != want {
				t.Fatalf("%s %s: %d %s", method, path, rec.Code, rec.Header().Get("Location"))
			}
		}
	}
}

func TestSameHostStaticMount(t *testing.T) {
	t.Setenv("CHUAN_WEBSITE_URL", "https://app.example.org/official/")
	router := chi.NewRouter()
	setupWebsiteRoutes(router)
	for _, path := range []string{"/official", "/official/help"} {
		for _, method := range []string{"GET", "HEAD"} {
			rec := httptest.NewRecorder()
			url := "https://app.example.org" + path
			router.ServeHTTP(rec, httptest.NewRequest(method, url+"?token=ignored", nil))
			if rec.Code != http.StatusFound || rec.Header().Get("Location") != url+"/" {
				t.Fatalf("%s %s: %d %s", method, path, rec.Code, rec.Header().Get("Location"))
			}
		}
	}
}

func TestInvalidWebsiteAndRedirectLoop(t *testing.T) {
	t.Setenv("CHUAN_WEBSITE_URL", "javascript:alert(1)")
	if websiteURL() != defaultWebsite {
		t.Fatal("invalid target accepted")
	}
	t.Setenv("CHUAN_WEBSITE_URL", "https://app.example.org/official/")
	router := chi.NewRouter()
	setupWebsiteRoutes(router)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest("GET", "https://app.example.org/official/help/", nil))
	if rec.Header().Get("Location") != "https://github.com/MatrixSeven/file-transfer-go" {
		t.Fatal("redirect loop")
	}
}
