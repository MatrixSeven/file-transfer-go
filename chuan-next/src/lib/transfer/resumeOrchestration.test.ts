import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  FILE_CHUNK_SIZE,
  PROTOCOL_VERSION,
  type FileMetadataV2,
} from './protocolV2.ts';
import {
  ZERO_INTEGRITY_HASH,
  type PersistedResumeIdentity,
  type ResumeCheckpointV2,
} from './resumeCheckpoint.ts';
import type { TrackedResumeRequest } from './resumeRequestTracking.ts';
import {
  claimCompletionOnlyReceiptMetadata,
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

function completionRequest(fileSize: number): TrackedResumeRequest<PersistedResumeIdentity> {
  return {
    checkpoint: {
      fileId: 'file-a',
      fileName: 'archive.bin',
      fileSize,
      fileType: 'application/octet-stream',
      checkpointGeneration: 'receiver-owner',
      ...completionCheckpoint(fileSize),
    },
    ownerGeneration: 'completion-request-owner',
    requestGeneration: 'request-1',
    origin: 'manual',
  };
}

function completionMetadata(fileSize: number): FileMetadataV2 {
  const checkpoint = completionCheckpoint(fileSize);
  return {
    protocolVersion: PROTOCOL_VERSION,
    id: 'file-a',
    name: 'archive.bin',
    size: fileSize,
    type: 'application/octet-stream',
    chunkSize: FILE_CHUNK_SIZE,
    totalChunks: checkpoint.totalChunks,
    resume: true,
    startChunk: checkpoint.committedChunks,
    startBytes: checkpoint.committedBytes,
    startIntegrityHash: checkpoint.integrityHash,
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

  it('claims completed-receipt metadata through the exact tracked owner without a writer', async () => {
    const request = completionRequest(FILE_CHUNK_SIZE + 3);
    const checkpoint = completionCheckpoint(FILE_CHUNK_SIZE + 3);
    let durableGeneration = 'receiver-owner';

    const expectedGeneration = await claimCompletionOnlyReceiptMetadata({
      metadata: completionMetadata(FILE_CHUNK_SIZE + 3),
      request,
      senderGeneration: 'sender-generation',
      checkpoint,
      persist: async (fileId, nextCheckpoint, senderGeneration, expectedOwner) => {
        assert.equal(fileId, 'file-a');
        assert.deepEqual(nextCheckpoint, checkpoint);
        if (durableGeneration !== expectedOwner) throw new Error('durable CAS failed');
        durableGeneration = senderGeneration;
      },
    });

    assert.equal(expectedGeneration, 'receiver-owner');
    assert.equal(durableGeneration, 'sender-generation');
  });

  it('rejects completed-receipt metadata when its durable owner was replaced', async () => {
    const request = completionRequest(0);
    let durableGeneration = 'replacement-owner';

    await assert.rejects(() => claimCompletionOnlyReceiptMetadata({
      metadata: completionMetadata(0),
      request,
      senderGeneration: 'sender-generation',
      checkpoint: completionCheckpoint(0),
      persist: async (_fileId, _checkpoint, senderGeneration, expectedOwner) => {
        if (durableGeneration !== expectedOwner) throw new Error('durable CAS failed');
        durableGeneration = senderGeneration;
      },
    }), /durable CAS failed/);

    assert.equal(durableGeneration, 'replacement-owner');
  });

  it('rejects stale completed-receipt metadata before durable persistence', async () => {
    const metadata = completionMetadata(FILE_CHUNK_SIZE + 3);
    metadata.startIntegrityHash = 'b'.repeat(64);
    let persisted = false;

    await assert.rejects(() => claimCompletionOnlyReceiptMetadata({
      metadata,
      request: completionRequest(FILE_CHUNK_SIZE + 3),
      senderGeneration: 'sender-generation',
      checkpoint: completionCheckpoint(FILE_CHUNK_SIZE + 3),
      persist: async () => { persisted = true; },
    }), /integrity/);

    assert.equal(persisted, false);
  });
});
