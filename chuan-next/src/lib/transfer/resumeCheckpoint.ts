import {
  FILE_CHUNK_SIZE,
  PROTOCOL_VERSION,
  validateSha256Hex,
  type FileMetadataV2,
} from './protocolV2.ts';

export const ZERO_INTEGRITY_HASH = '0'.repeat(64);

export interface ResumeCheckpointV2 {
  protocolVersion: typeof PROTOCOL_VERSION;
  chunkSize: typeof FILE_CHUNK_SIZE;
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

function exactBytes(fileSize: number, chunkCount: number): number {
  return Math.min(fileSize, chunkCount * FILE_CHUNK_SIZE);
}

export function createEmptyCheckpoint(fileSize: number): ResumeCheckpointV2 {
  return {
    protocolVersion: PROTOCOL_VERSION,
    chunkSize: FILE_CHUNK_SIZE,
    totalChunks: Math.ceil(fileSize / FILE_CHUNK_SIZE),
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
  const totalChunks = empty.totalChunks;
  const committedChunks = value.committedChunks;
  const committedBytes = value.committedBytes;
  const compatible = value.protocolVersion === PROTOCOL_VERSION
    && value.chunkSize === FILE_CHUNK_SIZE
    && value.totalChunks === totalChunks
    && typeof committedChunks === 'number'
    && Number.isSafeInteger(committedChunks)
    && committedChunks >= 0
    && committedChunks <= totalChunks
    && committedBytes === exactBytes(fileSize, committedChunks)
    && typeof value.integrityHash === 'string'
    && /^[a-f0-9]{64}$/.test(value.integrityHash)
    && typeof value.awaitingCompletion === 'boolean'
    && (!value.awaitingCompletion || committedChunks === totalChunks);
  if (!compatible) return { compatible: false, checkpoint: empty };
  return {
    compatible: true,
    checkpoint: {
      protocolVersion: PROTOCOL_VERSION,
      chunkSize: FILE_CHUNK_SIZE,
      totalChunks,
      committedChunks,
      committedBytes,
      integrityHash: value.integrityHash as string,
      awaitingCompletion: value.awaitingCompletion as boolean,
    },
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
