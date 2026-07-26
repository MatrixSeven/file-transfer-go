import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { FILE_CHUNK_SIZE, PROTOCOL_VERSION } from './protocolV2.ts';
import { ZERO_INTEGRITY_HASH } from './resumeCheckpoint.ts';
import { resolveSafeResumeCheckpoint, type ResumeRecoveryRecord } from './resumeRecovery.ts';

const record: ResumeRecoveryRecord = {
  protocolVersion: PROTOCOL_VERSION,
  chunkSize: FILE_CHUNK_SIZE,
  totalChunks: 2,
  committedChunks: 1,
  committedBytes: FILE_CHUNK_SIZE,
  integrityHash: 'a'.repeat(64),
  awaitingCompletion: false,
  fileSize: FILE_CHUNK_SIZE + 1,
};

function assertZero(checkpoint: Awaited<ReturnType<typeof resolveSafeResumeCheckpoint>>['checkpoint']) {
  assert.equal(checkpoint.committedChunks, 0);
  assert.equal(checkpoint.committedBytes, 0);
  assert.equal(checkpoint.integrityHash, ZERO_INTEGRITY_HASH);
  assert.equal(checkpoint.awaitingCompletion, false);
}

describe('safe resume checkpoint recovery', () => {
  for (const [name, readCommittedFile, calculateIntegrity] of [
    ['short disk file', async () => new Blob([new Uint8Array(FILE_CHUNK_SIZE - 1)]), async () => record.integrityHash],
    ['corrupt disk prefix', async () => new Blob([new Uint8Array(FILE_CHUNK_SIZE)]), async () => 'b'.repeat(64)],
    ['getFile failure', async () => { throw new Error('getFile failed'); }, async () => record.integrityHash],
  ] as const) {
    it(`durably resets ${name} to zero`, async () => {
      const persisted: unknown[] = [];
      const result = await resolveSafeResumeCheckpoint(record, {
        readCommittedFile,
        calculateIntegrity,
        persistReset: async checkpoint => { persisted.push(checkpoint); },
      });

      assert.equal(result.reset, true);
      assertZero(result.checkpoint);
      assert.equal(persisted.length, 1);
      assertZero(persisted[0] as typeof result.checkpoint);
    });
  }

  it('propagates zero-checkpoint persistence failure instead of requesting resume', async () => {
    await assert.rejects(() => resolveSafeResumeCheckpoint(record, {
      readCommittedFile: async () => { throw new Error('getFile failed'); },
      calculateIntegrity: async () => record.integrityHash,
      persistReset: async () => { throw new Error('persist failed'); },
    }), /persist failed/);
  });

  it('keeps an exactly verified nonzero checkpoint without rewriting storage', async () => {
    let persisted = false;
    const result = await resolveSafeResumeCheckpoint(record, {
      readCommittedFile: async () => new Blob([new Uint8Array(FILE_CHUNK_SIZE)]),
      calculateIntegrity: async () => record.integrityHash,
      persistReset: async () => { persisted = true; },
    });

    assert.equal(result.reset, false);
    assert.equal(result.checkpoint.committedChunks, 1);
    assert.equal(persisted, false);
  });
});
