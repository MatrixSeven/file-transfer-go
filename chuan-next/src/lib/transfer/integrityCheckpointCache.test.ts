import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ZERO_INTEGRITY_HASH } from './fileTransferState.ts';
import { IntegrityCheckpointCache } from './integrityCheckpointCache.ts';

describe('sender integrity checkpoint cache', () => {
  it('starts every chunk layout at the zero hash', () => {
    const cache = new IntegrityCheckpointCache();
    assert.deepEqual(cache.nearest(240 * 1024, 100), {
      chunkIndex: 0,
      integrityHash: ZERO_INTEGRITY_HASH,
    });
  });

  it('uses the nearest checkpoint without crossing the requested chunk', () => {
    const cache = new IntegrityCheckpointCache();
    cache.record(240 * 1024, 64, 'a'.repeat(64));
    cache.record(240 * 1024, 128, 'b'.repeat(64));

    assert.deepEqual(cache.nearest(240 * 1024, 100), {
      chunkIndex: 64,
      integrityHash: 'a'.repeat(64),
    });
    assert.deepEqual(cache.nearest(240 * 1024, 128), {
      chunkIndex: 128,
      integrityHash: 'b'.repeat(64),
    });
  });

  it('never reuses a hash from a different negotiated chunk size', () => {
    const cache = new IntegrityCheckpointCache();
    cache.record(240 * 1024, 64, 'a'.repeat(64));

    assert.deepEqual(cache.nearest(60 * 1024, 64), {
      chunkIndex: 0,
      integrityHash: ZERO_INTEGRITY_HASH,
    });
  });
});
