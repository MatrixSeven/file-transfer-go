# Adaptive routing foundation: release verification

Verified on 2026-08-17 in `/home/seven/self/chuan/.worktrees/adaptive-routing-foundation` at source HEAD `f40c03b` (`fix: satisfy route observer lint gate`).

Environment: Linux amd64; Go `go1.26.5-X:nodwarf5`; Node `v26.5.1`; npm `12.0.2`; Next.js `15.4.4`.

## Automated release gates

The commands below were run sequentially. Every command exited `0`.

| Area | Command | Result |
| --- | --- | --- |
| Go test | `go test ./... -count=1` | `0`; 3 tested packages passed (`cmd`, `internal/handlers`, `internal/services`); 3 packages reported `[no test files]` |
| Go race | `go test -race ./... -count=1` | `0`; the same 3 tested packages passed; 3 packages reported `[no test files]` |
| Go vet | `go vet ./...` | `0`; no diagnostics |
| Frontend test | `cd chuan-next && npm test` | `0`; tests `347`, suites `45`, pass `347`, fail `0`, cancelled `0`, skipped `0`, todo `0` |
| TypeScript | `cd chuan-next && npx tsc --noEmit` | `0`; no TypeScript diagnostics |
| Frontend lint | `cd chuan-next && npm run lint` | `0`; no lint errors |
| Production build | `cd chuan-next && npm run build` | `0`; compile, type/lint stage, static generation (17/17), and build trace collection completed |

Non-fatal, pre-existing tool output was retained as warnings rather than failures: Node emitted `MODULE_TYPELESS_PACKAGE_JSON` during tests; the test suite intentionally exercises and logs `StreamFileWriter` error paths; lint/build reported the existing multiple-lockfile selection plus existing application/component/hook lint warnings; build also emitted Node's `DEP0205` deprecation warning. None produced a failing exit code, and the full frontend suite ended at 347/347 passing.

## Scope and privacy checks

- Before verification, `git status --short` and `git diff --cached --name-only` were empty; `git diff --check` was clean.
- The adaptive-routing range `fc222f9..f40c03b` has no changed files under `chuan-next/src/lib/transfer` or `chuan-next/src/services/transfer`. A zero-context diff search found zero changed `CHUNK`, `CHECKPOINT`, `HASH`, or `BUFFER` lines in those directories. This is evidence that this phase did not change transfer/checkpoint/hash/buffer constants.
- Focused inspection of `networkRoute.ts`, `connectionRouteState.ts`, `routeObserver.ts`, and their logging call site found that route state consists only of route kind/confidence, epoch, candidate type/protocol, bounded numeric measurements, observation time, and the address-free server hint. `RouteShadow` publishes only `{ transportEpoch, active, recommended, reason, wouldSwitch }`.
- The focused route-state and route-shadow logging paths do not publish a raw address/IP/port/URL/room code/token/filename or a raw stats object. Candidate-pair reports are consumed inside the classifier; only the reduced snapshot is passed onward. This is a focused route-path check, not a claim that unrelated legacy application logs contain no such values.
- The full frontend test run included route tests for malformed config, untrusted forwarding, authenticated hints, selected-pair classification, stale attempts/epochs, recommendation policy, and honest presentation; the Go test/race/vet gates covered the server implementation.

## Isolated local HTTP smoke

Only services started by this verification were used, and both were stopped afterward.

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

### Controller follow-up: production/browser attempt

The controller rebuilt the same production frontend with `GO_BACKEND_URL=http://127.0.0.1:18081`, `NEXT_PUBLIC_BACKEND_URL=http://127.0.0.1:18081`, and `NEXT_PUBLIC_WS_URL=ws://127.0.0.1:18081`; `npm run build` exited `0` with the same non-fatal warnings recorded above. Only isolated backend port `18081` and production frontend port `13001` were started. Curl observed frontend `/` and `/official` and backend `/api/security-config` returning `200`. Both processes were stopped, `ss` found neither port listening, and the smoke-created ignored `data/chuan.db` was moved to trash.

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
- Task 7 presentation-test minor remains: presentation coverage is pure mapper-level; browser/component integration coverage is still deferred.
- Phase 2 remains authenticated standby relay plus coordinated idle/between-file switching with hysteresis. Phase 3 is safe/LAN-turbo buffer, ACK/window, drain, and checkpoint profiles; Phase 4 is active-file barrier/checkpoint/generation switch and failback; Phase 5 is optional 1 MiB local-relay jumbo messages and bounded hash precomputation after measurement.
