import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  SignalingAttemptCancelledError,
  SignalingOpenWaiter,
} from './signalingOpenWaiter.ts';

describe('signaling open waiter', () => {
  it('resolves only when the socket reports open', async () => {
    const waiter = new SignalingOpenWaiter(1000);
    waiter.open();
    await waiter.promise;
  });

  it('keeps the first settlement when late socket events arrive', async () => {
    const waiter = new SignalingOpenWaiter(1000);
    const failure = new Error('socket failed');
    waiter.fail(failure);
    waiter.open();
    await assert.rejects(waiter.promise, failure);
  });

  it('uses a distinct cancellation error for lifecycle cleanup', async () => {
    const waiter = new SignalingOpenWaiter(1000);
    waiter.cancel();
    await assert.rejects(waiter.promise, SignalingAttemptCancelledError);
  });

  it('rejects an attempt that never opens', async () => {
    const waiter = new SignalingOpenWaiter(1);
    await assert.rejects(waiter.promise, /连接信令服务器超时/);
  });
});
