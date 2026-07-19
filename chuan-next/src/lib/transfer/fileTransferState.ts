import {
  MAX_IN_MEMORY_FILE_BYTES,
  PROTOCOL_VERSION,
  advanceIntegrityHash,
  sha256Hex,
  validateFileChunkHeader,
  validateFileId,
  validateFileMetadata,
  validateSha256Hex,
  type FileChunkFrame,
  type FileMetadataV2,
} from './protocolV2.ts';

export const ZERO_INTEGRITY_HASH = '0'.repeat(64);

export class FileTransferProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FileTransferProtocolError';
  }
}

export interface FileReceiveTransferState {
  readonly metadata: FileMetadataV2;
  readonly generation: string;
  readonly streaming: boolean;
  readonly committedChunks: number;
  readonly committedBytes: number;
  readonly integrityHash: string;
  readonly completionAccepted: boolean;
}

export interface FileSendTransferState {
  readonly metadata: FileMetadataV2;
  readonly transportEpoch: number;
  readonly generation: string;
  readonly sentChunks: number;
  readonly sentBytes: number;
  readonly integrityHash: string;
  readonly acknowledgedChunks: number;
  readonly acknowledgedBytes: number;
  readonly acknowledgedIntegrityHash: string;
  readonly checkpoints: ReadonlyMap<number, { bytes: number; integrityHash: string }>;
  readonly completionAcknowledged: boolean;
}

export interface FlowAckPayload {
  fileId: string;
  generation: string;
  committedChunks: number;
  committedBytes: number;
  integrityHash: string;
}

export interface FileCompletePayload {
  protocolVersion: number;
  fileId: string;
  generation: string;
  size: number;
  totalChunks: number;
  integrityHash: string;
}

export interface FileCompleteAckPayload extends FlowAckPayload {
  success: boolean;
  error?: string;
}

function fail(message: string): never {
  throw new FileTransferProtocolError(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireSafeNonNegativeInteger(value: unknown, label: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    fail(`${label} must be a non-negative safe integer`);
  }
}

export function committedBytesAt(metadata: FileMetadataV2, committedChunks: number): number {
  requireSafeNonNegativeInteger(committedChunks, 'committed chunks');
  if (committedChunks > metadata.totalChunks) {
    fail('committed chunks are outside the declared chunk count');
  }
  return Math.min(metadata.size, committedChunks * metadata.chunkSize);
}

export function createReceiveTransferState(
  candidate: unknown,
  options: { streaming: boolean; activeMemoryFileId: string | null; generation: string },
): FileReceiveTransferState {
  const metadata = validateFileMetadata(candidate);
  if (committedBytesAt(metadata, metadata.startChunk) !== metadata.startBytes) {
    fail('metadata resume bytes do not match its chunk checkpoint');
  }
  validateFileId(options.generation);
  if (!options.streaming) {
    if (metadata.size > MAX_IN_MEMORY_FILE_BYTES) {
      fail('in-memory file exceeds the 256 MiB limit');
    }
    if (options.activeMemoryFileId !== null && options.activeMemoryFileId !== metadata.id) {
      fail(`another in-memory file is already active: ${options.activeMemoryFileId}`);
    }
    if (metadata.startChunk !== 0) {
      fail('in-memory resume requires restarting from chunk zero');
    }
  }

  return {
    metadata,
    generation: options.generation,
    streaming: options.streaming,
    committedChunks: metadata.startChunk,
    committedBytes: committedBytesAt(metadata, metadata.startChunk),
    integrityHash: metadata.startIntegrityHash,
    completionAccepted: false,
  };
}

export function isDuplicateReceiveMetadata(
  state: FileReceiveTransferState,
  candidate: unknown,
  generation: string,
): boolean {
  const metadata = validateFileMetadata(candidate);
  return state.generation === generation
    && metadata.protocolVersion === state.metadata.protocolVersion
    && metadata.id === state.metadata.id
    && metadata.name === state.metadata.name
    && metadata.size === state.metadata.size
    && metadata.type === state.metadata.type
    && metadata.chunkSize === state.metadata.chunkSize
    && metadata.totalChunks === state.metadata.totalChunks
    && metadata.resume === state.metadata.resume
    && metadata.startChunk === state.metadata.startChunk
    && metadata.startBytes === state.metadata.startBytes
    && metadata.startIntegrityHash === state.metadata.startIntegrityHash
    && metadata.awaitingCompletion === state.metadata.awaitingCompletion;
}

function expectedChunkByteLength(metadata: FileMetadataV2, chunkIndex: number): number {
  if (chunkIndex < 0 || chunkIndex >= metadata.totalChunks) {
    fail(`chunk ${chunkIndex} is outside the declared chunk count`);
  }
  const start = chunkIndex * metadata.chunkSize;
  return Math.min(metadata.chunkSize, metadata.size - start);
}

export async function commitReceivedChunk(
  state: FileReceiveTransferState,
  frame: FileChunkFrame,
): Promise<FileReceiveTransferState> {
  const header = validateFileChunkHeader(frame.header, frame.payload.byteLength);
  if (state.completionAccepted) fail('file completion was already accepted');
  if (header.fileId !== state.metadata.id) fail('chunk file ID does not match active transfer');
  if (header.totalChunks !== state.metadata.totalChunks) fail('chunk count does not match metadata');
  if (header.chunkIndex < 0 || header.chunkIndex >= state.metadata.totalChunks) {
    fail(`chunk ${header.chunkIndex} is outside the declared chunk count`);
  }
  if (header.chunkIndex !== state.committedChunks) {
    fail(`expected chunk ${state.committedChunks}, received ${header.chunkIndex}`);
  }
  const expectedLength = expectedChunkByteLength(state.metadata, header.chunkIndex);
  if (header.byteLength !== expectedLength || frame.payload.byteLength !== expectedLength) {
    fail(`chunk byte length must be ${expectedLength}, received ${frame.payload.byteLength}`);
  }
  const actualHash = await sha256Hex(frame.payload);
  if (actualHash !== header.chunkHash) fail('chunk hash does not match payload');

  return {
    ...state,
    committedChunks: state.committedChunks + 1,
    committedBytes: state.committedBytes + expectedLength,
    integrityHash: await advanceIntegrityHash(state.integrityHash, header.chunkHash),
  };
}

function parseCompletion(value: unknown): FileCompletePayload {
  if (!isRecord(value)) fail('file completion must be an object');
  if (value.protocolVersion !== PROTOCOL_VERSION) fail('file completion protocol version is invalid');
  validateFileId(value.fileId);
  validateFileId(value.generation);
  requireSafeNonNegativeInteger(value.size, 'file completion size');
  requireSafeNonNegativeInteger(value.totalChunks, 'file completion chunk count');
  validateSha256Hex(value.integrityHash);
  return {
    protocolVersion: value.protocolVersion,
    fileId: value.fileId,
    generation: value.generation,
    size: value.size,
    totalChunks: value.totalChunks,
    integrityHash: value.integrityHash,
  };
}

export function validateReceiveCompletion(
  state: FileReceiveTransferState,
  value: unknown,
): FileReceiveTransferState {
  const completion = parseCompletion(value);
  if (state.completionAccepted) fail('file completion was already accepted');
  if (completion.fileId !== state.metadata.id) fail('file completion file ID does not match');
  if (completion.generation !== state.generation) fail('file completion generation does not match');
  if (completion.size !== state.metadata.size) fail('file completion size does not match metadata');
  if (completion.totalChunks !== state.metadata.totalChunks) fail('file completion chunk count does not match metadata');
  if (state.committedChunks !== state.metadata.totalChunks || state.committedBytes !== state.metadata.size) {
    fail(`file is incomplete: committed ${state.committedChunks}/${state.metadata.totalChunks} chunks and ${state.committedBytes}/${state.metadata.size} bytes`);
  }
  if (completion.integrityHash !== state.integrityHash) fail('file completion integrity hash does not match');
  return { ...state, completionAccepted: true };
}

export function createSendTransferState(
  candidate: unknown,
  transportEpoch: number,
  generation: string,
): FileSendTransferState {
  const metadata = validateFileMetadata(candidate);
  requireSafeNonNegativeInteger(transportEpoch, 'transport epoch');
  validateFileId(generation);
  const startBytes = committedBytesAt(metadata, metadata.startChunk);
  if (startBytes !== metadata.startBytes) fail('metadata resume bytes do not match its chunk checkpoint');
  return {
    metadata,
    transportEpoch,
    generation,
    sentChunks: metadata.startChunk,
    sentBytes: startBytes,
    integrityHash: metadata.startIntegrityHash,
    acknowledgedChunks: metadata.startChunk,
    acknowledgedBytes: startBytes,
    acknowledgedIntegrityHash: metadata.startIntegrityHash,
    checkpoints: new Map([[metadata.startChunk, {
      bytes: startBytes,
      integrityHash: metadata.startIntegrityHash,
    }]]),
    completionAcknowledged: false,
  };
}

export async function recordSentChunk(
  state: FileSendTransferState,
  frame: FileChunkFrame,
): Promise<FileSendTransferState> {
  const header = validateFileChunkHeader(frame.header, frame.payload.byteLength);
  if (header.fileId !== state.metadata.id) fail('sent chunk file ID does not match active transfer');
  if (header.totalChunks !== state.metadata.totalChunks) fail('sent chunk count does not match metadata');
  if (header.chunkIndex !== state.sentChunks) {
    fail(`expected sent chunk ${state.sentChunks}, received ${header.chunkIndex}`);
  }
  const expectedLength = expectedChunkByteLength(state.metadata, header.chunkIndex);
  if (header.byteLength !== expectedLength) fail(`sent chunk byte length must be ${expectedLength}`);
  const actualHash = await sha256Hex(frame.payload);
  if (actualHash !== header.chunkHash) fail('sent chunk hash does not match payload');

  const nextIntegrity = await advanceIntegrityHash(state.integrityHash, header.chunkHash);
  const sentChunks = state.sentChunks + 1;
  const sentBytes = state.sentBytes + header.byteLength;
  const checkpoints = new Map(state.checkpoints);
  checkpoints.set(sentChunks, { bytes: sentBytes, integrityHash: nextIntegrity });
  return {
    ...state,
    sentChunks,
    sentBytes,
    integrityHash: nextIntegrity,
    checkpoints,
  };
}

function parseFlowAck(value: unknown): FlowAckPayload {
  if (!isRecord(value)) fail('flow acknowledgement must be an object');
  validateFileId(value.fileId);
  validateFileId(value.generation);
  requireSafeNonNegativeInteger(value.committedChunks, 'acknowledged chunks');
  requireSafeNonNegativeInteger(value.committedBytes, 'acknowledged bytes');
  validateSha256Hex(value.integrityHash);
  return {
    fileId: value.fileId,
    generation: value.generation,
    committedChunks: value.committedChunks,
    committedBytes: value.committedBytes,
    integrityHash: value.integrityHash,
  };
}

function assertAckScope(state: FileSendTransferState, ack: FlowAckPayload): void {
  if (ack.generation !== state.generation) fail('acknowledgement generation does not match active generation');
  if (ack.fileId !== state.metadata.id) fail('acknowledgement file ID does not match active transfer');
  if (ack.committedChunks < state.acknowledgedChunks || ack.committedBytes < state.acknowledgedBytes) {
    fail('acknowledgement regressed');
  }
  if (ack.committedChunks > state.sentChunks || ack.committedBytes > state.sentBytes) {
    fail('acknowledgement is beyond sent data');
  }
  const checkpoint = state.checkpoints.get(ack.committedChunks);
  if (!checkpoint) fail('acknowledgement is not a known contiguous checkpoint');
  if (ack.committedBytes !== checkpoint.bytes) fail('acknowledgement bytes do not match sent checkpoint');
  if (ack.integrityHash !== checkpoint.integrityHash) fail('acknowledgement hash does not match sent checkpoint');
}

export function applyFlowAck(
  state: FileSendTransferState,
  value: unknown,
): FileSendTransferState {
  const ack = parseFlowAck(value);
  assertAckScope(state, ack);
  const checkpoints = pruneAcknowledgedCheckpoints(state.checkpoints, ack.committedChunks);
  return {
    ...state,
    acknowledgedChunks: ack.committedChunks,
    acknowledgedBytes: ack.committedBytes,
    acknowledgedIntegrityHash: ack.integrityHash,
    checkpoints,
  };
}

export function pruneAcknowledgedCheckpoints(
  checkpoints: ReadonlyMap<number, { bytes: number; integrityHash: string }>,
  acknowledgedChunks: number,
): ReadonlyMap<number, { bytes: number; integrityHash: string }> {
  const pruned = new Map<number, { bytes: number; integrityHash: string }>();
  for (const [chunk, checkpoint] of checkpoints) {
    if (chunk >= acknowledgedChunks) pruned.set(chunk, checkpoint);
  }
  return pruned;
}

export function validateCompletionAck(
  state: FileSendTransferState,
  value: unknown,
): FileSendTransferState {
  if (!isRecord(value) || typeof value.success !== 'boolean') {
    fail('completion acknowledgement must contain a boolean success value');
  }
  if (!value.success) {
    const reason = typeof value.error === 'string' && value.error ? value.error : 'receiver rejected the file';
    fail(`negative completion acknowledgement: ${reason}`);
  }
  const ack = parseFlowAck(value);
  assertAckScope(state, ack);
  if (ack.committedChunks !== state.metadata.totalChunks || ack.committedBytes !== state.metadata.size) {
    fail('completion acknowledgement is premature');
  }
  if (ack.integrityHash !== state.integrityHash) fail('completion acknowledgement integrity hash does not match');
  return {
    ...state,
    acknowledgedChunks: ack.committedChunks,
    acknowledgedBytes: ack.committedBytes,
    acknowledgedIntegrityHash: ack.integrityHash,
    completionAcknowledged: true,
  };
}

export function assertTransferEpoch(state: FileSendTransferState, currentEpoch: number): void {
  if (state.transportEpoch !== currentEpoch) {
    fail(`transport changed from epoch ${state.transportEpoch} to ${currentEpoch}`);
  }
}
