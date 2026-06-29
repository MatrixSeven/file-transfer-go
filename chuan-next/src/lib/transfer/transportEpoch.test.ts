import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  TransportEpochController,
  TransportError,
  shouldActivateCandidateTransport,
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
  it('does not let a late P2P candidate replace an active locked relay', () => {
    assert.equal(shouldActivateCandidateTransport(true, true), false);
    assert.equal(shouldActivateCandidateTransport(true, false), true);
    assert.equal(shouldActivateCandidateTransport(false, true), true);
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
