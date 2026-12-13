import type { WebRTCMessage } from '../connection/types';
import type { FileMetadataV2 } from '@/lib/transfer/protocolV2';
import type {
  FileCompleteAckPayload,
  FileReceiveTransferState,
  FileSendTransferState,
} from '@/lib/transfer/fileTransferState';
import type {
  PersistedResumeIdentity,
  ResumeCheckpointV2,
} from '@/lib/transfer/resumeCheckpoint';
import { WriterOwnershipRegistry } from '../../lib/transfer/writerOwnership.ts';
import { TransferGenerationRegistry } from '../../lib/transfer/transferGeneration.ts';
import {
  CompletionReceiptRegistry,
  CompletionResponderRegistry,
} from '../../lib/transfer/completionHandshake.ts';
import type { TrackedResumeRequest } from '@/lib/transfer/resumeRequestTracking';
import type { ScopedTransferFailure } from '@/lib/transfer/transferFailureState';
import { IntegrityCheckpointCache } from '../../lib/transfer/integrityCheckpointCache.ts';
import { FileTransferEvents } from './fileTransferEvents.ts';

export interface FileReceiveProgress {
  fileId: string;
  fileName: string;
  totalChunks: number;
  progress: number;
  fileSize: number;
  startTime: number;
  lastChunkTime: number;
  speedWindowBytes: number;
  speedWindowStart: number;
  lastReportedSpeed: number;
  lastReportedEta: number;
  lastSpeedReportTime: number;
  lastProgressEmitTime: number;
  lastProgressEmitProgress: number;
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

export interface CompletedReceiveReceipt {
  fileId: string;
  generation: string;
  ack: FileCompleteAckPayload;
  transportEpoch: number;
  state: FileReceiveTransferState;
  ackRetryAttempts: number;
  ackRetryTimer?: ReturnType<typeof setTimeout>;
  ttlTimer?: ReturnType<typeof setTimeout>;
}

export interface CompletedOutgoingResponder {
  fileId: string;
  generation: string;
  expiresAt: number;
  state: FileSendTransferState;
  file: File;
  transportEpoch: number;
  confirmation: WebRTCMessage;
  retryAttempts: number;
  retryTimer?: ReturnType<typeof setTimeout>;
  ttlTimer?: ReturnType<typeof setTimeout>;
}

interface ReceivingFile {
  metadata: FileMetadataV2;
  protocolState: FileReceiveTransferState;
  transportEpoch: number;
  chunks: ArrayBuffer[];
  receivedChunks: number;
  nextChunkToEnqueue: number;
  processedChunks: number;
  streamWriter?: FileSystemWritableFileStream;
  streamHandle?: FileSystemFileHandle;
  committedChunks: number;
  durableCheckpoint: ResumeCheckpointV2;
  commitInterval: number;
  flowAckInterval: number;
  writeChain: Promise<void>;
  writeError: Error | null;
  completionPending: boolean;
  completionOnly: boolean;
}

interface PendingStreamWriter {
  ownerGeneration: string;
  lifecycle: number;
  handle: FileSystemFileHandle;
  expected: PersistedResumeIdentity;
}

interface FlowWaiter {
  generation: string;
  resolve(): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
  epochTimer: ReturnType<typeof setInterval>;
}

interface FlowControlState {
  state: FileSendTransferState;
  window: number;
  waiters: Set<FlowWaiter>;
  error: Error | null;
}

interface CompletionWaiter {
  generation: string;
  file: File;
  resolve(state: FileSendTransferState): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
  epochTimer: ReturnType<typeof setInterval>;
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
    completedReceipts: new CompletionReceiptRegistry<CompletedReceiveReceipt>(),
    pendingStreamWriters: new Map<string, PendingStreamWriter>(),
    pendingWriterOwnership: new WriterOwnershipRegistry(),
    orphanedWriterOwnership: new WriterOwnershipRegistry(),
    pendingWriterCleanupBarrier: Promise.resolve() as Promise<void>,
    pendingWriterSequence: 0,
    flowControl: new Map<string, FlowControlState>(),
    completionWaiters: new Map<string, CompletionWaiter>(),
    completedOutgoingResponders: new CompletionResponderRegistry<CompletedOutgoingResponder>(),
    events: new FileTransferEvents(),
    requestedResumeCheckpoints: new Map<string, TrackedResumeRequest<PersistedResumeIdentity>>(),
    acceptedCompletionResumes: new Map<string, TrackedResumeRequest<PersistedResumeIdentity>>(),
    requestedFileRecoveryFailures: new Map<string, string>(),
    requestedLocalChunkLimits: new Map<string, number>(),
    requestedPeerChunkLimits: new Map<string, number>(),
    sentFiles: new Map<string, SentFile>(),
    transferStatus: new Map<string, TransferStatus>(),
    activeOutgoingTransfers: new Set<string>(),
    outgoingGenerations: new TransferGenerationRegistry(),
    outgoingGenerationCleanupBarrier: Promise.resolve() as Promise<void>,
    pendingControlMessages: new Map<string, WebRTCMessage>(),
    controlRetryTimers: new Map<string, ReturnType<typeof setTimeout>>(),
    controlRetryAttempts: new Map<string, number>(),
    receiveProgress: new Map<string, FileReceiveProgress>(),
    activeReceiveFile: null as string | null,
  };
}

export type FileTransferRuntime = ReturnType<typeof createFileTransferRuntime>;
