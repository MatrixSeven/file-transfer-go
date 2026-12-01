package main

import (
	"net"
	"testing"
)

func TestFormatHTTPURL(t *testing.T) {
	if got := formatHTTPURL(net.ParseIP("192.168.1.8"), 8080); got != "http://192.168.1.8:8080/" {
		t.Fatalf("unexpected IPv4 URL: %s", got)
	}
	if got := formatHTTPURL(net.ParseIP("2001:db8::1"), 3000); got != "http://[2001:db8::1]:3000/" {
		t.Fatalf("unexpected IPv6 URL: %s", got)
	}
}

func TestLikelyDockerBridge(t *testing.T) {
	if !isLikelyDockerBridge(net.ParseIP("172.17.0.1")) {
		t.Fatal("default docker bridge should be excluded")
	}
	if isLikelyDockerBridge(net.ParseIP("172.18.0.1")) {
		t.Fatal("other private 172 networks must remain eligible")
	}
}

func TestShouldOpenBrowser(t *testing.T) {
	t.Setenv("CHUAN_OPEN_BROWSER", "false")
	if shouldOpenBrowser() {
		t.Fatal("false should disable browser opening")
	}

	t.Setenv("CHUAN_OPEN_BROWSER", "yes")
	if !shouldOpenBrowser() {
		t.Fatal("yes should enable browser opening")
	}
}
