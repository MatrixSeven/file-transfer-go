import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { runAbortRecovery } from './abortRecovery.ts';
import { advanceFolderAfterFailure, LazyFolderQueue } from './lazyFolderQueue.ts';
import {
  consumeTrackedResumeReject,
  type TrackedResumeRequest,
} from './resumeRequestTracking.ts';

interface FakeWriter {
  abort(reason?: unknown): Promise<void>;
  close(): Promise<void>;
}

function writer(events: string[]): FakeWriter {
  return {
    abort: async () => { events.push('abort-writer'); },
    close: async () => { events.push('close-writer'); },
  };
}

describe('mid-transfer abort recovery', () => {
  it('persists the checkpoint and automatically requests resume after an exact abort', async () => {
    const events: string[] = [];
    const result = await runAbortRecovery({
      isCurrent: () => true,
      disposeReceiveOwner: async () => { events.push('dispose-receive'); },
      persistCheckpoint: async () => { events.push('persist'); },
      createWriter: async () => { events.push('create'); return writer(events); },
      prepareWriter: async () => { events.push('truncate-seek'); },
      registerWriter: async () => { events.push('register'); return 'owner-2'; },
      sendRequest: async owner => { events.push(`send:${owner}`); return true; },
      unregisterWriter: async owner => { events.push(`unregister:${owner}`); },
      onFailure: async error => { events.push(`failed:${error.message}`); },
    });

    assert.equal(result, 'requested');
    assert.deepEqual(events, [
      'dispose-receive',
      'persist',
      'create',
      'truncate-seek',
      'register',
      'send:owner-2',
    ]);
  });

  it('cleans the exact pending writer and reports failure when resume send fails', async () => {
    const events: string[] = [];
    const result = await runAbortRecovery({
      isCurrent: () => true,
      disposeReceiveOwner: async () => { events.push('dispose-receive'); },
      persistCheckpoint: async () => { events.push('persist'); },
      createWriter: async () => writer(events),
      prepareWriter: async () => undefined,
      registerWriter: async () => 'owner-9',
      sendRequest: async () => false,
      unregisterWriter: async owner => { events.push(`unregister:${owner}`); },
      onFailure: async error => { events.push(`failed:${error.message}`); },
    });

    assert.equal(result, 'failed');
    assert.deepEqual(events, [
      'dispose-receive',
      'persist',
      'unregister:owner-9',
      'failed:request send failed',
    ]);
  });

  it('reports persistence failure without creating a replacement writer', async () => {
    const events: string[] = [];
    const result = await runAbortRecovery({
      isCurrent: () => true,
      disposeReceiveOwner: async () => { events.push('dispose-receive'); },
      persistCheckpoint: async () => { events.push('persist'); throw new Error('persist failed'); },
      createWriter: async () => { events.push('create'); return writer(events); },
      prepareWriter: async () => undefined,
      registerWriter: async () => 'owner-2',
      sendRequest: async () => true,
      unregisterWriter: async () => undefined,
      onFailure: async error => { events.push(`failed:${error.message}`); },
    });

    assert.equal(result, 'failed');
    assert.deepEqual(events, ['dispose-receive', 'persist', 'failed:persist failed']);
  });

  it('has no side effects for a stale abort generation', async () => {
    const events: string[] = [];
    const result = await runAbortRecovery({
      isCurrent: () => false,
      disposeReceiveOwner: async () => { events.push('dispose-receive'); },
      persistCheckpoint: async () => { events.push('persist'); },
      createWriter: async () => writer(events),
      prepareWriter: async () => undefined,
      registerWriter: async () => 'owner-2',
      sendRequest: async () => true,
      unregisterWriter: async () => undefined,
      onFailure: async () => { events.push('failed'); },
    });

    assert.equal(result, 'stale');
    assert.deepEqual(events, []);
  });

  it('advances a lazy folder exactly once when automatic resume send fails', async () => {
    const queue = new LazyFolderQueue<{ id: string }>();
    queue.enqueue([{ id: 'file_1' }, { id: 'file_2' }, { id: 'file_3' }]);
    assert.equal(queue.takeNext()?.id, 'file_1');
    let starts = 0;

    await runAbortRecovery({
      isCurrent: () => true,
      disposeReceiveOwner: async () => undefined,
      persistCheckpoint: async () => undefined,
      createWriter: async () => writer([]),
      prepareWriter: async () => undefined,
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
