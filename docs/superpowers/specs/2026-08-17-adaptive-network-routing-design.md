# Adaptive Network Routing and LAN Turbo Design

## Goal

Select the fastest stable data path that both peers can actually use. P2P is
not inherently preferred: a proven local WebSocket relay must replace a P2P
path that uses WAN NAT traversal or TURN. The system must increase LAN
throughput without weakening integrity, resume correctness, memory bounds,
server policy, or transport-generation isolation.

The user-visible outcome is one of four honest route labels:

- `局域网直连`
- `局域网高速中转`
- `公网直连`
- `公网中转`

The system automatically chooses the route. It does not block an automatic
upgrade with a confirmation dialog; it reports the completed choice as status.

## Non-goals

- Do not claim two peers share a physical LAN from matching public IPs alone.
- Do not create separate "LAN P2P" and "WAN P2P" peer connections.
- Do not skip per-chunk SHA-256, the ordered integrity chain, final integrity,
  or completion acknowledgement in a turbo profile.
- Do not bypass `relay_enabled`, `relay_max_file_size`, authentication, message
  limits, or any administrator policy for a local relay.
- Do not mix frames from two transports in one active transfer generation.
- Do not store file contents on the server or in IndexedDB.

## Current Constraints

The current client exposes only `p2p` and `relay`. A `p2p` state does not say
whether the selected ICE pair is host-to-host, NAT traversal, or TURN. The
client does not inspect the selected ICE candidate pair after connection.

Relay authority is intentionally locked once fallback succeeds. A late P2P
data channel cannot take ownership. This is safe, but it also means the current
system cannot compare a standby path or perform a coordinated upgrade.

File transfer currently uses:

- negotiated 60--240 KiB payload chunks;
- an 8 MiB browser send-buffer high-water mark;
- 50 ms buffer-drain polling;
- 16 MiB normal flow acknowledgements and a 64 MiB normal flow window;
- byte-count checkpoint intervals with a 256 MiB normal minimum, a 512 MiB
  resume minimum, and a maximum of 64 durable checkpoints.

For File System Access API downloads, a durable checkpoint closes and reopens
the selected file writer. That operation is necessary to make the prefix
durable but can visibly stall a fast LAN transfer.

## Route Model

Introduce a route observer independent from React UI state.

```ts
type RouteKind =
  | 'p2p-lan'
  | 'p2p-direct'
  | 'p2p-turn'
  | 'relay-lan'
  | 'relay-wan'
  | 'unknown';

type RouteConfidence = 'confirmed' | 'likely' | 'unknown';

interface RouteSnapshot {
  kind: RouteKind;
  confidence: RouteConfidence;
  transportEpoch: number;
  candidateProtocol?: 'udp' | 'tcp';
  localCandidateType?: 'host' | 'srflx' | 'prflx' | 'relay';
  remoteCandidateType?: 'host' | 'srflx' | 'prflx' | 'relay';
  currentRttMs?: number;
  applicationThroughputBps?: number;
  receiverLagBytes?: number;
  observedAt: number;
}
```

Route identity and performance profile are separate. Candidate evidence
classifies topology; application acknowledgements, buffer drain, and transfer
progress determine whether the route is healthy enough for turbo operation.

## P2P Route Evidence

After the data channel opens, inspect `RTCPeerConnection.getStats()` and find
the `transport` report's `selectedCandidatePairId`. Resolve its local and
remote candidate reports. Prefer the standards-based selected-pair IDs; use a
nominated/succeeded candidate pair only as a compatibility fallback.

Classification rules:

1. If either selected candidate is `relay`, classify `p2p-turn`.
2. If the pair is host-to-host over UDP, classify `p2p-lan` as `likely`, not
   `confirmed`. VPN and overlay interfaces can also produce host candidates.
3. If the pair contains `srflx` or `prflx` and no relay candidate, classify
   `p2p-direct`. This may be same-NAT hairpinning or a WAN direct path.
4. Missing, inconsistent, stale, or privacy-redacted reports are `unknown`.

Promote `p2p-lan` to `confirmed` only after two stable observations plus low
RTT and healthy application acknowledgements. Exact candidate IP addresses are
diagnostic hints, not a required input, because browsers may expose mDNS names
or redact remote addresses.

Listen for selected-candidate-pair changes where supported and also sample
stats after `connected`, after an ICE restart, and during active transfers.
Every snapshot is scoped to the exact peer connection and transport epoch.

## Server Network Attestation

The server supplies privacy-preserving route hints; it never sends client IP
addresses to the other peer.

```ts
interface ServerNetworkHint {
  sameEgress: boolean;
  relayScope: 'lan' | 'wan' | 'unknown';
  confidence: 'confirmed' | 'likely' | 'unknown';
}
```

`sameEgress` means both signaling connections have the same trusted observed
public address. It is only a hint that direct same-NAT connectivity may work.
It does not prove that the WebSocket relay path is local.

`relayScope: lan` requires proof for both clients that their TCP path to this
server is private/local. Conservative automatic evidence requires a private or
loopback literal WebSocket host plus private server-side local and client
socket addresses observed directly by the browser-facing server. A public DNS
name, a loopback/container backend behind an undeclared proxy, or private
socket addresses alone remain `unknown`. Split-DNS, reverse-proxy, container,
and overlay deployments may provide an explicit administrator attestation.

Add a server setting with conservative defaults:

```text
RELAY_NETWORK_SCOPE=auto|lan|wan
TRUSTED_PROXY_CIDRS=<empty by default>
```

`auto` returns `lan` only from trustworthy socket evidence. `lan` is an
administrator assertion for container, reverse-proxy, or overlay deployments.
`wan` prevents local classification. Forwarded headers participate only when
the immediate peer belongs to `TRUSTED_PROXY_CIDRS`. The current unconditional
trust in `X-Forwarded-For` and `X-Real-IP` must not be reused for route
selection. Forwarding headers received from an untrusted immediate peer force
`unknown`; they are not silently ignored and followed by a private-proxy
classification.

The signaling service attaches the hint to the authenticated session and peer
join state. The relay-ready messages repeat the attested relay scope and the
negotiated relay message limit so both peers decide from the same session data.

## Route Preference and Stability Policy

The normal preference order is:

```text
healthy p2p-lan
  > healthy relay-lan
  > healthy p2p-direct
  > healthy p2p-turn
  > healthy relay-wan
```

This ordering implements a mandatory rule: when the active P2P route is
`p2p-direct`, `p2p-turn`, or `unknown` and an authenticated `relay-lan` path is
ready, select `relay-lan`. A public P2P route must not keep priority merely
because it is called P2P.

Exceptions are health based:

- A degraded `p2p-lan` may be replaced by a healthy `relay-lan`.
- An unavailable or repeatedly backpressured `relay-lan` must not replace a
  working route.
- A public relay never replaces a healthy direct route for performance alone.
- A route change caused by network migration is admitted only from fresh
  route evidence bound to the current connection attempt.

Avoid route flapping with hysteresis:

- locality-class upgrades such as `p2p-turn -> relay-lan` may switch
  immediately at a safe boundary;
- performance-only switches require three consecutive degraded samples;
- keep a selected healthy route for at least ten seconds before another
  performance-only switch;
- transport failure bypasses the cooldown;
- a failed candidate route has a 30-second retry cooldown;
- allow at most two automatic route switches during one file. After that, pin
  the best healthy route until the file finishes unless the route fails.

Do not use `availableOutgoingBitrate` as the sole decision input for a data
channel. Derive application throughput and receiver lag from exact file flow
acknowledgements and byte counters.

## Connection Establishment

Use one `RTCPeerConnection` with `iceTransportPolicy: all`. ICE already gathers
and prioritizes host, server-reflexive, peer-reflexive, and relay candidates.
Creating separate LAN and WAN peer connections would duplicate candidate
gathering, TURN allocations, signaling races, and cleanup state.

The signaling server may send `sameEgress` before ICE completes. That hint can
keep the existing direct attempt alive through its normal grace period, but it
does not suppress STUN/TURN candidates or delay fallback indefinitely.

Once one usable route is available, establish a proven local relay in standby
when the active P2P route is non-local. Standby means authenticated and open,
but not admitted to the application-data transport epoch until both peers
complete the switch protocol.

## Coordinated Transport Switch

Never change active transport ownership from a local event on one peer alone.
Introduce an idempotent two-peer switch protocol with a cryptographically
random `switchId` and the exact room/session identity.

Control messages:

- `transport-switch-propose`
- `transport-switch-ready`
- `transport-switch-commit`
- `transport-switch-committed`
- `transport-switch-abort`

Every message contains the `switchId`, source route, target route, source
transport generation, and target capability. Transfer-bound messages also
contain `fileId`, file generation, chunk size, committed chunks, committed
bytes, and integrity hash.

### Idle switch

1. Both peers have an open authenticated target transport.
2. The controller proposes the switch on the current authoritative transport.
3. The peer validates the target and replies ready.
4. The controller sends commit.
5. Each side activates the target transport once, advances its local transport
   epoch, and replies committed through the target transport.
6. The old path remains standby until both committed messages arrive, then may
   be closed or retained for bounded failback.

Duplicate messages return the previously stored result. Stale switch IDs,
wrong sessions, wrong source epochs, and replaced targets are ignored.
During the switch, a dedicated bounded switch-control handler may admit only
the exact switch messages from the authenticated standby target. Ordinary
file, chat, and media control data remain inadmissible on standby transports.
Application data stays paused until both peers have observed mutual commit;
neither side treats its own local activation as final authorization to send.

### Active file switch

1. Stop producing new file frames on the old transport.
2. Send the switch proposal after the final old-transport file frame. Reliable
   ordered delivery makes that proposal a barrier; let the receiver finish the
   already-admitted ordered queue before replying ready.
3. The receiver closes/reopens its stream writer if necessary and persists an
   exact durable checkpoint.
4. Both peers compare file identity, generation, chunk size, committed chunks,
   committed bytes, and integrity hash.
5. Complete the coordinated transport commit.
6. Abort and settle the old transfer generation.
7. Start a new transfer generation on the target epoch from the exact durable
   checkpoint.

Old frames are rejected by source identity, transport epoch, file generation,
and expected next chunk. A sender never continues an existing generation on a
new transport.

The current file retains its negotiated chunk size through a switch. If local
relay jumbo chunks are added later, they apply only to the next new file. This
avoids changing chunk boundaries or invalidating a persisted integrity chain.

For small files that are likely to finish before a switch completes, finish the
current file on the old path and switch before the next file. For large active
files, switch at the next safe durable checkpoint.

## Failback

- Failure before commit leaves the old authoritative route untouched.
- Failure after local activation but before peer confirmation closes the new
  generation and resumes from the last mutually confirmed durable checkpoint.
- If the old route is still healthy, it is the first failback candidate.
- If neither path is healthy, retain the checkpoint and surface a resumable
  failure; never report success.
- A standby path cannot receive ordinary file/chat frames before commit.
- Route controllers, timers, switch records, and standby transports are scoped
  to the current signaling attempt and cleared on room replacement or unmount.

## Adaptive Transfer Profiles

Integrity behavior is identical in every profile. Profiles change bounded
buffering, acknowledgement frequency, checkpoint durability cadence, and
polling behavior.

### Safe profile

- send-buffer high water: 8 MiB;
- flow acknowledgement: 16 MiB normal, 32 MiB resume;
- flow window: 64 MiB normal, 128 MiB resume;
- WebSocket drain poll: 25--50 ms;
- checkpoint byte interval: `max(32 MiB, ceil(fileSize / 64))`;
- do not checkpoint more often than once per second, except for an explicit
  route switch, the mandatory first midpoint, or final completion.

### LAN turbo profile

- begin at a 16 MiB send-buffer high water;
- raise through 32 MiB to a hard maximum of 64 MiB only while acknowledgements
  remain current and drain latency remains healthy;
- halve the high water after buffer-drain timeout, send-queue pressure, or
  sustained receiver lag;
- flow acknowledgement: 64 MiB;
- flow window: 256 MiB, still bounded by the browser send buffer;
- use centralized `bufferedamountlow` handling for RTCDataChannel where
  available; use 5--10 ms bounded polling for WebSocket;
- checkpoint byte interval: `max(256 MiB, ceil(fileSize / 64))`;
- do not checkpoint more often than once per four seconds, except for an
  explicit route switch, the mandatory first midpoint, or final completion.

Checkpoint rules common to both profiles:

- files below 64 MiB commit on final completion;
- files at or above 64 MiB get at least one durable checkpoint when contiguous
  progress first reaches 50%, even if the transfer is faster than the profile's
  minimum time or has not reached its normal byte interval;
- no file creates more than 64 routine intermediate durable checkpoints; the
  mandatory midpoint is deduplicated when it matches a routine checkpoint;
- an active route switch may add an early checkpoint, bounded by the two-switch
  per-file limit; the final completion commit is separate;
- completion always performs the final durable commit and handshake;
- route switching may request an early checkpoint but cannot mark unclosed
  stream data as durable;
- a 100 MiB streamed file therefore has an intermediate recovery point;
- a 5 MiB file avoids a wasteful mid-file close/reopen;
- checkpoint persistence failure downshifts or fails resumably; it never
  silently advances the advertised durable position.

## Local Relay Jumbo Capability

This is a later optimization after route selection and adaptive profiles have
real measurements. A confirmed local relay may advertise a larger bounded
message capability, initially 1 MiB payload with sufficient frame overhead and
server read-limit reserve.

Requirements:

- bilateral capability negotiation; old peers retain 60 KiB compatibility;
- server validation of declaration, frame length, hashes, cumulative bytes,
  and configured file-size limits;
- bounded browser and server memory;
- current-file chunk layout remains unchanged during transport switch;
- jumbo layout is selected only for a new file after relay is authoritative;
- relay scope alone never bypasses security or admission limits.

Chunk hashing may precompute two to four independent chunk hashes concurrently,
but file reads, sends, receive commits, integrity-chain updates, and disk writes
remain ordered. Parallel work must be generation-cancellable and memory-bounded.

## User Experience

Connection status shows route rather than only transport API:

- `局域网直连` for confirmed healthy `p2p-lan`;
- `局域网高速中转` for `relay-lan`;
- `公网直连` for `p2p-direct`;
- `公网中转` for `p2p-turn` or `relay-wan`.

Automatic local upgrades use a non-blocking notice:

> 检测到局域网中继，当前路径需要绕行，已切换到内网高速传输。

Unknown evidence uses neutral wording and never claims LAN. Diagnostic details
may show candidate types, route confidence, RTT, negotiated chunk size, buffer
profile, and last switch reason, but not peer IP addresses or credentials.

## Security and Privacy

- Treat route hints as authenticated session data and validate protocol version,
  role, room, relay token, and signaling-attempt ownership.
- Ignore forwarded IP headers unless the immediate proxy is explicitly trusted.
- Do not expose raw local, public, or peer addresses through application control
  messages, UI, or logs.
- Bounds apply before allocations and before accepting advertised capabilities.
- Route and tuning messages are bounded control messages and are rejected if
  malformed, stale, duplicated with conflicting fields, or cross-session.
- A malicious peer cannot request unlimited buffers, disable hashing, force a
  jumbo frame, forge a durable checkpoint, or switch the other peer alone.

## Observability

Record privacy-safe counters:

- initial and final route kind;
- route confidence;
- switch reason and result;
- time to usable transport;
- application throughput buckets;
- buffer-drain and flow-ACK latency buckets;
- checkpoint duration buckets;
- resumable failures by route and profile.

Do not record filenames, credentials, candidate addresses, raw room tokens, or
unbounded per-chunk events for routing telemetry.

Roll out route selection in shadow mode first: calculate and log the recommended
route without switching. Compare recommendations with actual throughput and
failure metrics, then enable automatic idle switches, between-file switches,
and finally active-file checkpoint switches.

## Testing

### Frontend pure tests

- selected-pair classification for every host/srflx/prflx/relay combination;
- missing, redacted, stale, and replaced stats;
- mandatory `p2p-direct|p2p-turn|unknown -> relay-lan` preference;
- degraded local P2P replacement and healthy-route hysteresis;
- cooldown and no-flap behavior;
- exact tuning bounds and adaptive upshift/downshift;
- 5 MiB final-only checkpoint, 100 MiB mandatory midpoint, and bounded 100 GiB
  checkpoint cadence;
- idempotent switch messages and rejection of stale generations;
- current-file chunk layout preserved across transport switch.

### Go tests

- direct socket classification for local and public paths;
- spoofed forwarded headers ignored by default;
- only configured trusted proxies can supply forwarded client identity;
- explicit `lan`, `wan`, and conservative `auto` relay scope;
- no raw addresses in session and relay messages;
- authenticated matching network hints for both room roles;
- relay message and file policies remain enforced in LAN scope;
- local jumbo capability, when enabled, remains within exact read/write bounds.

### Integration tests

- local P2P remains preferred over local relay while healthy;
- external-direct P2P automatically switches to proven local relay;
- TURN-backed PeerConnection automatically switches to proven local relay;
- public relay does not replace healthy direct P2P;
- local relay failure before commit leaves P2P active;
- active large-file switch resumes from an exact durable checkpoint;
- late old-transport frames never enter the replacement generation;
- reconnect and network migration cannot reuse stale route evidence;
- new and legacy peers retain the negotiated chunk compatibility fallback.

### Release verification

- full frontend tests, TypeScript, lint, and production build;
- Go tests, race detector, and vet;
- real two-browser smoke tests for local P2P, forced TURN, local WS relay,
  public WS relay, active-file switch, switch failure, and resume;
- throughput measurements on 100 Mbps, 1 Gbps, and faster local links when
  available, including checkpoint pause duration and peak browser memory;
- no pre-existing user changes are overwritten or committed.

## Delivery Sequence

1. Route observer, candidate-pair classification, server attestation, proxy
   trust boundary, UI labels, and shadow recommendations.
2. Automatic route choice before transfer and safe idle/between-file switching.
3. Adaptive buffer, ACK/window, and bounded byte-plus-minimum-time checkpoint
   profiles.
4. Active-file checkpoint switch with exact generation and integrity ownership.
5. Local relay jumbo capability and bounded hash precomputation, enabled only
   after measurements show the remaining bottleneck justifies it.

Each delivery step is independently testable and keeps the previous safe route
available until its replacement is confirmed.

## Standards References

- W3C WebRTC: https://www.w3.org/TR/webrtc/
- W3C WebRTC Statistics: https://www.w3.org/TR/webrtc-stats/
- RFC 8445, Interactive Connectivity Establishment:
  https://www.rfc-editor.org/rfc/rfc8445.html
- RFC 8828, WebRTC IP Address Handling Requirements:
  https://www.rfc-editor.org/rfc/rfc8828.html
- RFC 8829, JavaScript Session Establishment Protocol:
  https://www.rfc-editor.org/rfc/rfc8829.html
