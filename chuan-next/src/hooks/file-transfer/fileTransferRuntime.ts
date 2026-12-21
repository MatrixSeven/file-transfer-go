import type { FastWindow } from '@/lib/transfer/transferTuning';
import type { FileSendSession } from '@/lib/transfer/fileSendSession';
import type { FileMetadataV2 } from '@/lib/transfer/protocolV2';
import type { FileReceiveTransferState } from '@/lib/transfer/fileTransferState';
import type {
  PersistedResumeIdentity,
  ResumeCheckpointV2,
} from '@/lib/transfer/resumeCheckpoint';
import { WriterOwnershipRegistry } from '../../lib/transfer/writerOwnership.ts';
import { TransferGenerationRegistry } from '../../lib/transfer/transferGeneration.ts';
import type { TrackedResumeRequest } from '@/lib/transfer/resumeRequestTracking';
import type { ScopedTransferFailure } from '@/lib/transfer/transferFailureState';
import { IntegrityCheckpointCache } from '../../lib/transfer/integrityCheckpointCache.ts';
import { FileTransferEvents } from './fileTransferEvents.ts';

export interface FileReceiveProgress extends TransferStatus {
  fastLanSamples: FastWindow[];
  progress: number;
  fileSize: number;
  startTime: number;
}

export interface TransferStatus {
  fileId: string;
  fileName: string;
  totalChunks: number;
  lastChunkTime: number;
  speedWindowBytes: number;
  speedWindowStart: number;
  lastReportedSpeed: number;
  lastReportedEta: number;
  lastSpeedReportTime: number;
  lastProgressEmitTime: number;
  lastProgressEmitProgress: number;
}

export interface ReceivingFile {
  retriesAtCheckpoint: number;
  metadata: FileMetadataV2;
  // The most recent verified, written chunk is the in-page resume point.
  protocolState: FileReceiveTransferState;
  transportEpoch: number;
  chunks: ArrayBuffer[];
  streamWriter?: FileSystemWritableFileStream;
  streamHandle?: FileSystemFileHandle;
  durableCheckpoint: ResumeCheckpointV2;
  lastCheckpointAt: number;
  checkpointMs?: number;
  flowAckInterval: number;
  writeChain: Promise<void>;
  completionOnly: boolean;
}

export type LiveContinuation = Pick<ReceivingFile, 'durableCheckpoint' | 'lastCheckpointAt' | 'checkpointMs' | 'retriesAtCheckpoint'>;

interface PendingStreamWriter {
  continuation?: LiveContinuation;
  ownerGeneration: string;
  lifecycle: number;
  handle: FileSystemFileHandle;
  expected: PersistedResumeIdentity;
}

interface SentFile {
  file: File;
  fileId: string;
  fileName: string;
  roomCode: string;
  integrityCheckpoints: IntegrityCheckpointCache;
}

/** Mutable state owned by exactly one mounted file-transfer feature. */
export function createFileTransferRuntime() {
  return {
    fileFailures: {} as Record<string, ScopedTransferFailure>,
    receivingFiles: new Map<string, ReceivingFile>(),
    activeMemoryReceiveFile: null as string | null,
    savedGenerations: new Map<string, string>(),
    pendingStreamWriters: new Map<string, PendingStreamWriter>(),
    pendingWriterOwnership: new WriterOwnershipRegistry(),
    orphanedWriterOwnership: new WriterOwnershipRegistry(),
    pendingWriterCleanupBarrier: Promise.resolve() as Promise<void>,
    pendingWriterSequence: 0,
    flowControl: new Map<string, FileSendSession>(),
    events: new FileTransferEvents(),
    requestedResumeCheckpoints: new Map<string, TrackedResumeRequest<PersistedResumeIdentity>>(),
    acceptedCompletionResumes: new Map<string, TrackedResumeRequest<PersistedResumeIdentity>>(),
    requestedFileRecoveryFailures: new Map<string, string>(),
    requestedLocalChunkLimits: new Map<string, number>(),
    requestedPeerChunkLimits: new Map<string, number>(),
    sentFiles: new Map<string, SentFile>(),
    activeOutgoingTransfers: new Set<string>(),
    outgoingGenerations: new TransferGenerationRegistry(),
    outgoingGenerationCleanupBarrier: Promise.resolve() as Promise<void>,
    relaySendTail: Promise.resolve() as Promise<void>,
    controlRetryTimers: new Map<string, ReturnType<typeof setTimeout>>(),
    receiveProgress: new Map<string, FileReceiveProgress>(),
    activeReceiveFile: null as string | null,
  };
}

export type FileTransferRuntime = ReturnType<typeof createFileTransferRuntime>;
