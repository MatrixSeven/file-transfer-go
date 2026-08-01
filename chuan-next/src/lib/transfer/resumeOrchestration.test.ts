import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { FILE_CHUNK_SIZE, PROTOCOL_VERSION } from './protocolV2.ts';
import { ZERO_INTEGRITY_HASH, type ResumeCheckpointV2 } from './resumeCheckpoint.ts';
import {
  deleteDurableGenerationThenAbortOwner,
  runResumeSetup,
} from './resumeOrchestration.ts';

function completionCheckpoint(fileSize: number): ResumeCheckpointV2 {
  return {
    protocolVersion: PROTOCOL_VERSION,
    chunkSize: FILE_CHUNK_SIZE,
    totalChunks: Math.ceil(fileSize / FILE_CHUNK_SIZE),
    committedChunks: Math.ceil(fileSize / FILE_CHUNK_SIZE),
    committedBytes: fileSize,
    integrityHash: fileSize === 0 ? ZERO_INTEGRITY_HASH : 'a'.repeat(64),
    awaitingCompletion: true,
  };
}

describe('resume lifecycle orchestration', () => {
  it('deletes the exact durable generation before aborting only that in-memory owner', async () => {
    const events: string[] = [];
    await deleteDurableGenerationThenAbortOwner({
      fileId: 'file-a',
      generation: 'generation-old',
      deleteDurable: async (fileId, generation) => {
        events.push(`delete:${fileId}:${generation}`);
      },
      abortOwner: async (fileId, generation) => {
        events.push(`abort:${fileId}:${generation}`);
        return true;
      },
    });
    assert.deepEqual(events, [
      'delete:file-a:generation-old',
      'abort:file-a:generation-old',
    ]);
  });

  it('does not abort a replacement owner when exact durable deletion fails', async () => {
    let aborted = false;
    await assert.rejects(() => deleteDurableGenerationThenAbortOwner({
      fileId: 'file-a',
      generation: 'generation-old',
      deleteDurable: async () => { throw new Error('durable CAS failed'); },
      abortOwner: async () => { aborted = true; return true; },
    }), /durable CAS failed/);
    assert.equal(aborted, false);
  });

  for (const fileSize of [0, FILE_CHUNK_SIZE + 3]) {
    it(`sends a ${fileSize}-byte completion-only resume without creating a writer`, async () => {
      let writerCreated = false;
      const result = await runResumeSetup({
        checkpoint: completionCheckpoint(fileSize),
        completionOwnerGeneration: 'completion-owner',
        sendCompletionOnly: async ownerGeneration => ownerGeneration === 'completion-owner',
        writer: {
          createWriter: async () => {
            writerCreated = true;
            throw new Error('createWritable must not run');
          },
          prepareWriter: async () => undefined,
          registerWriter: async () => 'writer-owner',
          sendRequest: async () => true,
          unregisterWriter: async () => undefined,
        },
      });

      assert.equal(writerCreated, false);
      assert.deepEqual(result, {
        ownerGeneration: 'completion-owner',
        completionOnly: true,
      });
    });
  }
});
