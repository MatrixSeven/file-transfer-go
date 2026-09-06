package main

import (
	"bytes"
	"log"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"
)

func TestRequestLoggerRedactsRelayTokenWithoutChangingHandlerRequest(t *testing.T) {
	const sentinel = "SENTINEL-RELAY-BEARER-TOKEN"

	var captured bytes.Buffer
	originalOutput := log.Writer()
	log.SetOutput(&captured)
	t.Cleanup(func() { log.SetOutput(originalOutput) })

	originalDefaultLogger := middleware.DefaultLogger
	middleware.DefaultLogger = middleware.RequestLogger(&middleware.DefaultLogFormatter{
		Logger:  log.Default(),
		NoColor: true,
	})
	t.Cleanup(func() { middleware.DefaultLogger = originalDefaultLogger })

	router := chi.NewRouter()
	setupMiddleware(router)
	var handlerToken string
	router.Get("/api/ws/relay", func(w http.ResponseWriter, r *http.Request) {
		handlerToken = r.URL.Query().Get("token")
		w.WriteHeader(http.StatusNoContent)
	})

	request := httptest.NewRequest(
		http.MethodGet,
		"/api/ws/relay?code=ABC123&role=sender&protocol=2&token="+sentinel,
		nil,
	)
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, request)

	if handlerToken != sentinel {
		t.Fatalf("handler token = %q, want original credential", handlerToken)
	}
	logged := captured.String()
	if strings.Contains(logged, sentinel) {
		t.Fatalf("request logger exposed relay bearer token: %q", logged)
	}
	if !strings.Contains(logged, "token=%5BREDACTED%5D") {
		t.Fatalf("request logger did not record a redacted token: %q", logged)
	}
}
