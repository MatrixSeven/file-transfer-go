import { PROTOCOL_VERSION } from '@/lib/transfer/protocolV2';
import type { FileReceiveTransferState } from '@/lib/transfer/fileTransferState';
import type {
  PersistedResumeIdentity,
  ResumeCheckpointV2,
} from '@/lib/transfer/resumeCheckpoint';
import type { ReceiveOwnerScope } from '@/lib/transfer/receiveOwnership';
import type { ScopedTransferFailure } from '@/lib/transfer/transferFailureState';

export interface FileTransferState {
  isConnecting: boolean;
  isConnected: boolean;
  isWebSocketConnected: boolean;
  connectionError: string | null;
  isTransferring: boolean;
  progress: number;
  error: string | null;
  fileFailures: Record<string, ScopedTransferFailure>;
  receivedFiles: Array<{ id: string; file: File }>;
}

export const FILE_TRANSFER_CHANNEL = 'file-transfer';
export const SPEED_WINDOW_MS = 2000;
export const SPEED_REPORT_INTERVAL_MS = 1000;
export const BUFFER_HIGH_WATER = 8 * 1024 * 1024;
export const PROGRESS_LOG_INTERVAL = 200;
export const PROGRESS_EMIT_INTERVAL_MS = 200;
export const PROGRESS_EMIT_MIN_DELTA = 0.2;
export const FLOW_ACK_WAIT_TIMEOUT_MS = 15_000;
export const CONTROL_RETRY_DELAY_MS = 250;
export const CONTROL_MAX_RETRY = 20;
export const CONTROL_BUFFER_DRAIN_THRESHOLD = 1024 * 1024;
export const FILE_COMPLETION_ACK_TIMEOUT_MS = 30_000;
export const COMPLETION_RESPONDER_TTL_MS = 60_000;
export const COMPLETION_RECEIPT_TTL_MS = 90_000;
export const COMPLETION_CONFIRM_RETRY_MAX = Math.ceil(
  COMPLETION_RESPONDER_TTL_MS / CONTROL_RETRY_DELAY_MS,
);
export const COMPLETION_ACK_RETRY_MAX = Math.ceil(
  COMPLETION_RECEIPT_TTL_MS / CONTROL_RETRY_DELAY_MS,
);

export function checkpointFromReceiveState(
  state: FileReceiveTransferState,
  awaitingCompletion: boolean,
): ResumeCheckpointV2 {
  return {
    protocolVersion: PROTOCOL_VERSION,
    chunkSize: state.metadata.chunkSize,
    totalChunks: state.metadata.totalChunks,
    committedChunks: state.committedChunks,
    committedBytes: state.committedBytes,
    integrityHash: state.integrityHash,
    awaitingCompletion,
  };
}

export class ScopedFileDataError extends Error {
  readonly fileId: string;
  readonly ownerScope: ReceiveOwnerScope<object> | undefined;

  constructor(fileId: string, cause: unknown, ownerScope?: ReceiveOwnerScope<object>) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = 'ScopedFileDataError';
    this.fileId = fileId;
    this.ownerScope = ownerScope;
  }
}

export function sameResumeIdentity(
  left: PersistedResumeIdentity,
  right: PersistedResumeIdentity,
): boolean {
  return left.fileId === right.fileId
    && left.fileName === right.fileName
    && left.fileSize === right.fileSize
    && left.fileType === right.fileType
    && left.protocolVersion === right.protocolVersion
    && left.chunkSize === right.chunkSize
    && left.totalChunks === right.totalChunks
    && left.committedChunks === right.committedChunks
    && left.committedBytes === right.committedBytes
    && left.integrityHash === right.integrityHash
    && left.awaitingCompletion === right.awaitingCompletion
    && left.checkpointGeneration === right.checkpointGeneration;
}
