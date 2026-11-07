import assert from 'node:assert/strict';
import test from 'node:test';

import { createRouteObserver, type RouteObservationBinding } from './routeObserver.ts';
import type { RouteSnapshot } from './networkRoute.ts';

function selectedPairReports(): Array<Record<string, unknown>> {
  return [
    { id: 'transport-1', type: 'transport', selectedCandidatePairId: 'pair-1' },
    {
      id: 'pair-1',
      type: 'candidate-pair',
      state: 'succeeded',
      nominated: true,
      localCandidateId: 'local-1',
      remoteCandidateId: 'remote-1',
      currentRoundTripTime: 0.025,
    },
    {
      id: 'local-1',
      type: 'local-candidate',
      candidateType: 'host',
      protocol: 'udp',
    },
    {
      id: 'remote-1',
      type: 'remote-candidate',
      candidateType: 'host',
      protocol: 'udp',
    },
  ];
}

function stats(reports = selectedPairReports()): RTCStatsReport {
  return reports as unknown as RTCStatsReport;
}

function mapStats(reports = selectedPairReports()): RTCStatsReport {
  return new Map(reports.map(report => [String(report.id), report])) as unknown as RTCStatsReport;
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function settleAsync(): Promise<void> {
  await new Promise<void>(resolve => setImmediate(resolve));
}

class FakeIceTransport {
  private readonly listeners = new Set<EventListener>();

  addEventListener(type: string, listener: EventListenerOrEventListenerObject | null): void {
    if (type !== 'selectedcandidatepairchange' || listener === null) return;
    this.listeners.add(typeof listener === 'function' ? listener : listener.handleEvent.bind(listener));
  }

  removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null): void {
    if (type !== 'selectedcandidatepairchange' || typeof listener !== 'function') return;
    this.listeners.delete(listener);
  }

  dispatchSelectedPairChange(): void {
    for (const listener of [...this.listeners]) listener(new Event('selectedcandidatepairchange'));
  }

  get listenerCount(): number {
    return this.listeners.size;
  }
}

class FakeTimers {
  private nextId = 1;
  private readonly callbacks = new Map<number, () => void>();
  private readonly delays = new Map<number, number>();

  readonly setTimer = (callback: () => void, delayMs: number): unknown => {
    const id = this.nextId++;
    this.callbacks.set(id, callback);
    this.delays.set(id, delayMs);
    return id;
  };

  readonly clearTimer = (handle: unknown): void => {
    this.callbacks.delete(handle as number);
    this.delays.delete(handle as number);
  };

  get pendingDelays(): number[] {
    return [...this.delays.values()];
  }

  fireNext(): void {
    const entry = this.callbacks.entries().next().value as [number, () => void] | undefined;
    assert.ok(entry, 'expected a scheduled timer');
    const [id, callback] = entry;
    this.callbacks.delete(id);
    this.delays.delete(id);
    callback();
  }
}

function fakePeer(
  getStats: () => Promise<RTCStatsReport>,
  iceTransport = new FakeIceTransport(),
): { peer: RTCPeerConnection; iceTransport: FakeIceTransport } {
  return {
    peer: {
      getStats,
      sctp: { transport: { iceTransport } },
    } as unknown as RTCPeerConnection,
    iceTransport,
  };
}

function binding(options: {
  peer: RTCPeerConnection;
  epoch?: number;
  current?: () => boolean;
  active?: () => boolean;
  published: RouteSnapshot[];
}): RouteObservationBinding {
  return {
    peer: options.peer,
    transportEpoch: options.epoch ?? 7,
    isCurrent: options.current ?? (() => true),
    isTransferActive: options.active ?? (() => false),
    publish: snapshot => options.published.push(snapshot),
  };
}

test('start samples the connected route and schedules the idle cadence', async () => {
  const timers = new FakeTimers();
  const published: RouteSnapshot[] = [];
  const { peer } = fakePeer(async () => stats());
  const observer = createRouteObserver({
    now: () => 1_234,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  observer.start(binding({ peer, published }));
  await settleAsync();

  assert.deepEqual(published, [{
    kind: 'p2p-lan',
    confidence: 'likely',
    transportEpoch: 7,
    candidateProtocol: 'udp',
    localCandidateType: 'host',
    remoteCandidateType: 'host',
    currentRttMs: 25,
    observedAt: 1_234,
  }]);
  assert.deepEqual(timers.pendingDelays, [10_000]);
});

test('publishes a LAN route from the map-shaped RTCStatsReport returned by browsers', async () => {
  const published: RouteSnapshot[] = [];
  const { peer } = fakePeer(async () => mapStats());
  const observer = createRouteObserver({ now: () => 1_234 });

  observer.start(binding({ peer, published }));
  await settleAsync();
  observer.stop();

  assert.equal(published.length, 1);
  assert.deepEqual(published[0], {
    kind: 'p2p-lan',
    confidence: 'likely',
    transportEpoch: 7,
    candidateProtocol: 'udp',
    localCandidateType: 'host',
    remoteCandidateType: 'host',
    currentRttMs: 25,
    observedAt: 1_234,
  });
});

test('reads transfer activity after each sample to choose 2s active and 10s idle cadence', async () => {
  const timers = new FakeTimers();
  const published: RouteSnapshot[] = [];
  let active = true;
  const { peer } = fakePeer(async () => stats());
  const observer = createRouteObserver({
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  observer.start(binding({ peer, active: () => active, published }));
  await settleAsync();
  assert.deepEqual(timers.pendingDelays, [2_000]);

  active = false;
  timers.fireNext();
  await settleAsync();
  assert.equal(published.length, 2);
  assert.deepEqual(timers.pendingDelays, [10_000]);
});

test('selected candidate-pair changes trigger an immediate sample and replace the timer', async () => {
  const timers = new FakeTimers();
  const published: RouteSnapshot[] = [];
  let calls = 0;
  const { peer, iceTransport } = fakePeer(async () => {
    calls += 1;
    return stats();
  });
  const observer = createRouteObserver({
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  observer.start(binding({ peer, published }));
  await settleAsync();
  assert.equal(iceTransport.listenerCount, 1);

  iceTransport.dispatchSelectedPairChange();
  await settleAsync();
  assert.equal(calls, 2);
  assert.equal(published.length, 2);
  assert.deepEqual(timers.pendingDelays, [10_000]);
});

test('triggers during an in-flight sample coalesce to exactly one follow-up sample', async () => {
  const first = deferred<RTCStatsReport>();
  const published: RouteSnapshot[] = [];
  let calls = 0;
  const { peer, iceTransport } = fakePeer(() => {
    calls += 1;
    return calls === 1 ? first.promise : Promise.resolve(stats());
  });
  const observer = createRouteObserver();

  observer.start(binding({ peer, published }));
  iceTransport.dispatchSelectedPairChange();
  iceTransport.dispatchSelectedPairChange();
  void observer.sampleNow();
  assert.equal(calls, 1);

  first.resolve(stats());
  await settleAsync();
  assert.equal(calls, 2);
  assert.equal(published.length, 2);
  observer.stop();
});

test('stop clears timers and listeners and prevents an in-flight result from publishing', async () => {
  const timers = new FakeTimers();
  const pending = deferred<RTCStatsReport>();
  const published: RouteSnapshot[] = [];
  const { peer, iceTransport } = fakePeer(() => pending.promise);
  const observer = createRouteObserver({
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  observer.start(binding({ peer, published }));
  assert.equal(iceTransport.listenerCount, 1);
  observer.stop();
  assert.equal(iceTransport.listenerCount, 0);
  assert.deepEqual(timers.pendingDelays, []);

  pending.resolve(stats());
  await settleAsync();
  assert.deepEqual(published, []);
  assert.deepEqual(timers.pendingDelays, []);
});

test('replacement drops the old peer and epoch result before sampling the new binding', async () => {
  const oldStats = deferred<RTCStatsReport>();
  const oldPublished: RouteSnapshot[] = [];
  const newPublished: RouteSnapshot[] = [];
  const old = fakePeer(() => oldStats.promise);
  const replacement = fakePeer(async () => stats());
  const observer = createRouteObserver();

  observer.start(binding({ peer: old.peer, epoch: 4, published: oldPublished }));
  observer.start(binding({ peer: replacement.peer, epoch: 5, published: newPublished }));
  assert.equal(old.iceTransport.listenerCount, 0);
  assert.equal(replacement.iceTransport.listenerCount, 1);

  oldStats.resolve(stats());
  await settleAsync();

  assert.deepEqual(oldPublished, []);
  assert.equal(newPublished.length, 1);
  assert.equal(newPublished[0].transportEpoch, 5);
  observer.stop();
});

test('restarting the same binding object still drops the prior start result', async () => {
  const first = deferred<RTCStatsReport>();
  const published: RouteSnapshot[] = [];
  let calls = 0;
  const { peer } = fakePeer(() => {
    calls += 1;
    return calls === 1 ? first.promise : Promise.resolve(stats());
  });
  const observer = createRouteObserver();
  const reusedBinding = binding({ peer, epoch: 8, published });

  observer.start(reusedBinding);
  observer.start(reusedBinding);
  first.resolve(stats());
  await settleAsync();
  observer.stop();

  assert.equal(calls, 2);
  assert.equal(published.length, 1);
});

test('a restart queued between flight completion and teardown starts the new binding sample', async () => {
  const timers = new FakeTimers();
  const first = deferred<RTCStatsReport>();
  const oldPublished: RouteSnapshot[] = [];
  const newPublished: RouteSnapshot[] = [];
  let calls = 0;
  const old = fakePeer(() => {
    calls += 1;
    return first.promise;
  });
  const replacement = fakePeer(async () => {
    calls += 1;
    return stats();
  });
  const observer = createRouteObserver({
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  observer.start(binding({ peer: old.peer, epoch: 30, published: oldPublished }));
  first.resolve(stats());
  queueMicrotask(() => {
    observer.start(binding({ peer: replacement.peer, epoch: 31, published: newPublished }));
  });
  await settleAsync();

  assert.equal(calls, 2);
  assert.equal(oldPublished.length, 1);
  assert.equal(newPublished.length, 1);
  assert.equal(newPublished[0].transportEpoch, 31);
  assert.deepEqual(timers.pendingDelays, [10_000]);
  observer.stop();
  assert.deepEqual(timers.pendingDelays, []);
});

test('a current getStats rejection publishes unknown and sampleNow never rejects', async () => {
  const published: RouteSnapshot[] = [];
  let calls = 0;
  const { peer } = fakePeer(() => {
    calls += 1;
    return calls === 1 ? Promise.resolve(stats()) : Promise.reject(new Error('stats unavailable'));
  });
  const observer = createRouteObserver({ now: () => 9_999 });
  observer.start(binding({ peer, epoch: 11, published }));
  await settleAsync();

  await assert.doesNotReject(observer.sampleNow());
  assert.deepEqual(published[1], {
    kind: 'unknown',
    confidence: 'unknown',
    transportEpoch: 11,
    observedAt: 9_999,
  });
  observer.stop();
});

test('a stale getStats rejection publishes nothing for the replaced binding', async () => {
  const oldStats = deferred<RTCStatsReport>();
  const oldPublished: RouteSnapshot[] = [];
  const newPublished: RouteSnapshot[] = [];
  const old = fakePeer(() => oldStats.promise);
  const replacement = fakePeer(async () => stats());
  const observer = createRouteObserver();

  observer.start(binding({ peer: old.peer, epoch: 20, published: oldPublished }));
  observer.start(binding({ peer: replacement.peer, epoch: 21, published: newPublished }));
  oldStats.reject(new Error('old peer closed'));
  await settleAsync();

  assert.deepEqual(oldPublished, []);
  assert.equal(newPublished.length, 1);
  assert.equal(newPublished[0].transportEpoch, 21);
  observer.stop();
});
