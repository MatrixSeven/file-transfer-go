import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { sendTrackedResumeRequest } from './resumeRequestTracking.ts';

interface Checkpoint {
  fileId: string;
  committedChunks: number;
}

describe('resume request tracking', () => {
  it('registers a zero checkpoint before the request can be sent', () => {
    const requests = new Map<string, Checkpoint>();
    const checkpoint = { fileId: 'file_1', committedChunks: 0 };

    const sent = sendTrackedResumeRequest(requests, checkpoint, () => {
      assert.equal(requests.get(checkpoint.fileId), checkpoint);
      return true;
    });

    assert.equal(sent, true);
    assert.equal(requests.get(checkpoint.fileId), checkpoint);
  });

  it('removes its own registration when sending fails', () => {
    const requests = new Map<string, Checkpoint>();
    const checkpoint = { fileId: 'file_1', committedChunks: 0 };

    const sent = sendTrackedResumeRequest(requests, checkpoint, () => false);

    assert.equal(sent, false);
    assert.equal(requests.has(checkpoint.fileId), false);
  });

  it('does not delete a replacement installed during a failed send', () => {
    const requests = new Map<string, Checkpoint>();
    const checkpoint = { fileId: 'file_1', committedChunks: 0 };
    const replacement = { fileId: 'file_1', committedChunks: 4 };

    sendTrackedResumeRequest(requests, checkpoint, () => {
      requests.set(checkpoint.fileId, replacement);
      return false;
    });

    assert.equal(requests.get(checkpoint.fileId), replacement);
  });

  it('clears its own registration and propagates a thrown send failure', () => {
    const requests = new Map<string, Checkpoint>();
    const checkpoint = { fileId: 'file_1', committedChunks: 0 };

    assert.throws(
      () => sendTrackedResumeRequest(requests, checkpoint, () => {
        throw new Error('send exploded');
      }),
      /send exploded/,
    );
    assert.equal(requests.has(checkpoint.fileId), false);
  });
});
