import {
  FILE_CHUNK_SIZE,
  PROTOCOL_VERSION,
  isSupportedFileChunkSize,
  validateSha256Hex,
  type FileMetadataV2,
} from './protocolV2.ts';

export const ZERO_INTEGRITY_HASH = '0'.repeat(64);

export interface ResumeCheckpointV2 {
  protocolVersion: typeof PROTOCOL_VERSION;
  chunkSize: number;
  totalChunks: number;
  committedChunks: number;
  committedBytes: number;
  integrityHash: string;
  awaitingCompletion: boolean;
}

export interface PersistedResumeIdentity extends ResumeCheckpointV2 {
  fileId: string;
  fileName: string;
  fileSize: number;
  fileType: string;
  checkpointGeneration: string | null;
}

function exactBytes(fileSize: number, chunkCount: number, chunkSize: number): number {
  return Math.min(fileSize, chunkCount * chunkSize);
}

export function createEmptyCheckpoint(
  fileSize: number,
  chunkSize: number = FILE_CHUNK_SIZE,
): ResumeCheckpointV2 {
  if (!isSupportedFileChunkSize(chunkSize)) {
    throw new RangeError('unsupported file chunk size');
  }
  return {
    protocolVersion: PROTOCOL_VERSION,
    chunkSize,
    totalChunks: Math.ceil(fileSize / chunkSize),
    committedChunks: 0,
    committedBytes: 0,
    integrityHash: ZERO_INTEGRITY_HASH,
    awaitingCompletion: false,
  };
}

export function normalizePersistedCheckpoint(
  value: Record<string, unknown>,
  fileSize: number,
): { compatible: boolean; checkpoint: ResumeCheckpointV2 } {
  const empty = createEmptyCheckpoint(fileSize);
  const chunkSize = value.chunkSize;
  if (!isSupportedFileChunkSize(chunkSize)) {
    return { compatible: false, checkpoint: empty };
  }
  const totalChunks = Math.ceil(fileSize / chunkSize);
  const committedChunks = value.committedChunks;
  const committedBytes = value.committedBytes;
  const compatible = value.protocolVersion === PROTOCOL_VERSION
    && value.totalChunks === totalChunks
    && typeof committedChunks === 'number'
    && Number.isSafeInteger(committedChunks)
    && committedChunks >= 0
    && committedChunks <= totalChunks
    && committedBytes === exactBytes(fileSize, committedChunks, chunkSize)
    && typeof value.integrityHash === 'string'
    && /^[a-f0-9]{64}$/.test(value.integrityHash)
    && typeof value.awaitingCompletion === 'boolean'
    && (!value.awaitingCompletion || committedChunks === totalChunks);
  if (!compatible) return { compatible: false, checkpoint: empty };
  return {
    compatible: true,
    checkpoint: {
      protocolVersion: PROTOCOL_VERSION,
      chunkSize,
      totalChunks,
      committedChunks,
      committedBytes,
      integrityHash: value.integrityHash as string,
      awaitingCompletion: value.awaitingCompletion as boolean,
    },
  };
}

/**
 * A newly selected writer is persisted before the request is sent. Because the
 * sender chooses the lower of both advertised limits, its untouched zero
 * checkpoint may safely adopt that final layout before any bytes are written.
 */
export function rebaseEmptyCheckpointForMetadata(
  local: PersistedResumeIdentity,
  metadata: FileMetadataV2,
): PersistedResumeIdentity {
  if (
    metadata.resume
    || metadata.startChunk !== 0
    || metadata.startBytes !== 0
    || local.committedChunks !== 0
    || local.committedBytes !== 0
    || local.integrityHash !== ZERO_INTEGRITY_HASH
    || local.awaitingCompletion
    || local.fileId !== metadata.id
    || local.fileName !== metadata.name
    || local.fileSize !== metadata.size
    || local.fileType !== metadata.type
    || local.protocolVersion !== metadata.protocolVersion
  ) {
    throw new Error('only an untouched new checkpoint can adopt a negotiated chunk layout');
  }
  return {
    ...local,
    ...createEmptyCheckpoint(metadata.size, metadata.chunkSize),
  };
}

export function validateCheckpointAgainstMetadata(
  local: PersistedResumeIdentity,
  metadata: FileMetadataV2,
): void {
  if (
    local.fileId !== metadata.id
    || local.protocolVersion !== metadata.protocolVersion
    || local.fileName !== metadata.name
    || local.fileSize !== metadata.size
    || local.fileType !== metadata.type
    || local.chunkSize !== metadata.chunkSize
    || local.totalChunks !== metadata.totalChunks
  ) {
    throw new Error('resume metadata identity does not match the persisted transfer');
  }
  if (local.committedChunks !== metadata.startChunk) {
    throw new Error('resume metadata chunks do not match the persisted checkpoint');
  }
  if (local.committedBytes !== metadata.startBytes) {
    throw new Error('resume metadata bytes do not match the persisted checkpoint');
  }
  validateSha256Hex(local.integrityHash);
  if (local.integrityHash !== metadata.startIntegrityHash) {
    throw new Error('resume metadata integrity does not match the persisted checkpoint');
  }
  if (local.awaitingCompletion !== metadata.awaitingCompletion) {
    throw new Error('resume metadata completion state does not match the persisted checkpoint');
  }
}
