import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SessionIceConfigController,
  StaleSessionIceConfigError,
  fetchSessionIceServers,
  type SessionIceCredentials,
} from './sessionIceConfig.ts';

const credentials: SessionIceCredentials = {
  code: 'ROOM42',
  role: 'sender',
  protocolVersion: 2,
  relayToken: 'session-secret-token',
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

test('session ICE fetch authenticates in a header without putting the token in the URL', async () => {
  let requestURL = '';
  let requestInit: RequestInit | undefined;
  const controller = new AbortController();

  const servers = await fetchSessionIceServers(
    credentials,
    async (input, init) => {
      requestURL = String(input);
      requestInit = init;
      return {
        ok: true,
        json: async () => ({
          success: true,
          servers: [
            {
              urls: 'turn:private.example.test',
              username: 'turn-user',
              credential: 'turn-secret',
              type: 'turn',
            },
          ],
        }),
      };
    },
    controller.signal,
  );

  assert.equal(requestURL, '/api/ice-servers?code=ROOM42&role=sender&protocol=2');
  assert.equal(requestURL.includes(credentials.relayToken), false);
  assert.equal(new Headers(requestInit?.headers).get('Authorization'), 'Bearer session-secret-token');
  assert.equal(requestInit?.cache, 'no-store');
  assert.equal(requestInit?.signal, controller.signal);
  assert.deepEqual(servers, [{
    urls: 'turn:private.example.test',
    username: 'turn-user',
    credential: 'turn-secret',
  }]);
});

test('replacement attempt aborts and rejects stale ICE work without publishing its result', async () => {
  const configs = new SessionIceConfigController<object>();
  const oldAttempt = {};
  const replacementAttempt = {};
  const oldResult = deferred<RTCIceServer[]>();
  let oldSignal: AbortSignal | undefined;

  configs.start(oldAttempt, credentials, async (_credentials, signal) => {
    oldSignal = signal;
    return oldResult.promise;
  });
  const staleWait = configs.wait(oldAttempt);
  await Promise.resolve();

  configs.start(replacementAttempt, {
    ...credentials,
    relayToken: 'replacement-secret-token',
  }, async () => [{ urls: 'stun:replacement.example.test' }]);

  assert.equal(oldSignal?.aborted, true);
  oldResult.resolve([{ urls: 'turn:stale.example.test', credential: 'stale-secret' }]);
  await assert.rejects(staleWait, StaleSessionIceConfigError);
  assert.deepEqual(
    await configs.wait(replacementAttempt),
    [{ urls: 'stun:replacement.example.test' }],
  );
});

test('cleanup aborts the exact request and removes all in-memory session ICE state', async () => {
  const configs = new SessionIceConfigController<object>();
  const attempt = {};
  const pending = deferred<RTCIceServer[]>();
  let requestSignal: AbortSignal | undefined;

  configs.start(attempt, credentials, async (_credentials, signal) => {
    requestSignal = signal;
    return pending.promise;
  });
  const wait = configs.wait(attempt);
  await Promise.resolve();

  assert.equal(configs.isCurrent(attempt), true);
  configs.clear(attempt);
  assert.equal(requestSignal?.aborted, true);
  assert.equal(configs.isCurrent(attempt), false);
  pending.resolve([{ urls: 'turn:late.example.test', credential: 'late-secret' }]);
  await assert.rejects(wait, StaleSessionIceConfigError);
});

test('an active failed session ICE request resolves to a local fallback signal without retaining credentials', async () => {
  const configs = new SessionIceConfigController<object>();
  const attempt = {};
  configs.start(attempt, credentials, async () => {
    throw new Error('network unavailable');
  });

  assert.equal(await configs.wait(attempt), null);
  assert.equal(configs.isCurrent(attempt), true);
  configs.clear();
  assert.equal(configs.isCurrent(attempt), false);
});

test('session ICE merge purges legacy remote credentials and persists only user-owned servers', async () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const values = new Map<string, string>([
    ['webrtc-ice-servers-remote-cache', JSON.stringify([
      { urls: 'turn:stale.example.test', credential: 'stale-remote-secret', isRemote: true },
    ])],
    ['webrtc-ice-servers-config-090901', JSON.stringify([
      {
        id: 'stale-remote',
        urls: 'turn:stale.example.test',
        credential: 'stale-remote-secret',
        type: 'turn',
        enabled: true,
        isRemote: true,
      },
      {
        id: 'custom-stun',
        urls: 'stun:custom.example.test',
        type: 'stun',
        enabled: true,
      },
    ])],
  ]);
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {} });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });

  try {
    const { getIceServersConfig } = await import('../settings/useIceServersConfig.ts');
    const merged = getIceServersConfig([{
      urls: 'turn:session.example.test',
      username: 'session-user',
      credential: 'session-secret',
    }]);

    assert.deepEqual(merged, [
      {
        urls: 'turn:session.example.test',
        username: 'session-user',
        credential: 'session-secret',
      },
      { urls: 'stun:custom.example.test' },
    ]);
    assert.equal(values.has('webrtc-ice-servers-remote-cache'), false);
    const persisted = values.get('webrtc-ice-servers-config-090901') ?? '';
    assert.equal(persisted.includes('stale-remote-secret'), false);
    assert.equal(persisted.includes('session-secret'), false);
    assert.equal(persisted.includes('stun:custom.example.test'), true);
  } finally {
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else Reflect.deleteProperty(globalThis, 'window');
    if (originalLocalStorage) Object.defineProperty(globalThis, 'localStorage', originalLocalStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});
