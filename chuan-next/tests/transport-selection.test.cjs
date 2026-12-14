const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

// Execute the actual hooks/callbacks with deterministic browser and hook
// primitives. This covers their wiring in addition to the pure policy tests.
class Socket {
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
  readyState = 0;
  bufferedAmount = 0;
  sent = [];
  constructor(url) { this.url = url; }
  send(data) { this.sent.push(data); queueMicrotask(() => this.peer?.onmessage?.({ data })); }
  close() { this.readyState = Socket.CLOSED; }
}
class Channel {
  readyState = 'connecting';
  bufferedAmount = 0;
  sent = [];
  open() { this.readyState = 'open'; this.onopen?.(); }
  send(data) { this.sent.push(data); queueMicrotask(() => this.peer?.onmessage?.({ data })); }
  close() { this.readyState = 'closed'; this.onclose?.(); }
}
function loader() {
  const root = path.resolve(__dirname, '../src');
  const cache = new Map();
  const context = vm.createContext({
    console: { log() {}, info() {}, warn() {}, error() {} },
    WebSocket: Socket, URLSearchParams, TextEncoder, TextDecoder, ArrayBuffer,
    Uint8Array, Blob, DOMException, queueMicrotask,
    setTimeout: callback => ({ callback }), clearTimeout: timer => { if (timer) timer.cancelled = true; },
  });
  function load(file) {
    if (!path.extname(file)) file += '.ts';
    if (cache.has(file)) return cache.get(file).exports;
    const module = { exports: {} };
    cache.set(file, module);
    const output = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const localRequire = name => {
      if (name === 'react') return {
        useRef: current => ({ current }), useCallback: fn => fn, useMemo: fn => fn(), useEffect() {},
      };
      if (name === '@/lib/config') return { getWsUrl: () => 'ws://test.invalid' };
      if (name === '@/lib/audit-report') return { reportAudit() {} };
      if (name.startsWith('@/')) return load(path.join(root, name.slice(2)));
      if (name.startsWith('.')) return load(path.resolve(path.dirname(file), name));
      throw new Error('Unexpected import: ' + name);
    };
    vm.runInContext('(function(require,module,exports){' + output + '\n})', context, { filename: file })(localRequire, module, module.exports);
    return module.exports;
  }
  return name => load(path.join(root, name));
}

function endpoint(role = 'sender') {
  const load = loader();
  const state = { transportMode: 'p2p', transferActive: false, isPeerConnected: false, error: null };
  const stateManager = {
    getState: () => state, updateState: update => Object.assign(state, update),
    setCurrentRoom: room => { state.currentRoom = room; },
    resetToInitial: () => Object.assign(state, {
      transportMode: 'p2p', transferActive: false, isPeerConnected: false, isConnecting: false, error: null,
    }),
  };
  const manager = load('hooks/connection/useWebRTCDataChannelManager').useWebRTCDataChannelManager(stateManager);
  const runtime = load('hooks/connection/connectionCoreRuntime').createConnectionCoreRuntime();
  const channel = new Channel();
  const peer = { connectionState: 'connected', sctp: { maxMessageSize: 262144 }, createDataChannel: () => channel };
  manager.createDataChannel(peer, role);
  if (role === 'receiver') peer.ondatachannel({ channel });
  const signaling = new Socket('signaling');
  signaling.readyState = Socket.OPEN;
  const attempt = runtime.signalingAttempts.begin();
  runtime.signalingAttempts.bindSocket(attempt, signaling);
  runtime.signalingAttempts.bindPeer(attempt, peer);
  runtime.wsRef.current = signaling;
  runtime.pcRef.current = peer;
  runtime.currentRoom.current = { code: 'test', role };
  runtime.relayTokenRef.current = 'test-only';
  const controller = load('hooks/connection/useRelayConnection').useRelayConnection({
    runtime, stateManager, dataChannelManager: manager,
    route: {
      isRelayCandidateReady: ws => ws.readyState === Socket.OPEN && runtime.authenticatedRelayWsRef.current === ws,
      publishAuthorizedConnectionRoute() {}, resetConnectionRoute() {},
    },
    clearPendingRelayFallback() {}, setConnectionPhase() {}, reportConnectionAudit() {},
    shutdownRelaySocket: ws => {
      if (runtime.relayConnectTimeoutRef.current) runtime.relayConnectTimeoutRef.current.cancelled = true;
      runtime.relayConnectTimeoutRef.current = null;
      manager.closeRelay(ws);
      ws.close();
      runtime.relayWsRef.current = null;
      runtime.authenticatedRelayWsRef.current = null;
    },
  });
  const received = [];
  manager.registerMessageHandler('file-transfer', message => received.push(message));
  return { load, state, stateManager, manager, runtime, channel, controller, received };
}
function admitRelay(e) {
  e.controller.connectToRelay();
  const ws = e.runtime.relayWsRef.current;
  assert(ws, 'relay candidate should be created');
  ws.readyState = Socket.OPEN;
  ws.onmessage({ data: JSON.stringify({ type: 'relay-ready', origin: 'chuan-server-control-v1', peer_connected: true, max_message_bytes: 262144 }) });
  return ws;
}
const flush = () => new Promise(resolve => setImmediate(resolve));

test('both established P2P endpoints retain delivery when activity flags differ', async () => {
  const a = endpoint(); const b = endpoint('receiver');
  a.channel.peer = b.channel; b.channel.peer = a.channel;
  a.channel.open(); b.channel.open();
  b.state.transferActive = true;
  const before = [a.manager.transportEpoch, b.manager.transportEpoch];
  a.controller.connectToRelay(); b.controller.connectToRelay();
  assert.equal(a.runtime.relayWsRef.current, null);
  assert.equal(b.runtime.relayWsRef.current, null);
  a.manager.sendMessage({ type: 'file-flow-ack', payload: {} }, 'file-transfer');
  b.manager.sendMessage({ type: 'file-request', payload: {} }, 'file-transfer');
  await flush();
  assert.equal(a.received.length, 1); assert.equal(b.received.length, 1);
  assert.deepEqual([a.manager.transportEpoch, b.manager.transportEpoch], before);
});

test('P2P remains locked after a mid-transfer disconnect and channel recreation', () => {
  const e = endpoint(); e.channel.open(); e.state.transferActive = true;
  e.channel.close(); e.state.transferActive = false;
  e.manager.cleanupChannel();
  assert.equal(e.manager.hasEstablishedP2P, true);
  e.controller.connectToRelay();
  const candidate = new Socket('late'); candidate.readyState = Socket.OPEN;
  assert.equal(e.manager.switchToRelay(candidate), false);
  assert.equal(e.runtime.relayWsRef.current, null);
  e.manager.resetTransportSelection();
  assert.equal(e.manager.canFallbackToRelay(), true, 'leaving the room permits a new initial selection');
});

test('a late relay-ready cannot take over P2P or invalidate its epoch', () => {
  const e = endpoint(); e.controller.connectToRelay();
  const ws = e.runtime.relayWsRef.current;
  const oldTimeout = e.runtime.relayConnectTimeoutRef.current;
  e.channel.open(); const epoch = e.manager.transportEpoch;
  ws.readyState = Socket.OPEN;
  ws.onmessage({ data: JSON.stringify({ type: 'relay-ready', origin: 'chuan-server-control-v1', peer_connected: true }) });
  assert.equal(ws.readyState, Socket.CLOSED);
  assert.equal(e.manager.transportEpoch, epoch);
  oldTimeout.callback();
  assert.equal(e.state.error, null);
  assert.equal(e.state.isPeerConnected, true);
});

test('WS still works when initial P2P fails; late P2P open cannot replace WS during transfer', async () => {
  const a = endpoint(); const b = endpoint('receiver');
  const aw = admitRelay(a); const bw = admitRelay(b); aw.peer = bw; bw.peer = aw;
  a.state.transferActive = b.state.transferActive = true;
  const epoch = a.manager.transportEpoch;
  a.channel.open(); b.channel.open();
  assert.equal(a.manager.transportEpoch, epoch);
  assert.equal(a.state.transportMode, 'relay');
  assert.equal(a.manager.sendMessage({ type: 'file-request', payload: {} }, 'file-transfer'), true);
  await flush();
  assert.equal(b.received.length, 1);
});

test('media rooms and active transfers refuse both relay requests and direct admission', () => {
  for (const guard of ['media', 'transfer']) {
    const e = endpoint();
    if (guard === 'media') e.manager.setRelayFallbackAllowed(false);
    else e.state.transferActive = true;
    e.controller.connectToRelay();
    const ws = new Socket('candidate'); ws.readyState = Socket.OPEN;
    assert.equal(e.manager.switchToRelay(ws), false);
    assert.equal(e.runtime.relayWsRef.current, null);
  }
});

for (const allowed of [true, false]) test(`late relay consent (${allowed}) cannot disrupt established P2P`, async () => {
  const e = endpoint();
  let resolve;
  e.runtime.relayFallbackInterceptorRef.current = () => new Promise(done => { resolve = done; });
  const initiator = e.load('hooks/connection/useRelayFallbackInitiator').useRelayFallbackInitiator({
    runtime: e.runtime, stateManager: e.stateManager,
    canFallbackToRelay: e.manager.canFallbackToRelay, connectToRelay: e.controller.connectToRelay,
    clearPendingRelayFallback() {}, reportConnectionAudit() {},
  });
  initiator.initiateRelayFallback();
  const notifications = e.runtime.wsRef.current.sent.length;
  e.channel.open(); resolve(allowed); await flush();
  assert.equal(e.runtime.relayWsRef.current, null);
  assert.equal(e.runtime.relayRequestSent.current, false);
  assert.equal(e.runtime.p2pFailureHandled.current, false);
  assert.equal(e.runtime.wsRef.current.sent.length, notifications);
});

test('actual core retry keeps the room P2P lock; only explicit disconnect resets it', async () => {
  const e = endpoint();
  const core = e.load('hooks/connection/useWebRTCConnectionCore').useWebRTCConnectionCore(
    e.stateManager, e.manager,
    { setPeerConnection() {}, setWebSocket() {} },
    e.state,
  );
  const openSignaling = async pending => {
    const ws = core.getWebSocket();
    ws.readyState = Socket.OPEN;
    ws.onopen();
    await pending;
  };
  await openSignaling(core.connect('same-room', 'sender'));
  const channel = new Channel();
  e.manager.createDataChannel({ createDataChannel: () => channel }, 'sender');
  channel.open();
  e.state.transferActive = true;
  channel.close();
  await openSignaling(core.retry());
  assert.equal(e.manager.hasEstablishedP2P, true);
  assert.equal(e.manager.canFallbackToRelay(), false);
  let notified = false;
  core.setP2PFailedNotify(() => { notified = true; });
  for (const type of ['relay-request', 'p2p-fallback-notify', 'p2p-failed']) {
    await core.getWebSocket().onmessage({ data: JSON.stringify({ type }) });
  }
  assert.equal(notified, false, 'Obsolete peer fallback notifications reached the UI');
  assert.equal(e.state.transportMode, 'p2p');
  core.disconnect();
  assert.equal(e.manager.hasEstablishedP2P, false);
  assert.equal(e.manager.canFallbackToRelay(), true);
});
