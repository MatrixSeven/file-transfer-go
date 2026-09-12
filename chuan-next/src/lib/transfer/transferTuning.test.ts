import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { FILE_CHUNK_SIZE } from './protocolV2.ts';

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

describe('file transfer byte-based tuning', () => {
  it('restores the original byte capacity for normal and resumed flow control', async () => {
    const { calculateTransferTuning } = await import('./transferTuning.ts');

    assert.deepEqual(calculateTransferTuning(1 * GIB, false), {
      flowAckIntervalChunks: 274,
      flowWindowChunks: 1093,
      checkpointIntervalChunks: 4370,
    });
    assert.deepEqual(calculateTransferTuning(1 * GIB, true), {
      flowAckIntervalChunks: 547,
      flowWindowChunks: 2185,
      checkpointIntervalChunks: 8739,
    });
  });

  it('caps durable checkpoint churn for a 100 GiB file', async () => {
    const { calculateTransferTuning } = await import('./transferTuning.ts');
    const fileSize = 100 * GIB;
    const tuning = calculateTransferTuning(fileSize, false);
    const totalChunks = Math.ceil(fileSize / FILE_CHUNK_SIZE);
    const durableCheckpointCount = Math.floor((totalChunks - 1) / tuning.checkpointIntervalChunks);

    assert.ok(durableCheckpointCount <= 64);
    assert.ok(tuning.checkpointIntervalChunks * FILE_CHUNK_SIZE >= 1600 * MIB);
  });

  it('keeps byte-based flow windows stable for a negotiated 240 KiB chunk', async () => {
    const { calculateTransferTuning } = await import('./transferTuning.ts');
    const tuning = calculateTransferTuning(1 * GIB, false, 240 * 1024);

    assert.equal(tuning.flowAckIntervalChunks, 69);
    assert.equal(tuning.flowWindowChunks, 274);
    assert.equal(tuning.checkpointIntervalChunks, 1093);
  });

  it('does not close and reopen a writer mid-transfer for files below 256 MiB', async () => {
    const { calculateTransferTuning } = await import('./transferTuning.ts');
    const fileSize = 255 * MIB;
    const tuning = calculateTransferTuning(fileSize, false);
    const totalChunks = Math.ceil(fileSize / FILE_CHUNK_SIZE);

    assert.ok(tuning.checkpointIntervalChunks > totalChunks);
  });
});
