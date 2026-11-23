# Adaptive routing foundation: release verification

Automated release gates were rerun on 2026-08-17 in `/home/seven/self/chuan/.worktrees/adaptive-routing-foundation` at source HEAD `125adc4` (`fix: reserve server-originated route controls`). The HTTP/browser-attempt sections below explicitly retain earlier smoke evidence and were not rerun after the final-review fixes.

Environment: Linux amd64; Go `go1.26.5-X:nodwarf5`; Node `v26.5.1`; npm `12.0.2`; Next.js `15.4.4`.

## Automated release gates

The commands below were run sequentially. Every command exited `0`.

| Area | Command | Result |
| --- | --- | --- |
| Go test | `go test ./... -count=1` | `0`; 3 tested packages passed (`cmd`, `internal/handlers`, `internal/services`); 3 packages reported `[no test files]` |
| Go race | `go test -race ./... -count=1` | `0`; the same 3 tested packages passed; 3 packages reported `[no test files]` |
| Go vet | `go vet ./...` | `0`; no diagnostics |
| Frontend test | `cd chuan-next && npm test` | `0`; tests `350`, suites `45`, pass `350`, fail `0`, cancelled `0`, skipped `0`, todo `0` |
| TypeScript | `cd chuan-next && npx tsc --noEmit` | `0`; no TypeScript diagnostics |
| Frontend lint | `cd chuan-next && npm run lint` | `0`; 81 warnings: 1 lockfile-selection warning and 80 lint diagnostics across 22 files |
| Production build | `cd chuan-next && npm run build` | `0`; compile, type/lint stage, static generation (17/17), and build trace collection completed; 82 warning messages are accounted for below |

The frontend test run emitted Node's `MODULE_TYPELESS_PACKAGE_JSON` warnings and intentional `StreamFileWriter` error-path logs; neither is a test failure, and the suite ended at 350/350 passing.

### Exact lint/build warning accounting

Fresh `cd chuan-next && npm run lint` exited `0` and emitted exactly 81 warnings: one Next.js multiple-lockfile selection warning (it selected `/home/seven/package-lock.json` and named `chuan-next/yarn.lock`), plus 80 ESLint diagnostics across 22 source files. Rule totals were `@typescript-eslint/no-explicit-any` 27, `react-hooks/exhaustive-deps` 25, `@typescript-eslint/no-unused-vars` 17, `@next/next/no-img-element` 6, and `jsx-a11y/alt-text` 5. The affected paths were `src/app/HomePage.tsx`, `src/app/official/page.tsx`, `src/components/DesktopViewer.tsx`, `src/components/Hero.tsx`, `src/components/VoiceChatPanel.tsx`, `src/components/WeChatGroup.tsx`, `src/components/WebRTCFileTransfer.tsx`, `src/components/WebRTCSettings.tsx`, `src/components/dashboard/FeatureManagement.tsx`, `src/components/webrtc/WebRTCChat.tsx`, `src/components/webrtc/WebRTCDesktopReceiver.tsx`, `src/components/webrtc/WebRTCDesktopSender.tsx`, `src/components/webrtc/WebRTCFileReceive.tsx`, `src/components/webrtc/WebRTCFileUpload.tsx`, `src/components/webrtc/WebRTCTextReceiver.tsx`, `src/components/webrtc/WebRTCTextSender.tsx`, `src/hooks/connection/types.ts`, `src/hooks/desktop-share/useAudioVisualizer.ts`, `src/hooks/desktop-share/useDesktopShareBusiness.ts`, `src/hooks/desktop-share/useVoiceChatBusiness.ts`, `src/hooks/text-transfer/useTextTransferBusiness.ts`, and `src/hooks/ui/useTabNavigation.ts`.

Fresh `cd chuan-next && npm run build` exited `0`, compiled successfully, generated 17/17 static pages, and emitted exactly 82 warning messages: the same one lockfile-selection warning, the same 80 lint diagnostics across the same 22 paths with the same rule totals above, and one Node `DEP0205` deprecation warning for `module.register()`.

## Final-review regressions

- The observer regression supplies a real map-shaped `RTCStatsReport` whose default iterator yields entries. It published the expected address-free `p2p-lan` snapshot; before the fix it published `unknown`.
- The signaling regression authenticates both room roles, injects every reserved signaling server-control type (including a forged origin marker), then proves the next received message is the ordinary `offer` and that its peer-supplied marker was stripped.
- The relay regression authenticates both relay roles, injects `relay-ready`, `relay-peer-joined`, `relay-peer-left`, `error`, and a marker-only peer message, then proves an ordinary relay text payload is still forwarded unchanged.
- Legitimate `session-ready`, `network-hint`, `peer-joined`, `relay-ready`, and `relay-peer-joined` tests require the exact `chuan-server-control-v1` origin envelope. The client accepts reserved controls only with that exact string marker; the server ingress checks and marker stripping/drop remain the security boundary rather than trust in a client-supplied boolean.

## Scope and privacy checks

- The final-fix baseline at `309293f` was clean. After the two source commits, `git status --short` and `git diff --cached --name-only` were empty and `git diff --check` was clean before this report edit.
- The adaptive-routing range `fc222f9..125adc4` has no changed files under `chuan-next/src/lib/transfer` or `chuan-next/src/services/transfer`. A zero-context diff search found zero changed `CHUNK`, `CHECKPOINT`, `HASH`, or `BUFFER` lines in those directories. This is evidence that this phase did not change transfer/checkpoint/hash/buffer constants.
- Focused inspection of `networkRoute.ts`, `connectionRouteState.ts`, `routeObserver.ts`, and their logging call site found that route state contains the route snapshot, the address-free server hint, and `routeRecommendation` (`active`, `recommended`, `reason`, and `wouldSwitch`). The snapshot contains route kind/confidence, epoch, candidate type/protocol, observation time, and optional numeric fields. Candidate RTT is accepted only when finite and nonnegative; the other typed optional numeric fields (`applicationThroughputBps` and `receiverLagBytes`) are reduced-state fields not populated by this phase's classifier and have no additional runtime validation there. `RouteShadow` publishes only `{ transportEpoch, active, recommended, reason, wouldSwitch }`.
- The focused route-state and route-shadow logging paths do not publish a raw address/IP/port/URL/room code/token/filename or a raw stats object. Candidate-pair reports are consumed inside the classifier; only the reduced snapshot is passed onward. This is a focused route-path check, not a claim that unrelated legacy application logs contain no such values.
- The full frontend test run included map-shaped selected-pair stats, malformed route hints, stale attempts/epochs, exact server-control origin validation, recommendation policy, and honest presentation. The Go test/race/vet gates covered malformed network-scope config, untrusted forwarding, authenticated hints, signaling and relay spoof-injection rejection, and the existing authentication, role, protocol, token, file-policy, and message-limit tests.

## Isolated local HTTP smoke

This smoke was recorded during the earlier foundation verification, before source HEAD `125adc4`, and was not rerun for the final-review fixes. Only services started by that earlier verification were used, and both were stopped afterward.

1. Backend: `PORT=18081 go run ./cmd`
   - Started successfully on `:18081`.
   - `GET http://127.0.0.1:18081/` -> `200`.
   - `GET /api/security-config` -> `200`, `{"password_enabled":false,"success":true}`.
   - `POST /api/create-room` with `{"type":"file_transfer"}` -> `200`, success response.
   - The same security-config request with `X-Forwarded-For: 203.0.113.77` -> `200`; this confirms ordinary HTTP handling only, not a two-party network-hint exchange.
   - Sent `SIGINT`; the server logged orderly shutdown. The smoke-created ignored `data/chuan.db` was moved to trash after the run.
2. Frontend: `cd chuan-next && npm run start -- -p 13001`
   - Started successfully on `http://localhost:13001`.
   - `GET http://127.0.0.1:13001/` -> `200` (12,242 bytes).
   - `GET http://127.0.0.1:13001/official` -> `200` (85,866 bytes).
   - Stopped with `SIGINT`.

This smoke did not attach browser DevTools, WebRTC peers, TURN infrastructure, or a public relay. It therefore does not establish transfer integrity or runtime route labels.

### Earlier controller follow-up: production/browser attempt

Before the final-review fixes, the controller rebuilt the production frontend with `GO_BACKEND_URL=http://127.0.0.1:18081`, `NEXT_PUBLIC_BACKEND_URL=http://127.0.0.1:18081`, and `NEXT_PUBLIC_WS_URL=ws://127.0.0.1:18081`. Only isolated backend port `18081` and production frontend port `13001` were started. Curl observed frontend `/` and `/official` and backend `/api/security-config` returning `200`. Both processes were stopped, `ss` found neither port listening, and the smoke-created ignored `data/chuan.db` was moved to trash. This earlier build/smoke is not counted as source-HEAD `125adc4` evidence.

The in-app browser workflow was then attempted for `http://127.0.0.1:13001/`. Runtime selection returned `No browser is available`, and troubleshooting discovery (`agent.browsers.list()`) returned `[]`. No visual or two-browser WebRTC smoke ran.

## Unavailable/manual scenarios

The following required scenarios were not run in this isolated command-line environment and remain manual/integration work with the stated setup:

| Scenario | Reason unavailable | Required future setup |
| --- | --- | --- |
| Same-LAN direct 5 MiB transfer with completion/hash and negotiated chunk-size verification | No two controlled browser peers or file-selection automation in this run | Two browser profiles/devices on one LAN, a deterministic 5 MiB fixture, and completion/hash/chunk instrumentation |
| Forced TURN transfer | No TURN server/credentials or browser media-network controls | Controlled TURN server and credentials, two browser peers, and ICE candidate-pair inspection |
| P2P failure to local relay and public-relay transfer | No controllable failure injection or paired relay clients | Two authenticated peers plus local/public relay deployments and injected P2P failure |
| Spoofed forwarding headers through a real signaling/relay pair | HTTP-only spoofed-header request cannot produce a pair hint | Trusted/untrusted proxy topology with two signaling clients; the automated server tests cover the classification logic |
| Reconnect during stats / stale-update runtime behavior | No live browser RTCPeerConnection lifecycle | Two-browser harness able to reconnect/replace peers while observing `getStats()` and route state |
| Browser visual smoke | Attempted, but runtime selection for `http://127.0.0.1:13001/` returned `No browser is available`; browser discovery returned `[]` | Connect an in-app browser instance, then use it against the isolated frontend/backend |

No claim is made here for browser smoke, forced TURN, public relay, multi-host, true two-browser transfer, file hash/completion, negotiated-chunk stability, or observed zero automatic switches. The source/test evidence is limited to the automated gates and the focused inspections above.

## Phase boundary

- Shadow recommendation only; no automatic route switch occurred.
- No transfer/checkpoint/hash/buffer constants changed.
- No raw address, room code, relay token, or filename appeared in route state/logs.
- Phase 2 may consume routeRecommendation only through the coordinated switch design.

## Follow-up observations

- Task 5 deferred two minors: prompt stopping on unexpected data-channel close, and React/core integration coverage for the observer lifecycle.
- Task 7 presentation-test minors remain: there is no explicit pure regression for `p2p-lan` with `unknown` confidence, and no component-level test preserving the pre-ready/waiting branches.
- Phase 2 remains authenticated standby relay plus coordinated idle/between-file switching with hysteresis. Phase 3 is safe/LAN-turbo buffer, ACK/window, drain, and checkpoint profiles; Phase 4 is active-file barrier/checkpoint/generation switch and failback; Phase 5 is optional 1 MiB local-relay jumbo messages and bounded hash precomputation after measurement.
