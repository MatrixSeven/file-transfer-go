import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  consumeTrackedResumeReject,
  sendTrackedResumeRequest,
  type TrackedResumeRequest,
} from './resumeRequestTracking.ts';

interface Checkpoint {
  fileId: string;
  committedChunks: number;
}

function tracked(
  committedChunks: number = 0,
  requestGeneration: string = 'request-1',
): TrackedResumeRequest<Checkpoint> {
  return {
    checkpoint: { fileId: 'file_1', committedChunks },
    ownerGeneration: `owner-${requestGeneration}`,
    requestGeneration,
    origin: 'manual',
  };
}

describe('resume request tracking', () => {
  it('registers a zero checkpoint owner before the request can be sent', async () => {
    const requests = new Map<string, TrackedResumeRequest<Checkpoint>>();
    const request = tracked();

    const sent = await sendTrackedResumeRequest(requests, request, () => {
      assert.equal(requests.get(request.checkpoint.fileId), request);
      return true;
    });

    assert.equal(sent, true);
    assert.equal(requests.get(request.checkpoint.fileId), request);
  });

  it('disposes the exact replaced request owner before publishing its replacement', async () => {
    const requests = new Map<string, TrackedResumeRequest<Checkpoint>>();
    const previous = tracked(0, 'request-old');
    const replacement = tracked(4, 'request-new');
    requests.set('file_1', previous);
    const events: string[] = [];

    const sent = await sendTrackedResumeRequest(
      requests,
      replacement,
      () => {
        events.push(`send:${requests.get('file_1')?.requestGeneration}`);
        return true;
      },
      async (fileId, ownerGeneration) => {
        events.push(`dispose:${fileId}:${ownerGeneration}`);
      },
    );

    assert.equal(sent, true);
    assert.equal(requests.get('file_1'), replacement);
    assert.deepEqual(events, [
      'dispose:file_1:owner-request-old',
      'send:request-new',
    ]);
  });

  it('retains the previous tracked request when replacement owner disposal fails', async () => {
    const requests = new Map<string, TrackedResumeRequest<Checkpoint>>();
    const previous = tracked(0, 'request-old');
    const replacement = tracked(4, 'request-new');
    requests.set('file_1', previous);

    await assert.rejects(() => sendTrackedResumeRequest(
      requests,
      replacement,
      () => true,
      async () => { throw new Error('old owner cleanup failed'); },
    ), /old owner cleanup failed/);

    assert.equal(requests.get('file_1'), previous);
  });

  it('removes its own registration when sending fails', async () => {
    const requests = new Map<string, TrackedResumeRequest<Checkpoint>>();
    const request = tracked();

    const sent = await sendTrackedResumeRequest(requests, request, () => false);

    assert.equal(sent, false);
    assert.equal(requests.has(request.checkpoint.fileId), false);
  });

  it('does not delete a replacement installed during a failed send', async () => {
    const requests = new Map<string, TrackedResumeRequest<Checkpoint>>();
    const request = tracked();
    const replacement = tracked(4, 'request-2');

    await sendTrackedResumeRequest(requests, request, () => {
      requests.set(request.checkpoint.fileId, replacement);
      return false;
    });

    assert.equal(requests.get(request.checkpoint.fileId), replacement);
  });

  it('clears its own registration and propagates a thrown send failure', async () => {
    const requests = new Map<string, TrackedResumeRequest<Checkpoint>>();
    const request = tracked();

    await assert.rejects(
      () => sendTrackedResumeRequest(requests, request, () => {
        throw new Error('send exploded');
      }),
      /send exploded/,
    );
    assert.equal(requests.has(request.checkpoint.fileId), false);
  });

  it('commits an exact terminal durable delete before disposing its owner and finalizing', async () => {
    const requests = new Map<string, TrackedResumeRequest<Checkpoint>>();
    const request = tracked();
    requests.set(request.checkpoint.fileId, request);
    const events: string[] = [];

    const consumed = await consumeTrackedResumeReject({
      requests,
      fileId: request.checkpoint.fileId,
      requestGeneration: request.requestGeneration,
      beforeDispose: async current => {
        events.push(`durable-delete:${current.requestGeneration}`);
      },
      disposeOwner: async (fileId, ownerGeneration) => {
        events.push(`dispose:${fileId}:${ownerGeneration}`);
      },
      afterDispose: async current => {
        events.push(`terminal-finalize:${current.requestGeneration}`);
      },
    });

    assert.equal(consumed, request);
    assert.deepEqual(events, [
      'durable-delete:request-1',
      'dispose:file_1:owner-request-1',
      'terminal-finalize:request-1',
    ]);
    assert.equal(requests.has('file_1'), false);
  });

  it('disposes a nonterminal owner before preparing its retry', async () => {
    const requests = new Map<string, TrackedResumeRequest<Checkpoint>>();
    const request = tracked();
    requests.set(request.checkpoint.fileId, request);
    const events: string[] = [];

    const consumed = await consumeTrackedResumeReject({
      requests,
      fileId: request.checkpoint.fileId,
      requestGeneration: request.requestGeneration,
      disposeOwner: async (fileId, ownerGeneration) => {
        events.push(`dispose:${fileId}:${ownerGeneration}`);
      },
      afterDispose: async current => {
        events.push(`retry:${current.requestGeneration}`);
      },
    });

    assert.equal(consumed, request);
    assert.deepEqual(events, [
      'dispose:file_1:owner-request-1',
      'retry:request-1',
    ]);
    assert.equal(requests.has('file_1'), false);
  });

  it('ignores a stale reject without disposing a replacement owner', async () => {
    const requests = new Map<string, TrackedResumeRequest<Checkpoint>>();
    const replacement = tracked(4, 'request-new');
    requests.set('file_1', replacement);
    const events: string[] = [];

    const consumed = await consumeTrackedResumeReject({
      requests,
      fileId: 'file_1',
      requestGeneration: 'request-old',
      disposeOwner: async () => { events.push('disposed'); },
      afterDispose: async () => { events.push('handled'); },
    });

    assert.equal(consumed, undefined);
    assert.deepEqual(events, []);
    assert.equal(requests.get('file_1'), replacement);
  });

  it('retains the exact tracked request and writer owner when terminal persistence fails', async () => {
    const requests = new Map<string, TrackedResumeRequest<Checkpoint>>();
    const request = tracked();
    requests.set('file_1', request);
    const events: string[] = [];

    await assert.rejects(() => consumeTrackedResumeReject({
      requests,
      fileId: 'file_1',
      requestGeneration: 'request-1',
      disposeOwner: async () => { events.push('disposed'); },
      beforeDispose: async () => {
        events.push('durable-delete');
        throw new Error('durable delete failed');
      },
      afterDispose: async () => { events.push('finalized'); },
    }), /durable delete failed/);
    assert.deepEqual(events, ['durable-delete']);
    assert.equal(requests.get('file_1'), request);
  });

  it('retains the exact tracked request when owner disposal fails so cleanup can retry', async () => {
    const requests = new Map<string, TrackedResumeRequest<Checkpoint>>();
    const request = tracked();
    requests.set('file_1', request);

    await assert.rejects(() => consumeTrackedResumeReject({
      requests,
      fileId: 'file_1',
      requestGeneration: 'request-1',
      disposeOwner: async () => { throw new Error('writer cleanup failed'); },
      beforeDispose: async () => undefined,
      afterDispose: async () => undefined,
    }), /writer cleanup failed/);

    assert.equal(requests.get('file_1'), request);
  });
});
