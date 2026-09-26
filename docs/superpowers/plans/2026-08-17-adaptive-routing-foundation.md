# Adaptive Routing Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reliably distinguish local P2P, public direct P2P, TURN-backed P2P, local WebSocket relay, public WebSocket relay, and unknown paths; expose honest route status; and compute privacy-safe shadow recommendations without changing the active transport.

**Architecture:** Add a conservative Go network-attestation boundary to authenticated signaling and relay handshakes, then add pure TypeScript route classification and preference policy around the selected WebRTC candidate pair. An attempt-scoped observer publishes only current, address-free route snapshots into the existing Zustand state. Phase 1 displays and logs recommendations but never switches transport, changes transfer generations, or tunes transfer constants.

**Tech Stack:** Go 1.24, `net/netip`, Gorilla WebSocket, TypeScript, React 19 hooks, Zustand, WebRTC Statistics API, Node test runner, Next.js 15.

**Spec:** [`docs/superpowers/specs/2026-08-17-adaptive-network-routing-design.md`](../specs/2026-08-17-adaptive-network-routing-design.md)

## Global Constraints

- Implement Delivery Sequence item 1 only: observation, attestation, proxy trust, honest UI labels, and shadow recommendations.
- Do not open a standby relay automatically, call `switchToRelay`, advance `transportEpoch`, or restart a file generation in this phase.
- Do not change file chunking, hashes, integrity chain, completion ACK, flow control, buffer limits, checkpoint cadence, resume ownership, or IndexedDB behavior.
- Never expose or log client, peer, candidate, proxy, or server IP addresses through route messages, state, UI, or shadow telemetry.
- Forwarded headers are evidence only when the immediate TCP peer is in `TRUSTED_PROXY_CIDRS`; untrusted forwarded headers force unknown scope.
- `RELAY_NETWORK_SCOPE` defaults to conservative `auto`; `lan` is an administrator assertion and `wan` forbids local classification.
- New JSON fields/types must be ignorable by legacy clients. Existing protocol-v2 relay auth, message limits, and file policy remain mandatory.
- Every stats result must still belong to the same peer connection, signaling attempt, and transport epoch before publication.
- Preserve unrelated user changes in `cmd/`, generated frontend assets, screenshots, and untracked docs. Stage only files named by each task.

---

### Task 1: Add the server network-attestation trust boundary

**Files:**

- Create: `internal/services/network_scope.go`
- Create: `internal/services/network_scope_test.go`
- Modify: `internal/services/webrtc_service.go`

**Interfaces:**

```go
type relayNetworkScope string
const (
	relayNetworkScopeAuto relayNetworkScope = "auto"
	relayNetworkScopeLAN relayNetworkScope = "lan"
	relayNetworkScopeWAN relayNetworkScope = "wan"
	relayNetworkScopeUnknown relayNetworkScope = "unknown"
)
type networkConfidence string
const (
	networkConfidenceConfirmed networkConfidence = "confirmed"
	networkConfidenceLikely networkConfidence = "likely"
	networkConfidenceUnknown networkConfidence = "unknown"
)
type serverNetworkHint struct {
	SameEgress bool `json:"sameEgress"`
	RelayScope relayNetworkScope `json:"relayScope"`
	Confidence networkConfidence `json:"confidence"`
}
type networkScopeConfig struct {
	DeclaredScope relayNetworkScope
	TrustedProxies []netip.Prefix
}
type networkObservation struct {
	observedClient netip.Addr
	directClient netip.Addr
	localServer netip.Addr
	literalRequestHost netip.Addr
	forwarded bool
	forwardedTrusted bool
}
func parseNetworkScopeConfig(scopeText, proxyCIDRsText string) (networkScopeConfig, error)
func observeRequestNetwork(r *http.Request, cfg networkScopeConfig) networkObservation
func buildServerNetworkHint(cfg networkScopeConfig, left, right networkObservation) serverNetworkHint
```

- [ ] Write table-driven RED tests for empty/`auto`/`lan`/`wan`/invalid scope, IPv4 and IPv6 proxy CIDRs, malformed CIDRs, direct private sockets, public sockets, DNS versus literal request host, matching public egress, and mismatched egress.

```go
func TestBuildServerNetworkHint(t *testing.T) {
	tests := []struct {
		name string
		cfg networkScopeConfig
		left, right networkObservation
		want serverNetworkHint
	}{
		{
			name: "explicit lan is confirmed",
			cfg: networkScopeConfig{DeclaredScope: relayNetworkScopeLAN},
			want: serverNetworkHint{RelayScope: relayNetworkScopeLAN, Confidence: networkConfidenceConfirmed},
		},
		{
			name: "auto direct private literal host is local",
			cfg: networkScopeConfig{DeclaredScope: relayNetworkScopeAuto},
			left: privateDirectObservation("192.168.1.10", "192.168.1.2"),
			right: privateDirectObservation("192.168.1.11", "192.168.1.2"),
			want: serverNetworkHint{RelayScope: relayNetworkScopeLAN, Confidence: networkConfidenceConfirmed},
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
```

- [ ] Add spoofing RED tests: untrusted `X-Forwarded-For`/`X-Real-IP` cannot set same egress or LAN; a configured trusted proxy can supply identity for same-egress only; proxy traffic remains unknown in `auto` because the backend cannot prove the browser-facing socket.

```go
func TestObserveRequestNetworkRejectsUntrustedForwarding(t *testing.T) {
	r := requestWithAddresses("203.0.113.8:44000", "192.168.1.2:8080", "192.168.1.2:8080")
	r.Header.Set("X-Forwarded-For", "198.51.100.44")
	got := observeRequestNetwork(r, networkScopeConfig{DeclaredScope: relayNetworkScopeAuto})
	if !got.forwarded || got.forwardedTrusted || got.observedClient.IsValid() {
		t.Fatalf("untrusted forwarded identity admitted: %#v", got)
	}
}
```

- [ ] Run focused tests and verify RED because the functions do not exist:

```bash
go test ./internal/services -run 'Test(ParseNetworkScopeConfig|ObserveRequestNetwork|BuildServerNetworkHint)' -count=1
```

- [ ] Implement with `net.SplitHostPort`, `netip.ParseAddr`, and `Unmap()`. Treat RFC1918, loopback, and IPv6 ULA as local; exclude documentation, link-local, multicast, unspecified, and invalid addresses from public egress evidence. Parse `r.Host` as a literal only. Accept the first valid forwarded address only from a trusted immediate peer.
- [ ] Implement policy: explicit `lan` and `wan` are confirmed; `auto` is LAN only when both roles have direct private client, private local-server, and private literal-host evidence with no forwarding; equal trusted public identities set only `sameEgress`, use `likely` confidence while relay scope stays unknown, and never promote relay scope.
- [ ] Add `networkConfig networkScopeConfig` to `WebRTCService`, load both environment variables in `NewWebRTCService()`, and fail closed to `auto` plus an empty proxy list with one address-free warning on invalid config. Keep `getClientIP` for audit compatibility, but never use it for routing.
- [ ] Run `go test ./internal/services -count=1` GREEN.
- [ ] Stage exactly Task 1 files, run `git diff --cached --check`, inspect names, and commit `feat: attest relay network scope`.

---

### Task 2: Bind network hints to authenticated signaling and relay sessions

**Files:**

- Modify: `internal/services/webrtc_service.go`
- Modify: `internal/services/session_policy.go`
- Modify: `internal/services/session_policy_test.go`
- Modify: `internal/services/relay_service.go`
- Modify: `internal/services/relay_service_test.go`

**Interfaces:**

```go
type WebRTCClient struct {
	ID              string
	Role            string
	ProtocolVersion int
	RelayToken      string
	Connection      *websocket.Conn
	Room            string
	Network         networkObservation
	writeMux        sync.Mutex
}

func (ws *WebRTCService) AuthorizeRelay(code, role string, protocol int, token string) (serverNetworkHint, bool)
func (ws *WebRTCService) ValidateRelayAccess(code, role string, protocol int, token string) bool
```

Message additions:

```json
{"type":"session-ready","payload":{"protocolVersion":2,"relayToken":"...","networkHint":{"sameEgress":false,"relayScope":"unknown","confidence":"unknown"}}}
{"type":"network-hint","payload":{"sameEgress":true,"relayScope":"lan","confidence":"confirmed"}}
{"type":"relay-ready","max_message_bytes":262144,"network_hint":{"sameEgress":true,"relayScope":"lan","confidence":"confirmed"}}
```

- [ ] Extend signaling decoders and write RED tests proving: the first role gets a one-sided unknown hint; after peer registration both roles get the same `network-hint`; stale/replaced credentials get no hint; marshaled messages contain none of the source test addresses.
- [ ] Extend `relayTestMessage` with `NetworkHint serverNetworkHint \`json:"network_hint"\`` and write RED tests that ready/joined repeat the authenticated hint and `max_message_bytes`; wrong token/role/protocol and replaced tokens get neither admission nor hints.
- [ ] Run focused RED tests: `go test ./internal/services -run 'Test(SignalingPublishes|AuthorizeRelay|RelayReady.*NetworkHint)' -count=1`.
- [ ] Capture `observeRequestNetwork` in `HandleWebSocket` and store it on the authenticated client. Send `session-ready` first. After the second role registers, preserve current `peer-joined` behavior and send one identical `network-hint` to each role.
- [ ] Implement `AuthorizeRelay` under the room read lock, checking room, exact role, protocol, and constant-time token before deriving the two-role hint. Retain compatibility:

```go
func (ws *WebRTCService) ValidateRelayAccess(code, role string, protocol int, token string) bool {
	_, ok := ws.AuthorizeRelay(code, role, protocol, token)
	return ok
}
```

- [ ] Make Relay call `AuthorizeRelay` once and bind its result to that accepted socket. Add `network_hint` to `relay-ready` and `relay-peer-joined` without changing read limit, file policy, replacement, or peer admission.
- [ ] Run `go test ./internal/services -count=1` and `go test ./... -count=1` GREEN.
- [ ] Stage exactly Task 2 files, inspect, and commit `feat: publish authenticated network hints`.

---

### Task 3: Implement the pure route model and selected-pair classifier

**Files:**

- Create: `chuan-next/src/hooks/connection/networkRoute.ts`
- Create: `chuan-next/src/hooks/connection/networkRoute.test.ts`
- Modify: `chuan-next/src/hooks/connection/types.ts`

**Interfaces:**

```ts
export type RouteKind = 'p2p-lan' | 'p2p-direct' | 'p2p-turn' | 'relay-lan' | 'relay-wan' | 'unknown';
export type RouteConfidence = 'confirmed' | 'likely' | 'unknown';
export interface ServerNetworkHint {
  readonly sameEgress: boolean;
  readonly relayScope: 'lan' | 'wan' | 'unknown';
  readonly confidence: RouteConfidence;
}
export interface RouteSnapshot {
  readonly kind: RouteKind;
  readonly confidence: RouteConfidence;
  readonly transportEpoch: number;
  readonly candidateProtocol?: 'udp' | 'tcp';
  readonly localCandidateType?: 'host' | 'srflx' | 'prflx' | 'relay';
  readonly remoteCandidateType?: 'host' | 'srflx' | 'prflx' | 'relay';
  readonly currentRttMs?: number;
  readonly applicationThroughputBps?: number;
  readonly receiverLagBytes?: number;
  readonly observedAt: number;
}
export const UNKNOWN_SERVER_NETWORK_HINT: ServerNetworkHint;
export function unknownRouteSnapshot(epoch: number, now?: number): RouteSnapshot;
export function parseServerNetworkHint(value: unknown): ServerNetworkHint;
export function classifySelectedCandidatePair(reports: Iterable<Record<string, unknown>>, epoch: number, now: number): RouteSnapshot;
export function relayRouteSnapshot(hint: ServerNetworkHint, epoch: number, now?: number): RouteSnapshot;
```

- [ ] Write RED parser tests for valid JSON, missing/extra/invalid fields, truthy non-booleans, and malicious address fields. Invalid input returns the frozen unknown value and arbitrary input fields are never retained.
- [ ] Write RED stats tests: host/host UDP -> likely `p2p-lan`; relay on either side -> confirmed `p2p-turn`; srflx/prflx without relay -> confirmed `p2p-direct`; host/host TCP -> `p2p-direct`; missing/redacted/inconsistent/failed reports -> `unknown`.

```ts
test('relay on either side classifies TURN', () => {
  const reports = selectedPairReports({ local: 'host', remote: 'relay', protocol: 'udp' });
  const route = classifySelectedCandidatePair(reports, 7, 1_000);
  assert.equal(route.kind, 'p2p-turn');
  assert.equal(route.transportEpoch, 7);
  assert.equal(route.currentRttMs, 12);
});
```

- [ ] Test preferred `transport.selectedCandidatePairId` and fallback exactly-one nominated/succeeded pair. Multiple fallback pairs return unknown.
- [ ] Run `node --experimental-strip-types --test src/hooks/connection/networkRoute.test.ts` from `chuan-next` and verify RED.
- [ ] Implement an address-free classifier: resolve reports by ID, prefer transport selection, copy only type/protocol/finite RTT, and never copy address/IP/port/URL/report objects. Add optional `networkHint` to `WebRTCSessionReadyPayload` without weakening credentials.
- [ ] Run focused tests and `npx tsc --noEmit` GREEN.
- [ ] Stage exactly Task 3 files and commit `feat: classify active network routes`.

---

### Task 4: Add deterministic route preference in shadow mode

**Files:**

- Create: `chuan-next/src/hooks/connection/routePolicy.ts`
- Create: `chuan-next/src/hooks/connection/routePolicy.test.ts`

**Interfaces:**

```ts
export type RouteHealth = 'healthy' | 'degraded' | 'unknown';
export interface RouteCandidate { readonly kind: RouteKind; readonly health: RouteHealth; readonly ready: boolean; }
export interface RouteRecommendation {
  readonly active: RouteKind;
  readonly recommended: RouteKind;
  readonly reason: 'keep-best-healthy' | 'prefer-local-direct' | 'prefer-local-relay' | 'replace-degraded-local-direct' | 'no-ready-alternative';
  readonly wouldSwitch: boolean;
}
export function recommendRoute(active: RouteCandidate, alternatives: readonly RouteCandidate[]): RouteRecommendation;
```

- [ ] Write RED tests for `healthy p2p-lan > healthy relay-lan > healthy p2p-direct > healthy p2p-turn > healthy relay-wan`, unordered/duplicate candidates, and no ready alternative.
- [ ] Add required regressions: ready healthy local relay beats active direct/TURN/unknown P2P; healthy local P2P stays; degraded local P2P can yield to local relay; public relay cannot replace healthy direct.

```ts
for (const active of ['p2p-direct', 'p2p-turn', 'unknown'] as const) {
  test(`${active} yields to local relay`, () => {
    const got = recommendRoute(
      { kind: active, health: 'healthy', ready: true },
      [{ kind: 'relay-lan', health: 'healthy', ready: true }],
    );
    assert.equal(got.recommended, 'relay-lan');
  });
}
```

- [ ] Run focused test and verify RED.
- [ ] Implement a pure rank table and health gate. Do not add timers, sockets, transport calls, or mutations. Degraded/unknown alternatives cannot displace a healthy active route solely by rank.
- [ ] Run focused test and `npm test` GREEN.
- [ ] Stage exactly Task 4 files and commit `feat: recommend fastest stable route`.

---

### Task 5: Observe ICE routes without admitting stale async results

**Files:**

- Create: `chuan-next/src/hooks/connection/routeObserver.ts`
- Create: `chuan-next/src/hooks/connection/routeObserver.test.ts`
- Modify: `chuan-next/src/hooks/connection/useWebRTCConnectionCore.ts`
- Modify: `chuan-next/src/hooks/connection/useWebRTCDataChannelManager.ts`

**Interfaces:**

```ts
export interface RouteObservationBinding {
  readonly peer: RTCPeerConnection;
  readonly transportEpoch: number;
  readonly isCurrent: () => boolean;
  readonly isTransferActive: () => boolean;
  readonly publish: (snapshot: RouteSnapshot) => void;
}
export interface RouteObserver {
  start(binding: RouteObservationBinding): void;
  sampleNow(): Promise<void>;
  stop(): void;
}
export function createRouteObserver(deps?: {
  readonly now?: () => number;
  readonly setTimer?: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}): RouteObserver;
```

- [ ] Write RED fake-peer/deferred-promise tests: connected sample publishes; active transfer samples at 2 seconds; idle at 10 seconds; selected-pair change samples; stop removes timers/listeners; replaced peer/epoch results drop; rejected stats publishes unknown only while current and never rejects outward.
- [ ] Run focused observer test and verify RED.
- [ ] Implement single-flight sampling with one queued trigger. Recheck `isCurrent()` after every await. Listen through `pc.sctp?.transport.iceTransport` when available; timer remains the compatibility path.
- [ ] Add `isTransferActive(): boolean` to `WebRTCDataChannelManager`, reading the existing state manager without changing ownership.
- [ ] Integrate one observer into connection core: start only after current P2P and authoritative data channel are ready; bind current attempt/socket/peer/epoch; publish into a private `latestObservedRouteRef` so Task 5 compiles independently; stop before peer replacement, relay authority, disconnect, or disposal. Do not alter fallback or send behavior.
- [ ] Run focused test, `npm test`, and `npx tsc --noEmit` GREEN.
- [ ] Stage exactly Task 5 files and commit `feat: observe current WebRTC route`.

---

### Task 6: Publish state, consume hints, and log shadow recommendations

**Files:**

- Modify: `chuan-next/src/hooks/ui/webRTCStore.ts`
- Modify: `chuan-next/src/hooks/connection/types.ts`
- Modify: `chuan-next/src/hooks/connection/useSharedWebRTCManager.ts`
- Modify: `chuan-next/src/hooks/connection/useWebRTCConnectionCore.ts`
- Modify: `chuan-next/src/hooks/connection/networkRoute.test.ts`
- Modify: `chuan-next/src/hooks/connection/routePolicy.test.ts`

**State additions:**

```ts
interface WebRTCState {
  routeSnapshot: RouteSnapshot;
  serverNetworkHint: ServerNetworkHint;
  routeRecommendation: RouteRecommendation | null;
}
interface WebRTCConnection {
  readonly routeSnapshot: RouteSnapshot;
  readonly serverNetworkHint: ServerNetworkHint;
  readonly routeRecommendation: RouteRecommendation | null;
}
```

- [ ] Add RED pure-helper tests proving route/hint/recommendation reset on new attempt, disconnect, room replacement, and protocol error; current session/peer/relay hints are accepted; invalid/stale hints are ignored or unknown.
- [ ] Add frozen initial store values and include all fields in `stateManager.getState()`, shared connection, and memo dependencies.
- [ ] Parse optional session hint only after existing protocol/token/room checks pass. Accept `network-hint` only from current signaling attempt. Accept relay hints only after the token-authenticated relay handshake. Bad hints become unknown and never close a connection.
- [ ] Replace Task 5's private latest-route publication with current Zustand state publication and call `recommendRoute`. On relay authority, derive `relay-lan`/`relay-wan`/unknown. A hinted relay counts ready only if its existing authenticated socket is open; a server hint alone is not readiness.
- [ ] Deduplicate shadow logs by epoch/active/recommended/reason and log only:

```ts
console.info('[RouteShadow]', {
  transportEpoch: snapshot.transportEpoch,
  active: recommendation.active,
  recommended: recommendation.recommended,
  reason: recommendation.reason,
  wouldSwitch: recommendation.wouldSwitch,
});
```

Never log stats reports, candidates, room code, token, filename, or addresses, and never invoke a switch from this path.
- [ ] Run `npm test` and `npx tsc --noEmit` GREEN.
- [ ] Stage exactly Task 6 files and commit `feat: publish shadow route decisions`.

---

### Task 7: Show honest route labels

**Files:**

- Create: `chuan-next/src/hooks/connection/routePresentation.ts`
- Create: `chuan-next/src/hooks/connection/routePresentation.test.ts`
- Modify: `chuan-next/src/components/ConnectionStatus.tsx`

**Interface:**

```ts
export interface RoutePresentation {
  readonly statusType: 'connected' | 'connected-relay' | 'connected-unknown';
  readonly label: string;
  readonly detail: string;
  readonly compactLabel: string;
}
export function presentRoute(snapshot: RouteSnapshot, mode: TransportMode): RoutePresentation;
```

- [ ] Write RED exhaustive tests: confirmed local P2P -> `局域网直连`; local relay -> `局域网高速中转`; direct -> `公网直连`; TURN/public relay -> `公网中转`; likely local P2P -> `疑似局域网直连` with `路径仍在确认，不影响传输`; unknown P2P -> `P2P 已连接（路径检测中）`; unknown relay -> `服务器中转（网络范围未知）`.
- [ ] Run focused presentation test and verify RED.
- [ ] Implement an exhaustive pure mapping. Never infer LAN from same egress, transport mode, hostname, RTT alone, or the word P2P.
- [ ] Update `ConnectionStatus` to use route presentation only after connection ready. Preserve error/connecting/waiting, compact, and inline behavior; uncertain evidence uses a neutral color.
- [ ] Run focused test, `npm test`, `npx tsc --noEmit`, and `npm run lint` GREEN.
- [ ] Stage exactly Task 7 files and commit `feat: show detected transfer route`.

---

### Task 8: Run release gates and record the Phase 1 boundary

**Files:**

- Create: `docs/superpowers/reports/2026-08-17-adaptive-routing-foundation-verification.md`

- [ ] Inspect `git status --short`, `git diff --cached --name-only`, and `git diff --check`; no unrelated file may be staged.
- [ ] Run Go gates sequentially:

```bash
go test ./... -count=1
go test -race ./... -count=1
go vet ./...
```

- [ ] Run frontend gates sequentially:

```bash
cd chuan-next
npm test
npx tsc --noEmit
npm run lint
npm run build
```

- [ ] Smoke test two browsers: same-LAN direct 5 MiB; forced TURN; P2P failure to local relay; public relay; spoofed forwarding headers; reconnect during stats. Confirm file hash/completion, honest labels, no stale update, unchanged negotiated chunk size, and zero automatic switches.
- [ ] Write the report with exact outputs/environment and this boundary:

```md
## Phase boundary

- Shadow recommendation only; no automatic route switch occurred.
- No transfer/checkpoint/hash/buffer constants changed.
- No raw address, room code, relay token, or filename appeared in route state/logs.
- Phase 2 may consume routeRecommendation only through the coordinated switch design.
```

- [ ] Stage only the report, run `git diff --cached --check`, and commit `docs: verify adaptive routing foundation`.

## Acceptance Criteria

- Server classification is conservative for direct sockets, proxies, malformed config, and spoofed headers.
- Both authenticated roles get the same address-free hint; relay repeats it without relaxing auth or file/message limits.
- The selected ICE pair—not WebRTC's existence—determines P2P route kind.
- Replaced peers, attempts, and epochs cannot publish stale routes.
- Policy recommends local relay over public/TURN/unknown P2P but performs no switch.
- UI distinguishes confirmed, likely, and unknown evidence without false LAN claims.
- Integrity, resume, checkpoints, generations, negotiated chunks, and existing fallback pass full regression suites unchanged.

## Deferred Follow-up Plans

- Phase 2: authenticated standby relay and coordinated idle/between-file switching with hysteresis.
- Phase 3: safe/LAN-turbo buffer, ACK/window, drain, and checkpoint profiles.
- Phase 4: active-file barrier/checkpoint/generation switch and failback.
- Phase 5: optional 1 MiB local-relay jumbo messages and bounded hash precomputation after measurement.
