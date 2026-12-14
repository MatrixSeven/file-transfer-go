import assert from 'node:assert/strict';
import { createHash, randomFillSync } from 'node:crypto';
import test from 'node:test';
import { randomUUID } from './browserCrypto.ts';
import { reconcileFileSelectionMap } from './fileSelection.ts';
import { advanceIntegrityHash, decodeFileChunkFrame, encodeFileChunkFrame, sha256Hex } from './protocolV2.ts';

function withHttpCrypto() {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!;
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: {
    getRandomValues: (bytes: Uint8Array) => randomFillSync(bytes),
  } });
  return () => Object.defineProperty(globalThis, 'crypto', descriptor);
}

test('HTTP UUIDs stay unique, RFC 4122 v4 and valid protocol file IDs', () => {
  const restore = withHttpCrypto();
  try {
    const ids = Array.from({ length: 1000 }, () => randomUUID());
    assert.equal(new Set(ids).size, 1000);
    assert(ids.every(id => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)));
    const file = new File(['test'], 'test.txt');
    const selected = reconcileFileSelectionMap(new Map(), [file]);
    assert.equal(selected.size, 1);
    assert.equal([...selected.values()][0], file);
  } finally { restore(); }
});

test('HTTP SHA-256 matches native SHA-256 at padding boundaries and full chunk sizes', async () => {
  const restore = withHttpCrypto();
  try {
    for (const size of [0, 1, 55, 56, 63, 64, 65, 1024, 60 * 1024, 240 * 1024]) {
      const bytes = randomFillSync(new Uint8Array(size));
      assert.equal(await sha256Hex(bytes), createHash('sha256').update(bytes).digest('hex'));
    }
    const view = new Uint8Array([99, 1, 2, 3, 88]).subarray(1, 4);
    assert.equal(await sha256Hex(view), createHash('sha256').update(view).digest('hex'));
  } finally { restore(); }
});

test('HTTPS sender and HTTP receiver interoperate; corruption and chain checks stay enforced', async () => {
  const bytes = new TextEncoder().encode('LAN integrity round trip');
  const frame = await encodeFileChunkFrame({ fileId: 'test', chunkIndex: 0, totalChunks: 1 }, bytes);
  const expectedChain = await advanceIntegrityHash('0'.repeat(64), await sha256Hex(bytes));
  const restore = withHttpCrypto();
  try {
    assert.deepEqual((await decodeFileChunkFrame(frame)).payload, bytes);
    assert.equal(await advanceIntegrityHash('0'.repeat(64), await sha256Hex(bytes)), expectedChain);
    const damaged = frame.slice(0);
    new Uint8Array(damaged)[damaged.byteLength - 1] ^= 1;
    await assert.rejects(() => decodeFileChunkFrame(damaged));
  } finally { restore(); }
});
