package services

import (
	"bytes"
	"log"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestLogRelayRequestDoesNotExposeToken(t *testing.T) {
	const sentinelToken = "SENTINEL-RELAY-BEARER-TOKEN"
	request := httptest.NewRequest("GET", "/api/ws/relay?code=ABC123&role=sender&protocol=2&token="+sentinelToken, nil)

	var captured bytes.Buffer
	originalWriter := log.Writer()
	log.SetOutput(&captured)
	t.Cleanup(func() {
		log.SetOutput(originalWriter)
	})

	logRelayRequest(request)

	got := captured.String()
	if strings.Contains(got, sentinelToken) {
		t.Fatalf("relay request log exposed bearer token: %q", got)
	}
	if !strings.Contains(got, "/api/ws/relay") {
		t.Fatalf("relay request log omitted sanitized request path: %q", got)
	}
}
