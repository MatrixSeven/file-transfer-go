export const PROTOCOL_VERSION = 2;
export const FILE_CHUNK_FRAME_KIND = 1;
/** Compatibility floor used when the peer does not advertise dynamic chunks. */
export const FILE_CHUNK_SIZE = 60 * 1024;
/** Leaves room below the relay's 256 KiB whole-message limit for the frame header. */
export const MAX_FILE_CHUNK_SIZE = 240 * 1024;
export const FILE_CHUNK_SIZE_GRANULARITY = 1024;
export const MAX_FILE_FRAME_HEADER_BYTES = 8 * 1024;
export const MAX_FILE_ID_LENGTH = 128;
export const MAX_FILE_NAME_BYTES = 1024;
export const MAX_MIME_TYPE_BYTES = 255;
export const MAX_IN_MEMORY_FILE_BYTES = 256 * 1024 * 1024;

const FRAME_PREFIX_BYTES = 10;
const FILE_CHUNK_MAGIC = [0x43, 0x48, 0x4e, 0x32] as const; // CHN2
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
const FILE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export interface FileChunkHeader {
  fileId: string;
  chunkIndex: number;
  totalChunks: number;
  byteLength: number;
  chunkHash: string;
}

export interface FileChunkFrame {
  header: FileChunkHeader;
  payload: Uint8Array;
}

export interface FileChunkFrameInput {
  fileId: string;
  chunkIndex: number;
  totalChunks: number;
  byteLength?: number;
  chunkHash?: string;
}

export interface EncodedFileChunkFrame {
  frame: ArrayBuffer;
  chunkHash: string;
}

export class FileChunkDecodeError extends Error {
  readonly fileId: string | undefined;

  constructor(fileId: string | undefined, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = 'FileChunkDecodeError';
    this.cause = cause;
    this.fileId = fileId;
  }
}

export interface FileMetadataV2 {
  protocolVersion: number;
  id: string;
  name: string;
  size: number;
  type: string;
  chunkSize: number;
  totalChunks: number;
  resume: boolean;
  startChunk: number;
  startBytes: number;
  startIntegrityHash: string;
  awaitingCompletion: boolean;
}

function protocolError(message: string): never {
  throw new Error(`Invalid protocol-v2 file payload: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function utf8ByteLength(value: string): number {
  let length = 0;

  for (let index = 0; index < value.length; index += 1) {
    const codePoint = value.charCodeAt(index);
    if (codePoint < 0x80) {
      length += 1;
    } else if (codePoint < 0x800) {
      length += 2;
    } else if (codePoint >= 0xd800 && codePoint <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        length += 4;
        index += 1;
      } else {
        length += 3;
      }
    } else {
      length += 3;
    }
  }

  return length;
}

function asUint8Array(value: ArrayBuffer | ArrayBufferView): Uint8Array {
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }

  return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

export function isSupportedFileChunkSize(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value >= FILE_CHUNK_SIZE
    && value <= MAX_FILE_CHUNK_SIZE
    && value % FILE_CHUNK_SIZE_GRANULARITY === 0;
}

function hexToBytes(value: string): Uint8Array {
  const bytes = new Uint8Array(32);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

function bytesToHex(value: Uint8Array): string {
  return Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function validateFileId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !FILE_ID_PATTERN.test(value)) {
    protocolError('file ID must contain 1-128 safe identifier characters');
  }
}

export function validateSha256Hex(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !SHA256_HEX_PATTERN.test(value)) {
    protocolError('hash must be a lowercase SHA-256 hex string');
  }
}

export function validateFileChunkHeader(
  value: unknown,
  payloadLength?: number,
): FileChunkHeader {
  if (!isRecord(value)) {
    protocolError('chunk header must be an object');
  }

  validateFileId(value.fileId);
  if (!isSafeNonNegativeInteger(value.chunkIndex)) {
    protocolError('chunk index must be a non-negative safe integer');
  }
  if (!isSafeNonNegativeInteger(value.totalChunks) || value.totalChunks === 0) {
    protocolError('total chunks must be a positive safe integer');
  }
  if (value.chunkIndex >= value.totalChunks) {
    protocolError('chunk index must be within the declared chunk count');
  }
  if (!isSafeNonNegativeInteger(value.byteLength) || value.byteLength > MAX_FILE_CHUNK_SIZE) {
    protocolError('chunk byte length exceeds the negotiated protocol limit');
  }
  if (payloadLength !== undefined && value.byteLength !== payloadLength) {
    protocolError('chunk byte length does not match the payload');
  }
  validateSha256Hex(value.chunkHash);

  return {
    fileId: value.fileId,
    chunkIndex: value.chunkIndex,
    totalChunks: value.totalChunks,
    byteLength: value.byteLength,
    chunkHash: value.chunkHash,
  };
}

export function validateFileMetadata(value: unknown): FileMetadataV2 {
  if (!isRecord(value)) {
    protocolError('file metadata must be an object');
  }
  if (value.protocolVersion !== PROTOCOL_VERSION) {
    protocolError('metadata uses an unsupported protocol version');
  }
  validateFileId(value.id);
  if (
    typeof value.name !== 'string' ||
    value.name.length === 0 ||
    value.name === '.' ||
    value.name === '..' ||
    value.name.includes('/') ||
    value.name.includes('\\') ||
    value.name.includes('\0') ||
    utf8ByteLength(value.name) > MAX_FILE_NAME_BYTES
  ) {
    protocolError('file name must contain at most 1,024 UTF-8 bytes');
  }
  if (!isSafeNonNegativeInteger(value.size)) {
    protocolError('file size must be a non-negative safe integer');
  }
  if (typeof value.type !== 'string' || utf8ByteLength(value.type) > MAX_MIME_TYPE_BYTES || value.type.includes('\0')) {
    protocolError('file MIME type is invalid');
  }
  if (!isSupportedFileChunkSize(value.chunkSize)) {
    protocolError('file chunk size must be a supported 1 KiB-aligned value');
  }
  if (!isSafeNonNegativeInteger(value.totalChunks)) {
    protocolError('total chunks must be a non-negative safe integer');
  }
  if (value.totalChunks !== Math.ceil(value.size / value.chunkSize)) {
    protocolError('file size and total chunks are inconsistent');
  }
  if (typeof value.resume !== 'boolean') {
    protocolError('resume must be a boolean');
  }
  if (!isSafeNonNegativeInteger(value.startChunk) || value.startChunk > value.totalChunks) {
    protocolError('resume position must be within the declared chunk count');
  }
  if (!value.resume && value.startChunk !== 0) {
    protocolError('non-resume metadata must start at chunk zero');
  }
  validateSha256Hex(value.startIntegrityHash);
  if (!isSafeNonNegativeInteger(value.startBytes)) {
    protocolError('resume byte checkpoint must be a non-negative safe integer');
  }
  const expectedStartBytes = Math.min(value.size, value.startChunk * value.chunkSize);
  if (value.startBytes !== expectedStartBytes) {
    protocolError('resume byte checkpoint does not match the chunk checkpoint');
  }
  if (typeof value.awaitingCompletion !== 'boolean') {
    protocolError('awaiting completion must be a boolean');
  }
  if (value.awaitingCompletion && value.startChunk !== value.totalChunks) {
    protocolError('awaiting completion requires a fully committed file');
  }
  if (!value.resume && value.awaitingCompletion) {
    protocolError('a new transfer cannot await completion');
  }
  if (value.startChunk === 0 && value.startIntegrityHash !== '0'.repeat(64)) {
    protocolError('chunk zero must use the initial integrity hash');
  }

  return {
    protocolVersion: value.protocolVersion,
    id: value.id,
    name: value.name,
    size: value.size,
    type: value.type,
    chunkSize: value.chunkSize,
    totalChunks: value.totalChunks,
    resume: value.resume,
    startChunk: value.startChunk,
    startBytes: value.startBytes,
    startIntegrityHash: value.startIntegrityHash,
    awaitingCompletion: value.awaitingCompletion,
  };
}

export async function sha256Hex(value: ArrayBuffer | ArrayBufferView): Promise<string> {
  const source = asUint8Array(value);
  const input = source.buffer instanceof ArrayBuffer
    ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
    : new Uint8Array(source);
  const digest = await crypto.subtle.digest('SHA-256', input);
  return bytesToHex(new Uint8Array(digest));
}

export async function advanceIntegrityHash(
  previousIntegrityHash: string,
  chunkHash: string,
): Promise<string> {
  validateSha256Hex(previousIntegrityHash);
  validateSha256Hex(chunkHash);

  const input = new Uint8Array(64);
  input.set(hexToBytes(previousIntegrityHash), 0);
  input.set(hexToBytes(chunkHash), 32);
  return sha256Hex(input);
}

export async function encodeFileChunkFrameWithHash(
  input: FileChunkFrameInput,
  payload: ArrayBuffer | ArrayBufferView,
): Promise<EncodedFileChunkFrame> {
  const bytes = asUint8Array(payload);
  if (bytes.byteLength > MAX_FILE_CHUNK_SIZE) {
    protocolError('chunk byte length exceeds the negotiated protocol limit');
  }

  const computedHash = await sha256Hex(bytes);
  if (input.byteLength !== undefined && input.byteLength !== bytes.byteLength) {
    protocolError('chunk byte length does not match the payload');
  }
  if (input.chunkHash !== undefined && input.chunkHash !== computedHash) {
    protocolError('chunk hash does not match the payload');
  }

  const header = validateFileChunkHeader({
    fileId: input.fileId,
    chunkIndex: input.chunkIndex,
    totalChunks: input.totalChunks,
    byteLength: bytes.byteLength,
    chunkHash: computedHash,
  }, bytes.byteLength);
  const headerBytes = new TextEncoder().encode(JSON.stringify(header));
  if (headerBytes.byteLength > MAX_FILE_FRAME_HEADER_BYTES) {
    protocolError('chunk header exceeds the 8 KiB limit');
  }

  const frame = new Uint8Array(FRAME_PREFIX_BYTES + headerBytes.byteLength + bytes.byteLength);
  frame.set(FILE_CHUNK_MAGIC, 0);
  frame[4] = PROTOCOL_VERSION;
  frame[5] = FILE_CHUNK_FRAME_KIND;
  new DataView(frame.buffer).setUint32(6, headerBytes.byteLength, false);
  frame.set(headerBytes, FRAME_PREFIX_BYTES);
  frame.set(bytes, FRAME_PREFIX_BYTES + headerBytes.byteLength);
  return { frame: frame.buffer, chunkHash: computedHash };
}

export async function encodeFileChunkFrame(
  input: FileChunkFrameInput,
  payload: ArrayBuffer | ArrayBufferView,
): Promise<ArrayBuffer> {
  return (await encodeFileChunkFrameWithHash(input, payload)).frame;
}

export function parseFileChunkFrame(
  frame: ArrayBuffer | ArrayBufferView,
): FileChunkFrame {
  const bytes = asUint8Array(frame);
  if (bytes.byteLength < FRAME_PREFIX_BYTES) {
    protocolError('frame is shorter than the protocol prefix');
  }
  if (!FILE_CHUNK_MAGIC.every((byte, index) => bytes[index] === byte)) {
    protocolError('frame magic is invalid');
  }
  if (bytes[4] !== PROTOCOL_VERSION) {
    protocolError('frame uses an unsupported protocol version');
  }
  if (bytes[5] !== FILE_CHUNK_FRAME_KIND) {
    protocolError('frame kind is invalid');
  }

  const headerLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(6, false);
  if (headerLength > MAX_FILE_FRAME_HEADER_BYTES) {
    protocolError('frame header exceeds the 8 KiB limit');
  }
  const headerEnd = FRAME_PREFIX_BYTES + headerLength;
  if (headerEnd > bytes.byteLength) {
    protocolError('frame ends before its declared header');
  }

  let parsedHeader: unknown;
  try {
    parsedHeader = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(FRAME_PREFIX_BYTES, headerEnd)));
  } catch {
    protocolError('frame header is not valid UTF-8 JSON');
  }

  const payload = bytes.subarray(headerEnd);
  const scopedFileId = isRecord(parsedHeader)
    && typeof parsedHeader.fileId === 'string'
    && FILE_ID_PATTERN.test(parsedHeader.fileId)
    ? parsedHeader.fileId
    : undefined;
  let header: FileChunkHeader;
  try {
    header = validateFileChunkHeader(parsedHeader, payload.byteLength);
  } catch (error) {
    throw new FileChunkDecodeError(scopedFileId, error);
  }

  return { header, payload };
}

export async function verifyFileChunkFrame(frame: FileChunkFrame): Promise<FileChunkFrame> {
  if (await sha256Hex(frame.payload) !== frame.header.chunkHash) {
    throw new FileChunkDecodeError(frame.header.fileId, new Error('Invalid protocol-v2 file payload: chunk hash does not match the payload'));
  }

  return frame;
}

export async function decodeFileChunkFrame(
  frame: ArrayBuffer | ArrayBufferView,
): Promise<FileChunkFrame> {
  const parsed = parseFileChunkFrame(frame);
  await verifyFileChunkFrame(parsed);

  return parsed;
}
