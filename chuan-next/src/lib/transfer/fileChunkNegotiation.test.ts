import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  FILE_CHUNK_SIZE,
  MAX_FILE_CHUNK_SIZE,
} from './protocolV2.ts';
import {
  calculateLocalFileChunkLimit,
  FILE_CHUNK_FRAME_OVERHEAD_RESERVE,
  negotiateFileChunkSize,
} from './fileChunkNegotiation.ts';

const KIB = 1024;

describe('file chunk size negotiation', () => {
  it('uses the transport limit while reserving frame overhead', () => {
    assert.equal(calculateLocalFileChunkLimit(64 * KIB), 63 * KIB);
    assert.equal(calculateLocalFileChunkLimit(256 * KIB), MAX_FILE_CHUNK_SIZE);
    assert.equal(calculateLocalFileChunkLimit(Number.POSITIVE_INFINITY), MAX_FILE_CHUNK_SIZE);
  });

  it('rejects a finite transport that cannot carry the minimum framed chunk', () => {
    const minimumWholeFrameBytes = FILE_CHUNK_SIZE + FILE_CHUNK_FRAME_OVERHEAD_RESERVE;

    assert.throws(
      () => calculateLocalFileChunkLimit(minimumWholeFrameBytes - 1),
      /cannot carry the minimum file frame/i,
    );
    assert.equal(calculateLocalFileChunkLimit(minimumWholeFrameBytes), FILE_CHUNK_SIZE);
    assert.equal(calculateLocalFileChunkLimit(minimumWholeFrameBytes + KIB), 61 * KIB);
    assert.throws(
      () => negotiateFileChunkSize(minimumWholeFrameBytes - 1, undefined),
      /cannot carry the minimum file frame/i,
    );
    assert.throws(
      () => negotiateFileChunkSize(minimumWholeFrameBytes - 1, MAX_FILE_CHUNK_SIZE),
      /cannot carry the minimum file frame/i,
    );
  });

  it('falls back to 60 KiB when the peer does not advertise dynamic support', () => {
    assert.equal(negotiateFileChunkSize(256 * KIB, undefined), FILE_CHUNK_SIZE);
  });

  it('selects the smaller valid limit advertised by the two peers', () => {
    assert.equal(negotiateFileChunkSize(256 * KIB, 120 * KIB), 120 * KIB);
    assert.equal(negotiateFileChunkSize(64 * KIB, 240 * KIB), 63 * KIB);
  });

  it('rejects malformed peer limits instead of trusting wire input', () => {
    for (const value of [0, FILE_CHUNK_SIZE - 1, MAX_FILE_CHUNK_SIZE + KIB, 120 * KIB + 1, NaN]) {
      assert.equal(negotiateFileChunkSize(256 * KIB, value), FILE_CHUNK_SIZE);
    }
  });
});
