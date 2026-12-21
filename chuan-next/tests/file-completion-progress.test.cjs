const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { webcrypto } = require('node:crypto');

// Real hooks and components, deterministic React lifecycle and browser primitives.
function harness(overrides = {}) {
  const root = path.resolve(__dirname, '../src');
  const cache = new Map();
  const effects = [];
  const timers = new Set();
  const refs = [];
  let now = 0;
  const react = {
    ...React,
    useState: initial => {
      let value = typeof initial === 'function' ? initial() : initial;
      return [value, update => { value = typeof update === 'function' ? update(value) : update; }];
    },
    useRef: current => { const ref = { current }; refs.push(ref); return ref; },
    useMemo: fn => fn(), useCallback: fn => fn,
    useEffect: fn => { effects.push(fn); },
  };
  const context = vm.createContext({
    performance: { now: () => now },
    console: { log() {}, info() {}, warn() {}, error() {} },
    File, Blob, Uint8Array, ArrayBuffer, DataView, TextEncoder, TextDecoder,
    crypto: webcrypto, AbortController, localStorage: { getItem: () => '' },
    setTimeout: (callback, delay) => {
      const timer = { callback, delay };
      timers.add(timer);
      return timer;
    }, clearTimeout: timer => timers.delete(timer),
    setInterval: callback => ({ callback }), clearInterval() {},
  });
  function load(relative) {
    let file = path.isAbsolute(relative) ? relative : path.join(root, relative);
    if (!path.extname(file)) file += fs.existsSync(file + '.ts') ? '.ts' : '.tsx';
    if (cache.has(file)) return cache.get(file).exports;
    const module = { exports: {} };
    cache.set(file, module);
    const output = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
    }).outputText;
    const localRequire = name => {
      if (Object.hasOwn(overrides, name)) return overrides[name];
      if (name === 'react') return react;
      if (name === '@/lib/audit-report') return { reportAudit() {} };
      if (name === '@/components/ConnectionStatus') return { ConnectionStatus: () => null };
      if (name === '@/components/RoomInfoDisplay') return { __esModule: true, default: () => null };
      if (name === '@/components/ui/button') return { Button: ({ children }) => React.createElement('button', null, children) };
      if (name.startsWith('@/')) return load(name.slice(2));
      if (name.startsWith('.')) return load(path.resolve(path.dirname(file), name));
      return require(name);
    };
    vm.runInContext('(function(require,module,exports){' + output + '\n})', context, { filename: file })(localRequire, module, module.exports);
    return module.exports;
  }
  const tick = delay => {
    let fired = 0;
    for (const timer of [...timers]) if (timer.delay === delay && timers.delete(timer)) {
      timer.callback();
      fired++;
    }
    return fired;
  };
  return { load, refs, timers, tick, setNow: ms => { now = ms; }, useWallClock: () => { context.Date = { now: () => now }; }, flushEffects: () => { for (const effect of effects.splice(0)) effect(); } };
}

function fixture({ size = 729.5 * 1024 * 1024, streamed = true, close = async () => {}, persist = async () => {}, cleanup = async () => {}, notify = true } = {}) {
  const h = harness();
  const wire = [];
  const reports = [];
  let messageHandler;
  const connection = {
    transportEpoch: 1, isConnected: true, isPeerConnected: true, error: null,
    currentRoom: { code: 'test', role: 'receiver' },
    getChannelState: () => 'open', setTransferActivity() {},
    reportProgress: report => reports.push(report),
    sendMessage: message => { wire.push(message); return notify; },
    registerMessageHandler: (_, handler) => { messageHandler = handler; return () => {}; },
    registerDataHandler: () => () => {},
  };
  const business = h.load('hooks/file-transfer/useFileTransferBusiness').useFileTransferBusiness(connection);
  h.flushEffects();
  const runtime = h.refs.find(ref => ref.current?.receivingFiles)?.current;
  assert(runtime, 'Missing real receive runtime');
  const metadata = {
    protocolVersion: 2, id: 'archive', name: 'driver.zip', type: 'application/zip', size,
    chunkSize: 60 * 1024, totalChunks: Math.ceil(size / (60 * 1024)),
    startChunk: 0, startBytes: 0, startIntegrityHash: '0'.repeat(64), resume: false, awaitingCompletion: false,
  };
  const { createReceiveTransferState } = h.load('lib/transfer/fileTransferState');
  const protocolState = {
    ...createReceiveTransferState(metadata, { streaming: streamed, activeMemoryFileId: null, generation: 'generation-a' }),
    committedBytes: size, committedChunks: metadata.totalChunks, integrityHash: 'a'.repeat(64),
  };
  const writer = { truncate: async () => {}, close, abort: async () => {} };
  runtime.receivingFiles.set(metadata.id, {
    metadata, protocolState, transportEpoch: 1, chunks: streamed ? [] : [new Uint8Array(size).buffer],
    streamWriter: streamed ? writer : undefined, writeChain: Promise.resolve(),
    completionOnly: false,
  });
  runtime.activeReceiveFile = metadata.id;
  const progress = [];
  const queueCompletions = [];
  let folderProgress = new Map();
  const statuses = [];
  const noOp = () => {};
  const payload = { folders: [{ path: '' }], files: [metadata] };
  h.load('hooks/file-transfer/useFileTransferEventBindings').useFileTransferEventBindings({
    business, connection, mode: 'receive', sendMode: 'file', receiveType: 'folder',
    folderPayload: payload, folderFileMapRef: { current: new Map() }, connectionError: null,
    files: { setDownloadedFiles: noOp, setFileList: noOp, updateFileStatus: (id, status) => statuses.push([id, status]), updateFileProgress: noOp },
    resume: { updateProgress: persist, completeTransfer: cleanup, rememberPausedTransfer: async () => {} },
    setReceiveType: noOp, setReceivedFolderPayload: noOp, setSelectedFolderPath: noOp,
    setStreamedFiles: noOp, setFileSizeDialog: noOp,
    setFolderFileProgress: update => { folderProgress = typeof update === 'function' ? update(folderProgress) : update; },
    showToast: noOp, failFolderDownload: noOp, completeFolderDownload: id => queueCompletions.push(folderProgress.get(id)?.progress),
  });
  h.flushEffects();
  business.onFileProgress(value => progress.push(value));
  runtime.events.fileProgress.emit({ fileId: metadata.id, fileName: metadata.name, progress: 99.9, speed: 27 * 1024 * 1024, eta: 1 });
  const complete = overrides => messageHandler({ type: 'file-complete', payload: {
    protocolVersion: 2, fileId: metadata.id, generation: protocolState.generation,
    size, totalChunks: metadata.totalChunks, integrityHash: protocolState.integrityHash, ...overrides,
  } });
  return {
    ...h, metadata, complete, progress, queueCompletions, wire, reports, runtime, business, messageHandler, connection,
    get folderProgress() { return folderProgress; }, statuses,
  };
}
const flush = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

test('directory completion publishes 100 only after writer close and checkpoint persistence, before advancing the queue', async () => {
  const closed = deferred(); const persisted = deferred();
  const f = fixture({ close: () => closed.promise, persist: () => persisted.promise });
  const pending = f.complete();
  await flush();
  assert.equal(f.folderProgress.get('archive').progress, 99.9);
  closed.resolve(); await flush();
  assert.equal(f.folderProgress.get('archive').progress, 99.9, 'Persistence is still pending');
  persisted.resolve(); await pending;
  assert.equal(f.folderProgress.get('archive').progress, 100);
  assert.equal(f.folderProgress.get('archive').speed, undefined);
  assert.equal(f.folderProgress.get('archive').eta, undefined);
  assert.deepEqual(f.statuses.at(-1), ['archive', 'completed']);
  assert.deepEqual(f.queueCompletions, [100]);
  assert.equal(f.reports.length, 1);
  assert.equal(f.reports[0].maskedName, 'd****r.zip');
  assert.equal(f.reports[0].done, true);
  assert(!JSON.stringify(f.reports).includes('driver.zip'));
  await f.complete();
  assert.equal(f.progress.filter(value => value.progress === 100).length, 1, 'Duplicate completion replayed UI completion');
});

for (const failure of ['integrity', 'close', 'persistence']) test(`${failure} failure must not publish a completed directory file`, async () => {
  const fail = async () => { throw new Error('injected failure'); };
  const f = fixture({ close: failure === 'close' ? fail : undefined, persist: failure === 'persistence' ? fail : undefined });
  await f.complete(failure === 'integrity' ? { integrityHash: 'b'.repeat(64) } : {});
  assert.equal(f.progress.some(value => value.progress === 100), false);
  assert.equal(f.queueCompletions.length, 0);
  assert.equal(f.reports.at(-1).status, 'failed');
  assert.equal(f.reports.at(-1).id, 'archive:generation-a');
  assert.equal(f.reports.at(-1).issue, failure === 'integrity' ? 'integrity' : 'receive-failed');
  assert(f.wire.some(message => message.type === 'file-complete-ack' && message.payload.success === false));
});

for (const size of [0, 3]) test(`memory-mode completion (${size} bytes) also publishes terminal progress`, async () => {
  const f = fixture({ size, streamed: false });
  await f.complete();
  assert.equal(f.folderProgress.get('archive').progress, 100);
  assert.deepEqual(f.queueCompletions, [100]);
  assert.equal(f.reports.length, 1);
  assert.equal(f.reports[0].maskedName, 'd****r.zip');
  assert.equal(f.reports[0].done, true);
  assert(!JSON.stringify(f.reports).includes('driver.zip'));
});

for (const side of ['Receive', 'Send']) test(`folder ${side} renders pending progress honestly and exact completed byte totals`, () => {
  const h = harness();
  const Component = h.load('components/webrtc/WebRTCFolder' + side)['WebRTCFolder' + side];
  const file = { id: 'small', name: 'small.jpg', size: 83251 };
  const payload = { folders: [{ path: '' }], files: [file] };
  const render = progress => renderToStaticMarkup(React.createElement(Component, {
    pickupCode: 'test', payload, fileProgress: new Map([[file.id, { fileName: file.name, progress }]]),
  }));
  const pending = render(99.9);
  assert(!pending.includes('>100%<'), '99.9% was rounded up to 100%');
  const completed = render(100);
  assert(completed.includes(side === 'Receive' ? '传输完成' : '发送完成'));
  assert.match(completed, /81\.3 KB(?:<!-- -->)? \/ (?:<!-- -->)?81\.3 KB/, 'Completed byte count was rounded to a different file size');
});

test('a repeated abort stops after three automatic retries per live offset and allows manual resume', async () => {
  const f = fixture({ size: 6 * 1024 ** 3 });
  const { metadata, runtime, wire, messageHandler } = f;
  const { createEmptyCheckpoint } = f.load('lib/transfer/resumeCheckpoint');
  const writer = () => ({ abort: async () => {}, close: async () => {}, truncate: async () => {}, seek: async () => {} });
  const handle = { createWritable: async () => writer() };
  const current = () => runtime.receivingFiles.get(metadata.id);
  current().streamHandle = handle;
  current().durableCheckpoint = createEmptyCheckpoint(metadata.size);
  Object.assign(current().protocolState, current().durableCheckpoint);
  current().retriesAtCheckpoint = 0;
  const abort = () => messageHandler({ type: 'file-abort', payload: {
    fileId: metadata.id, generation: current().protocolState.generation, issue: 'send-timeout',
  } });
  let generation = 0;
  async function accept() {
    const request = wire.at(-1);
    assert.equal(request.type, 'resume-request');
    const checkpoint = request.payload;
    await messageHandler({ type: 'resume-accept', payload: checkpoint });
    await messageHandler({ type: 'file-metadata', payload: {
      ...metadata, generation: 'retry_' + ++generation, resume: true,
      startChunk: checkpoint.committedChunks, startBytes: checkpoint.committedBytes,
      startIntegrityHash: checkpoint.integrityHash,
    } });
    assert(current());
  }
  for (let n = 1; n <= 3; n++) {
    await abort();
    await accept();
    assert.equal(current().retriesAtCheckpoint, n);
  }
  // Advancing to a new live offset earns a fresh retry budget.
  current().protocolState = {
    ...current().protocolState, committedChunks: 1, committedBytes: metadata.chunkSize, integrityHash: 'c'.repeat(64),
  };
  for (let n = 1; n <= 3; n++) {
    await abort();
    await accept();
    assert.equal(current().retriesAtCheckpoint, n);
  }
  const checkpoint = { ...wire.at(-1).payload, checkpointGeneration: current().protocolState.generation };
  await abort();
  assert.equal(current(), undefined);
  assert.equal(runtime.pendingStreamWriters.size, 0);
  assert.equal(wire.filter(m => m.type === 'resume-request').length, 6);
  assert.equal(f.reports.at(-1).issue, 'retry-limit');
  assert.deepEqual(f.statuses.at(-1), ['archive', 'ready']);
  assert.equal(f.folderProgress.has(metadata.id), false);
  const owner = await f.business.registerStreamWriter(metadata.id, writer(), handle, checkpoint);
  assert(await f.business.requestResume(checkpoint, owner));
  await accept();
  assert.equal(current().retriesAtCheckpoint, 0);
  assert.equal(current().protocolState.committedBytes, metadata.chunkSize);
});

test('a stale trailer cannot fail the active receive generation, duplicate trailers are inert', async () => {
  let cleaned = 0;
  const f = fixture({ cleanup: async (id, generation) => {
    assert.equal(id, 'archive');
    assert.equal(generation, 'generation-a');
    cleaned++;
  } });
  await f.complete({ generation: 'obsolete' });
  assert(f.runtime.receivingFiles.has('archive'));
  assert.equal(f.wire.length, 0);
  await f.complete();
  await f.complete();
  assert.equal(cleaned, 1);
  assert.equal(f.wire.length, 1);
  assert.equal(f.wire[0].payload.final, true);
  assert.equal(f.queueCompletions.length, 1);
  assert.equal(f.timers.size, 0);
});

test('a lost notification and failed local history cleanup cannot rewind a saved file', async () => {
  const f = fixture({ notify: false, cleanup: async () => { throw new Error('database busy'); } });
  await f.complete();
  assert.deepEqual(f.queueCompletions, [100]);
  assert.equal(f.runtime.receivingFiles.size, 0);
  assert.equal(f.runtime.fileFailures.archive.kind, 'completion-delete');
  assert.equal(f.reports.at(-1).done, true);
  assert.equal(f.wire.length, 1);
  assert.equal(f.timers.size, 0);
  await f.messageHandler({ type: 'file-abort', payload: { fileId: 'archive', generation: 'generation-a' } });
  assert.equal(f.wire.length, 1);
});

function transferPair({ dropResult = false, legacy = false, queued = () => 0, beforeChunk, changeDigest, pausedFile } = {}) {
  const h = harness();
  const useBusiness = h.load('hooks/file-transfer/useFileTransferBusiness').useFileTransferBusiness;
  const files = [];
  const calls = [];
  const failures = [];
  const sentProgress = [];
  const peers = {};
  const blocked = deferred();
  const gate = deferred();
  function connect(role, remote) {
    let inbound = Promise.resolve();
    const peer = peers[role] = {
      deliver: op => { inbound = inbound.then(op); return true; },
      settled: () => inbound,
    };
    const conn = peer.conn = {
      transportEpoch: 1, isConnected: true, isPeerConnected: true, error: null,
      currentRoom: { code: 'test', role },
      getChannelState: () => 'open', getMaxMessageSize: () => 262144,
      setTransferActivity() {}, noteResumeProgress() {},
      registerMessageHandler: (_, fn) => { peer.message = fn; return () => {}; },
      registerDataHandler: (_, fn) => { peer.data = fn; return () => {}; },
      captureBufferedSend: () => queued,
      waitForBufferDrain: async (threshold, epoch, idle) => {
        assert.equal(threshold, 8 * 1024 ** 2, 'only the body uses channel backpressure');
        assert.equal(epoch, 1);
        assert.equal(idle.idleTimeoutMs, 30000);
        assert.equal(idle.signal.aborted, false);
        if (peer.currentFile === pausedFile && pausedFile) {
          blocked.resolve();
          await gate.promise;
        }
        await beforeChunk?.(idle.signal);
      },
      sendData: data => peers[remote].deliver(() => peers[remote].data(data)),
      sendMessage: msg => {
        calls.push(msg);
        if (msg.type === 'file-metadata') peer.currentFile = msg.payload.id;
        if (msg.type === 'file-complete' && changeDigest) msg.payload.integrityHash = 'f'.repeat(64);
        if (msg.type === 'file-complete-ack') {
          if (dropResult) return true;
          if (legacy) delete msg.payload.final;
        }
        return peers[remote].deliver(() => peers[remote].message(msg));
      },
    };
    return useBusiness(conn);
  }
  const sender = connect('sender', 'receiver');
  const receiver = connect('receiver', 'sender');
  h.flushEffects();
  receiver.onFileReceived(({ id, file }) => files.push({ id, file }));
  sender.onFileFailed(failure => failures.push(failure));
  sender.onFileProgress(progress => sentProgress.push(progress));
  const send = (id, bytes) => sender.sendFile(new File([bytes], id + '.bin'), id);
  return { h, calls, files, failures, sentProgress, sender, receiver, send, peers, blocked, gate };
}

test('ordered stream carries one digest and one result for each file, including an empty file', async () => {
  const p = transferPair();
  for (const [i, size] of [0, 1, 240 * 1024, 16 * 1024 * 1024 + 1].entries()) {
    const bytes = Buffer.alloc(size, 40 + i);
    assert.equal(await p.send('item_' + i, bytes), true);
    assert.deepEqual(Buffer.from(await p.files[i].file.arrayBuffer()), bytes);
    assert.equal(p.sentProgress.at(-1).progress, 100);
  }
  assert.deepEqual(p.calls.filter(m => m.type.startsWith('file-complete')).map(m => m.type),
    Array(4).fill(['file-complete', 'file-complete-ack']).flat());
  assert(!p.calls.some(m => m.type === 'file-abort'));
  assert.equal(p.h.timers.size, 0);
});

test('a concurrent active file cannot block completion of a fully received file', async () => {
  const p = transferPair({ pausedFile: 'other', queued: () => 8 * 1024 ** 2 });
  // Concurrent downloads require at least one streaming writer. The
  // single memory-file admission limit stays in force.
  const { createEmptyCheckpoint } = p.h.load('lib/transfer/resumeCheckpoint');
  const writer = { write: async () => {}, truncate: async () => {}, close: async () => {}, abort: async () => {} };
  await p.receiver.registerStreamWriter('other', writer, {}, {
    fileId: 'other', fileName: 'other.bin', fileType: '', fileSize: 1024, checkpointGeneration: null,
    ...createEmptyCheckpoint(1024),
  });
  const pending = p.send('other', Buffer.alloc(1024));
  await p.blocked.promise;
  assert.equal(await p.send('first', Buffer.alloc(1024 ** 2)), true);
  assert.deepEqual(p.files.map(f => f.id), ['first']);
  p.gate.resolve();
  assert.equal(await pending, true);
  assert.deepEqual(p.files.map(f => f.id), ['first', 'other']);
  assert.equal(p.failures.length, 0);
});

test('lost result stops as unknown, never aborts, retries or claims delivery', { timeout: 10000 }, async () => {
  let pending = 8 * 1024 ** 2;
  const p = transferPair({ dropResult: true, queued: () => pending });
  const received = deferred();
  p.receiver.onFileReceived(() => received.resolve());
  const result = p.send('example', Buffer.from('abc'));
  await received.promise;
  await p.peers.receiver.settled();
  assert.equal(p.files.length, 1);
  for (let n = 0; n < 9; n++) {
    pending = Math.max(0, pending - 32 * 1024 * 30);
    assert.equal(p.h.tick(30000), 1);
    assert.equal(p.failures.length, 0);
  }
  assert.equal(p.h.tick(30000), 1);
  assert.equal(await result, false);
  assert.match(p.failures[0].reason, /接收结果未知/);
  assert.equal(p.sentProgress.some(r => r.progress === 100), false);
  assert.deepEqual(p.calls.map(m => m.type), ['file-metadata', 'file-complete', 'file-complete-ack']);
  assert.equal(p.h.timers.size, 0);
});

test('a corrupted digest fails once on both sides without a recovery loop', async () => {
  const p = transferPair({ changeDigest: true });
  assert.equal(await p.send('bad', Buffer.from('bad')), false);
  assert.equal(p.files.length, 0);
  assert.equal(p.failures.length, 1);
  assert.match(p.failures[0].reason, /integrity/);
  assert.equal(p.calls.some(m => m.type === 'file-abort' || m.type === 'resume-request'), false);
  assert.equal(p.h.timers.size, 0);
});

test('only a legacy peer receives the v2 cleanup response, without timers', async () => {
  const p = transferPair({ legacy: true });
  assert.equal(await p.send('old', Buffer.from('v2')), true);
  await p.peers.receiver.settled();
  assert.deepEqual(p.calls.map(m => m.type), [
    'file-metadata', 'file-complete', 'file-complete-ack', 'file-complete-confirmed', 'file-complete-confirmed-ack',
  ]);
  assert.equal(p.h.timers.size, 0);
});

test('active sender can close its room but cannot edit the sending files', () => {
  const h = harness({
    '@/components/ui/button': { Button: ({ children, disabled }) => React.createElement('button', { disabled }, children) },
  });
  const { WebRTCFileUpload } = h.load('components/webrtc/WebRTCFileUpload');
  const render = pickupCode => renderToStaticMarkup(React.createElement(WebRTCFileUpload, {
    pickupCode, selectedFiles: [new File(['data'], 'sample')], disabled: true,
  }));
  assert.doesNotMatch(render(''), /关闭房间/);
  const active = render('ABC123');
  assert.match(active, /<button>关闭房间/);
  assert.match(active, /<button disabled="">添加更多文件/);
});

test('room monitor offers close only when explicitly allowed by the service', () => {
  for (const canClose of [undefined, false, true]) {
    const h = harness({
      './RoomMonitor.module.css': {},
      '@/lib/dashboard-api': { dashboardApi: {} },
      '@/components/dashboard/DashboardSkeleton': {},
      './DashboardData': {
        useLive: () => ({ data: { can_close: canClose, rooms: [{
          id: 'room', code: 'ab**cd', kind: 'file_transfer', status: 'transferring', last_activity: new Date(),
        }] } }),
        Refresh: () => null,
      },
    });
    const Monitor = h.load('components/dashboard/RoomMonitor').default;
    const html = renderToStaticMarkup(React.createElement(Monitor));
    assert.equal(html.includes('aria-label="关闭房间'), canClose === true);
    assert.equal(html.includes('无法从后台关闭房间'), canClose !== true);
  }
});

// Use real v2 frames and hashing. Only the clock, network queue and disk are
// simulated. Set TRANSFER_STRESS_GIB to exercise a full multi-GiB stream.
async function streamAtRate(size, kibPerSecond, interruptions = 0, lan = false) {
  const p = transferPair();
  if (lan) p.h.useWallClock();
  const { createEmptyCheckpoint } = p.h.load('lib/transfer/resumeCheckpoint');
  const { TransportEpochController, waitForTransportBufferDrain } = p.h.load('lib/transfer/transportEpoch');
  const { createHash } = require('node:crypto');
  const source = createHash('sha256');
  let sourceEnd = 0;
  const destination = createHash('sha256');
  const chunkSize = 240 * 1024;
  const file = {
    name: 'stream.bin', type: '', size,
    slice(start, end) {
      const bytes = Buffer.alloc(end - start, (start / chunkSize) % 251);
      // Verifying an offered resume point can re-read part of the source.
      if (start === sourceEnd) {
        source.update(bytes);
        sourceEnd = end;
      }
      return { arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) };
    },
  };
  let saved = 0;
  let closed = 0;
  let savedCheckpoints = 0;
  let lastCheckpoint = 0;
  let maxCheckpointGap = 0;
  let peakPendingBytes = 0;
  let runtime;
  const writer = () => ({
    async write({ position, data }) {
      runtime ??= p.h.refs.find(ref => ref.current?.receivingFiles?.has('stream')).current;
      const receive = runtime.receivingFiles.get('stream');
      assert.equal(receive.chunks.length, 0, 'streamed file data must never accumulate in memory mode');
      assert.equal(position, saved);
      saved += data.byteLength;
      const now = saved * 1000 / (kibPerSecond * 1024);
      p.h.setNow(now);
      if (lan) {
        const conn = p.peers.receiver.conn;
        conn.transportMode = 'p2p';
        conn.routeSnapshot = {
          kind: lan === 'direct' ? 'p2p-direct' : 'p2p-lan', privatePair: lan !== 'direct', currentRttMs: Math.floor(now / 2000) % 3 === 1 ? 10 : 1, transportEpoch: 1, observedAt: now,
        };
        if (lan === 'change' && saved > 2 * 1024 ** 3 + chunkSize) conn.transportMode = 'relay';
      }
      destination.update(data);
    },
    async truncate(length) { assert.equal(length, saved); },
    async close() { closed++; },
    async abort() { assert.fail('unexpected writer abort'); },
  });
  const handle = { createWritable: async options => {
    assert.equal(options.keepExistingData, true);
    assert.equal(lastCheckpoint, saved, 'commit the previous prefix before opening the next writer');
    return writer();
  } };
  p.receiver.onProgressUpdate((id, checkpoint) => {
    // Changing generation may rebind the persisted prefix, never advance it.
    if (checkpoint.committedBytes === lastCheckpoint) return;
    assert.equal(checkpoint.committedBytes, saved);
    if (checkpoint.committedBytes > 0) {
      assert.equal(++savedCheckpoints, closed);
      assert.equal(checkpoint.awaitingCompletion, saved === size);
      maxCheckpointGap = Math.max(maxCheckpointGap, saved - lastCheckpoint);
      lastCheckpoint = saved;
    }
  });
  await p.receiver.registerStreamWriter('stream', writer(), handle, {
    fileId: 'stream', fileName: file.name, fileType: file.type, fileSize: size,
    checkpointGeneration: null, ...createEmptyCheckpoint(size),
  });
  await p.peers.sender.message({ type: 'file-request', payload: { fileId: 'stream', maxChunkSize: chunkSize } });
  const conn = p.peers.sender.conn;
  const epochs = new TransportEpochController();
  const channel = new EventTarget();
  epochs.activate(channel);
  const send = conn.sendData;
  let queued = 0;
  let elapsed = 0;
  let maxWait = 0;
  let frameCount = 0;
  const breaks = new Set(Array.from({ length: interruptions }, (_, n) =>
    Math.floor(size / chunkSize * (0.6 + n * 0.39 / interruptions))));
  conn.sendData = data => {
    if (breaks.delete(frameCount)) return false;
    queued += data.byteLength;
    frameCount++;
    peakPendingBytes = Math.max(peakPendingBytes, Math.min(frameCount * chunkSize, size) - saved);
    return send(data);
  };
  conn.waitForBufferDrain = async (threshold, expectedEpoch, idle) => {
    // Let the actual sender flow window bound outstanding frames.
    let timeout;
    let poll;
    const clock = {
      setTimeout(fn, delay) { timeout = { fn, at: elapsed + delay }; return timeout; },
      clearTimeout() { timeout = undefined; },
      setInterval(fn) { poll = fn; return fn; },
      clearInterval() { poll = undefined; },
    };
    const started = elapsed;
    const drain = waitForTransportBufferDrain({
      epochs, expectedEpoch, idle, threshold, clock,
      target: { identity: channel, dataChannel: channel, isOpen: () => true, getBufferedAmount: () => queued },
    });
    while (poll) {
      elapsed += 50;
      queued = Math.max(0, queued - kibPerSecond * 1024 / 20);
      if (queued <= channel.bufferedAmountLowThreshold) {
        channel.dispatchEvent(new Event('bufferedamountlow'));
        assert.equal(poll, undefined, 'the event must wake the sender before the next poll');
      }
      if (timeout?.at <= elapsed) timeout.fn();
      poll?.();
    }
    maxWait = Math.max(maxWait, elapsed - started);
    await drain;
  };
  const done = deferred();
  if (interruptions) {
    p.sender.trackSentFile(file, 'stream');
    p.sender.onResumeRequest(request => p.sender.acceptResume(request));
    p.sender.onFileProgress(info => { if (info.progress === 100) done.resolve(); });
  }
  assert.equal(await p.sender.sendFile(file, 'stream'), !interruptions, JSON.stringify(p.failures));
  if (interruptions) {
    assert.equal(p.failures[0]?.reason, '发送文件数据失败');
    await done.promise;
  }
  assert.equal(breaks.size, 0);
  assert.equal(sourceEnd, size);
  assert.equal(frameCount, Math.ceil(size / chunkSize));
  assert.equal(saved, size);
  assert.equal(source.digest('hex'), destination.digest('hex'));
  assert.equal(savedCheckpoints, closed);
  assert.equal(lastCheckpoint, size);
  assert(peakPendingBytes <= Math.ceil((interruptions ? 128 : 64) * 1024 ** 2 / chunkSize) * chunkSize);
  assert.equal(p.calls.filter(m => m.type === 'file-complete-ack').length, 1);
  assert.equal(p.calls.filter(m => m.type === 'file-abort').length, interruptions);
  assert.equal(p.calls.filter(m => m.type === 'resume-request').length, interruptions);
  assert.equal(p.h.timers.size, 0);
  return { saved, frameCount, savedCheckpoints, maxCheckpointGap, peakPendingBytes, maxWait };
}

test('32 KiB/s and 240 KiB chunks can make progress through a buffer wait over five seconds', async () => {
  const stats = await streamAtRate(15 * 1024 ** 2, 32);
  assert(stats.maxWait > 5000);
  assert.equal(stats.savedCheckpoints, 1);
});

test('final chunk at the periodic checkpoint boundary closes the file exactly once', async () => {
  const stats = await streamAtRate(300 * 240 * 1024, 1200);
  assert.equal(stats.savedCheckpoints, 1);
});

test('a slow stream writes every chunk and rolls at the first whole chunk beyond 4 MiB', async () => {
  const stats = await streamAtRate(300 * 240 * 1024, 32);
  assert.equal(stats.savedCheckpoints, Math.ceil(300 / 18));
  assert.equal(stats.maxCheckpointGap, 18 * 240 * 1024);
});

for (const failure of ['close', 'persist', 'reopen', 'disconnect', 'switch-on-reopen']) {
  test(`rolling writer keeps the last committed prefix on ${failure}`, async () => {
    const p = transferPair();
    const { createEmptyCheckpoint } = p.h.load('lib/transfer/resumeCheckpoint');
    const { encodeFileChunkFrame } = p.h.load('lib/transfer/protocolV2');
    const size = 65 * 1024 ** 2;
    const initial = createEmptyCheckpoint(size);
    const { totalChunks, chunkSize } = initial;
    const fileId = 'rotate';
    const peer = p.peers.receiver;
    const steps = [];
    const persisted = [];
    p.receiver.onProgressUpdate(async (id, checkpoint, allowReset, generation) => {
      assert.equal(generation, 'owner');
      assert.equal(allowReset, false);
      assert.equal(checkpoint.awaitingCompletion, false);
      if (checkpoint.committedBytes) {
        steps.push('persist');
        if (failure === 'persist') throw new Error('checkpoint failed');
      }
      persisted.push(checkpoint.committedBytes);
    });
    const writer = {
      async write() {},
      async abort() {},
      async close() {
        steps.push('close');
        if (failure === 'close') throw new Error('close failed');
        if (failure === 'disconnect') {
          peer.conn.transportEpoch++;
          p.h.refs.find(ref => ref.current?.receivingFiles?.has(fileId)).current.events.clear();
        }
      },
    };
    await p.receiver.registerStreamWriter(fileId, writer, {
      async createWritable() {
        steps.push('reopen');
        if (failure !== 'switch-on-reopen') throw new Error('reopen failed');
        peer.conn.transportEpoch++;
        return { async abort() { steps.push('abort'); } };
      },
    }, { fileId, fileName: 'rotate.bin', fileType: '', fileSize: size, checkpointGeneration: null, ...initial });
    await peer.message({ type: 'file-metadata', payload: {
      protocolVersion: 2, id: fileId, name: 'rotate.bin', type: '', size, generation: 'owner',
      chunkSize, totalChunks, startChunk: 0, startBytes: 0, startIntegrityHash: initial.integrityHash,
      resume: false, awaitingCompletion: false,
    } });
    p.h.setNow(60_000);
    const count = Math.ceil(4 * 1024 ** 2 / chunkSize);
    for (let chunkIndex = 0; chunkIndex < count; chunkIndex++) {
      await peer.data(await encodeFileChunkFrame({ fileId, chunkIndex, totalChunks }, new Uint8Array(chunkSize)));
    }
    assert.deepEqual(steps, {
      close: ['close'], persist: ['close', 'persist'], reopen: ['close', 'persist', 'reopen'], disconnect: ['close', 'persist'],
      'switch-on-reopen': ['close', 'persist', 'reopen', 'abort'],
    }[failure]);
    assert.deepEqual(persisted, ['close', 'persist'].includes(failure) ? [0] : [0, count * chunkSize]);
    assert.deepEqual(p.calls.map(m => m.type), peer.conn.transportEpoch === 1 ? ['file-checkpoint', 'file-error'] : ['file-checkpoint']);
    assert.equal(p.files.length, 0);
  });
}

if (process.env.TRANSFER_STRESS_GIB) test('large streaming transfer through the throttled queue', async t => {
  const stats = await streamAtRate(Math.round(Number(process.env.TRANSFER_STRESS_GIB) * 1024 ** 3), 500);
  t.diagnostic(JSON.stringify(stats));
  assert(stats.savedCheckpoints <= Math.ceil(stats.frameCount / 125));
  if (stats.saved > 2 * 1024 ** 3) assert(stats.savedCheckpoints < Math.ceil(stats.frameCount / 125));
  assert(stats.maxCheckpointGap <= 625 * 240 * 1024);
});

if (process.env.TRANSFER_STRESS_GIB) test('seven late interruptions at 9.79 MiB/s do not resend written frames', { timeout: 180_000 }, async t => {
  t.diagnostic(JSON.stringify(await streamAtRate(Math.round(Number(process.env.TRANSFER_STRESS_GIB) * 1024 ** 3), 9.79 * 1024, 7)));
});

if (process.env.TRANSFER_STRESS_GIB) test('a fast stream rolls at the first full chunk across 2 GiB', async t => {
  const stats = await streamAtRate(2 * 1024 ** 3 + 1024 ** 2, 100 * 1024);
  t.diagnostic(JSON.stringify(stats));
  assert.equal(stats.savedCheckpoints, 2);
  assert.equal(stats.maxCheckpointGap, Math.ceil(2 * 1024 ** 3 / (240 * 1024)) * 240 * 1024);
});

if (process.env.TRANSFER_STRESS_GIB) test('fast direct P2P skips the 2 GiB rotation even below 10 GiB', async t => {
  const stats = await streamAtRate(2 * 1024 ** 3 + 1024 ** 2, 50 * 1024, 0, 'direct');
  t.diagnostic(JSON.stringify(stats));
  assert.equal(stats.savedCheckpoints, 1);
});

if (process.env.TRANSFER_STRESS_GIB) test('private fast LAN skips rotation but saves after leaving LAN', async t => {
  for (const lan of [true, 'change']) {
    const stats = await streamAtRate(10 * 1024 ** 3 + 1024 ** 2, 100 * 1024, 0, lan);
    t.diagnostic(JSON.stringify({ lan, ...stats }));
    assert.equal(stats.savedCheckpoints, lan === true ? 1 : 5);
    if (lan === 'change') assert.equal(stats.maxCheckpointGap, 8740 * 240 * 1024);
  }
});

for (const mode of ['frame-send', 'queue-full', 'ack-timeout', 'short-pause']) {
  test('live checkpoint reuses writer without replay: ' + mode, async () => {
    const p = transferPair();
    const { createEmptyCheckpoint } = p.h.load('lib/transfer/resumeCheckpoint');
    const chunkSize = 240 * 1024;
    const bytes = Buffer.alloc(300 * chunkSize + 153);
    for (let n = 0; n < 301; n++) bytes.fill(n % 251, n * chunkSize, Math.min(bytes.length, (n + 1) * chunkSize));
    const file = new File([bytes], 'resume.bin');
    const disk = Buffer.alloc(bytes.length);
    const reports = [];
    p.peers.receiver.conn.reportProgress = r => reports.push(r);
    const hold = deferred();
    let opened = 0;
    let closed = 0;
    let writes = 0;
    const checkpoints = [];
    p.receiver.onProgressUpdate((id, checkpoint) => {
      if (checkpoint.committedChunks !== checkpoints.at(-1)) checkpoints.push(checkpoint.committedChunks);
    });
    let received = 0;
    const writer = () => ({
      async write({ position, data }) {
        assert.equal(position, received);
        writes++;
        disk.set(data, position);
        received += data.byteLength;
        // After 17 chunks the clock is due but the new prefix is still under 4 MiB.
        if (received === 17 * chunkSize) p.h.setNow(60_000);
        if (received === 35 * chunkSize) p.h.setNow(mode === 'short-pause' ? 166318 : 120_000);
      },
      async truncate(length) { received = length; },
      async seek() { assert.fail('live recovery must not seek'); },
      async close() { closed++; },
      async abort() { assert.fail('live recovery must not abort its writer'); },
    });
    const handle = { createWritable: async () => {
      if (++opened === 1 && (mode === 'ack-timeout' || mode === 'short-pause')) await hold.promise;
      return writer();
    } };
    await p.receiver.registerStreamWriter('resume', writer(), handle, {
      fileId: 'resume', fileName: file.name, fileType: file.type, fileSize: file.size,
      checkpointGeneration: null, ...createEmptyCheckpoint(file.size),
    });
    const { sender } = p.peers;
    await sender.message({ type: 'file-request', payload: { fileId: 'resume', maxChunkSize: chunkSize } });
    p.sender.trackSentFile(file, 'resume');
    if (mode === 'ack-timeout') {
      // Legacy receivers send no checkpoint notice.
      const send = p.peers.receiver.conn.sendMessage;
      p.peers.receiver.conn.sendMessage = m => m.type === 'file-checkpoint' || send(m);
    }
    const sent = sender.conn.sendData;
    let attempted = 0;
    sender.conn.sendData = (data, epoch, full) => {
      if (++attempted === 22 && (mode === 'frame-send' || mode === 'queue-full')) {
        if (mode === 'queue-full') full();
        return false;
      }
      return sent(data);
    };
    const done = deferred();
    p.sender.onFileProgress(info => { if (info.progress === 100) done.resolve(); });
    p.sender.onResumeRequest(request => p.sender.acceptResume(request));
    const sending = p.sender.sendFile(file, 'resume');
    if (mode === 'ack-timeout' || mode === 'short-pause') {
      while (![...p.h.timers].some(t => t.delay === 30000)) await flush();
      assert.equal(attempted, 274);
      if (mode === 'ack-timeout') {
        p.h.setNow(90000);
        p.h.tick(30000);
        await sending;
      } else {
        p.h.setNow(90000);
        assert.equal(p.h.tick(30000), 1);
        await flush();
        assert.equal(p.calls.some(m => m.type === 'file-abort'), false);
        assert.equal(attempted, 274, 'the notice must not open the send window');
        p.h.setNow(106318);
      }
      hold.resolve();
    }
    assert.equal(await sending, mode === 'short-pause');
    await done.promise;
    assert.equal(writes, 301);
    assert.equal(closed, opened + 1);
    assert.deepEqual(checkpoints, mode === 'ack-timeout' ? [0, 18, 301] : [0, 18, 36, 301]);
    const issue = reports.find(r => r.issue);
    if (mode === 'short-pause') {
      assert.equal(issue, undefined);
      assert.deepEqual(reports.filter(r => r.checkpointWaitMs).map(r => r.checkpointWaitMs), [60000, 79477]);
      assert.deepEqual(p.calls.filter(m => m.type === 'file-checkpoint').map(m => m.payload.previousMs), [0, 46318]);
    }
    else {
      assert.equal(issue.issue, mode);
      assert.equal(issue.bytes, (mode === 'ack-timeout' ? 274 : 21) * chunkSize);
      assert.equal(issue.durableBytes, 18 * chunkSize);
      assert.equal(reports.find(r => r.resumeKind)?.resumeKind, 'live');
      if (mode === 'ack-timeout') assert.equal(issue.waitMs, 30000);
    }
    assert.deepEqual(disk, bytes);
    assert.equal(received, file.size);
    const messages = type => p.calls.filter(m => m.type === type);
    const starts = mode === 'short-pause' ? [0] : [0, mode === 'ack-timeout' ? 274 : 21];
    assert.deepEqual(messages('file-metadata').map(m => m.payload.startChunk), starts);
    assert.equal(messages('resume-request').length, starts.length - 1);
    assert.equal(messages('file-abort').length, starts.length - 1);
    assert.equal(messages('file-complete').length, 1);
    assert.equal(messages('file-complete-ack').length, 1);
    assert.equal(p.files.length, 1);
  });
}

test('an old saved checkpoint verifies with no writer and sends no file data', async () => {
  const p = transferPair();
  const { createEmptyCheckpoint } = p.h.load('lib/transfer/resumeCheckpoint');
  const { advanceIntegrityHash, sha256Hex } = p.h.load('lib/transfer/protocolV2');
  const file = new File(['hello'], 'saved.bin');
  const checkpoint = createEmptyCheckpoint(file.size);
  const finalHash = await advanceIntegrityHash(checkpoint.integrityHash, await sha256Hex(await file.arrayBuffer()));
  const request = {
    ...checkpoint, committedChunks: 1, committedBytes: file.size, integrityHash: finalHash,
    fileId: 'saved', fileName: file.name, fileSize: file.size, fileType: file.type,
    checkpointGeneration: 'saved-on-disk', awaitingCompletion: true,
  };
  p.sender.trackSentFile(file, 'saved');
  p.peers.sender.conn.sendData = () => assert.fail('completion-only recovery sent data');
  p.sender.onResumeRequest(request => p.sender.acceptResume(request));
  const done = deferred();
  p.sender.onFileProgress(info => { if (info.progress === 100) done.resolve(); });
  const cleaned = [];
  p.receiver.onFileSaved(async (id, generation) => { cleaned.push([id, generation]); });
  assert(await p.receiver.requestResume(request, 'new-owner'));
  await done.promise;
  await p.peers.receiver.settled();
  const metadata = p.calls.find(m => m.type === 'file-metadata').payload;
  assert.deepEqual(cleaned, [['saved', metadata.generation]]);
  assert.equal(p.files.length, 1);
  assert.deepEqual(p.calls.map(m => m.type), ['resume-request', 'resume-accept', 'file-metadata', 'file-complete', 'file-complete-ack']);
});

for (const completionOnly of [false, true]) {
  test(`a connection switch during checkpoint claim cannot revive an old ${completionOnly ? 'receipt' : 'writer'}`, async () => {
    const saving = deferred();
    const release = deferred();
    const f = fixture({ persist: async () => { saving.resolve(); await release.promise; } });
    const { runtime, metadata, business } = f;
    runtime.receivingFiles.clear();
    const checkpoint = {
      ...f.load('lib/transfer/resumeCheckpoint').createEmptyCheckpoint(metadata.size),
      fileId: metadata.id, fileName: metadata.name, fileType: metadata.type, fileSize: metadata.size,
      checkpointGeneration: 'previous', integrityHash: 'a'.repeat(64), awaitingCompletion: completionOnly,
      committedBytes: completionOnly ? metadata.size : metadata.chunkSize,
      committedChunks: completionOnly ? metadata.totalChunks : 1,
    };
    let aborted = 0;
    if (completionOnly) {
      runtime.acceptedCompletionResumes.set(metadata.id, { checkpoint });
    } else {
      await business.registerStreamWriter(metadata.id, { async abort() { aborted++; } }, {}, checkpoint);
    }
    const claiming = f.messageHandler({ type: 'file-metadata', payload: {
      ...metadata, generation: 'old', resume: true, awaitingCompletion: completionOnly,
      startChunk: checkpoint.committedChunks, startBytes: checkpoint.committedBytes,
      startIntegrityHash: checkpoint.integrityHash,
    } });
    await saving.promise;
    f.connection.transportEpoch++;
    runtime.acceptedCompletionResumes.clear();
    release.resolve();
    await claiming;
    assert.equal(runtime.receivingFiles.size, 0);
    assert.equal(runtime.pendingStreamWriters.size, 0);
    assert.equal(aborted, completionOnly ? 0 : 1);
    assert.deepEqual(f.wire, []);
    assert.deepEqual(f.reports, []);
  });
}

test('a different room and a connection change during hash validation cannot resume an old source', async () => {
  const p = transferPair();
  const { createEmptyCheckpoint } = p.h.load('lib/transfer/resumeCheckpoint');
  const file = new File(['hello'], 'room.bin');
  const intent = {
    fileId: 'room', fileName: file.name, fileSize: file.size, fileType: file.type, requestGeneration: 'check',
    ...createEmptyCheckpoint(file.size),
  };
  p.sender.trackSentFile(file, 'room');
  const conn = p.peers.sender.conn;
  conn.currentRoom.code = 'next';
  assert.equal(await p.sender.acceptResume(intent), false);
  conn.currentRoom.code = 'test';
  const oldAttempt = p.sender.acceptResume(intent);
  conn.transportEpoch++;
  assert.equal(await oldAttempt, false);
  assert.deepEqual(p.calls.map(m => m.type), ['resume-reject']);
});

test('a writer committed during a disconnect preserves the exact saved checkpoint without notifying a different room', async () => {
  const closing = deferred();
  const gate = deferred();
  const updates = [];
  const f = fixture({
    close: async () => { closing.resolve(); await gate.promise; },
    persist: async (...args) => updates.push(args),
  });
  const saving = f.complete();
  await closing.promise;
  f.connection.transportEpoch++;
  f.runtime.events.clear();
  gate.resolve();
  await saving;
  assert.equal(updates.length, 1);
  const [id, checkpoint, , generation] = updates[0];
  assert.equal(id, 'archive');
  assert.equal(generation, 'generation-a');
  assert.equal(checkpoint.committedBytes, f.metadata.size);
  assert.equal(checkpoint.awaitingCompletion, true);
  assert.equal(f.wire.length, 0);
  assert.equal(f.reports.length, 0);
});

test('relay serializes concurrent declarations while P2P stays concurrent', async () => {
  const p = transferPair({ pausedFile: 'one' });
  p.peers.sender.conn.transportMode = 'relay';
  const first = p.send('one', Buffer.alloc(123));
  await p.blocked.promise;
  const second = p.send('two', Buffer.alloc(234));
  await flush();
  assert.equal(p.calls.filter(m => m.type === 'file-metadata').length, 1);
  p.gate.resolve();
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.deepEqual(p.files.map(f => f.id), ['one', 'two']);
});

test('receiver refusal frees an incomplete WS declaration without asking for automatic recovery', async () => {
  const p = transferPair();
  const sender = p.peers.sender.conn;
  sender.transportMode = 'relay';
  const large = {
    size: 270 * 1024 ** 2, name: 'large.bin', type: '',
    slice(start, end) { return { arrayBuffer: async () => new ArrayBuffer(end - start) }; },
  };
  assert.equal(await p.sender.sendFile(large, 'large'), false);
  assert.match(p.failures[0].reason, /256 MiB/);
  assert.equal(await p.send('next', Buffer.alloc(100)), true);
  const cleanup = p.calls.find(m => m.type === 'file-abort');
  assert.equal(cleanup.payload.fileId, 'large');
  assert.equal(cleanup.payload.recover, false);
  assert(p.calls.indexOf(cleanup) < p.calls.findIndex(m => m.payload.id === 'next'));
  assert.equal(p.calls.filter(m => m.type === 'resume-request').length, 0);
});

test('a mismatched resume metadata offer leaves the persisted checkpoint alone', async () => {
  const updates = [];
  const f = fixture({ persist: async (...args) => updates.push(args) });
  const { metadata, runtime, business, messageHandler } = f;
  runtime.receivingFiles.clear();
  const identity = {
    ...f.load('lib/transfer/resumeCheckpoint').createEmptyCheckpoint(metadata.size),
    fileId: metadata.id, fileName: metadata.name, fileSize: metadata.size, fileType: metadata.type,
    checkpointGeneration: 'saved', committedChunks: 1, committedBytes: metadata.chunkSize, integrityHash: 'a'.repeat(64),
  };
  const writer = { abort: async () => {} };
  await business.registerStreamWriter(metadata.id, writer, { createWritable: () => assert.fail('must not restart from zero') }, identity);
  await messageHandler({ type: 'file-metadata', payload: {
    ...metadata, generation: 'new', resume: true, startChunk: 1, startBytes: metadata.chunkSize,
    startIntegrityHash: 'b'.repeat(64),
  } });
  assert.equal(runtime.pendingStreamWriters.size, 0);
  assert.equal(updates.length, 0);
  assert.equal(f.wire.some(m => m.type === 'resume-request'), false);
});

test('a deferred directory catalog cannot be delivered to another room', async () => {
  const h = harness();
  const runtime = h.load('hooks/file-transfer/fileTransferRuntime').createFileTransferRuntime();
  const ref = { current: { transportEpoch: 1, currentRoom: { code: 'A' }, getChannelState: () => 'closed' } };
  const send = h.load('hooks/file-transfer/useFileCatalogControl').useFileCatalogControl(runtime, ref);
  send('folder-list', { type: 'folder-list', payload: ['roomA'] });
  let sent = 0;
  Object.assign(ref.current, {
    currentRoom: { code: 'B' }, getChannelState: () => 'open', waitForBufferDrain: async () => {},
    sendMessage: () => { sent++; return true; },
  });
  h.tick(250);
  await flush();
  assert.equal(sent, 0);
  assert.equal(runtime.controlRetryTimers.size, 0);
});

test('late flow progress extends the result deadline without declaring success', async () => {
  const h = harness();
  const { FileSendSession } = h.load('lib/transfer/fileSendSession');
  const checkpoint = { bytes: 1024, integrityHash: 'a'.repeat(64) };
  const flow = new FileSendSession({
    generation: 'current', metadata: { id: 'file' },
    acknowledgedBytes: 0, acknowledgedChunks: 0, sentChunks: 2, sentBytes: 2048,
    checkpoints: new Map([[1, checkpoint]]),
  }, new AbortController());
  const result = flow.submitted(() => 0, 30000);
  const progress = {
    fileId: 'file', generation: 'current', committedBytes: 1024, committedChunks: 1,
    integrityHash: checkpoint.integrityHash,
  };
  flow.progress(progress);
  h.tick(30000);
  assert.equal(flow.phase, 'awaiting-result');
  flow.progress(progress);
  h.tick(30000);
  await assert.rejects(result, /接收结果未知/);
  assert.equal(flow.phase, 'unknown');
  assert.equal(h.timers.size, 0);
});

test('a rejected manual resume only releases its writer and preserves the checkpoint for the user', async () => {
  const f = fixture();
  f.runtime.receivingFiles.clear();
  const checkpoint = {
    ...f.load('lib/transfer/resumeCheckpoint').createEmptyCheckpoint(f.metadata.size),
    fileId: 'archive', fileName: f.metadata.name, fileSize: f.metadata.size, fileType: f.metadata.type,
    checkpointGeneration: 'local-owner', committedChunks: 1,
    committedBytes: f.metadata.chunkSize, integrityHash: 'a'.repeat(64),
  };
  const failures = [];
  let disposed = 0;
  f.business.onFileFailed(failure => failures.push(failure));
  const owner = await f.business.registerStreamWriter('archive', { abort: async () => { disposed++; } }, {}, checkpoint);
  assert(await f.business.requestResume(checkpoint, owner));
  const reject = generation => f.messageHandler({
    type: 'resume-reject', payload: { fileId: 'archive', requestGeneration: generation, reason: '稍后重试' },
  });
  await reject('stale');
  assert.equal(disposed, 0);
  await reject(owner);
  await reject(owner);
  assert.equal(disposed, 1);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].generation, 'local-owner');
  assert.equal(failures[0].origin, 'resume-reject');
  assert.equal(f.wire.length, 1);
  assert.equal(f.timers.size, 0);
});

test('diagnostics separate the cause, recovery method and rollback without exposing a path', () => {
  const h = harness({ './DashboardData': { bytes: n => n + ' B' } });
  const { DiagnosticDetails } = h.load('components/dashboard/TransferDiagnostic');
  const render = data => renderToStaticMarkup(React.createElement(DiagnosticDetails, { data }));
  const live = render({ issue:'ack-timeout', offset: 90, start: 90, resumeKind: 'live', waitMs: 30000, checkpointMs: 5000, rttMs: 79 });
  for (const text of ['等待接收方确认超时', '原写入流继续', '未回退', '30.0 秒', '5000 ms', 'RTT 79 ms']) assert(live.includes(text));
  const disk = render({ issue:'queue-full', offset: 90, start: 60, resumeKind:'disk' });
  for (const text of ['发送队列已满', '从磁盘还原点恢复', '回退 30 B']) assert(disk.includes(text));
  assert.doesNotMatch(render({ issue: '/private/name.bak', offset: 1 }), /private/);
});

test('pause commits only the written prefix, after close, without claiming completion', async () => {
  const steps = [];
  const f = fixture({
    close: async () => steps.push('close'),
    persist: async (_, cp) => steps.push([cp.committedBytes, cp.awaitingCompletion]),
  });
  const state = f.runtime.receivingFiles.get('archive');
  const { createEmptyCheckpoint } = f.load('lib/transfer/resumeCheckpoint');
  state.durableCheckpoint = createEmptyCheckpoint(f.metadata.size);
  state.protocolState = { ...state.protocolState, committedChunks: 100, committedBytes: 100 * f.metadata.chunkSize };
  state.streamWriter.truncate = async at => steps.push(at);
  await f.messageHandler({type: 'file-abort', payload: {fileId: 'archive', generation: 'generation-a', recover:false}});
  assert.deepEqual(steps,[6144000, 'close', [6144000,false]]);
  assert.equal(f.runtime.receivingFiles.size, 0);
  assert.equal(f.wire.length, 0);
});

test('rejection of live recovery aborts only the temporary stream and preserves the disk prefix', async () => {
  const steps = [];
  const f = fixture({ persist: async () => assert.fail('unclosed offset must not be persisted') });
  const state = f.runtime.receivingFiles.get('archive');
  const { createEmptyCheckpoint } = f.load('lib/transfer/resumeCheckpoint');
  state.durableCheckpoint = createEmptyCheckpoint(f.metadata.size);
  state.protocolState = { ...state.protocolState, committedChunks: 100, committedBytes: 100 * f.metadata.chunkSize };
  state.streamHandle = {createWritable: async () => assert.fail('writer reopened')};
  state.streamWriter.abort = async () => steps.push('abort');
  const msg = {type: 'file-abort', payload: {fileId:'archive', generation:'generation-a', issue:'file-read'}};
  await f.messageHandler(msg);
  await f.messageHandler(msg);
  assert.equal(f.wire.length, 1);
  assert.equal(f.wire[0].payload.committedChunks,100);
  await f.messageHandler({type:'resume-reject', payload:{fileId:'archive', requestGeneration:f.wire[0].payload.requestGeneration, reason:'无法恢复'}});
  assert.deepEqual(steps,['abort']);
  assert.equal(f.runtime.pendingStreamWriters.size, 0);
  assert.equal(f.reports.at(-1).issue,'resume-rejected');
});

test('a late save notice extends only the matching wait, never acknowledges data or renews on replay', async () => {
  for (const tail of [false, true]) {
    const h = harness();
    const { FileSendSession } = h.load('lib/transfer/fileSendSession');
    const state = { acknowledgedChunks: 4, sentChunks: 10, metadata: { totalChunks: tail ? 10 : 20 },
      sentBytes: 100, acknowledgedBytes: 40 };
    const flow = new FileSendSession(state, new AbortController());
    const pending = tail ? flow.submitted(() => 0, 30000) : flow.waitForProgress(30000);
    h.setNow(10000);
    flow.saving(4, 66102);
    flow.saving(11, 66102);
    assert.equal(flow.checkpointRemaining(), 0);
    flow.saving(6, 66102);
    h.setNow(30000);
    flow.saving(6, 500000);
    assert.equal(h.tick(30000), 1);
    assert.equal(flow.checkpointRemaining(), 89153);
    assert.equal(flow.state.acknowledgedChunks, 4);
    h.setNow(119153);
    assert.equal(h.tick(89153), 1);
    await assert.rejects(pending, tail ? /结果未知/ : /进度长时间未更新/);
    assert.equal(h.timers.size, 0);
  }
});
