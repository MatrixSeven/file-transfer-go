import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  FILE_CHUNK_SIZE,
  MAX_FILE_CHUNK_SIZE,
  FileChunkDecodeError,
  PROTOCOL_VERSION,
  advanceIntegrityHash,
  decodeFileChunkFrame,
  encodeFileChunkFrame,
  parseFileChunkFrame,
  sha256Hex,
  validateFileMetadata,
} from './protocolV2.ts';
import * as protocolV2 from './protocolV2.ts';

const encoder = new TextEncoder();

const validHeader = {
  fileId: 'file_123',
  chunkIndex: 0,
  totalChunks: 1,
};

async function validFrame(): Promise<Uint8Array> {
  return new Uint8Array(await encodeFileChunkFrame(validHeader, encoder.encode('hello')));
}

describe('protocol v2 file chunk frames', () => {
  it('encodes a frame and returns its payload hash with one digest', async () => {
    type EncodeWithHash = (
      input: Parameters<typeof encodeFileChunkFrame>[0],
      payload: Parameters<typeof encodeFileChunkFrame>[1],
    ) => Promise<{ frame: ArrayBuffer; chunkHash: string }>;
    const encodeWithHash = (protocolV2 as unknown as {
      encodeFileChunkFrameWithHash?: EncodeWithHash;
    }).encodeFileChunkFrameWithHash;
    assert.equal(typeof encodeWithHash, 'function');

    const subtle = crypto.subtle;
    const originalDigest = subtle.digest.bind(subtle);
    let digestCalls = 0;
    subtle.digest = (async (algorithm, data) => {
      digestCalls += 1;
      return originalDigest(algorithm, data);
    }) as SubtleCrypto['digest'];
    try {
      const payload = encoder.encode('hello');
      const encoded = await encodeWithHash!(validHeader, payload);
      const decoded = parseFileChunkFrame(encoded.frame);

      assert.equal(encoded.chunkHash, decoded.header.chunkHash);
      assert.equal(
        encoded.chunkHash,
        '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
      );
      assert.equal(digestCalls, 1);
    } finally {
      subtle.digest = originalDigest;
    }
  });

  it('round-trips a valid chunk frame with its verified hash', async () => {
    const payload = encoder.encode('hello');
    const frame = await encodeFileChunkFrame(validHeader, payload);

    assert.equal(new Uint8Array(frame)[4], 2);
    assert.deepEqual(await decodeFileChunkFrame(frame), {
      header: {
        fileId: 'file_123',
        chunkIndex: 0,
        totalChunks: 1,
        byteLength: 5,
        chunkHash: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
      },
      payload,
    });
  });

  for (const [name, offset, replacement] of [
    ['magic', 0, 0x58],
    ['protocol version', 4, PROTOCOL_VERSION + 1],
    ['frame kind', 5, 2],
  ] as const) {
    it(`rejects a frame with an invalid ${name}`, async () => {
      const frame = await validFrame();
      frame[offset] = replacement;

      await assert.rejects(() => decodeFileChunkFrame(frame));
    });
  }

  it('rejects a declared header length above the protocol cap before parsing', async () => {
    const frame = await validFrame();
    new DataView(frame.buffer, frame.byteOffset, frame.byteLength).setUint32(6, 8193, false);

    await assert.rejects(() => decodeFileChunkFrame(frame));
  });

  it('keeps a validated file ID on payload-length and hash failures', async () => {
    const wrongLength = await validFrame();
    wrongLength[wrongLength.byteLength - 1] = 0;
    const hashError = await decodeFileChunkFrame(wrongLength).catch(error => error);
    assert.ok(hashError instanceof FileChunkDecodeError);
    assert.equal(hashError.fileId, validHeader.fileId);

    const truncated = (await validFrame()).subarray(0, (await validFrame()).byteLength - 1);
    const lengthError = await decodeFileChunkFrame(truncated).catch(error => error);
    assert.ok(lengthError instanceof FileChunkDecodeError);
    assert.equal(lengthError.fileId, validHeader.fileId);
  });

  for (const [name, header] of [
    ['unsafe file id', { ...validHeader, fileId: '../file' }],
    ['negative chunk index', { ...validHeader, chunkIndex: -1 }],
    ['out-of-range chunk index', { ...validHeader, chunkIndex: 1 }],
    ['malformed hash', { ...validHeader, chunkHash: 'not-a-sha256' }],
  ] as const) {
    it(`rejects a header with ${name}`, async () => {
      await assert.rejects(() => encodeFileChunkFrame(header, encoder.encode('hello')));
    });
  }

  it('round-trips a dynamically negotiated 240 KiB payload', async () => {
    const payload = new Uint8Array(MAX_FILE_CHUNK_SIZE);
    const frame = await encodeFileChunkFrame(validHeader, payload);

    assert.equal((await decodeFileChunkFrame(frame)).payload.byteLength, MAX_FILE_CHUNK_SIZE);
  });

  it('keeps generated frames within the transport ceiling after its 1 KiB reserve', async () => {
    const payload = new Uint8Array(63 * 1024);
    const frame = await encodeFileChunkFrame({
      fileId: 'f'.repeat(128),
      chunkIndex: Number.MAX_SAFE_INTEGER - 1,
      totalChunks: Number.MAX_SAFE_INTEGER,
    }, payload);

    assert.ok(frame.byteLength <= 64 * 1024);
  });

  it('rejects a payload larger than the negotiated protocol maximum', async () => {
    await assert.rejects(() =>
      encodeFileChunkFrame(validHeader, new Uint8Array(MAX_FILE_CHUNK_SIZE + 1)),
    );
  });
});

describe('protocol v2 metadata validation', () => {
  it('accepts a safe dynamically negotiated chunk size', () => {
    assert.equal(validateFileMetadata({
      protocolVersion: PROTOCOL_VERSION,
      id: 'file_123',
      name: 'report.pdf',
      size: MAX_FILE_CHUNK_SIZE + 1,
      type: 'application/pdf',
      chunkSize: MAX_FILE_CHUNK_SIZE,
      totalChunks: 2,
      resume: false,
      startChunk: 0,
      startBytes: 0,
      startIntegrityHash: '0'.repeat(64),
      awaitingCompletion: false,
    }).chunkSize, MAX_FILE_CHUNK_SIZE);
  });

  for (const chunkSize of [FILE_CHUNK_SIZE - 1024, 120 * 1024 + 1, MAX_FILE_CHUNK_SIZE + 1024]) {
    it(`rejects unsupported dynamic chunk size ${chunkSize}`, () => {
      assert.throws(() => validateFileMetadata({
        protocolVersion: PROTOCOL_VERSION,
        id: 'file_123',
        name: 'report.pdf',
        size: chunkSize,
        type: 'application/pdf',
        chunkSize,
        totalChunks: 1,
        resume: false,
        startChunk: 0,
        startBytes: 0,
        startIntegrityHash: '0'.repeat(64),
        awaitingCompletion: false,
      }));
    });
  }

  for (const [name, metadata] of [
    [
      'a total chunk count that does not match the declared size',
      {
        protocolVersion: PROTOCOL_VERSION,
        id: 'file_123',
        name: 'report.pdf',
        size: FILE_CHUNK_SIZE + 1,
        type: 'application/pdf',
        chunkSize: FILE_CHUNK_SIZE,
        totalChunks: 1,
        resume: false,
        startChunk: 0,
        startBytes: 0,
        startIntegrityHash: '0'.repeat(64),
        awaitingCompletion: false,
      },
    ],
    [
      'a resume position after the declared chunk count',
      {
        protocolVersion: PROTOCOL_VERSION,
        id: 'file_123',
        name: 'report.pdf',
        size: 1,
        type: 'application/pdf',
        chunkSize: FILE_CHUNK_SIZE,
        totalChunks: 1,
        resume: true,
        startChunk: 2,
        startBytes: 1,
        startIntegrityHash: '0'.repeat(64),
        awaitingCompletion: false,
      },
    ],
    [
      'a resume position when resume is disabled',
      {
        protocolVersion: PROTOCOL_VERSION,
        id: 'file_123',
        name: 'report.pdf',
        size: 1,
        type: 'application/pdf',
        chunkSize: FILE_CHUNK_SIZE,
        totalChunks: 1,
        resume: false,
        startChunk: 1,
        startBytes: 1,
        startIntegrityHash: '0'.repeat(64),
        awaitingCompletion: false,
      },
    ],
  ] as const) {
    it(`rejects metadata with ${name}`, () => {
      assert.throws(() => validateFileMetadata(metadata));
    });
  }
});

describe('protocol v2 integrity chain', () => {
  it('derives a deterministic checkpoint from the previous and chunk hashes', async () => {
    const chunkHash = await sha256Hex(encoder.encode('abc'));

    assert.equal(await advanceIntegrityHash('0'.repeat(64), chunkHash),
      '589f9ffed4c477966bfb8d41f37895b08c69047df8f911d6f3b57fbe08faee8d',
    );
  });
});
