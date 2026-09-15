import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SessionIceConfigController,
  StaleSessionIceConfigError,
  fetchSessionIceServers,
  type SessionIceDeadlineScheduler,
  type SessionIceCredentials,
} from './sessionIceConfig.ts';
import { AttemptScopedSingleFlight } from './attemptScopedSingleFlight.ts';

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

class ManualDeadlineScheduler implements SessionIceDeadlineScheduler {
  private now = 0;
  private nextHandle = 1;
  private readonly tasks = new Map<number, { deadline: number; callback: () => void }>();

  setTimeout(callback: () => void, delayMs: number): unknown {
    const handle = this.nextHandle;
    this.nextHandle += 1;
    this.tasks.set(handle, { deadline: this.now + delayMs, callback });
    return handle;
  }

  clearTimeout(handle: unknown): void {
    this.tasks.delete(Number(handle));
  }

  advanceBy(elapsedMs: number): void {
    this.now += elapsedMs;
    const due = [...this.tasks.entries()]
      .filter(([, task]) => task.deadline <= this.now)
      .sort((left, right) => left[1].deadline - right[1].deadline);
    for (const [handle, task] of due) {
      if (!this.tasks.delete(handle)) continue;
      task.callback();
    }
  }

  get pendingCount(): number {
    return this.tasks.size;
  }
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

test('a five-second ICE deadline aborts a hung fetch and unblocks one peer-creation flight with fallback', async () => {
  const scheduler = new ManualDeadlineScheduler();
  const configs = new SessionIceConfigController<object>(scheduler);
  const peerCreations = new AttemptScopedSingleFlight<object, RTCIceServer[] | null>();
  const attempt = {};
  let requestSignal: AbortSignal | undefined;
  let creationCount = 0;

  configs.start(attempt, credentials, async (_credentials, signal) => {
    requestSignal = signal;
    return new Promise<RTCIceServer[]>(() => {});
  });
  await Promise.resolve();

  const firstCreation = peerCreations.run(attempt, async () => {
    const servers = await configs.wait(attempt);
    creationCount += 1;
    return servers;
  });
  const duplicateCreation = peerCreations.run(attempt, async () => {
    creationCount += 1;
    return [{ urls: 'turn:duplicate-creation.example.test' }];
  });
  let settled = false;
  void firstCreation.then(() => { settled = true; });

  assert.equal(scheduler.pendingCount, 1);
  scheduler.advanceBy(4_999);
  await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(requestSignal?.aborted, false);

  scheduler.advanceBy(1);
  assert.equal(await firstCreation, null);
  assert.equal(await duplicateCreation, null);
  assert.equal(creationCount, 1);
  assert.equal(requestSignal?.aborted, true);
  assert.equal(scheduler.pendingCount, 0);
  assert.equal(configs.isCurrent(attempt), true);
});

test('replacement cancels the old deadline and a late response cannot publish over the new attempt', async () => {
  const scheduler = new ManualDeadlineScheduler();
  const configs = new SessionIceConfigController<object>(scheduler);
  const oldAttempt = {};
  const replacementAttempt = {};
  const oldResult = deferred<RTCIceServer[]>();
  const replacementResult = deferred<RTCIceServer[]>();
  let oldSignal: AbortSignal | undefined;

  configs.start(oldAttempt, credentials, async (_credentials, signal) => {
    oldSignal = signal;
    return oldResult.promise;
  });
  const oldWait = configs.wait(oldAttempt);
  await Promise.resolve();
  assert.equal(scheduler.pendingCount, 1);

  configs.start(replacementAttempt, {
    ...credentials,
    relayToken: 'replacement-secret-token',
  }, async () => replacementResult.promise);

  assert.equal(oldSignal?.aborted, true);
  assert.equal(scheduler.pendingCount, 1);
  await assert.rejects(oldWait, StaleSessionIceConfigError);

  oldResult.resolve([{ urls: 'turn:late-old.example.test', credential: 'old-secret' }]);
  await Promise.resolve();
  assert.equal(configs.isCurrent(replacementAttempt), true);
  assert.equal(scheduler.pendingCount, 1);

  replacementResult.resolve([{ urls: 'stun:replacement.example.test' }]);
  assert.deepEqual(
    await configs.wait(replacementAttempt),
    [{ urls: 'stun:replacement.example.test' }],
  );
  assert.equal(scheduler.pendingCount, 0);
});

test('cleanup aborts a hung ICE fetch, removes its deadline, and settles stale waiters', async () => {
  const scheduler = new ManualDeadlineScheduler();
  const configs = new SessionIceConfigController<object>(scheduler);
  const attempt = {};
  let requestSignal: AbortSignal | undefined;

  configs.start(attempt, credentials, async (_credentials, signal) => {
    requestSignal = signal;
    return new Promise<RTCIceServer[]>(() => {});
  });
  const wait = configs.wait(attempt);
  await Promise.resolve();
  assert.equal(scheduler.pendingCount, 1);

  configs.clear(attempt);

  assert.equal(requestSignal?.aborted, true);
  assert.equal(scheduler.pendingCount, 0);
  assert.equal(configs.isCurrent(attempt), false);
  await assert.rejects(wait, StaleSessionIceConfigError);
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
