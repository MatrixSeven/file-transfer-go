import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  TransportEpochController,
  TransportError,
  activateTransportCandidate,
  captureTransportAdmission,
  decideP2POpenAdmission,
  isTransportAdmissionCurrent,
  relayShutdownPublicationPatch,
  selectAuthoritativeTransport,
  shutdownCurrentTransport,
  waitForTransportBufferDrain,
  type BufferDrainClock,
  type BufferDrainTarget,
} from './transportEpoch.ts';

function expectTransportError(code: TransportError['code']) {
  return (error: unknown) => error instanceof TransportError && error.code === code;
}

function target(identity: object, state: { open: boolean; bufferedAmount: number }): BufferDrainTarget {
  return {
    identity,
    isOpen: () => state.open,
    getBufferedAmount: () => state.bufferedAmount,
  };
}

class ManualClock implements BufferDrainClock {
  private nextId = 1;
  readonly timeouts = new Map<number, () => void>();
  readonly intervals = new Map<number, () => void>();
  clearedTimeouts = 0;
  clearedIntervals = 0;

  setTimeout(callback: () => void): ReturnType<typeof setTimeout> {
    const id = this.nextId++;
    this.timeouts.set(id, callback);
    return id as unknown as ReturnType<typeof setTimeout>;
  }

  clearTimeout(timer: ReturnType<typeof setTimeout>): void {
    if (this.timeouts.delete(timer as unknown as number)) {
      this.clearedTimeouts++;
    }
  }

  setInterval(callback: () => void): ReturnType<typeof setInterval> {
    const id = this.nextId++;
    this.intervals.set(id, callback);
    return id as unknown as ReturnType<typeof setInterval>;
  }

  clearInterval(timer: ReturnType<typeof setInterval>): void {
    if (this.intervals.delete(timer as unknown as number)) {
      this.clearedIntervals++;
    }
  }

  tickIntervals(): void {
    for (const callback of [...this.intervals.values()]) {
      callback();
    }
  }

  fireTimeouts(): void {
    for (const [id, callback] of [...this.timeouts.entries()]) {
      this.timeouts.delete(id);
      callback();
    }
  }
}

describe('transport epoch admission', () => {
  it('keeps a locked open relay authoritative when a P2P channel opens late', () => {
    assert.equal(decideP2POpenAdmission(true), 'keep-relay');
    assert.equal(decideP2POpenAdmission(false), 'activate-p2p');
  });

  it('keeps P2P blocked while a locked relay is open, closing, or closed', () => {
    for (const { state, relayUsable } of [
      { state: 'open', relayUsable: true },
      { state: 'closing', relayUsable: false },
      { state: 'closed', relayUsable: false },
    ]) {
      const relay = {};
      const p2p = {};
      assert.equal(decideP2POpenAdmission(true), 'keep-relay', state);
      assert.equal(selectAuthoritativeTransport({
        relayLocked: true,
        relay,
        relayUsable,
        p2p,
        p2pUsable: true,
      }), relayUsable ? relay : null, state);
    }

    const p2p = {};
    assert.equal(selectAuthoritativeTransport({
      relayLocked: false,
      relay: {},
      relayUsable: false,
      p2p,
      p2pUsable: true,
    }), p2p);
  });

  it('does not advance or publish a relay candidate that is not open', () => {
    const epochs = new TransportEpochController();
    const relay = {};

    assert.equal(activateTransportCandidate(epochs, relay, false), false);
    assert.equal(epochs.current, 0);
    assert.equal(epochs.activeTransport, null);

    assert.equal(activateTransportCandidate(epochs, relay, true), true);
    assert.equal(epochs.current, 1);
    assert.equal(epochs.activeTransport, relay);
  });

  it('invalidates a captured epoch when the active transport is replaced', () => {
    const epochs = new TransportEpochController();
    const first = {};
    const replacement = {};

    epochs.activate(first);
    const captured = epochs.capture();
    epochs.activate(replacement);

    assert.equal(epochs.current, captured + 1);
    assert.throws(
      () => epochs.assertUsable(replacement, captured),
      expectTransportError('transport-changed'),
    );
  });

  it('rejects a stale transport before a send can be admitted', () => {
    const epochs = new TransportEpochController();
    const oldTransport = {};
    const replacement = {};

    epochs.activate(oldTransport);
    const captured = epochs.capture();
    epochs.activate(replacement);

    assert.throws(
      () => epochs.assertUsable(oldTransport, captured),
      expectTransportError('transport-changed'),
    );
  });

  it('ignores stale close events without changing or clearing the replacement', () => {
    const epochs = new TransportEpochController();
    const oldTransport = {};
    const replacement = {};

    epochs.activate(oldTransport);
    epochs.activate(replacement);
    const replacementEpoch = epochs.capture();

    assert.equal(epochs.close(oldTransport), false);
    assert.equal(epochs.current, replacementEpoch);
    assert.equal(epochs.activeTransport, replacement);
  });

  it('rejects a stale inbound source both by epoch and current object identity', async () => {
    const epochs = new TransportEpochController();
    const source = {};
    epochs.activate(source);
    const admission = captureTransportAdmission(epochs, source);

    assert.equal(isTransportAdmissionCurrent(epochs, admission, true), true);

    // Models Blob.arrayBuffer(): ownership may change while conversion awaits.
    await Promise.resolve();
    epochs.activate({});
    assert.equal(isTransportAdmissionCurrent(epochs, admission, true), false);

    const currentAdmission = captureTransportAdmission(epochs, epochs.activeTransport!);
    assert.equal(isTransportAdmissionCurrent(epochs, currentAdmission, false), false);
  });

  it('skips a delayed P2P sync request after transport ownership changes', () => {
    const epochs = new TransportEpochController();
    const p2p = {};
    epochs.activate(p2p);
    const delayedSyncAdmission = captureTransportAdmission(epochs, p2p);

    epochs.activate({});

    assert.equal(isTransportAdmissionCurrent(epochs, delayedSyncAdmission, true), false);
  });

  it('shuts down only the current socket and releases manager ownership before clearing and close', () => {
    const socket = {};
    const socketRef: { current: object | null } = { current: socket };
    const order: string[] = [];

    assert.equal(shutdownCurrentTransport(
      socketRef,
      socket,
      (current) => {
        assert.equal(current, socket);
        assert.equal(socketRef.current, socket);
        order.push('release-manager');
      },
      () => {
        assert.equal(socketRef.current, null);
        order.push('close-socket');
      },
      () => {
        assert.equal(socketRef.current, socket);
        order.push('clear-timeout');
      },
    ), true);
    assert.deepEqual(order, ['release-manager', 'clear-timeout', 'close-socket']);

    const replacement = {};
    socketRef.current = replacement;
    assert.equal(shutdownCurrentTransport(
      socketRef,
      socket,
      () => order.push('stale-release'),
      () => order.push('stale-close'),
      () => order.push('stale-clear-timeout'),
    ), false);
    assert.equal(socketRef.current, replacement);
    assert.deepEqual(order, ['release-manager', 'clear-timeout', 'close-socket']);
  });

  it('unpublishes only a failed or cancelled active relay without replacing caller errors', () => {
    const publishedRelay = {
      isConnected: true,
      isPeerConnected: true,
      transportMode: 'relay' as const,
      error: 'caller-owned error',
    };

    assert.deepEqual(relayShutdownPublicationPatch(publishedRelay, 'failure'), {
      isConnected: false,
      isPeerConnected: false,
      transportMode: 'p2p',
    });
    assert.deepEqual(relayShutdownPublicationPatch(publishedRelay, 'cancel'), {
      isConnected: false,
      isPeerConnected: false,
      transportMode: 'p2p',
    });
    assert.equal(relayShutdownPublicationPatch(publishedRelay, 'preserve'), null);
    assert.equal(relayShutdownPublicationPatch({
      ...publishedRelay,
      transportMode: 'p2p',
    }, 'failure'), null);
  });
});

describe('strict buffer drain', () => {
  it('resolves while the captured transport and epoch remain unchanged', async () => {
    const epochs = new TransportEpochController();
    const identity = {};
    const state = { open: true, bufferedAmount: 8 };
    epochs.activate(identity);

    await waitForTransportBufferDrain({
      epochs,
      target: target(identity, state),
      expectedEpoch: epochs.capture(),
      threshold: 8,
    });
  });

  it('rejects immediately when the epoch changes during a drain', async () => {
    const epochs = new TransportEpochController();
    const identity = {};
    const state = { open: true, bufferedAmount: 9 };
    const clock = new ManualClock();
    epochs.activate(identity);

    const draining = waitForTransportBufferDrain({
      epochs,
      target: target(identity, state),
      expectedEpoch: epochs.capture(),
      threshold: 8,
      clock,
    });
    epochs.activate({});

    await assert.rejects(draining, expectTransportError('transport-changed'));
    assert.equal(clock.timeouts.size, 0);
    assert.equal(clock.intervals.size, 0);
  });

  it('rejects an active drain when its channel closes', async () => {
    const epochs = new TransportEpochController();
    const identity = {};
    const state = { open: true, bufferedAmount: 9 };
    const clock = new ManualClock();
    epochs.activate(identity);

    const draining = waitForTransportBufferDrain({
      epochs,
      target: target(identity, state),
      threshold: 8,
      clock,
    });
    state.open = false;
    epochs.close(identity);

    await assert.rejects(draining, expectTransportError('channel-closed'));
  });

  it('rejects a drain that exceeds its timeout', async () => {
    const epochs = new TransportEpochController();
    const identity = {};
    const state = { open: true, bufferedAmount: 9 };
    const clock = new ManualClock();
    epochs.activate(identity);

    const draining = waitForTransportBufferDrain({
      epochs,
      target: target(identity, state),
      threshold: 8,
      clock,
    });
    clock.fireTimeouts();

    await assert.rejects(draining, expectTransportError('buffer-drain-timeout'));
  });

  it('rejects when no active transport is available', async () => {
    const epochs = new TransportEpochController();
    const identity = {};

    await assert.rejects(
      waitForTransportBufferDrain({
        epochs,
        target: target(identity, { open: false, bufferedAmount: 0 }),
      }),
      expectTransportError('channel-unavailable'),
    );
  });

  it('reports transport-changed before unavailable for a stale expected epoch', async () => {
    const epochs = new TransportEpochController();
    const identity = {};
    epochs.activate(identity);
    const captured = epochs.capture();
    epochs.close(identity);

    await assert.rejects(
      waitForTransportBufferDrain({
        epochs,
        target: target(identity, { open: false, bufferedAmount: 0 }),
        expectedEpoch: captured,
      }),
      expectTransportError('transport-changed'),
    );
  });

  it('supports concurrent waiters and cleans each timer exactly once', async () => {
    const epochs = new TransportEpochController();
    const identity = {};
    const state = { open: true, bufferedAmount: 9 };
    const clock = new ManualClock();
    epochs.activate(identity);

    const first = waitForTransportBufferDrain({
      epochs,
      target: target(identity, state),
      threshold: 8,
      clock,
    });
    const second = waitForTransportBufferDrain({
      epochs,
      target: target(identity, state),
      threshold: 8,
      clock,
    });
    state.bufferedAmount = 8;
    clock.tickIntervals();

    await Promise.all([first, second]);
    assert.equal(clock.clearedTimeouts, 2);
    assert.equal(clock.clearedIntervals, 2);
    assert.equal(clock.timeouts.size, 0);
    assert.equal(clock.intervals.size, 0);

    // Re-firing a stale callback cannot settle or clean either waiter twice.
    clock.tickIntervals();
    clock.fireTimeouts();
    assert.equal(clock.clearedTimeouts, 2);
    assert.equal(clock.clearedIntervals, 2);
  });
});

describe('file tail drain', () => {
  function tail() {
    const epochs = new TransportEpochController();
    const identity = {};
    const state = { open: true, bufferedAmount: 8 * 1024 * 1024 };
    const cancel = new AbortController();
    epochs.activate(identity);
    const promise = waitForTransportBufferDrain({
      epochs, target: target(identity, state), threshold: 0,
      idle: { idleTimeoutMs: 30_000, signal: cancel.signal },
    });
    return { state, epochs, cancel, promise };
  }

  for (const speed of [100, 500, 535.95, 2048, 102400]) {
    it(`allows a continuously draining 8 MiB tail at ${speed} KiB/s`, async t => {
      t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
      const { state, promise } = tail();
      while (state.bufferedAmount > 0) {
        state.bufferedAmount = Math.max(0, state.bufferedAmount - speed * 1024 / 10);
        t.mock.timers.tick(100);
      }
      await promise;
    });
  }

  it('continues after a 20 second pause but times out 30 seconds after the last low', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const { state, promise } = tail();
    t.mock.timers.tick(20_000);
    state.bufferedAmount = 512;
    t.mock.timers.tick(50);
    let failed = false;
    void promise.catch(() => { failed = true; });
    t.mock.timers.tick(20_000);
    state.bufferedAmount = 1024;
    t.mock.timers.tick(50);
    state.bufferedAmount = 512;
    t.mock.timers.tick(9_949);
    await Promise.resolve();
    assert.equal(failed, false);
    t.mock.timers.tick(1);
    await assert.rejects(promise, expectTransportError('buffer-drain-timeout'));
  });

  it('checks the queue again if a background tab runs the timeout before its poll', async () => {
    const epochs = new TransportEpochController();
    const identity = {};
    epochs.activate(identity);
    const clock = new ManualClock();
    const state = { open: true, bufferedAmount: 12 };
    const promise = waitForTransportBufferDrain({
      epochs, target: target(identity, state), threshold: 0, clock,
      idle: { idleTimeoutMs: 30_000, signal: new AbortController().signal },
    });
    state.bufferedAmount = 6;
    clock.fireTimeouts();
    assert.equal(clock.timeouts.size, 1);
    state.bufferedAmount = 0;
    clock.fireTimeouts();
    await promise;
    assert.equal(clock.intervals.size, 0);
    assert.equal(clock.timeouts.size, 0);
  });

  it('aborts immediately on cancellation, close, or transport switch', async () => {
    const a = tail();
    const b = tail();
    const c = tail();
    a.cancel.abort(new Error('cancelled'));
    b.epochs.close();
    c.epochs.activate({});
    await Promise.all([
      assert.rejects(a.promise, /cancelled/),
      assert.rejects(b.promise, expectTransportError('channel-closed')),
      assert.rejects(c.promise, expectTransportError('transport-changed')),
    ]);
  });

  it('retains the 5 second fixed deadline for ordinary drain callers even with progress', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const epochs = new TransportEpochController();
    const identity = {};
    epochs.activate(identity);
    const state = { open: true, bufferedAmount: 20 };
    const promise = waitForTransportBufferDrain({ epochs, target: target(identity, state), threshold: 8 });
    state.bufferedAmount = 10;
    t.mock.timers.tick(5_000);
    await assert.rejects(promise, expectTransportError('buffer-drain-timeout'));
  });
});

it('keeps the queue deadline bounded when the receiver is saving', async () => {
  const epochs = new TransportEpochController();
  const identity = {};
  epochs.activate(identity);
  const clock = new ManualClock();
  let remaining = 36000;
  const promise = waitForTransportBufferDrain({
    epochs, target: target(identity, { open: true, bufferedAmount: 10 }), threshold: 8, clock,
    idle: { idleTimeoutMs: 30000, signal: new AbortController().signal, checkpointRemaining: () => remaining },
  });
  clock.fireTimeouts();
  assert.equal(clock.timeouts.size, 1);
  remaining = 0;
  clock.fireTimeouts();
  await assert.rejects(promise, expectTransportError('buffer-drain-timeout'));
  assert.equal(clock.intervals.size, 0);
});
