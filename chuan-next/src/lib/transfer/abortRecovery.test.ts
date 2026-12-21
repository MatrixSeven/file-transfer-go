import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { runAbortRecovery } from './abortRecovery.ts';
import { advanceFolderAfterFailure, LazyFolderQueue } from './lazyFolderQueue.ts';
import {
  consumeTrackedResumeReject,
  type TrackedResumeRequest,
} from './resumeRequestTracking.ts';

describe('mid-transfer abort recovery', () => {
  it('keeps the stream open and only requests a new generation', async () => {
    const events: string[] = [];
    const result = await runAbortRecovery({
      retriesAtCheckpoint: 0,
      pause: async () => assert.fail(),
      registerWriter: async () => { events.push('register'); return 'owner-2'; },
      sendRequest: async owner => { events.push('send:' + owner); return true; },
      unregisterWriter: async () => assert.fail(),
      onFailure: async () => assert.fail(),
    });
    assert.equal(result, 'requested');
    assert.deepEqual(events, ['register', 'send:owner-2']);
  });

  it('commits once on retry exhaustion without issuing another request', async () => {
    const events: string[] = [];
    const result = await runAbortRecovery({
      retriesAtCheckpoint: 3,
      pause: async () => { events.push('save'); },
      registerWriter: async () => assert.fail(),
      sendRequest: async () => assert.fail(),
      unregisterWriter: async () => assert.fail(),
      onFailure: async () => { events.push('notify'); },
    });
    assert.equal(result, 'paused');
    assert.deepEqual(events, ['save', 'notify']);
  });

  it('releases the exact pending owner after a send failure', async () => {
    const events: string[] = [];
    const result = await runAbortRecovery({
      retriesAtCheckpoint: 0,
      pause: async () => assert.fail(),
      registerWriter: async () => 'owner-9',
      sendRequest: async () => false,
      unregisterWriter: async owner => { events.push(owner); },
      onFailure: async () => { events.push('failed'); },
    });
    assert.equal(result, 'failed');
    assert.deepEqual(events, ['owner-9', 'failed']);
  });

  it('advances a lazy folder exactly once when automatic resume send fails', async () => {
    const queue = new LazyFolderQueue<{ id: string }>();
    queue.enqueue([{ id: 'file_1' }, { id: 'file_2' }, { id: 'file_3' }]);
    assert.equal(queue.takeNext()?.id, 'file_1');
    let starts = 0;

    await runAbortRecovery({
      retriesAtCheckpoint: 0,
      pause: async () => assert.fail(),
      registerWriter: async () => 'owner-2',
      sendRequest: async () => false,
      unregisterWriter: async () => undefined,
      onFailure: async () => {
        advanceFolderAfterFailure(queue, 'file_1', () => {
          starts += 1;
          queue.takeNext();
        });
      },
    });

    assert.equal(starts, 1);
    assert.equal(queue.active?.id, 'file_2');
    assert.equal(queue.pendingCount, 1);
  });

  it('disposes an automatic resume owner and advances the lazy folder on exact reject', async () => {
    interface Checkpoint { fileId: string }
    const queue = new LazyFolderQueue<{ id: string }>();
    queue.enqueue([{ id: 'file_1' }, { id: 'file_2' }]);
    queue.takeNext();
    const request: TrackedResumeRequest<Checkpoint> = {
      checkpoint: { fileId: 'file_1' },
      ownerGeneration: 'owner-2',
      requestGeneration: 'request-2',
      origin: 'abort-recovery',
    };
    const requests = new Map([['file_1', request]]);
    const events: string[] = [];

    await consumeTrackedResumeReject({
      requests,
      fileId: 'file_1',
      requestGeneration: 'request-2',
      disposeOwner: async (_fileId, owner) => { events.push(`dispose:${owner}`); },
      afterDispose: async () => {
        advanceFolderAfterFailure(queue, 'file_1', () => {
          events.push(`start:${queue.takeNext()?.id}`);
        });
      },
    });

    assert.deepEqual(events, ['dispose:owner-2', 'start:file_2']);
    assert.equal(queue.pendingCount, 0);
  });
});
