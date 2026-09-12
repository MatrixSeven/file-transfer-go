import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  ZERO_INTEGRITY_HASH,
  createEmptyCheckpoint,
  normalizePersistedCheckpoint,
  rebaseEmptyCheckpointForMetadata,
  validateCheckpointAgainstMetadata,
} from './resumeCheckpoint.ts';
import { FILE_CHUNK_SIZE, MAX_FILE_CHUNK_SIZE, type FileMetadataV2 } from './protocolV2.ts';

const prefixHash = 'a'.repeat(64);

function metadata(overrides: Partial<FileMetadataV2> = {}): FileMetadataV2 {
  return {
    protocolVersion: 2,
    id: 'file-a',
    name: 'example.bin',
    size: FILE_CHUNK_SIZE + 3,
    type: 'application/octet-stream',
    chunkSize: FILE_CHUNK_SIZE,
    totalChunks: 2,
    resume: true,
    startChunk: 1,
    startBytes: FILE_CHUNK_SIZE,
    startIntegrityHash: prefixHash,
    awaitingCompletion: false,
    ...overrides,
  };
}

describe('resume checkpoint compatibility', () => {
  it('preserves a dynamically negotiated chunk layout', () => {
    const fileSize = MAX_FILE_CHUNK_SIZE + 3;
    const empty = createEmptyCheckpoint(fileSize, MAX_FILE_CHUNK_SIZE);
    assert.equal(empty.chunkSize, MAX_FILE_CHUNK_SIZE);
    assert.equal(empty.totalChunks, 2);

    const result = normalizePersistedCheckpoint({
      ...empty,
      committedChunks: 1,
      committedBytes: MAX_FILE_CHUNK_SIZE,
      integrityHash: prefixHash,
    }, fileSize);
    assert.equal(result.compatible, true);
    assert.equal(result.checkpoint.chunkSize, MAX_FILE_CHUNK_SIZE);
    assert.equal(result.checkpoint.committedBytes, MAX_FILE_CHUNK_SIZE);
  });

  it('rebases only an untouched new writer onto the sender-selected layout', () => {
    const local = {
      fileId: 'file-a',
      fileName: 'example.bin',
      fileSize: MAX_FILE_CHUNK_SIZE + 3,
      fileType: 'application/octet-stream',
      checkpointGeneration: 'receive-generation-1',
      ...createEmptyCheckpoint(MAX_FILE_CHUNK_SIZE + 3),
    };
    const dynamicMetadata = metadata({
      size: MAX_FILE_CHUNK_SIZE + 3,
      chunkSize: MAX_FILE_CHUNK_SIZE,
      totalChunks: 2,
      resume: false,
      startChunk: 0,
      startBytes: 0,
      startIntegrityHash: ZERO_INTEGRITY_HASH,
    });

    const rebased = rebaseEmptyCheckpointForMetadata(local, dynamicMetadata);
    assert.equal(rebased.chunkSize, MAX_FILE_CHUNK_SIZE);
    assert.equal(rebased.totalChunks, 2);
    assert.equal(rebased.checkpointGeneration, local.checkpointGeneration);

    assert.throws(() => rebaseEmptyCheckpointForMetadata({
      ...local,
      committedChunks: 1,
      committedBytes: FILE_CHUNK_SIZE,
      integrityHash: prefixHash,
    }, dynamicMetadata));
  });

  it('restarts legacy 256 KiB records at zero', () => {
    const result = normalizePersistedCheckpoint({
      protocolVersion: 1,
      chunkSize: 256 * 1024,
      receivedChunks: 7,
    }, FILE_CHUNK_SIZE + 3);

    assert.equal(result.compatible, false);
    assert.deepEqual(result.checkpoint, createEmptyCheckpoint(FILE_CHUNK_SIZE + 3));
  });

  it('preserves exact partial-final-chunk bytes and awaiting-completion state', () => {
    const result = normalizePersistedCheckpoint({
      protocolVersion: 2,
      chunkSize: FILE_CHUNK_SIZE,
      totalChunks: 2,
      committedChunks: 2,
      committedBytes: FILE_CHUNK_SIZE + 3,
      integrityHash: prefixHash,
      awaitingCompletion: true,
    }, FILE_CHUNK_SIZE + 3);

    assert.equal(result.compatible, true);
    assert.equal(result.checkpoint.committedBytes, FILE_CHUNK_SIZE + 3);
    assert.equal(result.checkpoint.awaitingCompletion, true);
  });

  it('requires metadata identity and every checkpoint field to match local state', () => {
    const local = {
      fileId: 'file-a',
      fileName: 'example.bin',
      fileSize: FILE_CHUNK_SIZE + 3,
      fileType: 'application/octet-stream',
      checkpointGeneration: 'receive-generation-1',
      ...normalizePersistedCheckpoint({
        protocolVersion: 2,
        chunkSize: FILE_CHUNK_SIZE,
        totalChunks: 2,
        committedChunks: 1,
        committedBytes: FILE_CHUNK_SIZE,
        integrityHash: prefixHash,
        awaitingCompletion: false,
      }, FILE_CHUNK_SIZE + 3).checkpoint,
    };

    assert.doesNotThrow(() => validateCheckpointAgainstMetadata(local, metadata()));
    assert.throws(
      () => validateCheckpointAgainstMetadata(local, metadata({ startBytes: 3 })),
      /bytes/,
    );
    assert.throws(
      () => validateCheckpointAgainstMetadata(local, metadata({ startIntegrityHash: 'b'.repeat(64) })),
      /integrity/,
    );
    assert.throws(
      () => validateCheckpointAgainstMetadata(local, metadata({ name: 'other.bin' })),
      /identity/,
    );
  });

  it('accepts a completion-only checkpoint for a zero-byte file', () => {
    const local = {
      fileId: 'empty',
      fileName: 'empty.bin',
      fileSize: 0,
      fileType: 'application/octet-stream',
      checkpointGeneration: null,
      ...createEmptyCheckpoint(0),
      awaitingCompletion: true,
    };
    assert.doesNotThrow(() => validateCheckpointAgainstMetadata(local, metadata({
      id: 'empty',
      name: 'empty.bin',
      size: 0,
      totalChunks: 0,
      startChunk: 0,
      startBytes: 0,
      startIntegrityHash: ZERO_INTEGRITY_HASH,
      awaitingCompletion: true,
    })));
  });
});
