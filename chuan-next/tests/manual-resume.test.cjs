const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const { FileTransferEvents } = require('../src/hooks/file-transfer/fileTransferEvents.ts');
const { createFileTransferSubscriptions } = require('../src/hooks/file-transfer/fileTransferSubscriptions.ts');
const { createEmptyCheckpoint } = require('../src/lib/transfer/resumeCheckpoint.ts');
const { advanceIntegrityHash, sha256Hex } = require('../src/lib/transfer/protocolV2.ts');
const { assertTransferSaveAdmission } = require('../src/lib/transfer/resumeState.ts');

// Run actual UI callbacks and hooks. Only the browser, React lifecycle and storage are simulated.
const compiled = new Map();
function loader(storage, window) {
  const slots = [];
  let slot = 0;
  const react = {
    useState(initial) {
      const key = slot++;
      if (!(key in slots)) slots[key] = typeof initial === 'function' ? initial() : initial;
      return [slots[key], value => { slots[key] = typeof value === 'function' ? value(slots[key]) : value; }];
    },
    useRef: current => slots[slot++] ??= { current },
    useMemo: fn => fn(), useCallback: fn => fn, useEffect() {},
  };
  const mocks = {
    react, '@/lib/client-id': { getClientId: () => 'browser' },
    '@/services/transfer/TransferStorage': { transferStorage: storage },
    '@/components/ui/toast-simple': { useToast: () => ({}) },
    '@/components/ui/button': { Button: 'button' }, '@/components/ui/input': { Input: 'input' },
    '@/components/ConnectionStatus': {}, '@/lib/room-utils': {},
  };
  const load = file => {
    if (!compiled.has(file)) {
      const code = fs.readFileSync(require.resolve('../src/' + file), 'utf8');
      compiled.set(file, ts.transpileModule(code, { compilerOptions: {
        module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX,
      } }).outputText);
    }
    const exports = {};
    vm.runInNewContext(compiled.get(file), {
      exports, window, DOMException, setTimeout, AbortController,
      require: name => mocks[name] || (name.startsWith('@/') ? require('../src/' + name.slice(2) + '.ts') : require(name)),
    });
    return exports;
  };
  return { load, react, reset: () => { slot = 0; } };
}

async function fixture(mode = 'receive', size = 6 * 1024 ** 3) {
  const calls = [];
  const item = { id: 'f', name: 'archive.zip', type: 'application/zip', size, status: 'ready' };
  const checkpoint = createEmptyCheckpoint(item.size);
  const bytes = new Uint8Array(checkpoint.chunkSize);
  const handle = {
    getFile: async () => new Blob([bytes]),
    createWritable: async () => ({
      truncate: async size => calls.push(['truncate', size]),
      seek: async offset => calls.push(['seek', offset]),
      abort: async () => {},
    }),
  };
  const record = {
    id: item.id, fileId: item.id, fileName: item.name, fileSize: item.size, fileType: item.type,
    clientId: 'browser', roomCode: 'ROOM01', generation: 'paused', fileHandle: handle,
    ...checkpoint, committedChunks: 1, committedBytes: bytes.length,
    integrityHash: await advanceIntegrityHash(checkpoint.integrityHash, await sha256Hex(bytes)),
  };
  const storage = {
    getTransfer: async () => record,
    saveTransfer: async (_, admission) => assertTransferSaveAdmission(record.generation, admission),
    verifyFileHandlePermission: async () => true,
    updateCheckpoint: async (id, state, reset, generation, transition) => {
      assert.equal(id, record.id);
      assert.equal(transition.expectedGeneration, record.generation);
      assert.equal(reset, false);
      Object.assign(record, state, { generation });
    },
  };
  const browser = { showSaveFilePicker: async () => { calls.push('picker'); return handle; } };
  const h = loader(storage, browser);
  const { useResumeTransfer } = h.load('hooks/file-transfer/useResumeTransfer.ts');
  const { useTransferDownloads } = h.load('hooks/file-transfer/useTransferDownloads.ts');
  const { useFileTransferEventBindings } = h.load('hooks/file-transfer/useFileTransferEventBindings.ts');
  const render = (roomCode = 'ROOM01') => {
    h.reset();
    return useResumeTransfer({
      roomCode, enabled: mode === 'receive', isConnected: true, isDataChannelReady: true, transportEpoch: 3,
      noteResumeProgress() {}, registerStreamWriter: async () => 'writer', unregisterStreamWriter: async () => {},
      onSendResumeRequest: async (expected, owner, epoch) => {
        calls.push(['resume-request', expected.committedBytes, owner, epoch]);
        return true;
      },
    });
  };
  const events = new FileTransferEvents();
  const statuses = [];
  let folder = new Map([['f', { progress: 99.9 }], ['other', { progress: 23 }]]);
  h.react.useEffect = fn => fn();
  const resume = render();
  useFileTransferEventBindings({
    business: createFileTransferSubscriptions(events), files: { updateFileStatus: (...args) => statuses.push(args) },
    connection: {}, mode, resume, showToast() {},
    failFolderDownload: () => { if (mode === 'send') assert.fail('sender advanced receiver queue'); },
    setFolderFileProgress: update => { folder = update(folder); },
  });
  h.react.useEffect = () => {};
  const fail = () => events.fileFailed.emitAsync({
    fileId: item.id, generation: record.generation, origin: mode === 'send' ? 'send' : 'abort-recovery', reason: 'paused',
  });
  const download = (resume, folder = false) => useTransferDownloads({
    receiveType: folder ? 'folder' : 'file', supportsDirectoryAccessApi: true,
    streamedFiles: new Set(), downloadedFiles: new Map(), fileList: folder ? [] : [item],
    receivedFolderPayload: { files: [{ ...item, name: 'nested/' + item.name }] },
    business: {}, resume, onResume: resume.resumeTransfer, requestFile: () => calls.push('file-request'), showToast() {},
  }).handleDownloadRequest;
  return { h, item, render, record, storage, calls, fail, download, browser,
    get folder() { return folder; }, statuses };
}

for (const folder of [false, true]) test('paused ' + (folder ? 'directory item' : 'file') + ' resumes through the page action', async () => {
  const f = await fixture();
  await f.fail();
  const resumed = f.render();
  assert(!resumed.showResumeDialog);
  assert(resumed.pendingById.has(f.item.id));
  const onClick = f.download(resumed, folder);
  const props = { pendingById: resumed.pendingById, isConnected: true };
  const ui = folder
    ? f.h.load('components/webrtc/WebRTCFolderReceive.tsx').WebRTCFolderReceive({ ...props, payload: { files: [f.item], folders: [{path: ''}] }, onDownloadSingle: onClick })
    : f.h.load('components/webrtc/WebRTCFileReceive.tsx').WebRTCFileReceive({ ...props, files: [f.item], onDownloadFile: onClick });
  function findButton(value) {
    if (Array.isArray(value)) return value.map(findButton).find(Boolean);
    if (value?.type === 'button' && (value.props.title === '继续传输' || value.props.children?.includes?.('继续传输'))) return value.props;
    if (value?.props) return findButton(value.props.children);
  }
  const button = findButton(ui);
  assert(button && !button.disabled);
  const offset = f.record.committedBytes;
  await button.onClick();
  assert.deepEqual(f.calls, [['truncate', offset], ['seek', offset], ['resume-request', offset, 'writer', 3]]);
});

test('a transient read error leaves the checkpoint untouched and the next click resumes there', async () => {
  const f = await fixture();
  await f.fail();
  const { fileHandle, committedBytes, generation } = f.record;
  const read = fileHandle.getFile;
  const save = f.storage.updateCheckpoint;
  let writes = 0;
  f.storage.updateCheckpoint = async (...args) => { writes++; await save(...args); };
  fileHandle.getFile = async () => { throw new Error('temporarily unavailable'); };
  await f.download(f.render())(f.item.id);
  assert.equal(writes, 0);
  assert.equal(f.record.generation, generation);
  assert.equal(f.record.committedBytes, committedBytes);
  assert.deepEqual(f.calls, []);

  fileHandle.getFile = read;
  const retry = f.render();
  assert.equal(retry.pendingById.get(f.item.id).generation, generation);
  await f.download(retry)(f.item.id);
  assert.equal(writes, 1);
  assert.deepEqual(f.calls, [['truncate', committedBytes], ['seek', committedBytes], ['resume-request', committedBytes, 'writer', 3]]);
});

test('a confirmed short file cannot restart until the reset has been saved', async () => {
  const f = await fixture();
  await f.fail();
  f.record.fileHandle.getFile = async () => new Blob([]);
  f.storage.updateCheckpoint = async (id, state, reset) => {
    f.calls.push(['save', state.committedBytes, reset]);
    throw new Error('storage unavailable');
  };
  await f.download(f.render())(f.item.id);
  assert.deepEqual(f.calls, [['save', 0, true]]);
  assert(f.render().pendingById.has(f.item.id));
});

test('a stale create-only collision never starts an in-memory request at zero', async () => {
  const f = await fixture('receive', 1024 ** 2);
  await f.download(f.render())(f.item.id);
  assert.deepEqual(f.calls, ['picker']);
  assert(f.render().pendingById.has(f.item.id));
});

test('memory mode remains available for small new files only', async () => {
  for (const size of [1024 ** 2, 6 * 1024 ** 3]) {
    const f = await fixture('receive', size);
    delete f.browser.showSaveFilePicker;
    await f.download(f.render())(f.item.id);
    assert.deepEqual(f.calls, size === 1024 ** 2 ? ['file-request'] : []);
  }
});

test('a resume action cannot reuse a previous room or a replaced record', async () => {
  const f = await fixture();
  await f.fail();
  const stale = f.render();
  assert(!f.render('ROOM02').pendingById.has(f.item.id));
  await f.download(stale)(f.item.id);
  f.record.roomCode = 'ROOM02';
  await f.download(f.render())(f.item.id);
  assert.deepEqual(f.calls, []);
});

test('a newer generation owns its checkpoint even if file metadata and room match', async () => {
  const f = await fixture();
  await f.fail();
  const stale = f.render();
  f.record.generation = 'new';
  await f.download(stale)(f.item.id);
  assert.equal(f.record.generation, 'new');
  assert.deepEqual(f.calls, []);
});

test('sender failures release only the affected transfer', async () => {
  const f = await fixture('send');
  await f.fail();
  assert.deepEqual(f.statuses, [['f', 'ready', 0]]);
  assert(!f.folder.has('f'));
  assert.equal(f.folder.get('other').progress, 23);
  assert.deepEqual(f.calls, []);
});
