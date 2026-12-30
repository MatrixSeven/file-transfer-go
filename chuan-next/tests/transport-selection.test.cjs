const assert = require('node:assert/strict');
const { getEventListeners } = require('node:events');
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
class Channel extends EventTarget {
  readyState = 'connecting';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  sent = [];
  open() { this.readyState = 'open'; this.onopen?.(); }
  send(data) { this.sent.push(data); queueMicrotask(() => this.peer?.onmessage?.({ data })); }
  close() { this.readyState = 'closed'; this.onclose?.(); }
}
function loader(timers, posts, hooks = {}) {
  const root = path.resolve(__dirname, '../src');
  const cache = new Map();
  const context = vm.createContext({
    console: { log() {}, info() {}, warn() {}, error() {} },
    WebSocket: Socket, URLSearchParams, TextEncoder, TextDecoder, ArrayBuffer,
    RTCPeerConnection: class { close() {} },
    Uint8Array, Blob, DOMException, AbortController, queueMicrotask,
    setInterval(callback, delay) {
      const timer = { callback, delay, interval: true };
      timers.push(timer);
      return timer;
    },
    clearInterval: timer => { if (timer) timer.cancelled = true; },
    setTimeout(callback, delay) {
      const timer = { callback, delay };
      timers.push(timer);
      return timer;
    },
    fetch: async (url, options) => {
      if (options?.method === 'POST') posts.push({ url, options });
      return { ok: true, json: async () => ({ success: true, servers: [] }) };
    },
    clearTimeout: timer => { if (timer) timer.cancelled = true; },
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
        ...hooks,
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

const ready = ws => ws.onmessage({ data: JSON.stringify({
  type: 'session-ready', origin: 'chuan-server-control-v1',
  payload: { protocolVersion: 2, relayToken: 'fixture' },
}) });

function endpoint(role = 'sender') {
  const timers = [], posts = [];
  const load = loader(timers, posts);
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
    clearPendingRelayFallback() {}, setConnectionPhase(phase) { state.connectionPhase = phase; }, reportConnectionAudit() {},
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
  return { load, state, stateManager, manager, runtime, channel, controller, received, timers, posts };
}
function admitRelay(e, peerConnected = true) {
  e.controller.connectToRelay();
  const ws = e.runtime.relayWsRef.current;
  assert(ws, 'relay candidate should be created');
  ws.readyState = Socket.OPEN;
  ws.onmessage({ data: JSON.stringify({ type: 'relay-ready', origin: 'chuan-server-control-v1', peer_connected: peerConnected, max_message_bytes: 262144 }) });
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

test('authenticated relay waits past the handshake deadline for consent and ignores stale timers during transfer', async () => {
  const a = endpoint();
  const ws = admitRelay(a, false);
  const handshake = a.timers.find(timer => timer.delay === 10_000);
  const waiting = a.runtime.relayConnectTimeoutRef.current;
  assert.equal(handshake.cancelled, true);
  assert.equal(waiting.delay, 60_000);
  for (const timer of a.timers) if (!timer.cancelled && timer.delay <= 12_000) timer.callback();
  assert.equal(ws.readyState, Socket.OPEN);
  assert.equal(a.state.connectionPhase, 'relay-waiting-peer');
  assert.equal(a.state.isPeerConnected, false);

  const b = endpoint('receiver');
  ws.peer = admitRelay(b);
  ws.onmessage({ data: JSON.stringify({ type: 'relay-peer-joined', origin: 'chuan-server-control-v1' }) });
  assert.equal(waiting.cancelled, true);
  assert.equal(a.state.isPeerConnected, true);
  a.state.transferActive = true;
  const epoch = a.manager.transportEpoch;
  handshake.callback();
  waiting.callback();
  assert.equal(a.manager.transportEpoch, epoch);
  assert.equal(a.state.connectionPhase, 'relay-ready');
  assert.equal(a.runtime.wsRef.current.sent.length, 0);
  assert.equal(a.manager.sendMessage({ type: 'file-flow-ack', payload: {} }, 'file-transfer'), true);
  await flush();
  assert.equal(b.received.length, 1);
});

test('an authenticated relay releases its slot if the peer never joins', () => {
  const e = endpoint();
  const ws = admitRelay(e, false);
  const waiting = e.runtime.relayConnectTimeoutRef.current;
  assert.equal(waiting.delay, 60_000);
  waiting.callback();
  assert.equal(ws.readyState, Socket.CLOSED);
  assert.equal(e.runtime.relayWsRef.current, null);
  assert.equal(e.state.isConnecting, false);
  assert.equal(e.state.canRetry, true);
  assert.deepEqual(e.runtime.wsRef.current.sent.map(data => JSON.parse(data)), [
    { type: 'p2p-failed', payload: { reason: 'relay_timeout' } },
  ]);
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
  assert.equal(e.runtime.pendingRelayDecision.current, null);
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
    await ready(ws);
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

test('room activity requires sends or resume work in the current transport epoch', () => {
  const e = endpoint();
  e.state.transferActive = true;
  assert.equal(e.manager.sendData(new ArrayBuffer(1)), false);
  assert.equal(e.manager.takeRoomActivity(), false);
  e.channel.open();
  assert.equal(e.manager.takeRoomActivity(), false);
  assert.equal(e.manager.sendMessage({ type: 'chat-text', payload: {} }, 'text-transfer'), true);
  assert.equal(e.manager.takeRoomActivity(), true);
  assert.equal(e.manager.takeRoomActivity(), false);
  assert.equal(e.manager.sendData(new ArrayBuffer(8)), true);
  assert.equal(e.manager.takeRoomActivity(), true);
  const epoch = e.manager.transportEpoch;
  e.manager.noteResumeProgress(epoch);
  assert.equal(e.manager.takeRoomActivity(), true);
  e.manager.sendData(new ArrayBuffer(8));
  e.manager.cleanupChannel();
  e.manager.noteResumeProgress(epoch);
  assert.equal(e.manager.takeRoomActivity(), false);
});

test('single-peer timeout retires only the current room and cannot kill a later connection', async () => {
  const e = endpoint();
  const core = e.load('hooks/connection/useWebRTCConnectionCore').useWebRTCConnectionCore(
    e.stateManager, e.manager, { setPeerConnection() {}, setWebSocket() {} }, e.state,
  );
  const open = async code => {
    const pending = core.connect(code, 'sender');
    const ws = core.getWebSocket();
    ws.readyState = Socket.OPEN;
    ws.onopen();
    await ready(ws);
    await pending;
    return ws;
  };
  const oldClose = (await open('first')).onclose;
  const current = await open('second');
  oldClose({ code: 4004 });
  assert.equal(core.getWebSocket(), current);
  current.onclose({ code: 4004 });
  assert.equal(core.getWebSocket(), null);
  assert.equal(e.state.closedRoomCode, 'second');
  assert.equal(e.state.canRetry, false);
  assert.equal(e.state.error, '房间超时已清理');
});

async function connectedSender() {
  const e = endpoint();
  const core = e.load('hooks/connection/useWebRTCConnectionCore').useWebRTCConnectionCore(
    e.stateManager, e.manager, { setPeerConnection() {}, setWebSocket() {} }, e.state,
  );
  const open = () => {
    const ws = core.getWebSocket();
    ws.readyState = Socket.OPEN;
    ws.onopen();
    return ws;
  };
  const message = (ws, data) => ws.onmessage({
    data: JSON.stringify({ origin: 'chuan-server-control-v1', ...data }),
  });
  const accept = ws => message(ws, {
    type: 'session-ready', payload: { protocolVersion: 2, relayToken: 'relay', resumeToken: 'private-token' },
  });
  const pending = core.connect('room', 'sender');
  const first = open();
  await accept(first);
  await pending;
  return { ...e, core, first, open, accept, message };
}

test('a waiting sender gets a terminal timeout instead of automatically reopening the room', async () => {
  const e = await connectedSender();
  await e.message(e.first, { type: 'disconnection', payload: { role: 'receiver', reconnecting: true } });
  assert.match(e.state.error, /接收方已断线.*30 分钟/);
  assert.equal(e.load('hooks/connection/connectionPolicy').SENDER_RECONNECT_WINDOW_MS, 30 * 60_000);
  e.first.onclose({ code: 4004 });
  assert.equal(e.core.getWebSocket(), null);
  assert.equal(e.core.getCurrentRoom(), null);
  assert.equal(e.state.error, '房间超时已清理');
  assert.equal(e.state.canRetry, false);
});

test('sender authenticates automatic retries and waits for registration before publishing online', async () => {
  const e = await connectedSender();
  e.first.onclose({ code: 1006 });
  assert.equal(e.state.isConnected, false);
  assert.equal(e.timers.at(-1).delay, 1000);
  e.timers.at(-1).callback();
  const retry = e.open();
  assert.match(retry.url, /resume=1/);
  assert.doesNotMatch(retry.url, /private-token/);
  assert.deepEqual(JSON.parse(retry.sent[0]), { type: 'sender-resume', token: 'private-token' });
  assert.equal(e.state.isConnected, false);
  await e.message(retry, { type: 'error', code: 'role-occupied' });
  assert.equal(e.timers.at(-1).delay, 2000);
  e.timers.at(-1).callback();
  const current = e.open();
  await e.accept(current);
  assert.equal(e.state.isConnected, true);
  e.core.disconnect(true);
  assert.equal(JSON.parse(current.sent.at(-1)).type, 'room-close');
  assert.equal(e.posts.length, 0);
});

test('sender cancellation during retry retires the timer and closes only its own room', async () => {
  const e = await connectedSender();
  e.first.onclose({ code: 1006 });
  const timer = e.timers.at(-1);
  e.core.disconnect(true);
  assert.equal(timer.cancelled, true);
  timer.callback();
  assert.equal(e.core.getWebSocket(), null);
  assert.equal(e.posts.length, 1);
  assert.equal(e.posts[0].url, '/api/close-room');
  assert.deepEqual(JSON.parse(e.posts[0].options.body), { code: 'room', resumeToken: 'private-token' });
});

test('a released room ends automatic retries', async () => {
  const e = await connectedSender();
  e.first.onclose({ code: 1006 });
  e.timers.at(-1).callback();
  await e.message(e.open(), { type: 'error', code: 'room-not-found', error: '房间不存在或已过期' });
  assert.equal(e.core.getCurrentRoom(), null);
  assert.equal(e.state.closedRoomCode, 'room');
  assert.equal(e.state.canRetry, false);
});

function receiverSession() {
  const e = endpoint('receiver');
  const core = e.load('hooks/connection/useWebRTCConnectionCore').useWebRTCConnectionCore(
    e.stateManager, e.manager, { setPeerConnection() {}, setWebSocket() {} }, e.state,
  );
  const open = () => {
    const pending = core.connect('room', 'receiver');
    const ws = core.getWebSocket();
    ws.readyState = Socket.OPEN;
    ws.onopen();
    return { pending, ws };
  };
  return { ...e, core, open };
}

async function pendingFallback() {
  const e = receiverSession();
  const { pending, ws } = e.open();
  await ready(ws);
  await pending;
  const signal = (type, payload) => ws.onmessage({
    data: JSON.stringify({ type, payload, origin: 'chuan-server-control-v1' }),
  });
  await signal('peer-joined', { role: 'sender' });
  assert(e.core.getPeerConnection());
  let decide, prompts = 0;
  e.core.setRelayFallbackInterceptor(() => new Promise(resolve => {
    prompts++;
    decide = resolve;
  }));
  return {
    ...e, signal, prompts: () => prompts, decide: async value => { decide(value); await flush(); },
    sent: () => ws.sent.map(raw => JSON.parse(raw).type),
    failLocal: () => e.timers.find(t => !t.cancelled && t.delay === 15000).callback(),
  };
}

for (const allowed of [true, false]) test(`peer relay requests honor local consent (${allowed}) without echo`, async () => {
  const e = await pendingFallback();
  await e.signal('p2p-fallback-notify');
  assert.notEqual(e.state.connectionPhase, 'relay-connecting');
  await e.signal('relay-request');
  await e.signal('relay-request');
  assert.equal(e.prompts(), 1);
  assert.notEqual(e.state.connectionPhase, 'relay-connecting');
  await e.decide(allowed);
  await e.signal('relay-request');
  assert.equal(e.prompts(), 1);
  assert.equal(e.state.connectionPhase === 'relay-connecting', allowed);
  assert(!e.sent().includes('relay-request'));
});

for (const crossed of [false, true]) test(`one local relay decision for competing failures (crossed=${crossed})`, async () => {
  const e = await pendingFallback();
  e.failLocal();
  e.failLocal();
  if (crossed) await e.signal('relay-request');
  assert.equal(e.prompts(), 1);
  assert.notEqual(e.state.connectionPhase, 'relay-connecting');
  await e.decide(true);
  assert.equal(e.state.connectionPhase, 'relay-connecting');
  assert.equal(e.sent().filter(t => t === 'relay-request').length, crossed ? 0 : 1);
});

for (const event of ['disconnection', 'cleanup', 'timeout']) test(`${event} silently dismisses the previous peer's relay dialog`, async () => {
  const e = await pendingFallback();
  let dialog, decision, cancelled = false;
  const { useRelayFallbackPolicy } = loader([], [], {
    useEffect: effect => effect(),
    useState(initial) {
      dialog = initial;
      return [initial, next => { dialog = typeof next === 'function' ? next(dialog) : next; }];
    },
  })('hooks/connection/useRelayFallbackPolicy');
  useRelayFallbackPolicy({
    connection: {
      ...e.core, isPeerConnected: false,
      setRelayFallbackInterceptor: decide => e.core.setRelayFallbackInterceptor(() => (decision = decide())),
    },
    features: { relay_enabled: true }, config: { relay_auto_fallback: 'false' },
    onCancelled: () => { cancelled = true; },
  });
  await e.signal('relay-request');
  assert.equal(dialog.open, true);
  if (event === 'disconnection') await e.signal(event, { reconnecting: true });
  else if (event === 'timeout') {
    await e.signal('p2p-failed', { reason: 'relay_timeout' });
    assert.equal(e.state.canRetry, true);
    assert.match(e.state.error, /超时/);
    assert.equal(e.core.getWebSocket().readyState, Socket.OPEN);
  } else e.core.disconnect();
  assert.equal(dialog.open, false);
  assert.equal(await decision, false);
  await flush();
  assert.equal(cancelled, false);
  assert(!e.sent().includes('p2p-failed'));
});

test('a peer refusal invalidates the pending relay decision', async () => {
  const e = await pendingFallback();
  e.failLocal();
  await e.signal('p2p-failed');
  await e.decide(true);
  await e.signal('relay-request');
  assert.notEqual(e.state.connectionPhase, 'relay-connecting');
  assert(!e.sent().includes('relay-request'));
});

test('peer relay requests require a policy and an idle transport', async () => {
  const e = await pendingFallback();
  e.state.transferActive = true;
  await e.signal('relay-request');
  assert.equal(e.prompts(), 0);
  e.state.transferActive = false;
  e.core.setRelayFallbackInterceptor(null);
  await e.signal('relay-request');
  assert.notEqual(e.state.connectionPhase, 'relay-connecting');
});

test('a late agreement to a peer request cannot take over P2P', async () => {
  const e = await pendingFallback();
  await e.signal('relay-request');
  const channel = new Channel();
  e.core.getPeerConnection().ondatachannel({ channel });
  channel.open();
  assert.equal(e.manager.hasEstablishedP2P, true);
  await e.decide(true);
  assert.notEqual(e.state.connectionPhase, 'relay-connecting');
  assert(!e.sent().includes('relay-request'));
});

test('only session-ready admits a receiver, server rejection survives socket close', async () => {
  const e = receiverSession();
  const { pending, ws } = e.open();
  assert.equal(e.state.isConnecting, true);
  assert.equal(e.state.isConnected, false);
  const rejected = assert.rejects(pending, /房间已过期/);
  const close = ws.onclose;
  await ws.onmessage({ data: JSON.stringify({ type:'error', origin:'chuan-server-control-v1',
    code:'room-expired', error:'房间已过期' }) });
  close({ code:1006 });
  await rejected;
  assert.equal(e.state.error, '房间已过期');
  assert.equal(e.state.isConnected, false);
  assert.equal(e.state.isConnecting, false);
  assert.equal(e.state.isWebSocketConnected, false);
});

test('loss before catalog delivery clears all flags and permits rejoining', async () => {
  for (const code of [1000, 1006]) {
    const e = receiverSession();
    const { pending, ws } = e.open();
    await ready(ws);
    await pending;
    const close = ws.onclose;
    close({ code });
    for (const key of ['isConnected','isWebSocketConnected','isPeerConnected','isConnecting']) {
      assert.equal(e.state[key], false, key);
    }
    assert.equal(e.state.canRetry, true);
    const next = e.open();
    await ready(next.ws);
    await next.pending;
    close({code:1006});
    assert.equal(e.state.isConnected, true);
    assert.equal(e.state.error, null);
  }
});

test('a usable receiver data channel survives signaling loss without changing its epoch', async () => {
  const e = receiverSession();
  const { pending, ws } = e.open();
  await ready(ws);
  await pending;
  const channel = new Channel();
  const pc = { connectionState: 'connected' };
  e.manager.createDataChannel(pc, 'receiver');
  pc.ondatachannel({channel});
  channel.open();
  e.state.transferActive = true;
  const epoch = e.manager.transportEpoch;
  ws.onclose({code:1006});
  assert.equal(e.state.isWebSocketConnected,false);
  assert.equal(e.state.isConnected,true);
  assert.equal(e.state.isPeerConnected,true);
  assert.equal(e.state.error,null);
  assert.equal(e.state.transferActive,true);
  assert.equal(e.manager.transportEpoch,epoch);
  assert.equal(e.manager.sendData(new ArrayBuffer(8),epoch),true);
  channel.close();
  assert.equal(e.state.isConnected,false);
  assert.equal(e.state.isPeerConnected,false);
  assert.equal(e.state.canRetry,true);
});

test('admission timeout invalidates late session-ready and leaves the next attempt usable', async () => {
  const e = receiverSession();
  const { ws, pending } = e.open();
  const late = ws.onmessage;
  const rejected = assert.rejects(pending, /超时/);
  e.timers.at(-1).callback();
  await rejected;
  assert.equal(e.state.isConnected, false);
  assert.equal(e.state.isConnecting, false);
  assert.equal(e.state.canRetry, true);
  const retry = e.open();
  await ready({ onmessage: late });
  assert.equal(e.state.isConnected, false);
  await ready(retry.ws);
  await retry.pending;
  assert.equal(e.state.isConnected, true);
  assert.equal(e.state.canRetry, false);
});

test('protocol mismatch and invalid session-ready reject registration without reporting online', async () => {
  for (const [message, expected] of [
    [{ type: 'error', code: 'protocol-version-mismatch' }, /协议版本不一致/],
    [{ type: 'session-ready', payload: { protocolVersion: 2 } }, /凭据无效/],
  ]) {
    const e = receiverSession();
    const { ws, pending } = e.open();
    const rejected = assert.rejects(pending, expected);
    await ws.onmessage({ data: JSON.stringify({ ...message, origin: 'chuan-server-control-v1' }) });
    await rejected;
    assert.equal(e.state.isConnected, false);
    assert.equal(e.state.isWebSocketConnected, false);
    assert.match(e.state.error, expected);
  }
});

for (const route of ['p2p', 'relay']) test(`${route} tracks only bytes queued through the captured message`, () => {
  const e = endpoint();
  const absent = e.manager.captureBufferedSend();
  if (route === 'p2p') e.channel.open();
  const transport = route === 'p2p' ? e.channel : admitRelay(e);
  transport.send = data => { transport.bufferedAmount += Buffer.byteLength(data); };
  const epoch = e.manager.transportEpoch;
  assert(e.manager.sendData(new ArrayBuffer(1024), epoch));
  assert(e.manager.sendMessage({ type: 'file-complete', payload: {} }, 'file-transfer', epoch));
  const first = e.manager.captureBufferedSend();
  const size = transport.bufferedAmount;
  assert(size > 1024);
  assert.equal(absent(), 0);
  assert.equal(first(), size);

  transport.bufferedAmount -= 512;
  assert(e.manager.sendData(new ArrayBuffer(4096), epoch));
  assert(e.manager.sendMessage({ type: 'chat-text', payload: { text: '继续📁' } }, 'text-transfer', epoch));
  const second = e.manager.captureBufferedSend();
  assert.equal(first(), size - 512);
  assert.equal(second(), transport.bufferedAmount);
  transport.send = () => { throw new DOMException('send queue is full', 'OperationError'); };
  let queueFull = false;
  assert.equal(e.manager.sendData(new ArrayBuffer(128), epoch, () => { queueFull = true; }), false);
  assert.equal(queueFull, true);
  assert.equal(e.manager.sendMessage({ type: 'file-complete', payload: {} }), false);
  assert.equal(first(), size - 512);
  transport.bufferedAmount -= size;
  assert.equal(first(), 0);
  assert(second() > 0);

  if (route === 'p2p') e.manager.cleanupChannel();
  else e.manager.closeRelay(transport);
  const next = new Channel();
  e.manager.createDataChannel({ createDataChannel: () => next }, 'sender');
  next.open();
  next.bufferedAmount = 8192;
  assert.equal(second(), 0);
  assert.equal(e.manager.captureBufferedSend()(), 8192);
});

test('P2P wakes concurrent senders at their own thresholds without a timer tick', async () => {
  const { manager, channel } = endpoint();
  channel.open();
  channel.bufferedAmount = 12;
  const drain = threshold => manager.waitForBufferDrain(threshold, manager.transportEpoch);
  const file = drain(8);
  const control = drain(2);
  const otherFile = drain(8);
  const notify = () => channel.dispatchEvent(new Event('bufferedamountlow'));
  const listeners = () => getEventListeners(channel, 'bufferedamountlow').length;
  assert.equal(channel.bufferedAmountLowThreshold, 8);
  notify(); // A queued event may arrive after another send refills the buffer.
  assert.equal(listeners(), 3);
  channel.bufferedAmount = 8;
  notify();
  await Promise.all([file, otherFile]);
  assert.equal(channel.bufferedAmountLowThreshold, 2);
  assert.equal(listeners(), 1);
  channel.bufferedAmount = 0;
  notify();
  await control;
  assert.equal(listeners(), 0);
  assert.equal(channel.bufferedAmountLowThreshold, 0);
});

test('P2P releases drain listeners on timeout and channel replacement', async () => {
  const { manager, channel, timers } = endpoint();
  channel.open();
  channel.bufferedAmount = 12;
  const timedOut = manager.waitForBufferDrain(8);
  timers.findLast(t => !t.interval && !t.cancelled && t.delay === 5000).callback();
  await assert.rejects(timedOut, { code: 'buffer-drain-timeout' });
  assert.equal(getEventListeners(channel, 'bufferedamountlow').length, 0);

  const pending = manager.waitForBufferDrain(8);
  manager.createDataChannel({ createDataChannel: () => new Channel() }, 'sender');
  await assert.rejects(pending, { code: 'transport-changed' });
  assert.equal(getEventListeners(channel, 'bufferedamountlow').length, 0);
});

test('P2P cancellation re-arms the next threshold and close removes the last listener', async () => {
  const { manager, channel } = endpoint();
  channel.open();
  channel.bufferedAmount = 12;
  const cancel = new AbortController();
  const control = manager.waitForBufferDrain(2);
  const file = manager.waitForBufferDrain(8, manager.transportEpoch, {
    idleTimeoutMs: 30000, signal: cancel.signal,
  });
  cancel.abort(new Error('cancelled'));
  await assert.rejects(file, /cancelled/);
  assert.equal(channel.bufferedAmountLowThreshold, 2);
  channel.close();
  await assert.rejects(control, { code: 'channel-closed' });
  assert.equal(getEventListeners(channel, 'bufferedamountlow').length, 0);
});

for (const route of ['p2p', 'relay']) test(`${route} drains the actual selected queue and stops on cancellation`, async () => {
  const e = endpoint();
  if (route === 'p2p') e.channel.open();
  const transport = route === 'p2p' ? e.channel : admitRelay(e);
  const cancel = new AbortController();
  const drain = () => e.manager.waitForBufferDrain(0, e.manager.transportEpoch, {
    idleTimeoutMs: 30000, signal: cancel.signal,
  });
  const active = () => e.timers.filter(t => !t.cancelled && t.delay === 30000);
  transport.bufferedAmount = 8 * 1024 * 1024;
  const promise = drain();
  const deadline = active().at(-1);
  const poll = e.timers.find(t => t.interval && !t.cancelled && t.delay === 50);
  transport.bufferedAmount /= 2;
  poll.callback();
  assert.equal(deadline.cancelled, true);
  transport.bufferedAmount = 0;
  poll.callback();
  await promise;
  assert(poll.cancelled);
  transport.bufferedAmount = 256;
  const next = drain();
  cancel.abort(new Error('file cancelled'));
  await assert.rejects(next, /file cancelled/);
  assert.equal(active().length, 0);
});

test('administrator close retires an active P2P channel instead of reconnecting', async () => {
  const e = await connectedSender();
  const channel = new Channel();
  e.manager.createDataChannel({ createDataChannel: () => channel }, 'sender');
  channel.open();
  e.state.transferActive = true;
  const epoch = e.manager.transportEpoch;
  assert(e.manager.sendData(new ArrayBuffer(8), epoch));
  channel.bufferedAmount = 1024;
  const drain = e.manager.waitForBufferDrain(0, epoch, {
    idleTimeoutMs: 30000, signal: new AbortController().signal,
  });
  e.first.onclose({ code: 4003 });
  await assert.rejects(drain);
  assert.equal(e.manager.sendData(new ArrayBuffer(8), epoch), false);
  assert.equal(e.core.getWebSocket(), null);
  assert.equal(e.state.canRetry, false);
  assert.equal(e.state.closedRoomCode, 'room');
  assert.match(e.state.error, /管理员已关闭/);
});
