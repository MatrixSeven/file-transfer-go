package services

import (
	"bytes"
	"context"
	"log"
	"net"
	"net/http"
	"net/netip"
	"reflect"
	"strings"
	"testing"
)

func TestParseNetworkScopeConfig(t *testing.T) {
	tests := []struct {
		name       string
		scopeText  string
		proxyCIDRs string
		want       networkScopeConfig
		wantError  bool
	}{
		{
			name: "empty defaults to auto",
			want: networkScopeConfig{DeclaredScope: relayNetworkScopeAuto},
		},
		{
			name:      "explicit auto",
			scopeText: "auto",
			want:      networkScopeConfig{DeclaredScope: relayNetworkScopeAuto},
		},
		{
			name:      "explicit lan",
			scopeText: "lan",
			want:      networkScopeConfig{DeclaredScope: relayNetworkScopeLAN},
		},
		{
			name:      "explicit wan",
			scopeText: "wan",
			want:      networkScopeConfig{DeclaredScope: relayNetworkScopeWAN},
		},
		{
			name:       "IPv4 proxy CIDR",
			proxyCIDRs: "10.20.0.0/16",
			want: networkScopeConfig{
				DeclaredScope:  relayNetworkScopeAuto,
				TrustedProxies: []netip.Prefix{netip.MustParsePrefix("10.20.0.0/16")},
			},
		},
		{
			name:       "IPv4 and IPv6 proxy CIDRs",
			scopeText:  "auto",
			proxyCIDRs: " 10.20.0.0/16, fd12:3456::/48 ",
			want: networkScopeConfig{
				DeclaredScope: relayNetworkScopeAuto,
				TrustedProxies: []netip.Prefix{
					netip.MustParsePrefix("10.20.0.0/16"),
					netip.MustParsePrefix("fd12:3456::/48"),
				},
			},
		},
		{
			name:      "invalid scope fails closed",
			scopeText: "local",
			want:      networkScopeConfig{DeclaredScope: relayNetworkScopeAuto},
			wantError: true,
		},
		{
			name:       "malformed CIDR fails closed without partial trust",
			scopeText:  "lan",
			proxyCIDRs: "10.20.0.0/16,not-a-cidr",
			want:       networkScopeConfig{DeclaredScope: relayNetworkScopeAuto},
			wantError:  true,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := parseNetworkScopeConfig(tt.scopeText, tt.proxyCIDRs)
			if (err != nil) != tt.wantError {
				t.Fatalf("parseNetworkScopeConfig(%q, %q) error = %v, wantError %v", tt.scopeText, tt.proxyCIDRs, err, tt.wantError)
			}
			if !reflect.DeepEqual(got, tt.want) {
				t.Fatalf("parseNetworkScopeConfig(%q, %q) = %#v, want %#v", tt.scopeText, tt.proxyCIDRs, got, tt.want)
			}
		})
	}
}

func TestObserveRequestNetwork(t *testing.T) {
	tests := []struct {
		name       string
		remoteAddr string
		localAddr  string
		host       string
		want       networkObservation
	}{
		{
			name:       "direct private sockets and literal host",
			remoteAddr: "192.168.1.10:44000",
			localAddr:  "192.168.1.2:8080",
			host:       "192.168.1.2:8080",
			want: networkObservation{
				observedClient:     netip.MustParseAddr("192.168.1.10"),
				directClient:       netip.MustParseAddr("192.168.1.10"),
				localServer:        netip.MustParseAddr("192.168.1.2"),
				literalRequestHost: netip.MustParseAddr("192.168.1.2"),
			},
		},
		{
			name:       "public sockets",
			remoteAddr: "8.8.8.8:44000",
			localAddr:  "1.1.1.1:8080",
			host:       "1.1.1.1:8080",
			want: networkObservation{
				observedClient:     netip.MustParseAddr("8.8.8.8"),
				directClient:       netip.MustParseAddr("8.8.8.8"),
				localServer:        netip.MustParseAddr("1.1.1.1"),
				literalRequestHost: netip.MustParseAddr("1.1.1.1"),
			},
		},
		{
			name:       "DNS request host is not address evidence",
			remoteAddr: "192.168.1.10:44000",
			localAddr:  "192.168.1.2:8080",
			host:       "relay.example.test:8080",
			want: networkObservation{
				observedClient: netip.MustParseAddr("192.168.1.10"),
				directClient:   netip.MustParseAddr("192.168.1.10"),
				localServer:    netip.MustParseAddr("192.168.1.2"),
			},
		},
		{
			name:       "IPv6 ULA sockets and literal host",
			remoteAddr: "[fd12:3456::10]:44000",
			localAddr:  "[fd12:3456::2]:8080",
			host:       "[fd12:3456::2]:8080",
			want: networkObservation{
				observedClient:     netip.MustParseAddr("fd12:3456::10"),
				directClient:       netip.MustParseAddr("fd12:3456::10"),
				localServer:        netip.MustParseAddr("fd12:3456::2"),
				literalRequestHost: netip.MustParseAddr("fd12:3456::2"),
			},
		},
		{
			name:       "IPv4-mapped client is unmapped",
			remoteAddr: "[::ffff:192.168.1.10]:44000",
			localAddr:  "192.168.1.2:8080",
			host:       "192.168.1.2:8080",
			want: networkObservation{
				observedClient:     netip.MustParseAddr("192.168.1.10"),
				directClient:       netip.MustParseAddr("192.168.1.10"),
				localServer:        netip.MustParseAddr("192.168.1.2"),
				literalRequestHost: netip.MustParseAddr("192.168.1.2"),
			},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			r := requestWithAddresses(t, tt.remoteAddr, tt.localAddr, tt.host)
			if got := observeRequestNetwork(r, networkScopeConfig{DeclaredScope: relayNetworkScopeAuto}); got != tt.want {
				t.Fatalf("observeRequestNetwork() = %#v, want %#v", got, tt.want)
			}
		})
	}
}

func TestObserveRequestNetworkRejectsUntrustedForwarding(t *testing.T) {
	for _, header := range []string{"X-Forwarded-For", "X-Real-IP"} {
		t.Run(header, func(t *testing.T) {
			r := requestWithAddresses(t, "203.0.113.8:44000", "192.168.1.2:8080", "192.168.1.2:8080")
			r.Header.Set(header, "8.8.8.8")
			got := observeRequestNetwork(r, networkScopeConfig{DeclaredScope: relayNetworkScopeAuto})
			if !got.forwarded || got.forwardedTrusted || got.observedClient.IsValid() {
				t.Fatalf("untrusted forwarded identity admitted: %#v", got)
			}
		})
	}
}

func TestObserveRequestNetworkAcceptsFirstValidIdentityFromTrustedProxy(t *testing.T) {
	r := requestWithAddresses(t, "10.20.0.8:44000", "10.20.0.2:8080", "10.20.0.2:8080")
	r.Header.Set("X-Forwarded-For", "invalid, 8.8.8.8, 9.9.9.9")
	r.Header.Set("X-Real-IP", "1.1.1.1")
	cfg := networkScopeConfig{
		DeclaredScope:  relayNetworkScopeAuto,
		TrustedProxies: []netip.Prefix{netip.MustParsePrefix("10.20.0.0/16")},
	}

	got := observeRequestNetwork(r, cfg)
	if !got.forwarded || !got.forwardedTrusted {
		t.Fatalf("trusted forwarding not recorded: %#v", got)
	}
	if want := netip.MustParseAddr("8.8.8.8"); got.observedClient != want {
		t.Fatalf("observed client = %v, want first valid forwarded address %v", got.observedClient, want)
	}
}

func TestBuildServerNetworkHint(t *testing.T) {
	tests := []struct {
		name        string
		cfg         networkScopeConfig
		left, right networkObservation
		want        serverNetworkHint
	}{
		{
			name: "explicit lan is confirmed",
			cfg:  networkScopeConfig{DeclaredScope: relayNetworkScopeLAN},
			want: serverNetworkHint{RelayScope: relayNetworkScopeLAN, Confidence: networkConfidenceConfirmed},
		},
		{
			name: "explicit wan is confirmed",
			cfg:  networkScopeConfig{DeclaredScope: relayNetworkScopeWAN},
			want: serverNetworkHint{RelayScope: relayNetworkScopeWAN, Confidence: networkConfidenceConfirmed},
		},
		{
			name: "explicit lan rejects untrusted forwarding from left role",
			cfg:  networkScopeConfig{DeclaredScope: relayNetworkScopeLAN},
			left: networkObservation{
				forwarded: true,
			},
			want: serverNetworkHint{RelayScope: relayNetworkScopeUnknown, Confidence: networkConfidenceUnknown},
		},
		{
			name: "explicit wan rejects untrusted forwarding from right role",
			cfg:  networkScopeConfig{DeclaredScope: relayNetworkScopeWAN},
			right: networkObservation{
				forwarded: true,
			},
			want: serverNetworkHint{RelayScope: relayNetworkScopeUnknown, Confidence: networkConfidenceUnknown},
		},
		{
			name:  "auto direct private literal host is local",
			cfg:   networkScopeConfig{DeclaredScope: relayNetworkScopeAuto},
			left:  privateDirectObservation("192.168.1.10", "192.168.1.2"),
			right: privateDirectObservation("192.168.1.11", "192.168.1.2"),
			want:  serverNetworkHint{RelayScope: relayNetworkScopeLAN, Confidence: networkConfidenceConfirmed},
		},
		{
			name: "auto DNS host stays unknown",
			cfg:  networkScopeConfig{DeclaredScope: relayNetworkScopeAuto},
			left: networkObservation{
				observedClient: netip.MustParseAddr("192.168.1.10"),
				directClient:   netip.MustParseAddr("192.168.1.10"),
				localServer:    netip.MustParseAddr("192.168.1.2"),
			},
			right: privateDirectObservation("192.168.1.11", "192.168.1.2"),
			want:  serverNetworkHint{RelayScope: relayNetworkScopeUnknown, Confidence: networkConfidenceUnknown},
		},
		{
			name: "matching public egress is likely without scope promotion",
			cfg:  networkScopeConfig{DeclaredScope: relayNetworkScopeAuto},
			left: networkObservation{
				observedClient: netip.MustParseAddr("8.8.8.8"),
				directClient:   netip.MustParseAddr("8.8.8.8"),
			},
			right: networkObservation{
				observedClient: netip.MustParseAddr("8.8.8.8"),
				directClient:   netip.MustParseAddr("8.8.8.8"),
			},
			want: serverNetworkHint{SameEgress: true, RelayScope: relayNetworkScopeUnknown, Confidence: networkConfidenceLikely},
		},
		{
			name: "mismatched public egress stays unknown",
			cfg:  networkScopeConfig{DeclaredScope: relayNetworkScopeAuto},
			left: networkObservation{
				observedClient: netip.MustParseAddr("8.8.8.8"),
			},
			right: networkObservation{
				observedClient: netip.MustParseAddr("9.9.9.9"),
			},
			want: serverNetworkHint{RelayScope: relayNetworkScopeUnknown, Confidence: networkConfidenceUnknown},
		},
		{
			name: "documentation addresses are not public egress evidence",
			cfg:  networkScopeConfig{DeclaredScope: relayNetworkScopeAuto},
			left: networkObservation{
				observedClient: netip.MustParseAddr("198.51.100.44"),
			},
			right: networkObservation{
				observedClient: netip.MustParseAddr("198.51.100.44"),
			},
			want: serverNetworkHint{RelayScope: relayNetworkScopeUnknown, Confidence: networkConfidenceUnknown},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := buildServerNetworkHint(tt.cfg, tt.left, tt.right); got != tt.want {
				t.Fatalf("buildServerNetworkHint() = %#v, want %#v", got, tt.want)
			}
		})
	}
}

func TestBuildServerNetworkHintDoesNotPromoteTrustedProxyTraffic(t *testing.T) {
	cfg := networkScopeConfig{
		DeclaredScope:  relayNetworkScopeAuto,
		TrustedProxies: []netip.Prefix{netip.MustParsePrefix("10.20.0.0/16")},
	}
	leftRequest := requestWithAddresses(t, "10.20.0.8:44000", "10.20.0.2:8080", "10.20.0.2:8080")
	leftRequest.Header.Set("X-Forwarded-For", "8.8.8.8")
	rightRequest := requestWithAddresses(t, "10.20.0.9:44000", "10.20.0.2:8080", "10.20.0.2:8080")
	rightRequest.Header.Set("X-Real-IP", "8.8.8.8")

	got := buildServerNetworkHint(cfg, observeRequestNetwork(leftRequest, cfg), observeRequestNetwork(rightRequest, cfg))
	want := serverNetworkHint{SameEgress: true, RelayScope: relayNetworkScopeUnknown, Confidence: networkConfidenceLikely}
	if got != want {
		t.Fatalf("trusted proxy hint = %#v, want %#v", got, want)
	}
}

func TestBuildServerNetworkHintRejectsSpoofedForwardingFromPrivateSockets(t *testing.T) {
	cfg := networkScopeConfig{DeclaredScope: relayNetworkScopeAuto}
	leftRequest := requestWithAddresses(t, "192.168.1.10:44000", "192.168.1.2:8080", "192.168.1.2:8080")
	leftRequest.Header.Set("X-Forwarded-For", "8.8.8.8")
	rightRequest := requestWithAddresses(t, "192.168.1.11:44000", "192.168.1.2:8080", "192.168.1.2:8080")
	rightRequest.Header.Set("X-Real-IP", "8.8.8.8")

	got := buildServerNetworkHint(cfg, observeRequestNetwork(leftRequest, cfg), observeRequestNetwork(rightRequest, cfg))
	want := serverNetworkHint{RelayScope: relayNetworkScopeUnknown, Confidence: networkConfidenceUnknown}
	if got != want {
		t.Fatalf("spoofed forwarding hint = %#v, want %#v", got, want)
	}
}

func TestNewWebRTCServiceLoadsNetworkScopeConfig(t *testing.T) {
	t.Setenv("RELAY_NETWORK_SCOPE", "lan")
	t.Setenv("TRUSTED_PROXY_CIDRS", "10.20.0.0/16,fd12:3456::/48")

	service := NewWebRTCService()
	want := networkScopeConfig{
		DeclaredScope: relayNetworkScopeLAN,
		TrustedProxies: []netip.Prefix{
			netip.MustParsePrefix("10.20.0.0/16"),
			netip.MustParsePrefix("fd12:3456::/48"),
		},
	}
	if !reflect.DeepEqual(service.networkConfig, want) {
		t.Fatalf("NewWebRTCService().networkConfig = %#v, want %#v", service.networkConfig, want)
	}
}

func TestNewWebRTCServiceInvalidNetworkConfigFailsClosedWithAddressFreeWarning(t *testing.T) {
	t.Setenv("RELAY_NETWORK_SCOPE", "lan")
	t.Setenv("TRUSTED_PROXY_CIDRS", "203.0.113.77/not-a-prefix")

	var captured bytes.Buffer
	originalWriter := log.Writer()
	log.SetOutput(&captured)
	t.Cleanup(func() { log.SetOutput(originalWriter) })

	service := NewWebRTCService()
	want := networkScopeConfig{DeclaredScope: relayNetworkScopeAuto}
	if !reflect.DeepEqual(service.networkConfig, want) {
		t.Fatalf("invalid environment produced config %#v, want %#v", service.networkConfig, want)
	}
	logOutput := captured.String()
	if strings.Count(logOutput, "WebRTC network scope configuration is invalid; using auto with no trusted proxies") != 1 {
		t.Fatalf("startup warning count was not one: %q", logOutput)
	}
	if strings.Contains(logOutput, "203.0.113.77") {
		t.Fatalf("startup warning leaked configured address: %q", logOutput)
	}
}

func requestWithAddresses(t *testing.T, remoteAddr, localAddr, host string) *http.Request {
	t.Helper()
	localTCPAddr, err := net.ResolveTCPAddr("tcp", localAddr)
	if err != nil {
		t.Fatalf("resolve local address %q: %v", localAddr, err)
	}
	r, err := http.NewRequest(http.MethodGet, "http://"+host+"/ws", nil)
	if err != nil {
		t.Fatalf("build request with host %q: %v", host, err)
	}
	r.RemoteAddr = remoteAddr
	r.Host = host
	return r.WithContext(context.WithValue(r.Context(), http.LocalAddrContextKey, localTCPAddr))
}

func privateDirectObservation(client, server string) networkObservation {
	return networkObservation{
		observedClient:     netip.MustParseAddr(client),
		directClient:       netip.MustParseAddr(client),
		localServer:        netip.MustParseAddr(server),
		literalRequestHost: netip.MustParseAddr(server),
	}
}
