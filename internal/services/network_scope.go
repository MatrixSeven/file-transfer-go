package services

import (
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"strings"
)

type relayNetworkScope string

const (
	relayNetworkScopeAuto    relayNetworkScope = "auto"
	relayNetworkScopeLAN     relayNetworkScope = "lan"
	relayNetworkScopeWAN     relayNetworkScope = "wan"
	relayNetworkScopeUnknown relayNetworkScope = "unknown"
)

type networkConfidence string

const (
	networkConfidenceConfirmed networkConfidence = "confirmed"
	networkConfidenceLikely    networkConfidence = "likely"
	networkConfidenceUnknown   networkConfidence = "unknown"
)

type serverNetworkHint struct {
	SameEgress bool              `json:"sameEgress"`
	RelayScope relayNetworkScope `json:"relayScope"`
	Confidence networkConfidence `json:"confidence"`
}

type networkScopeConfig struct {
	DeclaredScope  relayNetworkScope
	TrustedProxies []netip.Prefix
}

type networkObservation struct {
	observedClient     netip.Addr
	directClient       netip.Addr
	localServer        netip.Addr
	literalRequestHost netip.Addr
	forwarded          bool
	forwardedTrusted   bool
}

var documentationPrefixes = []netip.Prefix{
	netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("2001:db8::/32"),
	netip.MustParsePrefix("3fff::/20"),
}

func parseNetworkScopeConfig(scopeText, proxyCIDRsText string) (networkScopeConfig, error) {
	failClosed := networkScopeConfig{DeclaredScope: relayNetworkScopeAuto}

	var declaredScope relayNetworkScope
	switch strings.TrimSpace(scopeText) {
	case "", string(relayNetworkScopeAuto):
		declaredScope = relayNetworkScopeAuto
	case string(relayNetworkScopeLAN):
		declaredScope = relayNetworkScopeLAN
	case string(relayNetworkScopeWAN):
		declaredScope = relayNetworkScopeWAN
	default:
		return failClosed, fmt.Errorf("invalid relay network scope")
	}

	cfg := networkScopeConfig{DeclaredScope: declaredScope}
	for _, entry := range strings.Split(proxyCIDRsText, ",") {
		entry = strings.TrimSpace(entry)
		if entry == "" {
			continue
		}
		prefix, err := netip.ParsePrefix(entry)
		if err != nil {
			return failClosed, fmt.Errorf("invalid trusted proxy CIDR: %w", err)
		}
		cfg.TrustedProxies = append(cfg.TrustedProxies, prefix.Masked())
	}

	return cfg, nil
}

func observeRequestNetwork(r *http.Request, cfg networkScopeConfig) networkObservation {
	observation := networkObservation{
		directClient:       parseSocketAddress(r.RemoteAddr),
		literalRequestHost: parseLiteralHost(r.Host),
	}
	if localAddr, ok := r.Context().Value(http.LocalAddrContextKey).(net.Addr); ok {
		observation.localServer = parseSocketAddress(localAddr.String())
	}

	observation.forwarded = hasForwardingHeaders(r)
	if !observation.forwarded {
		observation.observedClient = observation.directClient
		return observation
	}

	observation.forwardedTrusted = isTrustedProxy(observation.directClient, cfg.TrustedProxies)
	if observation.forwardedTrusted {
		observation.observedClient = firstForwardedAddress(r)
	}
	return observation
}

func buildServerNetworkHint(cfg networkScopeConfig, left, right networkObservation) serverNetworkHint {
	if (left.forwarded && !left.forwardedTrusted) || (right.forwarded && !right.forwardedTrusted) {
		return serverNetworkHint{
			RelayScope: relayNetworkScopeUnknown,
			Confidence: networkConfidenceUnknown,
		}
	}

	sameEgress := observationsSharePublicEgress(left, right)

	switch cfg.DeclaredScope {
	case relayNetworkScopeLAN:
		return serverNetworkHint{
			SameEgress: sameEgress,
			RelayScope: relayNetworkScopeLAN,
			Confidence: networkConfidenceConfirmed,
		}
	case relayNetworkScopeWAN:
		return serverNetworkHint{
			SameEgress: sameEgress,
			RelayScope: relayNetworkScopeWAN,
			Confidence: networkConfidenceConfirmed,
		}
	case relayNetworkScopeAuto:
		if isDirectLocalObservation(left) && isDirectLocalObservation(right) {
			return serverNetworkHint{
				RelayScope: relayNetworkScopeLAN,
				Confidence: networkConfidenceConfirmed,
			}
		}
		if sameEgress {
			return serverNetworkHint{
				SameEgress: true,
				RelayScope: relayNetworkScopeUnknown,
				Confidence: networkConfidenceLikely,
			}
		}
	}

	return serverNetworkHint{
		RelayScope: relayNetworkScopeUnknown,
		Confidence: networkConfidenceUnknown,
	}
}

func parseSocketAddress(value string) netip.Addr {
	host, _, err := net.SplitHostPort(strings.TrimSpace(value))
	if err != nil {
		return netip.Addr{}
	}
	return parseAddress(host)
}

func parseLiteralHost(value string) netip.Addr {
	value = strings.TrimSpace(value)
	if host, _, err := net.SplitHostPort(value); err == nil {
		return parseAddress(host)
	}
	return parseAddress(strings.TrimSuffix(strings.TrimPrefix(value, "["), "]"))
}

func parseAddress(value string) netip.Addr {
	addr, err := netip.ParseAddr(strings.TrimSpace(value))
	if err != nil {
		return netip.Addr{}
	}
	return addr.Unmap()
}

func hasForwardingHeaders(r *http.Request) bool {
	return len(r.Header.Values("X-Forwarded-For")) > 0 || len(r.Header.Values("X-Real-IP")) > 0
}

func isTrustedProxy(peer netip.Addr, trustedProxies []netip.Prefix) bool {
	if !peer.IsValid() {
		return false
	}
	peer = peer.Unmap()
	for _, prefix := range trustedProxies {
		if prefix.IsValid() && prefix.Contains(peer) {
			return true
		}
	}
	return false
}

func firstForwardedAddress(r *http.Request) netip.Addr {
	for _, header := range []string{"X-Forwarded-For", "X-Real-IP"} {
		for _, value := range r.Header.Values(header) {
			for _, candidate := range strings.Split(value, ",") {
				if addr := parseAddress(candidate); addr.IsValid() {
					return addr
				}
			}
		}
	}
	return netip.Addr{}
}

func observationsSharePublicEgress(left, right networkObservation) bool {
	return publicEgressRelation(left, right) == "same"
}

func publicEgressRelation(left, right networkObservation) string {
	if (left.forwarded && !left.forwardedTrusted) || (right.forwarded && !right.forwardedTrusted) ||
		!isPublicEgressAddress(left.observedClient) || !isPublicEgressAddress(right.observedClient) {
		return "unknown"
	}
	if left.observedClient.Unmap() == right.observedClient.Unmap() {
		return "same"
	}
	return "different"
}

func isDirectLocalObservation(observation networkObservation) bool {
	return !observation.forwarded &&
		isLocalAddress(observation.directClient) &&
		isLocalAddress(observation.localServer) &&
		isLocalAddress(observation.literalRequestHost)
}

func isLocalAddress(addr netip.Addr) bool {
	if !addr.IsValid() {
		return false
	}
	addr = addr.Unmap()
	return addr.IsPrivate() || addr.IsLoopback()
}

func isPublicEgressAddress(addr netip.Addr) bool {
	if !addr.IsValid() {
		return false
	}
	addr = addr.Unmap()
	if !addr.IsGlobalUnicast() || isLocalAddress(addr) || addr.IsLinkLocalUnicast() ||
		addr.IsLinkLocalMulticast() || addr.IsMulticast() || addr.IsUnspecified() {
		return false
	}
	for _, prefix := range documentationPrefixes {
		if prefix.Contains(addr) {
			return false
		}
	}
	return true
}
