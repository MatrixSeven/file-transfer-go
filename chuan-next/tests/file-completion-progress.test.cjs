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
function harness() {
  const root = path.resolve(__dirname, '../src');
  const cache = new Map();
  const effects = [];
  const refs = [];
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
    console: { log() {}, info() {}, warn() {}, error() {} },
    File, Blob, Uint8Array, ArrayBuffer, DataView, TextEncoder, TextDecoder,
    crypto: webcrypto,
    setTimeout: callback => ({ callback }), clearTimeout() {},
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
  return { load, refs, flushEffects: () => { for (const effect of effects.splice(0)) effect(); } };
}

function fixture({ size = 729.5 * 1024 * 1024, streamed = true, close = async () => {}, persist = async () => {} } = {}) {
  const h = harness();
  const wire = [];
  const reports = [];
  let messageHandler;
  const connection = {
    transportEpoch: 1, isConnected: true, isPeerConnected: true, error: null,
    currentRoom: { code: 'test', role: 'receiver' },
    getChannelState: () => 'open', setTransferActivity() {},
    reportProgress: report => reports.push(report),
    sendMessage: message => { wire.push(message); return true; },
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
    streamWriter: streamed ? writer : undefined, writeChain: Promise.resolve(), writeError: null,
    completionPending: false, completionOnly: false,
  });
  runtime.activeReceiveFile = metadata.id;
  const progress = [];
  const queueCompletions = [];
  let folderProgress = new Map();
  let currentFile = null;
  const noOp = () => {};
  const payload = { folders: [{ path: '' }], files: [metadata] };
  h.load('hooks/file-transfer/useFileTransferEventBindings').useFileTransferEventBindings({
    business, connection, mode: 'receive', sendMode: 'file', receiveType: 'folder',
    folderPayload: payload, folderFileMapRef: { current: new Map() }, connectionError: null,
    files: { setDownloadedFiles: noOp, setFileList: noOp, updateFileStatus: noOp, updateFileProgress: noOp },
    resume: { updateProgress: persist },
    setReceiveType: noOp, setReceivedFolderPayload: noOp, setSelectedFolderPath: noOp,
    setStreamedFiles: noOp, setFileSizeDialog: noOp,
    setFolderFileProgress: update => { folderProgress = typeof update === 'function' ? update(folderProgress) : update; },
    setCurrentTransferFile: update => { currentFile = typeof update === 'function' ? update(currentFile) : update; },
    clearResumeRetry: noOp, completeFolderDownload: id => queueCompletions.push(folderProgress.get(id)?.progress),
  });
  h.flushEffects();
  business.onFileProgress(value => progress.push(value));
  runtime.events.fileProgress.emit({ fileId: metadata.id, fileName: metadata.name, progress: 99.9, speed: 27 * 1024 * 1024, eta: 1 });
  const complete = overrides => messageHandler({ type: 'file-complete', payload: {
    protocolVersion: 2, fileId: metadata.id, generation: protocolState.generation,
    size, totalChunks: metadata.totalChunks, integrityHash: protocolState.integrityHash, ...overrides,
  } });
  return {
    ...h, metadata, complete, progress, queueCompletions, wire, reports,
    get folderProgress() { return folderProgress; }, get currentFile() { return currentFile; },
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
  assert.equal(f.currentFile, null);
  assert.deepEqual(f.queueCompletions, [100]);
  assert.equal(f.reports.length, 1);
  assert.equal(f.reports[0].maskedName, 'dr**er.zip');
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
  assert(f.wire.some(message => message.type === 'file-complete-ack' && message.payload.success === false));
});

for (const size of [0, 3]) test(`memory-mode completion (${size} bytes) also publishes terminal progress`, async () => {
  const f = fixture({ size, streamed: false });
  await f.complete();
  assert.equal(f.folderProgress.get('archive').progress, 100);
  assert.deepEqual(f.queueCompletions, [100]);
  assert.equal(f.reports.length, 1);
  assert.equal(f.reports[0].maskedName, 'dr**er.zip');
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
