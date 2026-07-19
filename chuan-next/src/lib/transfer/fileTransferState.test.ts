import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  ZERO_INTEGRITY_HASH,
  applyFlowAck,
  assertTransferEpoch,
  commitReceivedChunk,
  createReceiveTransferState,
  createSendTransferState,
  isDuplicateReceiveMetadata,
  recordSentChunk,
  pruneAcknowledgedCheckpoints,
  validateCompletionAck,
  validateReceiveCompletion,
} from './fileTransferState.ts';
import { FILE_CHUNK_SIZE, type FileChunkFrame, type FileMetadataV2 } from './protocolV2.ts';

const firstPayload = new Uint8Array(FILE_CHUNK_SIZE).fill('a'.charCodeAt(0));
const secondPayload = new TextEncoder().encode('z');
const firstHash = '4c3e08905a298472c4b74e02e554030bfa8aec5ce7f7d8af1cae81532722d754';
const secondHash = '594e519ae499312b29433b7dd8a97ff068defcba9755b6d5d00e84c524d67b06';
const firstIntegrity = '2fbbaf2699568335d46e20bd516f07f4de554c483f4bb71353f2a156bb02ddc3';
const finalIntegrity = '7a95afeb7075abf4f28e9f34f487bdcd463baf257d02e83af137c6b8db97a057';

function metadata(overrides: Partial<FileMetadataV2> = {}): FileMetadataV2 {
  return {
    protocolVersion: 2,
    id: 'file_123',
    name: 'example.bin',
    size: FILE_CHUNK_SIZE + 1,
    type: 'application/octet-stream',
    chunkSize: FILE_CHUNK_SIZE,
    totalChunks: 2,
    resume: false,
    startChunk: 0,
    startBytes: 0,
    startIntegrityHash: ZERO_INTEGRITY_HASH,
    awaitingCompletion: false,
    ...overrides,
  };
}

function frame(chunkIndex: number, payload: Uint8Array, chunkHash: string): FileChunkFrame {
  return {
    header: {
      fileId: 'file_123',
      chunkIndex,
      totalChunks: 2,
      byteLength: payload.byteLength,
      chunkHash,
    },
    payload,
  };
}

const memoryReceiveOptions = {
  streaming: false,
  activeMemoryFileId: null,
  generation: 'generation-a',
} as const;

describe('file receiver state', () => {
  it('commits only sequential verified chunks and advances exact bytes and integrity', async () => {
    let state = createReceiveTransferState(metadata(), memoryReceiveOptions);

    state = await commitReceivedChunk(state, frame(0, firstPayload, firstHash));
    assert.deepEqual({
      committedChunks: state.committedChunks,
      committedBytes: state.committedBytes,
      integrityHash: state.integrityHash,
    }, {
      committedChunks: 1,
      committedBytes: 61440,
      integrityHash: firstIntegrity,
    });

    state = await commitReceivedChunk(state, frame(1, secondPayload, secondHash));
    assert.deepEqual({
      committedChunks: state.committedChunks,
      committedBytes: state.committedBytes,
      integrityHash: state.integrityHash,
    }, {
      committedChunks: 2,
      committedBytes: 61441,
      integrityHash: finalIntegrity,
    });
  });

  it('rejects duplicate and out-of-order or out-of-range chunks', async () => {
    const initial = createReceiveTransferState(metadata(), memoryReceiveOptions);
    const afterFirst = await commitReceivedChunk(initial, frame(0, firstPayload, firstHash));

    await assert.rejects(() => commitReceivedChunk(afterFirst, frame(0, firstPayload, firstHash)), /expected chunk 1/);
    await assert.rejects(() => commitReceivedChunk(initial, frame(1, secondPayload, secondHash)), /expected chunk 0/);
    await assert.rejects(() => commitReceivedChunk(initial, {
      ...frame(0, firstPayload, firstHash),
      header: { ...frame(0, firstPayload, firstHash).header, chunkIndex: 2 },
    }), /within the declared chunk count|outside/);
  });

  it('rejects a forged chunk hash and a wrong chunk byte length', async () => {
    const state = createReceiveTransferState(metadata(), memoryReceiveOptions);

    await assert.rejects(
      () => commitReceivedChunk(state, frame(0, firstPayload, '0'.repeat(64))),
      /hash/,
    );
    await assert.rejects(
      () => commitReceivedChunk(state, frame(0, firstPayload.subarray(0, 3), firstHash)),
      /byte length/,
    );
  });

  it('rejects premature completion and accepts an exact complete state once', async () => {
    let state = createReceiveTransferState(metadata(), memoryReceiveOptions);
    state = await commitReceivedChunk(state, frame(0, firstPayload, firstHash));

    assert.throws(() => validateReceiveCompletion(state, {
      protocolVersion: 2,
      fileId: 'file_123',
      generation: 'generation-a',
      size: 61441,
      totalChunks: 2,
      integrityHash: finalIntegrity,
    }), /incomplete/);

    state = await commitReceivedChunk(state, frame(1, secondPayload, secondHash));
    const completed = validateReceiveCompletion(state, {
      protocolVersion: 2,
      fileId: 'file_123',
      generation: 'generation-a',
      size: 61441,
      totalChunks: 2,
      integrityHash: finalIntegrity,
    });
    assert.equal(completed.completionAccepted, true);
    assert.throws(() => validateReceiveCompletion(completed, {
      protocolVersion: 2,
      fileId: 'file_123',
      generation: 'generation-a',
      size: 61441,
      totalChunks: 2,
      integrityHash: finalIntegrity,
    }), /already accepted/);
  });

  it('enforces bounded single-file memory admission while permitting streams', () => {
    assert.throws(
      () => createReceiveTransferState(metadata({ size: 256 * 1024 * 1024 + 1, totalChunks: 4370 }), {
        streaming: false,
        activeMemoryFileId: null,
        generation: 'generation-a',
      }),
      /256 MiB/,
    );
    assert.throws(
      () => createReceiveTransferState(metadata(), {
        streaming: false,
        activeMemoryFileId: 'other_file',
        generation: 'generation-a',
      }),
      /already active/,
    );
    assert.doesNotThrow(
      () => createReceiveTransferState(metadata({ size: 256 * 1024 * 1024 + 1, totalChunks: 4370 }), {
        streaming: true,
        activeMemoryFileId: 'other_file',
        generation: 'generation-a',
      }),
    );
  });

  it('rejects unsafe names and a non-zero initial integrity checkpoint before admission', () => {
    for (const name of ['../secret', 'folder/file.bin', 'folder\\file.bin', 'bad\0name']) {
      assert.throws(
        () => createReceiveTransferState(metadata({ name }), memoryReceiveOptions),
        /file name/,
      );
    }
    assert.throws(
      () => createReceiveTransferState(metadata({ startIntegrityHash: firstIntegrity }), memoryReceiveOptions),
      /initial integrity hash/,
    );
  });

  it('treats exact duplicate metadata as idempotent only within its generation', () => {
    const state = createReceiveTransferState(metadata(), memoryReceiveOptions);
    assert.equal(isDuplicateReceiveMetadata(state, metadata(), 'generation-a'), true);
    assert.equal(isDuplicateReceiveMetadata(state, metadata(), 'generation-b'), false);
    assert.equal(isDuplicateReceiveMetadata(state, metadata({ size: 1, totalChunks: 1 }), 'generation-a'), false);
  });
});

describe('file sender acknowledgement state', () => {
  it('rejects forged acknowledgements beyond sent chunks and regressing acknowledgements', async () => {
    const meta = metadata();
    let state = createSendTransferState(meta, 7, 'generation-a');
    state = await recordSentChunk(state, frame(0, firstPayload, firstHash));

    assert.throws(() => applyFlowAck(state, {
      fileId: 'file_123',
      generation: 'generation-a',
      committedChunks: 2,
      committedBytes: 61441,
      integrityHash: finalIntegrity,
    }), /beyond sent/);

    state = applyFlowAck(state, {
      fileId: 'file_123',
      generation: 'generation-a',
      committedChunks: 1,
      committedBytes: 61440,
      integrityHash: firstIntegrity,
    });
    assert.throws(() => applyFlowAck(state, {
      fileId: 'file_123',
      generation: 'generation-a',
      committedChunks: 0,
      committedBytes: 0,
      integrityHash: ZERO_INTEGRITY_HASH,
    }), /regressed/);
  });

  it('rejects an acknowledgement with a forged byte count, hash, file ID, or generation', async () => {
    let state = createSendTransferState(metadata(), 7, 'generation-a');
    state = await recordSentChunk(state, frame(0, firstPayload, firstHash));

    for (const [name, acknowledgement] of [
      ['bytes', { fileId: 'file_123', generation: 'generation-a', committedChunks: 1, committedBytes: 3, integrityHash: firstIntegrity }],
      ['hash', { fileId: 'file_123', generation: 'generation-a', committedChunks: 1, committedBytes: 61440, integrityHash: ZERO_INTEGRITY_HASH }],
      ['file ID', { fileId: 'other_file', generation: 'generation-a', committedChunks: 1, committedBytes: 61440, integrityHash: firstIntegrity }],
      ['generation', { fileId: 'file_123', generation: 'generation-b', committedChunks: 1, committedBytes: 61440, integrityHash: firstIntegrity }],
    ] as const) {
      assert.throws(() => applyFlowAck(state, acknowledgement), new RegExp(name));
    }
  });

  it('accepts success only after the exact completion acknowledgement', async () => {
    let state = createSendTransferState(metadata(), 7, 'generation-a');
    state = await recordSentChunk(state, frame(0, firstPayload, firstHash));
    state = await recordSentChunk(state, frame(1, secondPayload, secondHash));

    state = validateCompletionAck(state, {
      fileId: 'file_123',
      generation: 'generation-a',
      success: true,
      committedChunks: 2,
      committedBytes: 61441,
      integrityHash: finalIntegrity,
    });

    assert.equal(state.completionAcknowledged, true);
  });

  it('fails a generation promptly when the transport epoch changes', () => {
    const state = createSendTransferState(metadata(), 7, 'generation-a');
    assert.doesNotThrow(() => assertTransferEpoch(state, 7));
    assert.throws(() => assertTransferEpoch(state, 8), /transport changed/);
  });

  it('rejects unsafe generation identifiers before starting a sender', () => {
    assert.throws(() => createSendTransferState(metadata(), 7, '../generation'), /file ID/);
  });

  it('accepts a zero-byte completion-only retry under a new generation', () => {
    const retryMetadata = metadata({
      id: 'empty_file',
      name: 'empty.bin',
      size: 0,
      totalChunks: 0,
      resume: true,
      startChunk: 0,
      startBytes: 0,
      startIntegrityHash: ZERO_INTEGRITY_HASH,
      awaitingCompletion: true,
    });
    const retry = createReceiveTransferState(retryMetadata, {
      streaming: true,
      activeMemoryFileId: null,
      generation: 'generation-retry',
    });

    const completed = validateReceiveCompletion(retry, {
      protocolVersion: 2,
      fileId: 'empty_file',
      generation: 'generation-retry',
      size: 0,
      totalChunks: 0,
      integrityHash: ZERO_INTEGRITY_HASH,
    });

    assert.equal(completed.completionAccepted, true);
  });

  it('bounds checkpoints after a large resume acknowledgement', () => {
    const checkpoints = new Map<number, { bytes: number; integrityHash: string }>();
    for (let chunk = 50_000; chunk <= 150_000; chunk += 1) {
      checkpoints.set(chunk, { bytes: chunk * FILE_CHUNK_SIZE, integrityHash: ZERO_INTEGRITY_HASH });
    }

    const pruned = pruneAcknowledgedCheckpoints(checkpoints, 149_900);

    assert.equal(pruned.size, 101);
    assert.equal(pruned.has(50_000), false);
    assert.equal(pruned.has(149_900), true);
  });
});
