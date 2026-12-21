import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { FILE_CHUNK_SIZE } from './protocolV2.ts';
import { calculateTransferTuning, shouldSaveReceiveCheckpoint } from './transferTuning.ts';

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

describe('file transfer byte-based tuning', () => {
  it('restores the original byte capacity for normal and resumed flow control', () => {
    assert.deepEqual(calculateTransferTuning(1 * GIB, false), {
      flowAckIntervalChunks: 274,
      flowWindowChunks: 1093,
      integrityCacheIntervalChunks: 1093,
    });
    assert.deepEqual(calculateTransferTuning(1 * GIB, true), {
      flowAckIntervalChunks: 547,
      flowWindowChunks: 2185,
      integrityCacheIntervalChunks: 1093,
    });
  });

  it('caps periodic sender hashes for a 100 GiB file', () => {
    const fileSize = 100 * GIB;
    const tuning = calculateTransferTuning(fileSize, false);
    const totalChunks = Math.ceil(fileSize / FILE_CHUNK_SIZE);
    const periodicHashCount = Math.floor((totalChunks - 1) / tuning.integrityCacheIntervalChunks);

    assert.ok(periodicHashCount <= 64);
    assert.ok(tuning.integrityCacheIntervalChunks * FILE_CHUNK_SIZE >= 1600 * MIB);
  });

  it('keeps byte-based flow windows stable for a negotiated 240 KiB chunk', () => {
    const tuning = calculateTransferTuning(1 * GIB, false, 240 * 1024);

    assert.equal(tuning.flowAckIntervalChunks, 69);
    assert.equal(tuning.flowWindowChunks, 274);
    assert.equal(tuning.integrityCacheIntervalChunks, 274);
  });

  it('only caches the final hash for a 5 MiB file', () => {
    const fileSize = 5 * MIB;
    const tuning = calculateTransferTuning(fileSize, false);
    const totalChunks = Math.ceil(fileSize / FILE_CHUNK_SIZE);

    assert.ok(tuning.integrityCacheIntervalChunks > totalChunks);
  });

  it('keeps the existing sender hash interval for 100 MiB', () => {
    const fileSize = 100 * MIB;
    const tuning = calculateTransferTuning(fileSize, false);
    const totalChunks = Math.ceil(fileSize / FILE_CHUNK_SIZE);
    const intermediateHashes = Math.floor((totalChunks - 1) / tuning.integrityCacheIntervalChunks);

    assert.equal(tuning.integrityCacheIntervalChunks, 274);
    assert.equal(intermediateHashes, 6);
  });

  it('keeps the same hash layout after a resume', () => {
    const fileSize = 1 * GIB;

    assert.equal(
      calculateTransferTuning(fileSize, true).integrityCacheIntervalChunks,
      calculateTransferTuning(fileSize, false).integrityCacheIntervalChunks,
    );
  });
});

describe('rolling receive checkpoints', () => {
  const due = (advanced: number, elapsedMs: number, checkpointBytes = 0, fileSize = 10 * GIB) =>
    shouldSaveReceiveCheckpoint({ fileSize, committedBytes: checkpointBytes + advanced, checkpointBytes, elapsedMs });

  it('requires both a minute and 4 MiB since the latest saved position', () => {
    for (const start of [0, 18 * 240 * 1024, GIB - 1]) {
      assert.equal(due(4 * MIB - 1, 120_000, start), false);
      assert.equal(due(4 * MIB, 59_999, start), false);
      assert.equal(due(4 * MIB, 60_000, start), true);
      assert.equal(due(0, 600_000, start), false);
    }
  });

  it('spaces out reopens for larger prefixes without exceeding five minutes', () => {
    for (const [saved, minutes] of [[1, 2], [2, 3], [3, 4], [4, 5], [9, 5]]) {
      assert.equal(due(4 * MIB, minutes * 60_000 - 1, saved * GIB), false);
      assert.equal(due(4 * MIB, minutes * 60_000, saved * GIB), true);
      assert.equal(due(4 * MIB - 1, minutes * 60_000, saved * GIB), false);
    }
  });

  it('rotates at 2 GiB of new data even on a fast connection', () => {
    const start = 500 * MIB;
    assert.equal(due(2 * GIB - 1, 59_999, start), false);
    assert.equal(due(2 * GIB, 1, start), true);
    assert.equal(due(2 * GIB + 60 * 1024, 1, start), true);
  });

  it('leaves small files and the final chunk to verified completion', () => {
    assert.equal(due(32 * MIB, 120_000, 0, 64 * MIB - 1), false);
    assert.equal(due(32 * MIB, 60_000, 0, 64 * MIB), true);
    assert.equal(due(2 * GIB, 60_000, 8 * GIB), false);
  });
});
