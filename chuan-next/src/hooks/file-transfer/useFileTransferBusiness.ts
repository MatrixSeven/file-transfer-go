import { useState, useCallback, useRef, useEffect } from 'react';
import type { WebRTCConnection, WebRTCMessage } from '../connection/types';
import type { FileInfo, FolderSyncPayload } from '@/types';
import { reportAudit } from '@/lib/audit-report';
import {
  FileChunkDecodeError,
  PROTOCOL_VERSION,
  advanceIntegrityHash,
  encodeFileChunkFrameWithHash,
  parseFileChunkFrame,
  sha256Hex,
  isSupportedFileChunkSize,
  validateFileId,
  validateFileMetadata,
  type FileMetadataV2,
} from '@/lib/transfer/protocolV2';
import {
  calculateLocalFileChunkLimit,
  negotiateFileChunkSize,
} from '@/lib/transfer/fileChunkNegotiation';
import { calculateTransferTuning } from '@/lib/transfer/transferTuning';
import {
  ZERO_INTEGRITY_HASH,
  applyFlowAck,
  assertTransferEpoch,
  commitReceivedChunk,
  createReceiveTransferState,
  createSendTransferState,
  isDuplicateReceiveMetadata,
  validateCompletionAck,
  validateReceiveCompletion,
  type FileCompleteAckPayload,
  type FileReceiveTransferState,
  type FileSendTransferState,
} from '@/lib/transfer/fileTransferState';
import {
  createEmptyCheckpoint,
  rebaseEmptyCheckpointForMetadata,
  validateCheckpointAgainstMetadata,
  type PersistedResumeIdentity,
  type ResumeCheckpointV2,
} from '@/lib/transfer/resumeCheckpoint';
import { disposeWriter, WriterOwnershipRegistry } from '@/lib/transfer/writerOwnership';
import { TransferGenerationRegistry } from '@/lib/transfer/transferGeneration';
import { runWriterTransaction } from '@/lib/transfer/writerTransaction';
import { attemptControlSend } from '@/lib/transfer/controlRetry';
import { dispatchCatalogMessage, sendValidatedCatalog } from '@/lib/transfer/catalogProtocol';
import {
  CompletionReceiptRegistry,
  CompletionResponderRegistry,
} from '@/lib/transfer/completionHandshake';
import {
  consumeTrackedResumeReject,
  sendTrackedResumeRequest as trackResumeRequestSend,
  type ResumeRequestOrigin,
  type TrackedResumeRequest,
} from '@/lib/transfer/resumeRequestTracking';
import {
  captureReceiveOwner,
  isCurrentReceiveOwner,
  type ReceiveOwnerScope,
} from '@/lib/transfer/receiveOwnership';
import { runAbortRecovery } from '@/lib/transfer/abortRecovery';
import { claimCompletionOnlyReceiptMetadata } from '@/lib/transfer/resumeOrchestration';
import {
  captureRecoveryFailureGeneration,
  reduceTransferFailures,
  type ScopedTransferFailure,
  type TransferFailureAction,
  type TransferFailureKind,
} from '@/lib/transfer/transferFailureState';

// 文件传输状态
interface FileTransferState {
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

// 单个文件的接收进度
interface FileReceiveProgress {
  fileId: string;
  fileName: string;
  totalChunks: number;
  progress: number;
  fileSize: number;          // 文件总大小 bytes
  startTime: number;         // 开始接收时间
  lastChunkTime: number;     // 上一个块接收时间
  // 滑动窗口测速
  speedWindowBytes: number;  // 窗口内累计字节数
  speedWindowStart: number;  // 窗口开始时间
  lastReportedSpeed: number; // 上次上报的速度 bytes/s
  lastReportedEta: number;   // 上次上报的 ETA 秒
  lastSpeedReportTime: number; // 上次上报速度的时间
  lastProgressEmitTime: number; // 上次上报进度的时间
  lastProgressEmitProgress: number; // 上次上报进度百分比
}

// 文件元数据
// 发送端传输状态
interface TransferStatus {
  fileId: string;
  fileName: string;
  totalChunks: number;
  lastChunkTime: number;
  // 滑动窗口测速
  speedWindowBytes: number;
  speedWindowStart: number;
  lastReportedSpeed: number; // bytes/s
  lastReportedEta: number;   // 秒
  lastSpeedReportTime: number;
  lastProgressEmitTime: number;
  lastProgressEmitProgress: number;
}

// 回调类型
type FileReceivedCallback = (fileData: { id: string; file: File; streamed?: boolean }) => void;
type FileRequestedCallback = (fileId: string, fileName: string) => void;
type FileProgressCallback = (progressInfo: { fileId: string; fileName: string; progress: number; speed?: number; eta?: number; receivedChunks?: number; totalChunks?: number }) => void;
type FileListReceivedCallback = (fileList: FileInfo[]) => void;
type FolderListReceivedCallback = (payload: FolderSyncPayload) => void;
type TransferKindCallback = (kind: 'file' | 'folder') => void;
type FolderListRequestedCallback = () => void;
type ResumeRequestPayload = PersistedResumeIdentity & { clientId: string; requestGeneration: string };
type ResumeAcceptPayload = PersistedResumeIdentity & { requestGeneration: string };
type ResumeRejectPayload = {
  fileId: string;
  reason: string;
  requestGeneration: string;
};
type ResumeRequestCallback = (payload: ResumeRequestPayload) => void;
type ResumeAcceptCallback = (payload: ResumeAcceptPayload) => void;
type ResumeRejectCallback = (payload: ResumeRejectPayload & {
  ownerGeneration: string;
  checkpointGeneration: string | null;
  origin: ResumeRequestOrigin;
}, phase: 'before-dispose' | 'after-dispose') => void | Promise<void>;
type ProgressUpdateCallback = (
  fileId: string,
  checkpoint: ResumeCheckpointV2,
  allowReset?: boolean,
  generation?: string,
  transition?: { expectedGeneration: string | null; resetAwaitingCompletion?: boolean },
) => void | Promise<void>;
type CompletionConfirmedCallback = (fileId: string, generation: string) => Promise<void>;
type FileFailedCallback = (payload: {
  fileId: string;
  generation: string;
  reason: string;
  origin: 'abort-recovery' | 'metadata-restart' | 'automatic-resume-reject';
}) => void | Promise<void>;

interface CompletedReceiveReceipt {
  fileId: string;
  generation: string;
  ack: FileCompleteAckPayload;
  transportEpoch: number;
  state: FileReceiveTransferState;
  ackRetryAttempts: number;
  ackRetryTimer?: ReturnType<typeof setTimeout>;
  ttlTimer?: ReturnType<typeof setTimeout>;
}

interface CompletedOutgoingResponder {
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

const CHANNEL_NAME = 'file-transfer';
const SPEED_WINDOW_MS = 2000; // 速度计算滑动窗口 2 秒
const SPEED_REPORT_INTERVAL_MS = 1000; // 速度上报最小间隔 1 秒
const BUFFER_HIGH_WATER = 8 * 1024 * 1024; // 8MB — 发送背压阈值，减少频繁等待
const PROGRESS_LOG_INTERVAL = 200; // 每 200 个块打印一次日志，避免主线程日志开销
const PROGRESS_EMIT_INTERVAL_MS = 200; // 进度事件最小上报间隔
const PROGRESS_EMIT_MIN_DELTA = 0.2; // 进度至少变化 0.2% 才上报一次

const FLOW_ACK_WAIT_TIMEOUT_MS = 15000; // 最长等待 ACK 15 秒，超时视为链路异常
const CONTROL_RETRY_DELAY_MS = 250; // 控制消息重试间隔
const CONTROL_MAX_RETRY = 20; // 控制消息最多重试次数
const CONTROL_BUFFER_DRAIN_THRESHOLD = 1024 * 1024; // 控制消息发送前等待缓冲区降到 1MB
const FILE_COMPLETION_ACK_TIMEOUT_MS = 30_000;
const COMPLETION_RESPONDER_TTL_MS = 60_000;
const COMPLETION_RECEIPT_TTL_MS = 90_000;
const COMPLETION_CONFIRM_RETRY_MAX = Math.ceil(COMPLETION_RESPONDER_TTL_MS / CONTROL_RETRY_DELAY_MS);
const COMPLETION_ACK_RETRY_MAX = Math.ceil(COMPLETION_RECEIPT_TTL_MS / CONTROL_RETRY_DELAY_MS);

function checkpointFromReceiveState(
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

class ScopedFileDataError extends Error {
  readonly fileId: string;
  readonly ownerScope: ReceiveOwnerScope<object> | undefined;

  constructor(fileId: string, cause: unknown, ownerScope?: ReceiveOwnerScope<object>) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = 'ScopedFileDataError';
    this.fileId = fileId;
    this.ownerScope = ownerScope;
  }
}

function sameResumeIdentity(left: PersistedResumeIdentity, right: PersistedResumeIdentity): boolean {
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

/**
 * 文件传输业务层
 * 必须传入共享的 WebRTC 连接
 */
export function useFileTransferBusiness(connection: WebRTCConnection) {

  const [state, setState] = useState<FileTransferState>({
    isConnecting: false,
    isConnected: false,
    isWebSocketConnected: false,
    connectionError: null,
    isTransferring: false,
    progress: 0,
    error: null,
    fileFailures: {},
    receivedFiles: [],
  });
  const fileFailuresRef = useRef<Record<string, ScopedTransferFailure>>({});

  // 接收文件缓存
  const receivingFiles = useRef<Map<string, {
    metadata: FileMetadataV2;
    protocolState: FileReceiveTransferState;
    transportEpoch: number;
    chunks: ArrayBuffer[];      // 内存模式使用
    receivedChunks: number;
    nextChunkToEnqueue: number; // 期望入队的下一个块索引（用于顺序校验）
    processedChunks: number;    // 已落盘/已存储的块数，用于流控 ACK
    streamWriter?: FileSystemWritableFileStream;  // 流式模式：直接写入磁盘
    streamHandle?: FileSystemFileHandle; // 流式模式：用于周期性提交 checkpoint
    committedChunks: number;    // 已提交到磁盘的块数（仅用于断点续传进度持久化）
    durableCheckpoint: ResumeCheckpointV2;
    commitInterval: number;     // 该文件使用的 checkpoint 间隔
    flowAckInterval: number;    // 该文件使用的 ACK 间隔
    writeChain: Promise<void>;  // 流式写入链：保证串行写入 + 背压控制
    writeError: Error | null;
    completionPending: boolean;
    completionOnly: boolean;
  }>>(new Map());
  const activeMemoryReceiveFile = useRef<string | null>(null);
  const completedReceipts = useRef(new CompletionReceiptRegistry<CompletedReceiveReceipt>());
  // 预注册的流写入器（在请求文件前由 UI 层通过 showSaveFilePicker 创建）
  const pendingStreamWriters = useRef<Map<string, {
    ownerGeneration: string;
    lifecycle: number;
    handle: FileSystemFileHandle;
    expected: PersistedResumeIdentity;
  }>>(new Map());
  const pendingWriterOwnership = useRef(new WriterOwnershipRegistry());
  const orphanedWriterOwnership = useRef(new WriterOwnershipRegistry());
  const pendingWriterCleanupBarrier = useRef<Promise<void>>(Promise.resolve());
  const pendingWriterSequence = useRef(0);

  // 发送端流量控制状态（接收 file-flow-ack 后唤醒发送循环）
  const flowControl = useRef<Map<string, {
    state: FileSendTransferState;
    window: number;                   // 该文件发送窗口（块）
    waiters: Set<{
      generation: string;
      resolve: () => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
      epochTimer: ReturnType<typeof setInterval>;
    }>;
    error: Error | null;
  }>>(new Map());
  const completionWaiters = useRef<Map<string, {
    generation: string;
    file: File;
    resolve: (state: FileSendTransferState) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
    epochTimer: ReturnType<typeof setInterval>;
  }>>(new Map());
  const completedOutgoingResponders = useRef(new CompletionResponderRegistry<CompletedOutgoingResponder>());

  // 回调存储
  const fileReceivedCallbacks = useRef<Set<FileReceivedCallback>>(new Set());
  const fileRequestedCallbacks = useRef<Set<FileRequestedCallback>>(new Set());
  const fileProgressCallbacks = useRef<Set<FileProgressCallback>>(new Set());
  const fileListCallbacks = useRef<Set<FileListReceivedCallback>>(new Set());
  const folderListCallbacks = useRef<Set<FolderListReceivedCallback>>(new Set());
  const transferKindCallbacks = useRef<Set<TransferKindCallback>>(new Set());
  const folderListRequestedCallbacks = useRef<Set<FolderListRequestedCallback>>(new Set());
  const resumeRequestCallbacks = useRef<Set<ResumeRequestCallback>>(new Set());
  const resumeAcceptCallbacks = useRef<Set<ResumeAcceptCallback>>(new Set());
  const resumeRejectCallbacks = useRef<Set<ResumeRejectCallback>>(new Set());
  const progressUpdateCallbacks = useRef<Set<ProgressUpdateCallback>>(new Set());
  const completionConfirmedCallbacks = useRef<Set<CompletionConfirmedCallback>>(new Set());
  const fileFailedCallbacks = useRef<Set<FileFailedCallback>>(new Set());
  const requestedResumeCheckpoints = useRef<Map<
    string,
    TrackedResumeRequest<PersistedResumeIdentity>
  >>(new Map());
  const acceptedCompletionResumes = useRef<Map<
    string,
    TrackedResumeRequest<PersistedResumeIdentity>
  >>(new Map());
  const requestedFileRecoveryFailures = useRef<Map<string, string>>(new Map());
  const requestedLocalChunkLimits = useRef<Map<string, number>>(new Map());
  const requestedPeerChunkLimits = useRef<Map<string, number>>(new Map());

  // 发送方追踪已发送的文件（用于断点续传）
  const sentFilesRef = useRef<Map<string, {
    file: File;
    fileId: string;
    fileName: string;
    roomCode: string;
  }>>(new Map());

  // 传输状态管理
  const transferStatus = useRef<Map<string, TransferStatus>>(new Map());
  const activeOutgoingTransfers = useRef<Set<string>>(new Set());
  const outgoingGenerations = useRef(new TransferGenerationRegistry());
  const outgoingGenerationCleanupBarrier = useRef<Promise<void>>(Promise.resolve());
  const pendingControlMessages = useRef<Map<string, WebRTCMessage>>(new Map());
  const controlRetryTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const controlRetryAttempts = useRef<Map<string, number>>(new Map());

  // 接收文件进度跟踪
  const receiveProgress = useRef<Map<string, FileReceiveProgress>>(new Map());
  const activeReceiveFile = useRef<string | null>(null);

  const updateState = useCallback((updates: Partial<FileTransferState>) => {
    setState(prev => ({ ...prev, ...updates }));
  }, []);

  const updateFailureState = useCallback((action: TransferFailureAction): void => {
    const nextRefState = reduceTransferFailures({
      connectionError: null,
      fileFailures: fileFailuresRef.current,
    }, action);
    fileFailuresRef.current = nextRefState.fileFailures;
    setState(prev => {
      const next = reduceTransferFailures({
        connectionError: prev.connectionError,
        fileFailures: prev.fileFailures,
      }, action);
      if (
        next.connectionError === prev.connectionError
        && next.fileFailures === prev.fileFailures
      ) return prev;
      return { ...prev, ...next };
    });
  }, []);

  const markRecoverableFileFailure = useCallback((failure: ScopedTransferFailure): void => {
    updateFailureState({ type: 'file-failed', failure });
  }, [updateFailureState]);

  const clearRecoveredFileFailure = useCallback((
    fileId: string,
    generation: string,
    kind: TransferFailureKind,
  ): void => {
    updateFailureState({ type: 'file-recovered', fileId, generation, kind });
  }, [updateFailureState]);

  const emitFileFailure = useCallback(async (payload: Parameters<FileFailedCallback>[0]): Promise<void> => {
    markRecoverableFileFailure({ ...payload, kind: 'recovery' });
    updateState({ isTransferring: false });
    await Promise.all([...fileFailedCallbacks.current].map(cb => cb(payload)));
  }, [markRecoverableFileFailure, updateState]);

  const connectionRef = useRef(connection);
  const lastTransportEpochRef = useRef(connection.transportEpoch);
  useEffect(() => {
    connectionRef.current = connection;
  }, [connection]);

  const rejectOutgoingTransfer = useCallback((fileId: string, error: Error) => {
    const flow = flowControl.current.get(fileId);
    if (flow) {
      flow.error = error;
      for (const waiter of flow.waiters) {
        clearTimeout(waiter.timer);
        clearInterval(waiter.epochTimer);
        waiter.reject(error);
      }
      flow.waiters.clear();
    }
    const completion = completionWaiters.current.get(fileId);
    if (completion) {
      clearTimeout(completion.timer);
      clearInterval(completion.epochTimer);
      completionWaiters.current.delete(fileId);
      completion.reject(error);
    }
  }, []);

  const releaseCompletedOutgoingSource = useCallback((responder: CompletedOutgoingResponder): void => {
    if (responder.retryTimer) clearTimeout(responder.retryTimer);
    if (responder.ttlTimer) clearTimeout(responder.ttlTimer);
    const tracked = sentFilesRef.current.get(responder.fileId);
    if (tracked?.file === responder.file && !activeOutgoingTransfers.current.has(responder.fileId)) {
      sentFilesRef.current.delete(responder.fileId);
    }
  }, []);

  const abortPendingWriters = useCallback((reason: unknown, close: boolean = false): Promise<void> => {
    pendingStreamWriters.current.clear();
    const previousBarrier = pendingWriterCleanupBarrier.current;
    const aborting = pendingWriterOwnership.current.abortAll(reason, close);
    const orphaned = orphanedWriterOwnership.current.abortAll(reason, close);
    const barrier = Promise.all([
      previousBarrier.catch(() => undefined),
      aborting.then(errors => {
        if (errors.length > 0) throw new AggregateError(errors, 'pending writer cleanup failed');
      }),
      orphaned.then(errors => {
        if (errors.length > 0) throw new AggregateError(errors, 'orphaned writer cleanup failed');
      }),
    ]).then(() => undefined);
    pendingWriterCleanupBarrier.current = barrier.catch(() => undefined);
    return barrier;
  }, []);

  const abortOutgoingGenerations = useCallback((reason: unknown, close: boolean = false): Promise<void> => {
    const previous = outgoingGenerationCleanupBarrier.current;
    const cleanup = outgoingGenerations.current.abortAll(reason, close);
    const barrier = Promise.all([previous.catch(() => undefined), cleanup]).then(() => undefined);
    outgoingGenerationCleanupBarrier.current = barrier.catch(() => undefined);
    return barrier;
  }, []);

  // 清理控制消息重试定时器
  useEffect(() => {
    const retryTimers = controlRetryTimers.current;
    const retryAttempts = controlRetryAttempts.current;
    const pendingMessages = pendingControlMessages.current;
    const outgoingFlow = flowControl.current;
    const outgoingCompletion = completionWaiters.current;
    const receipts = completedReceipts.current;
    const responders = completedOutgoingResponders.current;
    const receiveOwners = receivingFiles.current;
    const orphanedWriters = orphanedWriterOwnership.current;
    const resumeRequests = requestedResumeCheckpoints.current;
    const acceptedCompletion = acceptedCompletionResumes.current;
    const fileRecoveryRequests = requestedFileRecoveryFailures.current;
    pendingWriterOwnership.current.reopen();
    orphanedWriters.reopen();
    outgoingGenerations.current.reopen();
    return () => {
      retryTimers.forEach(timer => clearTimeout(timer));
      retryTimers.clear();
      retryAttempts.clear();
      pendingMessages.clear();
      for (const fileId of outgoingFlow.keys()) {
        rejectOutgoingTransfer(fileId, new Error('页面已关闭，文件传输已取消'));
      }
      outgoingFlow.clear();
      outgoingCompletion.clear();
      for (const receipt of receipts.clear()) {
        if (receipt.ackRetryTimer) clearTimeout(receipt.ackRetryTimer);
        if (receipt.ttlTimer) clearTimeout(receipt.ttlTimer);
      }
      for (const responder of responders.clear()) {
        releaseCompletedOutgoingSource(responder);
      }
      void abortOutgoingGenerations(new Error('页面已关闭，文件传输已取消'), true).catch(error => {
        console.warn('[文件传输] 页面关闭时清理发送代次失败:', error);
      });
      void abortPendingWriters(new Error('页面已关闭，文件写入已取消'), true).catch(error => {
        console.warn('[文件传输] 页面关闭时清理待写入器失败:', error);
      });
      resumeRequests.clear();
      acceptedCompletion.clear();
      fileRecoveryRequests.clear();
      for (const [fileId, receive] of receiveOwners) {
        receiveOwners.delete(fileId);
        void receive.writeChain.catch(() => undefined).then(async () => {
          if (receive.streamWriter) {
            try {
              await disposeWriter(receive.streamWriter, new Error('页面已关闭'));
            } catch (error) {
              await orphanedWriters.replace(
                fileId,
                receive.protocolState.generation,
                receive.streamWriter,
              );
              throw error;
            }
          }
        }).catch(error => console.warn('[文件传输] 清理写入器失败:', error));
      }
      activeMemoryReceiveFile.current = null;
    };
  }, [abortOutgoingGenerations, abortPendingWriters, rejectOutgoingTransfer, releaseCompletedOutgoingSource]);

  useEffect(() => {
    if (connection.isConnected) return;
    for (const fileId of activeOutgoingTransfers.current) {
      rejectOutgoingTransfer(fileId, new Error('连接已断开，文件可稍后恢复传输'));
    }
    void abortOutgoingGenerations(new Error('连接已断开')).catch(error => {
      console.warn('[文件传输] 连接断开时清理发送代次失败:', error);
    });
    for (const receipt of completedReceipts.current.clear()) {
      if (receipt.ackRetryTimer) clearTimeout(receipt.ackRetryTimer);
      if (receipt.ttlTimer) clearTimeout(receipt.ttlTimer);
    }
    for (const responder of completedOutgoingResponders.current.clear()) {
      releaseCompletedOutgoingSource(responder);
    }
    void abortPendingWriters(new Error('连接已断开，文件写入已取消')).catch(error => {
      console.warn('[文件传输] 连接断开时清理待写入器失败:', error);
    });
    requestedResumeCheckpoints.current.clear();
    acceptedCompletionResumes.current.clear();
    requestedFileRecoveryFailures.current.clear();
    requestedLocalChunkLimits.current.clear();
    requestedPeerChunkLimits.current.clear();
  }, [abortOutgoingGenerations, abortPendingWriters, connection.isConnected, rejectOutgoingTransfer, releaseCompletedOutgoingSource]);

  const clearControlRetry = useCallback((key: string, clearPending: boolean) => {
    const timer = controlRetryTimers.current.get(key);
    if (timer) {
      clearTimeout(timer);
      controlRetryTimers.current.delete(key);
    }
    controlRetryAttempts.current.delete(key);
    if (clearPending) {
      pendingControlMessages.current.delete(key);
    }
  }, []);

  const scheduleControlRetry = useCallback((key: string) => {
    if (controlRetryTimers.current.has(key)) return;

    const timer = setTimeout(async () => {
      controlRetryTimers.current.delete(key);
      if (!pendingControlMessages.current.has(key)) {
        clearControlRetry(key, true);
        return;
      }

      const sent = await attemptControlSend({
        waitForDrain: async () => {
          const conn = connectionRef.current;
          if (conn.getChannelState() === 'open') {
            await conn.waitForBufferDrain(CONTROL_BUFFER_DRAIN_THRESHOLD);
          }
        },
        send: () => {
          const latestMessage = pendingControlMessages.current.get(key);
          return latestMessage
            ? connectionRef.current.sendMessage(latestMessage, CHANNEL_NAME)
            : false;
        },
      });
      if (sent) {
        clearControlRetry(key, true);
        return;
      }

      if (!pendingControlMessages.current.has(key)) {
        clearControlRetry(key, true);
        return;
      }

      const attempts = (controlRetryAttempts.current.get(key) || 0) + 1;
      if (attempts >= CONTROL_MAX_RETRY) {
        console.warn('[控制消息] 发送失败，达到最大重试次数:', key);
        clearControlRetry(key, true);
        return;
      }

      controlRetryAttempts.current.set(key, attempts);
      scheduleControlRetry(key);
    }, CONTROL_RETRY_DELAY_MS);

    controlRetryTimers.current.set(key, timer);
  }, [clearControlRetry]);

  const sendControlMessageWithRetry = useCallback((key: string, message: WebRTCMessage): boolean => {
    pendingControlMessages.current.set(key, message);
    controlRetryAttempts.current.set(key, 0);
    const conn = connectionRef.current;
    const channelState = conn.getChannelState();
    const peerConnected = conn.isPeerConnected;
    if (channelState !== 'open' && !peerConnected) {
      scheduleControlRetry(key);
      return false;
    }

    const sent = conn.sendMessage(message, CHANNEL_NAME);
    if (sent) {
      clearControlRetry(key, true);
      return true;
    }

    scheduleControlRetry(key);
    return false;
  }, [clearControlRetry, scheduleControlRetry]);

  const trySendCompletionMessage = useCallback((
    message: WebRTCMessage,
    expectedEpoch: number,
  ): boolean => {
    try {
      return connectionRef.current.sendMessage(message, CHANNEL_NAME, expectedEpoch);
    } catch (error) {
      console.warn('[文件传输] 完成握手消息发送失败，将等待下一次重试:', error);
      return false;
    }
  }, []);

  const scheduleCompletionAckRetry = useCallback((
    fileId: string,
    generation: string,
    resetAttempts: boolean = false,
  ): void => {
    const initial = completedReceipts.current.getExact(fileId, generation);
    if (!initial || completedReceipts.current.isCommitted(fileId, generation)) return;
    if (resetAttempts) {
      if (initial.ackRetryTimer) clearTimeout(initial.ackRetryTimer);
      initial.ackRetryTimer = undefined;
      initial.ackRetryAttempts = 0;
    }

    const scheduleNext = () => {
      const receipt = completedReceipts.current.getExact(fileId, generation);
      if (
        !receipt
        || completedReceipts.current.isCommitted(fileId, generation)
        || receipt.ackRetryTimer
        || receipt.ackRetryAttempts >= COMPLETION_ACK_RETRY_MAX
      ) return;
      receipt.ackRetryTimer = setTimeout(() => {
        const current = completedReceipts.current.getExact(fileId, generation);
        if (!current || current !== receipt) return;
        current.ackRetryTimer = undefined;
        if (completedReceipts.current.isCommitted(fileId, generation)) return;
        current.ackRetryAttempts += 1;
        if (connectionRef.current.transportEpoch === current.transportEpoch) {
          const sent = trySendCompletionMessage(
            { type: 'file-complete-ack', payload: current.ack },
            current.transportEpoch,
          );
          if (sent) {
            clearRecoveredFileFailure(fileId, generation, 'completion-ack');
          } else {
            markRecoverableFileFailure({
              fileId,
              generation,
              kind: 'completion-ack',
              reason: '文件已落盘，正在重试完成确认',
            });
          }
        }
        scheduleNext();
      }, CONTROL_RETRY_DELAY_MS);
    };
    scheduleNext();
  }, [clearRecoveredFileFailure, markRecoverableFileFailure, trySendCompletionMessage]);

  const retainCompletedReceipt = useCallback((
    receipt: CompletedReceiveReceipt,
    startRetry: boolean = true,
  ): void => {
    const previous = completedReceipts.current.set(receipt);
    if (previous?.ackRetryTimer) clearTimeout(previous.ackRetryTimer);
    if (previous?.ttlTimer) clearTimeout(previous.ttlTimer);
    receipt.ttlTimer = setTimeout(() => {
      const removed = completedReceipts.current.remove(receipt.fileId, receipt.generation);
      if (removed?.ackRetryTimer) clearTimeout(removed.ackRetryTimer);
    }, COMPLETION_RECEIPT_TTL_MS);
    if (startRetry) scheduleCompletionAckRetry(receipt.fileId, receipt.generation);
  }, [scheduleCompletionAckRetry]);

  const scheduleCompletionConfirmationRetry = useCallback((
    fileId: string,
    generation: string,
    resetAttempts: boolean = false,
  ): void => {
    const initial = completedOutgoingResponders.current.getExact(fileId, generation);
    if (!initial) return;
    if (resetAttempts) {
      if (initial.retryTimer) clearTimeout(initial.retryTimer);
      initial.retryTimer = undefined;
      initial.retryAttempts = 0;
    }

    const sendAndSchedule = () => {
      const responder = completedOutgoingResponders.current.getExact(fileId, generation);
      if (!responder || responder.retryAttempts >= COMPLETION_CONFIRM_RETRY_MAX) return;
      responder.retryAttempts += 1;
      if (connectionRef.current.transportEpoch === responder.transportEpoch) {
        trySendCompletionMessage(
          responder.confirmation,
          responder.transportEpoch,
        );
      }
      if (responder.retryAttempts >= COMPLETION_CONFIRM_RETRY_MAX) return;
      responder.retryTimer = setTimeout(() => {
        const current = completedOutgoingResponders.current.getExact(fileId, generation);
        if (!current || current !== responder) return;
        current.retryTimer = undefined;
        sendAndSchedule();
      }, CONTROL_RETRY_DELAY_MS);
    };
    sendAndSchedule();
  }, [trySendCompletionMessage]);

  const retainCompletedOutgoingResponder = useCallback((responder: CompletedOutgoingResponder): void => {
    const previous = completedOutgoingResponders.current.set(responder);
    if (previous) {
      if (previous.retryTimer) clearTimeout(previous.retryTimer);
      if (previous.ttlTimer) clearTimeout(previous.ttlTimer);
    }
    responder.ttlTimer = setTimeout(() => {
      const expired = completedOutgoingResponders.current.acknowledgeFinal(
        responder.fileId,
        responder.generation,
      );
      if (expired) releaseCompletedOutgoingSource(expired);
    }, COMPLETION_RESPONDER_TTL_MS);
    scheduleCompletionConfirmationRetry(responder.fileId, responder.generation, true);
  }, [releaseCompletedOutgoingSource, scheduleCompletionConfirmationRetry]);

  const sendReceiveFailure = useCallback((
    fileId: string,
    reason: string,
    protocolState?: FileReceiveTransferState,
    expectedEpoch?: number,
    generation?: string,
  ): boolean => {
    const payload = {
      fileId,
      generation: generation ?? protocolState?.generation ?? 'unknown',
      success: false,
      error: reason,
      committedChunks: protocolState?.committedChunks ?? 0,
      committedBytes: protocolState?.committedBytes ?? 0,
      integrityHash: protocolState?.integrityHash ?? ZERO_INTEGRITY_HASH,
    };
    const sent = connectionRef.current.sendMessage({ type: 'file-complete-ack', payload }, CHANNEL_NAME, expectedEpoch);
    if (!sent) updateState({ error: `无法发送文件失败确认: ${reason}` });
    return sent;
  }, [updateState]);

  const disposeReceiveFile = useCallback(async (
    fileId: string,
    generation?: string,
    reason: unknown = new Error('receive transfer disposed'),
  ): Promise<boolean> => {
    const fileInfo = receivingFiles.current.get(fileId);
    if (!fileInfo || (generation !== undefined && fileInfo.protocolState.generation !== generation)) return false;
    receivingFiles.current.delete(fileId);
    await fileInfo.writeChain.catch(() => undefined);
    if (fileInfo.streamWriter) {
      const writer = fileInfo.streamWriter;
      try {
        await disposeWriter(writer, reason);
        fileInfo.streamWriter = undefined;
      } catch (error) {
        await orphanedWriterOwnership.current.replace(
          fileId,
          fileInfo.protocolState.generation,
          writer,
        );
        throw error;
      }
    }
    receiveProgress.current.delete(fileId);
    if (activeReceiveFile.current === fileId) activeReceiveFile.current = null;
    if (activeMemoryReceiveFile.current === fileId) activeMemoryReceiveFile.current = null;
    return true;
  }, []);

  useEffect(() => {
    if (lastTransportEpochRef.current === connection.transportEpoch) return;
    lastTransportEpochRef.current = connection.transportEpoch;
    for (const [fileId, receive] of receivingFiles.current) {
      void disposeReceiveFile(fileId, receive.protocolState.generation, new Error('传输通道已切换'));
    }
    requestedResumeCheckpoints.current.clear();
    acceptedCompletionResumes.current.clear();
    requestedFileRecoveryFailures.current.clear();
    requestedLocalChunkLimits.current.clear();
    requestedPeerChunkLimits.current.clear();
    void abortPendingWriters(new Error('传输通道已切换')).catch(error => {
      console.warn('[文件传输] 通道切换时清理待写入器失败:', error);
    });
    for (const receipt of completedReceipts.current.clear()) {
      if (receipt.ackRetryTimer) clearTimeout(receipt.ackRetryTimer);
      if (receipt.ttlTimer) clearTimeout(receipt.ttlTimer);
    }
    for (const responder of completedOutgoingResponders.current.clear()) {
      releaseCompletedOutgoingSource(responder);
    }
  }, [abortPendingWriters, connection.transportEpoch, disposeReceiveFile, releaseCompletedOutgoingSource]);

  const registerPendingWriter = useCallback(async (
    fileId: string,
    writer: FileSystemWritableFileStream,
    handle: FileSystemFileHandle,
    expected: PersistedResumeIdentity,
    expectedEpoch: number = connectionRef.current.transportEpoch,
  ): Promise<string> => {
    const lifecycle = pendingWriterOwnership.current.captureLifecycle();
    await pendingWriterCleanupBarrier.current;
    if (
      connectionRef.current.transportEpoch !== expectedEpoch
      || !pendingWriterOwnership.current.isLifecycleCurrent(lifecycle)
    ) {
      try {
        await disposeWriter(writer, new Error('注册写入器前生命周期或传输通道已切换'));
      } catch (error) {
        await orphanedWriterOwnership.current.replace(
          fileId,
          `orphan_${++pendingWriterSequence.current}`,
          writer,
        );
        throw error;
      }
      throw new Error('注册写入器前传输通道已切换');
    }
    const ownerGeneration = `pending_${++pendingWriterSequence.current}`;
    await pendingWriterOwnership.current.replace(fileId, ownerGeneration, writer, lifecycle);
    if (
      connectionRef.current.transportEpoch !== expectedEpoch
      || !pendingWriterOwnership.current.isLifecycleCurrent(lifecycle)
    ) {
      await pendingWriterOwnership.current.abort(
        fileId,
        ownerGeneration,
        new Error('注册写入器时传输通道已切换'),
      );
      throw new Error('注册写入器时传输通道已切换');
    }
    pendingStreamWriters.current.set(fileId, {
      ownerGeneration,
      lifecycle,
      handle,
      expected,
    });
    return ownerGeneration;
  }, []);

  const unregisterPendingWriter = useCallback(async (
    fileId: string,
    ownerGeneration?: string,
  ): Promise<void> => {
    const pending = pendingStreamWriters.current.get(fileId);
    if (!pending || (ownerGeneration !== undefined && pending.ownerGeneration !== ownerGeneration)) return;
    await pendingWriterOwnership.current.abort(fileId, pending.ownerGeneration, new Error('pending writer cancelled'));
    if (pendingStreamWriters.current.get(fileId) === pending) {
      pendingStreamWriters.current.delete(fileId);
    }
    console.log('注销流式写入器:', fileId, pending.ownerGeneration);
  }, []);

  const retainFailedPendingWriter = useCallback(async (
    fileId: string,
    writer: FileSystemWritableFileStream,
  ): Promise<void> => {
    await orphanedWriterOwnership.current.replace(
      fileId,
      `orphan_${++pendingWriterSequence.current}`,
      writer,
    );
  }, []);

  const installPendingWriter = useCallback(async (
    fileId: string,
    handle: FileSystemFileHandle,
    expected: PersistedResumeIdentity,
  ): Promise<string> => {
    const result = await runWriterTransaction({
      createWriter: () => handle.createWritable({ keepExistingData: true }),
      prepareWriter: async writer => {
        await writer.truncate(expected.committedBytes);
        await writer.seek(expected.committedBytes);
      },
      registerWriter: writer => registerPendingWriter(fileId, writer, handle, expected),
      sendRequest: () => true,
      unregisterWriter: ownerGeneration => unregisterPendingWriter(fileId, ownerGeneration),
      retainFailedWriter: writer => retainFailedPendingWriter(fileId, writer),
    });
    return result.ownerGeneration;
  }, [registerPendingWriter, retainFailedPendingWriter, unregisterPendingWriter]);

  const sendTrackedResumeRequest = useCallback(async (
    checkpoint: PersistedResumeIdentity,
    ownerGeneration: string,
    origin: ResumeRequestOrigin,
    expectedEpoch: number = connectionRef.current.transportEpoch,
  ): Promise<boolean> => {
    const clientId = localStorage.getItem('chuan-client-id') || '';
    acceptedCompletionResumes.current.delete(checkpoint.fileId);
    const request: TrackedResumeRequest<PersistedResumeIdentity> = {
      checkpoint,
      ownerGeneration,
      requestGeneration: ownerGeneration,
      origin,
      recoveryFailureGeneration: captureRecoveryFailureGeneration(
        fileFailuresRef.current,
        checkpoint.fileId,
      ),
    };
    const sent = await trackResumeRequestSend(
      requestedResumeCheckpoints.current,
      request,
      () => connectionRef.current.sendMessage({
        type: 'resume-request',
        payload: { clientId, ...checkpoint, requestGeneration: request.requestGeneration },
      }, CHANNEL_NAME, expectedEpoch),
      unregisterPendingWriter,
    );
    if (sent) console.log(`[断点续传] 发送恢复请求: ${checkpoint.fileId}, 已接收块: ${checkpoint.committedChunks}`);
    return sent;
  }, [unregisterPendingWriter]);

  const restartPendingWriterAtZero = useCallback(async (
    fileId: string,
    pending: {
      ownerGeneration: string;
      lifecycle: number;
      handle: FileSystemFileHandle;
      expected: PersistedResumeIdentity;
    },
    reason: string,
  ): Promise<void> => {
    console.warn('[断点续传] 恢复元数据不匹配，按零断点重启:', fileId, reason);
    await unregisterPendingWriter(fileId, pending.ownerGeneration);
    const checkpoint = createEmptyCheckpoint(
      pending.expected.fileSize,
      pending.expected.chunkSize,
    );
    const restartGeneration = `reset_${Date.now()}_${++pendingWriterSequence.current}`;
    const expected: PersistedResumeIdentity = {
      ...pending.expected,
      ...checkpoint,
      checkpointGeneration: restartGeneration,
    };
    await runWriterTransaction({
      persist: async () => {
        await Promise.all([...progressUpdateCallbacks.current].map(cb => cb(
          fileId,
          checkpoint,
          true,
          restartGeneration,
          {
            expectedGeneration: pending.expected.checkpointGeneration,
            ...(pending.expected.awaitingCompletion
              ? { resetAwaitingCompletion: true }
              : {}),
          },
        )));
      },
      createWriter: () => pending.handle.createWritable({ keepExistingData: true }),
      prepareWriter: async writer => {
        await writer.truncate(0);
        await writer.seek(0);
      },
      registerWriter: writer => registerPendingWriter(fileId, writer, pending.handle, expected),
      sendRequest: ownerGeneration => sendTrackedResumeRequest(expected, ownerGeneration, 'metadata-restart'),
      unregisterWriter: ownerGeneration => unregisterPendingWriter(fileId, ownerGeneration),
      retainFailedWriter: writer => retainFailedPendingWriter(fileId, writer),
    });
  }, [registerPendingWriter, retainFailedPendingWriter, sendTrackedResumeRequest, unregisterPendingWriter]);

  const finalizeReceive = useCallback(async (fileId: string, completionPayload: unknown) => {
    const requestedGeneration = typeof completionPayload === 'object'
      && completionPayload !== null
      && 'generation' in completionPayload
      && typeof completionPayload.generation === 'string'
      ? completionPayload.generation
      : 'unknown';
    const completed = completedReceipts.current.get(fileId);
    if (completed) {
      try {
        validateReceiveCompletion(
          { ...completed.state, completionAccepted: false },
          completionPayload,
        );
        const ackSent = trySendCompletionMessage(
          { type: 'file-complete-ack', payload: completed.ack },
          completed.transportEpoch,
        );
        scheduleCompletionAckRetry(fileId, completed.ack.generation, true);
        if (!ackSent) {
          markRecoverableFileFailure({
            fileId,
            generation: completed.ack.generation,
            kind: 'completion-ack',
            reason: '文件已落盘，正在重试完成确认',
          });
          return;
        }
        clearRecoveredFileFailure(fileId, completed.ack.generation, 'completion-ack');
      } catch (error) {
        sendReceiveFailure(
          fileId,
          error instanceof Error ? error.message : String(error),
          completed.state,
          completed.transportEpoch,
          requestedGeneration,
        );
      }
      return;
    }

    const fileInfo = receivingFiles.current.get(fileId);
    if (!fileInfo) {
      sendReceiveFailure(fileId, '未找到对应的接收任务', undefined, undefined, requestedGeneration);
      return;
    }
    const ownerScope = captureReceiveOwner(
      fileId,
      fileInfo,
      fileInfo.transportEpoch,
      fileInfo.protocolState.generation,
    );
    const isCurrentOwner = () => isCurrentReceiveOwner(
      receivingFiles.current.get(fileId),
      connectionRef.current.transportEpoch,
      ownerScope,
      receivingFiles.current.get(fileId)?.protocolState.generation,
    );
    const assertCurrentOwner = () => {
      if (!isCurrentOwner()) throw new Error('旧传输代次的完成操作已失效');
    };

    try {
      const completionOperation = fileInfo.writeChain.then(async () => {
        assertCurrentOwner();
        if (fileInfo.writeError) throw fileInfo.writeError;
        const completedState = validateReceiveCompletion(fileInfo.protocolState, completionPayload);

        let resultFile: File;
        let streamed = false;
        if (fileInfo.completionOnly) {
          resultFile = new File([], fileInfo.metadata.name, { type: fileInfo.metadata.type });
          streamed = true;
        } else if (fileInfo.streamWriter) {
          const finalWriter = fileInfo.streamWriter;
          await finalWriter.truncate(fileInfo.metadata.size);
          assertCurrentOwner();
          await finalWriter.close();
          fileInfo.streamWriter = undefined;
          assertCurrentOwner();
          const durableCheckpoint = checkpointFromReceiveState(completedState, true);
          await Promise.all([...progressUpdateCallbacks.current].map(cb => cb(
            fileId,
            durableCheckpoint,
            false,
            completedState.generation,
          )));
          assertCurrentOwner();
          fileInfo.committedChunks = fileInfo.metadata.totalChunks;
          fileInfo.durableCheckpoint = durableCheckpoint;
          resultFile = new File([], fileInfo.metadata.name, { type: fileInfo.metadata.type });
          streamed = true;
        } else {
          const blob = new Blob(fileInfo.chunks, { type: fileInfo.metadata.type });
          if (blob.size !== fileInfo.metadata.size) {
            throw new Error(`内存文件字节数不匹配: ${blob.size}/${fileInfo.metadata.size}`);
          }
          resultFile = new File([blob], fileInfo.metadata.name, { type: fileInfo.metadata.type });
        }

        assertCurrentOwner();
        fileInfo.protocolState = completedState;
        const ack: FileCompleteAckPayload = {
          fileId,
          generation: completedState.generation,
          success: true,
          committedChunks: completedState.committedChunks,
          committedBytes: completedState.committedBytes,
          integrityHash: completedState.integrityHash,
        };
        retainCompletedReceipt({
          fileId,
          generation: completedState.generation,
          ack,
          transportEpoch: ownerScope.transportEpoch,
          state: completedState,
          ackRetryAttempts: 0,
        });
        const ackSent = trySendCompletionMessage(
          { type: 'file-complete-ack', payload: ack },
          ownerScope.transportEpoch,
        );
        if (!ackSent) {
          markRecoverableFileFailure({
            fileId,
            generation: completedState.generation,
            kind: 'completion-ack',
            reason: '文件已落盘，但完成确认发送失败；将在恢复时重试',
          });
        } else {
          clearRecoveredFileFailure(fileId, completedState.generation, 'completion-ack');
        }

        console.log('文件接收完成:', fileInfo.metadata.name, streamed ? '(流式写入磁盘)' : '(内存模式)');
        const room = connectionRef.current.currentRoom;
        if (room) {
          reportAudit({
            room_code: room.code,
            role: room.role,
            feature_type: 'file_transfer',
            file_name: fileInfo.metadata.name,
            file_size: fileInfo.metadata.size,
            file_type: fileInfo.metadata.type,
            action: 'file_receive',
          });
        }
        setState(prev => ({
          ...prev,
          receivedFiles: [...prev.receivedFiles, { id: fileId, file: resultFile }],
          isTransferring: false,
          progress: 100,
        }));
        fileReceivedCallbacks.current.forEach(cb => cb({ id: fileId, file: resultFile, streamed }));
        if (receivingFiles.current.get(fileId) === fileInfo) {
          receivingFiles.current.delete(fileId);
          receiveProgress.current.delete(fileId);
          if (activeReceiveFile.current === fileId) activeReceiveFile.current = null;
          if (activeMemoryReceiveFile.current === fileId) activeMemoryReceiveFile.current = null;
        }
      });
      fileInfo.writeChain = completionOperation;
      await completionOperation;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.error('文件接收失败:', fileInfo.metadata.name, error);
      if (!isCurrentOwner()) return;
      fileInfo.completionPending = false;
      sendReceiveFailure(
        fileId,
        reason,
        fileInfo.protocolState,
        ownerScope.transportEpoch,
        requestedGeneration,
      );
      await disposeReceiveFile(fileId, ownerScope.generation, error).catch(() => undefined);
      updateState({ isTransferring: false, error: `文件接收失败: ${reason}` });
    }
  }, [clearRecoveredFileFailure, disposeReceiveFile, markRecoverableFileFailure, retainCompletedReceipt, scheduleCompletionAckRetry, sendReceiveFailure, trySendCompletionMessage, updateState]);

  // 消息处理器
  const handleMessage = useCallback(async (message: WebRTCMessage) => {
    const msgType = message?.type;
    const isFileMessage = typeof msgType === 'string' && msgType.startsWith('file-');
    const isResumeMessage = typeof msgType === 'string' && msgType.startsWith('resume-');
    const isFolderMessage = msgType === 'folder-list' || msgType === 'folder-list-request';
    const isTransferKindMessage = msgType === 'transfer-kind';
    if (!isFileMessage && !isResumeMessage && !isFolderMessage && !isTransferKindMessage) return;

    if (message.type !== 'file-flow-ack') {
      console.log('文件传输收到消息:', message.type);
    }
    switch (message.type) {
      case 'file-metadata': {
        let metadata: FileMetadataV2 | null = null;
        let pending = typeof message.payload?.id === 'string'
          ? pendingStreamWriters.current.get(message.payload.id)
          : undefined;
        let completionOnlyRequest = typeof message.payload?.id === 'string'
          ? acceptedCompletionResumes.current.get(message.payload.id)
          : undefined;
        try {
          metadata = validateFileMetadata(message.payload);
          const requestedChunkLimit = requestedLocalChunkLimits.current.get(metadata.id);
          if (!metadata.resume && requestedChunkLimit !== undefined && metadata.chunkSize > requestedChunkLimit) {
            throw new Error('发送方选择的文件分片超过接收方声明的上限');
          }
          const completed = completedReceipts.current.get(metadata.id);
          if (completed) {
            const isCompletionOnlyRetry = metadata.resume
              && metadata.startChunk === metadata.totalChunks
              && metadata.startBytes === metadata.size
              && metadata.awaitingCompletion
              && metadata.size === completed.state.metadata.size
              && metadata.name === completed.state.metadata.name
              && metadata.type === completed.state.metadata.type
              && metadata.totalChunks === completed.state.metadata.totalChunks
              && metadata.startIntegrityHash === completed.state.integrityHash;
            if (isCompletionOnlyRetry) {
              const completedMetadata = metadata;
              const retryState = createReceiveTransferState(metadata, {
                streaming: true,
                activeMemoryFileId: activeMemoryReceiveFile.current,
                generation: message.payload.generation,
              });
              await claimCompletionOnlyReceiptMetadata({
                metadata: completedMetadata,
                request: completionOnlyRequest,
                senderGeneration: retryState.generation,
                checkpoint: checkpointFromReceiveState(retryState, true),
                persist: async (fileId, checkpoint, senderGeneration, expectedGeneration) => {
                  await Promise.all([...progressUpdateCallbacks.current].map(cb => cb(
                    fileId,
                    checkpoint,
                    false,
                    senderGeneration,
                    { expectedGeneration },
                  )));
                },
              });
              if (pending) {
                pendingStreamWriters.current.delete(metadata.id);
                const completionOnlyPending = pending;
                pending = undefined;
                await pendingWriterOwnership.current.abort(
                  metadata.id,
                  completionOnlyPending.ownerGeneration,
                  new Error('completion-only retry does not require a writable stream'),
                );
              }
              if (
                completionOnlyRequest
                && acceptedCompletionResumes.current.get(metadata.id) === completionOnlyRequest
              ) {
                acceptedCompletionResumes.current.delete(metadata.id);
                completionOnlyRequest = undefined;
              }
              retainCompletedReceipt({
                fileId: completedMetadata.id,
                generation: retryState.generation,
                transportEpoch: connectionRef.current.transportEpoch,
                state: retryState,
                ackRetryAttempts: 0,
                ack: {
                  fileId: metadata.id,
                  generation: retryState.generation,
                  success: true,
                  committedChunks: retryState.committedChunks,
                  committedBytes: retryState.committedBytes,
                  integrityHash: retryState.integrityHash,
                },
              }, false);
              break;
            }
            throw new Error('该文件 ID 已完成，不能复用于另一份文件');
          }
          const existingFile = receivingFiles.current.get(metadata.id);
          if (existingFile) {
            const duplicateMetadata = isDuplicateReceiveMetadata(
              existingFile.protocolState,
              metadata,
              message.payload.generation,
            );
            if (duplicateMetadata) break;
            if (!metadata.resume) {
              throw new Error('同一文件已有活跃接收任务');
            }
            const resumeHandle = existingFile.streamHandle;
            const resumeExpected: PersistedResumeIdentity = {
              fileId: existingFile.metadata.id,
              fileName: existingFile.metadata.name,
              fileSize: existingFile.metadata.size,
              fileType: existingFile.metadata.type,
              checkpointGeneration: existingFile.protocolState.generation,
              ...existingFile.durableCheckpoint,
            };
            await disposeReceiveFile(metadata.id, existingFile.protocolState.generation, new Error('resume generation replaced'));
            if (resumeHandle) {
              await installPendingWriter(metadata.id, resumeHandle, resumeExpected);
            }
          }

          pending = pendingStreamWriters.current.get(metadata.id);
          const acceptedCompletionOnly = Boolean(
            completionOnlyRequest
            && completionOnlyRequest.checkpoint.awaitingCompletion
            && completionOnlyRequest.checkpoint.committedChunks
              === completionOnlyRequest.checkpoint.totalChunks,
          );
          if (metadata.resume && !pending && !acceptedCompletionOnly) {
            throw new Error('恢复元数据缺少本地持久化断点');
          }
          if (pending && !metadata.resume) {
            pending.expected = rebaseEmptyCheckpointForMetadata(pending.expected, metadata);
          }
          if (pending) validateCheckpointAgainstMetadata(pending.expected, metadata);
          if (acceptedCompletionOnly && completionOnlyRequest) {
            validateCheckpointAgainstMetadata(completionOnlyRequest.checkpoint, metadata);
          }
          const streaming = Boolean(pending || acceptedCompletionOnly);
          const protocolState = createReceiveTransferState(metadata, {
            streaming,
            activeMemoryFileId: activeMemoryReceiveFile.current,
            generation: message.payload.generation,
          });
          const tuning = calculateTransferTuning(metadata.size, metadata.resume, metadata.chunkSize);
          if (pending || (acceptedCompletionOnly && completionOnlyRequest)) {
            const admittedMetadata = metadata;
            const admittedCheckpoint = pending?.expected ?? completionOnlyRequest!.checkpoint;
            await Promise.all([...progressUpdateCallbacks.current].map(cb => cb(
              admittedMetadata.id,
              checkpointFromReceiveState(protocolState, acceptedCompletionOnly),
              false,
              protocolState.generation,
              { expectedGeneration: admittedCheckpoint.checkpointGeneration },
            )));
          }
          const ownedWriter = pending
            ? await pendingWriterOwnership.current.take(
                metadata.id,
                pending.ownerGeneration,
                pending.lifecycle,
              )
            : undefined;
          if (pending && !ownedWriter) throw new Error('流式写入器已失效');
          if (pending) {
            pendingStreamWriters.current.delete(metadata.id);
            console.log('使用流式写入模式（直接写入磁盘）:', metadata.name);
          } else if (acceptedCompletionOnly && completionOnlyRequest) {
            if (acceptedCompletionResumes.current.get(metadata.id) === completionOnlyRequest) {
              acceptedCompletionResumes.current.delete(metadata.id);
            }
            console.log('使用完成确认恢复模式（无需重新打开写入器）:', metadata.name);
          } else {
            activeMemoryReceiveFile.current = metadata.id;
          }
          receivingFiles.current.set(metadata.id, {
            metadata,
            protocolState,
            transportEpoch: connectionRef.current.transportEpoch,
            chunks: [],
            receivedChunks: protocolState.committedChunks,
            nextChunkToEnqueue: protocolState.committedChunks,
            processedChunks: protocolState.committedChunks,
            streamWriter: ownedWriter?.writer as FileSystemWritableFileStream | undefined,
            streamHandle: pending?.handle,
            committedChunks: protocolState.committedChunks,
            durableCheckpoint: pending
              ? {
                  protocolVersion: pending.expected.protocolVersion,
                  chunkSize: pending.expected.chunkSize,
                  totalChunks: pending.expected.totalChunks,
                  committedChunks: pending.expected.committedChunks,
                  committedBytes: pending.expected.committedBytes,
                  integrityHash: pending.expected.integrityHash,
                  awaitingCompletion: pending.expected.awaitingCompletion,
                }
              : acceptedCompletionOnly && completionOnlyRequest
                ? {
                    protocolVersion: completionOnlyRequest.checkpoint.protocolVersion,
                    chunkSize: completionOnlyRequest.checkpoint.chunkSize,
                    totalChunks: completionOnlyRequest.checkpoint.totalChunks,
                    committedChunks: completionOnlyRequest.checkpoint.committedChunks,
                    committedBytes: completionOnlyRequest.checkpoint.committedBytes,
                    integrityHash: completionOnlyRequest.checkpoint.integrityHash,
                    awaitingCompletion: completionOnlyRequest.checkpoint.awaitingCompletion,
                  }
                : checkpointFromReceiveState(protocolState, false),
            commitInterval: tuning.checkpointIntervalChunks,
            flowAckInterval: tuning.flowAckIntervalChunks,
            writeChain: Promise.resolve(),
            writeError: null,
            completionPending: false,
            completionOnly: acceptedCompletionOnly,
          });
          requestedLocalChunkLimits.current.delete(metadata.id);
          const admittedRecoveryGeneration = requestedFileRecoveryFailures.current.get(metadata.id);
          if (admittedRecoveryGeneration) {
            requestedFileRecoveryFailures.current.delete(metadata.id);
            clearRecoveredFileFailure(metadata.id, admittedRecoveryGeneration, 'recovery');
          }

          console.log('开始接收文件:', metadata.name);
          if (metadata.startChunk > 0) {
            console.log(`[断点续传] 恢复接收: ${metadata.name}, 从块 ${metadata.startChunk}/${metadata.totalChunks} 开始`);
          }

          const nowInit = Date.now();
          const initialProgress = metadata.totalChunks > 0
            ? (protocolState.committedChunks / metadata.totalChunks) * 100
            : 0;
          receiveProgress.current.set(metadata.id, {
            fileId: metadata.id,
            fileName: metadata.name,
            totalChunks: metadata.totalChunks,
            progress: initialProgress,
            fileSize: metadata.size,
            startTime: nowInit,
            lastChunkTime: nowInit,
            speedWindowBytes: 0,
            speedWindowStart: nowInit,
            lastReportedSpeed: 0,
            lastReportedEta: 0,
            lastSpeedReportTime: 0,
            lastProgressEmitTime: nowInit,
            lastProgressEmitProgress: initialProgress,
          });

          activeReceiveFile.current = metadata.id;
          updateState({ isTransferring: true, progress: initialProgress, error: null });
        } catch (error) {
          const fileId = typeof message.payload?.id === 'string' ? message.payload.id : '';
          const reason = error instanceof Error ? error.message : String(error);
          console.error('拒绝文件元数据:', reason);
          const generation = typeof message.payload?.generation === 'string' ? message.payload.generation : 'unknown';
          const active = fileId ? receivingFiles.current.get(fileId) : undefined;
          if (
            fileId
            && completionOnlyRequest
            && acceptedCompletionResumes.current.get(fileId) === completionOnlyRequest
          ) {
            acceptedCompletionResumes.current.delete(fileId);
          }
          if (active?.protocolState.generation === generation) {
            await disposeReceiveFile(fileId, generation, error).catch(() => undefined);
          }
          if (fileId) sendReceiveFailure(fileId, `文件元数据无效: ${reason}`, undefined, undefined, generation);
          if (fileId) requestedLocalChunkLimits.current.delete(fileId);
          if (fileId && pending) {
            if (metadata?.resume) {
              try {
                await restartPendingWriterAtZero(fileId, pending, reason);
              } catch (restartError) {
                console.error('[断点续传] 从零重启失败:', restartError);
                await emitFileFailure({
                  fileId,
                  generation,
                  reason: restartError instanceof Error ? restartError.message : String(restartError),
                  origin: 'metadata-restart',
                });
              }
            } else {
              await pendingWriterOwnership.current.abort(fileId, pending.ownerGeneration, error);
              pendingStreamWriters.current.delete(fileId);
            }
          }
          updateState({ isTransferring: false, error: `无法接收文件: ${reason}` });
        }
        break;
      }

      case 'file-complete': {
        const fileId = typeof message.payload?.fileId === 'string' ? message.payload.fileId : '';
        if (!fileId) break;
        const fileInfo = receivingFiles.current.get(fileId);
        if (fileInfo?.completionPending) break;
        if (fileInfo) fileInfo.completionPending = true;
        await finalizeReceive(fileId, message.payload);
        break;
      }

      case 'file-complete-ack': {
        const fileId = typeof message.payload?.fileId === 'string' ? message.payload.fileId : '';
        const generation = typeof message.payload?.generation === 'string' ? message.payload.generation : '';
        const completedResponder = completedOutgoingResponders.current.getExact(fileId, generation);
        if (completedResponder) {
          try {
            validateCompletionAck(completedResponder.state, message.payload);
            scheduleCompletionConfirmationRetry(fileId, generation, true);
          } catch (error) {
            console.warn('[文件传输] 忽略已完成代次的无效重复 ACK:', error);
          }
          break;
        }
        const flow = flowControl.current.get(fileId);
        if (
          flow &&
          message.payload?.success === false &&
          message.payload?.generation === flow.state.generation
        ) {
          const reason = typeof message.payload?.error === 'string' ? message.payload.error : '接收端拒绝了文件';
          rejectOutgoingTransfer(fileId, new Error(reason));
          break;
        }
        const completion = completionWaiters.current.get(fileId);
        if (!completion || !flow || completion.generation !== flow.state.generation) break;
        if (message.payload?.generation !== flow.state.generation) break;
        try {
          const completedState = validateCompletionAck(flow.state, message.payload);
          flow.state = completedState;
          clearTimeout(completion.timer);
          clearInterval(completion.epochTimer);
          completionWaiters.current.delete(fileId);
          sentFilesRef.current.set(fileId, {
            file: completion.file,
            fileId,
            fileName: completion.file.name,
            roomCode: connectionRef.current.currentRoom?.code || '',
          });
          retainCompletedOutgoingResponder({
            fileId,
            generation: completedState.generation,
            expiresAt: Date.now() + COMPLETION_RESPONDER_TTL_MS,
            state: completedState,
            file: completion.file,
            transportEpoch: completedState.transportEpoch,
            confirmation: {
              type: 'file-complete-confirmed',
              payload: { fileId, generation: completedState.generation },
            },
            retryAttempts: 0,
          });
          activeOutgoingTransfers.current.delete(fileId);
          completion.resolve(completedState);
        } catch (error) {
          const ackError = error instanceof Error ? error : new Error(String(error));
          clearTimeout(completion.timer);
          clearInterval(completion.epochTimer);
          if (completionWaiters.current.get(fileId) === completion) completionWaiters.current.delete(fileId);
          completion.reject(ackError);
          rejectOutgoingTransfer(fileId, ackError);
        }
        break;
      }

      case 'file-complete-confirmed': {
        const fileId = typeof message.payload?.fileId === 'string' ? message.payload.fileId : '';
        const generation = typeof message.payload?.generation === 'string' ? message.payload.generation : '';
        if (!fileId || !generation) break;
        try {
          validateFileId(fileId);
          validateFileId(generation);
          const receipt = await completedReceipts.current.confirm(fileId, generation, async () => {
            await Promise.all([...completionConfirmedCallbacks.current].map(cb => cb(fileId, generation)));
          });
          if (!receipt) break;
          if (receipt.ackRetryTimer) {
            clearTimeout(receipt.ackRetryTimer);
            receipt.ackRetryTimer = undefined;
          }
          clearRecoveredFileFailure(fileId, generation, 'completion-delete');
          const finalAckSent = trySendCompletionMessage({
            type: 'file-complete-confirmed-ack',
            payload: { fileId, generation },
          }, receipt.transportEpoch);
          if (!finalAckSent) {
            markRecoverableFileFailure({
              fileId,
              generation,
              kind: 'completion-final-ack',
              reason: '文件完成记录已清理，正在重试最终确认',
            });
          } else {
            clearRecoveredFileFailure(fileId, generation, 'completion-final-ack');
          }
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          markRecoverableFileFailure({
            fileId,
            generation,
            kind: 'completion-delete',
            reason: `完成确认持久化清理失败: ${reason}`,
          });
        }
        break;
      }

      case 'file-complete-confirmed-ack': {
        const fileId = typeof message.payload?.fileId === 'string' ? message.payload.fileId : '';
        const generation = typeof message.payload?.generation === 'string' ? message.payload.generation : '';
        if (!fileId || !generation) break;
        try {
          validateFileId(fileId);
          validateFileId(generation);
          const responder = completedOutgoingResponders.current.acknowledgeFinal(fileId, generation);
          if (responder) releaseCompletedOutgoingSource(responder);
        } catch {
          // Malformed or stale final acknowledgements have no protocol side effects.
        }
        break;
      }

      case 'file-error': {
        const fileId = typeof message.payload?.fileId === 'string' ? message.payload.fileId : '';
        const flow = flowControl.current.get(fileId);
        if (
          fileId &&
          flow &&
          message.payload?.generation === flow.state.generation &&
          activeOutgoingTransfers.current.has(fileId)
        ) {
          const reason = typeof message.payload?.error === 'string' ? message.payload.error : '接收端拒绝了文件数据';
          rejectOutgoingTransfer(fileId, new Error(reason));
        }
        break;
      }

      case 'file-abort': {
        const fileId = typeof message.payload?.fileId === 'string' ? message.payload.fileId : '';
        const generation = typeof message.payload?.generation === 'string' ? message.payload.generation : '';
        if (fileId && generation) {
          const receive = receivingFiles.current.get(fileId);
          if (receive && receive.protocolState.generation === generation && receive.streamHandle) {
            const handle = receive.streamHandle;
            const expected: PersistedResumeIdentity = {
              fileId: receive.metadata.id,
              fileName: receive.metadata.name,
              fileSize: receive.metadata.size,
              fileType: receive.metadata.type,
              checkpointGeneration: receive.protocolState.generation,
              ...receive.durableCheckpoint,
            };
            await runAbortRecovery({
              isCurrent: () => (
                receivingFiles.current.get(fileId) === receive
                && receive.protocolState.generation === generation
              ),
              disposeReceiveOwner: async () => {
                const disposed = await disposeReceiveFile(
                  fileId,
                  generation,
                  new Error('发送方已中止旧传输代次'),
                );
                if (!disposed) throw new Error('接收任务已被新代次替换');
              },
              persistCheckpoint: async () => {
                await Promise.all([...progressUpdateCallbacks.current].map(cb => cb(
                  fileId,
                  receive.durableCheckpoint,
                  true,
                  generation,
                )));
              },
              createWriter: () => handle.createWritable({ keepExistingData: true }),
              prepareWriter: async writer => {
                await writer.truncate(expected.committedBytes);
                await writer.seek(expected.committedBytes);
              },
              registerWriter: writer => registerPendingWriter(fileId, writer, handle, expected),
              sendRequest: ownerGeneration => sendTrackedResumeRequest(
                expected,
                ownerGeneration,
                'abort-recovery',
              ),
              unregisterWriter: ownerGeneration => unregisterPendingWriter(fileId, ownerGeneration),
              onFailure: error => emitFileFailure({
                fileId,
                generation,
                reason: `文件自动恢复失败: ${error.message}`,
                origin: 'abort-recovery',
              }),
            });
          } else if (receive?.protocolState.generation === generation) {
            await disposeReceiveFile(fileId, generation, new Error('发送方已中止旧传输代次'));
            await emitFileFailure({
              fileId,
              generation,
              reason: '文件传输已中止，当前接收模式无法自动恢复',
              origin: 'abort-recovery',
            });
          }
        }
        break;
      }

      case 'file-chunk-info': {
        const fileId = typeof message.payload?.fileId === 'string' ? message.payload.fileId : '';
        if (fileId) {
          const sent = connectionRef.current.sendMessage({
            type: 'file-error',
            payload: { fileId, error: '协议版本不兼容：不接受旧版分离文件块' },
          }, CHANNEL_NAME);
          if (!sent) updateState({ error: '无法发送旧协议拒绝消息' });
          }
        break;
      }

      case 'file-list':
      case 'folder-list':
        try {
          dispatchCatalogMessage(message, {
            onFileList: files => {
              console.log('收到文件列表:', files);
              fileListCallbacks.current.forEach(cb => cb(files));
            },
            onFolderList: payload => {
              folderListCallbacks.current.forEach(cb => cb(payload));
            },
          });
        } catch (catalogError) {
          console.error('拒绝不安全或过大的文件目录列表:', catalogError);
          updateState({ error: '收到不安全或过大的文件列表，已拒绝同步' });
        }
        break;

      case 'folder-list-request':
        folderListRequestedCallbacks.current.forEach(cb => cb());
        break;

      case 'transfer-kind':
        if (message.payload === 'file' || message.payload === 'folder') {
          transferKindCallbacks.current.forEach(cb => cb(message.payload));
        }
        break;

      case 'file-request': {
        const requestedFileId = typeof message.payload?.fileId === 'string'
          ? message.payload.fileId
          : '';
        const fileName = typeof message.payload?.fileName === 'string'
          ? message.payload.fileName
          : '';
        try {
          validateFileId(requestedFileId);
        } catch {
          break;
        }
        if (isSupportedFileChunkSize(message.payload?.maxChunkSize)) {
          requestedPeerChunkLimits.current.set(requestedFileId, message.payload.maxChunkSize);
        } else {
          requestedPeerChunkLimits.current.delete(requestedFileId);
        }
        console.log('收到文件请求:', fileName, requestedFileId);
        fileRequestedCallbacks.current.forEach(cb => cb(requestedFileId, fileName));
        break;
      }

      case 'file-flow-ack': {
        const ackFileId = typeof message.payload?.fileId === 'string' ? message.payload.fileId : '';
        const fcState = flowControl.current.get(ackFileId);
        if (fcState) {
          if (message.payload?.generation !== fcState.state.generation) break;
          try {
            fcState.state = applyFlowAck(fcState.state, message.payload);
            for (const waiter of fcState.waiters) {
              clearTimeout(waiter.timer);
              clearInterval(waiter.epochTimer);
              waiter.resolve();
            }
            fcState.waiters.clear();
          } catch (error) {
            const ackError = error instanceof Error ? error : new Error(String(error));
            rejectOutgoingTransfer(ackFileId, ackError);
          }
        }
        break;
      }

      case 'file-chunk-ack':
        // 兼容旧版对端，不再依赖逐块 ACK（SCTP 保证可靠有序传输）
        break;

      // === 断点续传协议 ===
      case 'resume-request': {
        // 发送方收到恢复请求
        const resumePayload = message.payload as ResumeRequestPayload;
        try {
          validateFileId(resumePayload.fileId);
          validateFileId(resumePayload.requestGeneration);
        } catch {
          break;
        }
        console.log('[断点续传] 收到恢复请求:', resumePayload);
        resumeRequestCallbacks.current.forEach(cb => cb(resumePayload));
        break;
      }

      case 'resume-accept': {
        // 接收方收到恢复确认
        const acceptPayload = message.payload as ResumeAcceptPayload;
        const requested = requestedResumeCheckpoints.current.get(acceptPayload.fileId);
        if (!requested || requested.requestGeneration !== acceptPayload.requestGeneration) break;
        if (!sameResumeIdentity(requested.checkpoint, acceptPayload)) {
          if (requestedResumeCheckpoints.current.get(acceptPayload.fileId) === requested) {
            requestedResumeCheckpoints.current.delete(acceptPayload.fileId);
          }
          await unregisterPendingWriter(acceptPayload.fileId, requested.ownerGeneration);
          updateState({ error: '发送方返回的恢复断点与本地请求不一致，已拒绝恢复' });
          break;
        }
        if (
          requested.checkpoint.awaitingCompletion
          && requested.checkpoint.committedChunks === requested.checkpoint.totalChunks
        ) {
          acceptedCompletionResumes.current.set(acceptPayload.fileId, requested);
        } else {
          acceptedCompletionResumes.current.delete(acceptPayload.fileId);
        }
        if (requestedResumeCheckpoints.current.get(acceptPayload.fileId) === requested) {
          requestedResumeCheckpoints.current.delete(acceptPayload.fileId);
        }
        if (requested.recoveryFailureGeneration) {
          clearRecoveredFileFailure(
            acceptPayload.fileId,
            requested.recoveryFailureGeneration,
            'recovery',
          );
        }
        console.log('[断点续传] 收到恢复确认:', acceptPayload);
        resumeAcceptCallbacks.current.forEach(cb => cb(acceptPayload));
        break;
      }

      case 'resume-reject': {
        // 接收方收到恢复拒绝
        const rejectPayload = message.payload as ResumeRejectPayload;
        if (
          typeof rejectPayload?.fileId !== 'string'
          || typeof rejectPayload?.reason !== 'string'
          || typeof rejectPayload?.requestGeneration !== 'string'
        ) break;
        const consumed = await consumeTrackedResumeReject({
          requests: requestedResumeCheckpoints.current,
          fileId: rejectPayload.fileId,
          requestGeneration: rejectPayload.requestGeneration,
          beforeDispose: async request => {
            await Promise.all([...resumeRejectCallbacks.current].map(cb => cb({
              ...rejectPayload,
              ownerGeneration: request.ownerGeneration,
              checkpointGeneration: request.checkpoint.checkpointGeneration,
              origin: request.origin,
            }, 'before-dispose')));
          },
          disposeOwner: unregisterPendingWriter,
          afterDispose: async request => {
            if (request.origin !== 'manual') {
              await emitFileFailure({
                fileId: rejectPayload.fileId,
                generation: request.requestGeneration,
                reason: `文件自动恢复被拒绝: ${rejectPayload.reason}`,
                origin: 'automatic-resume-reject',
              });
            }
            await Promise.all([...resumeRejectCallbacks.current].map(cb => cb({
              ...rejectPayload,
              ownerGeneration: request.ownerGeneration,
              checkpointGeneration: request.checkpoint.checkpointGeneration,
              origin: request.origin,
            }, 'after-dispose')));
          },
        });
        if (!consumed) break;
        console.log('[断点续传] 收到恢复拒绝:', rejectPayload);
        break;
      }
    }
  }, [clearRecoveredFileFailure, disposeReceiveFile, emitFileFailure, finalizeReceive, installPendingWriter, markRecoverableFileFailure, registerPendingWriter, rejectOutgoingTransfer, releaseCompletedOutgoingSource, restartPendingWriterAtZero, retainCompletedOutgoingResponder, retainCompletedReceipt, scheduleCompletionConfirmationRetry, sendReceiveFailure, sendTrackedResumeRequest, trySendCompletionMessage, unregisterPendingWriter, updateState]);

  const processIncomingData = useCallback(async (data: ArrayBuffer) => {
    let frame;
    try {
      frame = parseFileChunkFrame(data);
    } catch (error) {
      const fileId = error instanceof FileChunkDecodeError ? error.fileId : undefined;
      if (!fileId) throw error;
      const owner = receivingFiles.current.get(fileId);
      const ownerScope = owner
        ? captureReceiveOwner(fileId, owner, owner.transportEpoch, owner.protocolState.generation)
        : undefined;
      throw new ScopedFileDataError(fileId, error, ownerScope);
    }

    const { fileId, chunkIndex } = frame.header;
    const fileInfo = receivingFiles.current.get(fileId);
    if (!fileInfo) throw new ScopedFileDataError(fileId, new Error(`未找到文件 ${fileId} 的接收元数据`));
    const ownerScope = captureReceiveOwner(
      fileId,
      fileInfo,
      fileInfo.transportEpoch,
      fileInfo.protocolState.generation,
    );
    const assertCurrentOwner = () => {
      const current = receivingFiles.current.get(fileId);
      if (!isCurrentReceiveOwner(
        current,
        connectionRef.current.transportEpoch,
        ownerScope,
        current?.protocolState.generation,
      )) {
        throw new Error('旧传输代次的数据操作已失效');
      }
    };

    const operation = fileInfo.writeChain.then(async () => {
      assertCurrentOwner();
      if (fileInfo.writeError) throw fileInfo.writeError;
      const nextProtocolState = await commitReceivedChunk(fileInfo.protocolState, frame);
      assertCurrentOwner();
      const committedPayload = new Uint8Array(frame.payload.byteLength);
      committedPayload.set(frame.payload);
      const payloadBuffer = committedPayload.buffer;
      if (fileInfo.streamWriter) {
        const activeWriter = fileInfo.streamWriter;
        await activeWriter.write({
          type: 'write',
          position: chunkIndex * fileInfo.metadata.chunkSize,
          data: payloadBuffer,
        });
        assertCurrentOwner();
        if (fileInfo.streamHandle && nextProtocolState.committedChunks % fileInfo.commitInterval === 0) {
          await activeWriter.close();
          fileInfo.streamWriter = undefined;
          assertCurrentOwner();
          const replacementWriter = await fileInfo.streamHandle.createWritable({ keepExistingData: true });
          if (!isCurrentReceiveOwner(
            receivingFiles.current.get(fileId),
            connectionRef.current.transportEpoch,
            ownerScope,
            receivingFiles.current.get(fileId)?.protocolState.generation,
          )) {
            try {
              await disposeWriter(replacementWriter, new Error('旧传输代次的数据操作已失效'));
            } catch (error) {
              await orphanedWriterOwnership.current.replace(
                fileId,
                `${ownerScope.generation}_replacement`,
                replacementWriter,
              );
              throw error;
            }
            throw new Error('旧传输代次的数据操作已失效');
          }
          fileInfo.streamWriter = replacementWriter;
          const durableCheckpoint = checkpointFromReceiveState(nextProtocolState, false);
          await Promise.all([...progressUpdateCallbacks.current].map(cb => cb(
            fileId,
            durableCheckpoint,
            false,
            ownerScope.generation,
          )));
          assertCurrentOwner();
          fileInfo.committedChunks = nextProtocolState.committedChunks;
          fileInfo.durableCheckpoint = durableCheckpoint;
        } else if (!fileInfo.streamHandle) {
          const durableCheckpoint = checkpointFromReceiveState(nextProtocolState, false);
          await Promise.all([...progressUpdateCallbacks.current].map(cb => cb(
            fileId,
            durableCheckpoint,
            false,
            ownerScope.generation,
          )));
          assertCurrentOwner();
          fileInfo.committedChunks = nextProtocolState.committedChunks;
          fileInfo.durableCheckpoint = durableCheckpoint;
        }
      } else {
        fileInfo.chunks[chunkIndex] = payloadBuffer;
        fileInfo.committedChunks = nextProtocolState.committedChunks;
      }

      assertCurrentOwner();
      fileInfo.protocolState = nextProtocolState;
      fileInfo.nextChunkToEnqueue = nextProtocolState.committedChunks;
      fileInfo.receivedChunks = nextProtocolState.committedChunks;
      fileInfo.processedChunks = nextProtocolState.committedChunks;

      if (
        nextProtocolState.committedChunks % fileInfo.flowAckInterval === 0 ||
        nextProtocolState.committedChunks === fileInfo.metadata.totalChunks
      ) {
        const ackSent = connectionRef.current.sendMessage({
          type: 'file-flow-ack',
          payload: {
            fileId,
            generation: ownerScope.generation,
            committedChunks: nextProtocolState.committedChunks,
            committedBytes: nextProtocolState.committedBytes,
            integrityHash: nextProtocolState.integrityHash,
          },
        }, CHANNEL_NAME, ownerScope.transportEpoch);
        if (!ackSent) throw new Error('无法发送接收进度确认，传输通道可能已切换');
      }

      const progressInfo = receiveProgress.current.get(fileId);
      if (!progressInfo) return;
      const rawProgress = progressInfo.totalChunks > 0
        ? (nextProtocolState.committedChunks / progressInfo.totalChunks) * 100
        : 0;
      progressInfo.progress = Math.min(99.9, rawProgress);
      const now = Date.now();
      progressInfo.speedWindowBytes += frame.payload.byteLength;
      progressInfo.lastChunkTime = now;
      const windowElapsed = now - progressInfo.speedWindowStart;
      if (windowElapsed >= SPEED_WINDOW_MS && windowElapsed > 0) {
        const speedBps = (progressInfo.speedWindowBytes / windowElapsed) * 1000;
        const remainingBytes = Math.max(0, progressInfo.fileSize - nextProtocolState.committedBytes);
        progressInfo.lastReportedSpeed = speedBps;
        progressInfo.lastReportedEta = speedBps > 0 ? remainingBytes / speedBps : 0;
        progressInfo.speedWindowBytes = 0;
        progressInfo.speedWindowStart = now;
      }
      const reportSpeed = now - progressInfo.lastSpeedReportTime >= SPEED_REPORT_INTERVAL_MS;
      const emitProgress = rawProgress >= 100
        || now - progressInfo.lastProgressEmitTime >= PROGRESS_EMIT_INTERVAL_MS
        || progressInfo.progress - progressInfo.lastProgressEmitProgress >= PROGRESS_EMIT_MIN_DELTA;
      if (activeReceiveFile.current === fileId && emitProgress) {
        updateState({ progress: progressInfo.progress });
      }
      if (emitProgress || reportSpeed) {
        fileProgressCallbacks.current.forEach(cb => cb({
          fileId,
          fileName: progressInfo.fileName,
          progress: progressInfo.progress,
          speed: reportSpeed ? progressInfo.lastReportedSpeed : undefined,
          eta: reportSpeed ? progressInfo.lastReportedEta : undefined,
          receivedChunks: nextProtocolState.committedChunks,
          totalChunks: progressInfo.totalChunks,
        }));
      }
      if (reportSpeed) progressInfo.lastSpeedReportTime = now;
      if (emitProgress) {
        progressInfo.lastProgressEmitTime = now;
        progressInfo.lastProgressEmitProgress = progressInfo.progress;
      }
      if (nextProtocolState.committedChunks % PROGRESS_LOG_INTERVAL === 0) {
        console.log(`接收 ${progressInfo.fileName}: ${progressInfo.progress.toFixed(1)}%`);
      }
    });
    fileInfo.writeChain = operation;
    try {
      await operation;
    } catch (error) {
      throw new ScopedFileDataError(fileId, error, ownerScope);
    }
  }, [updateState]);

  const handleData = useCallback(async (data: ArrayBuffer) => {
    try {
      await processIncomingData(data);
    } catch (error) {
      const receiveError = error instanceof Error ? error : new Error(String(error));
      console.error('拒绝文件数据帧:', receiveError);
      const scopedFileId = error instanceof ScopedFileDataError ? error.fileId : null;
      const ownerScope = error instanceof ScopedFileDataError ? error.ownerScope : undefined;
      if (scopedFileId && ownerScope) {
        const fileInfo = receivingFiles.current.get(scopedFileId);
        if (!fileInfo || !isCurrentReceiveOwner(
          fileInfo,
          connectionRef.current.transportEpoch,
          ownerScope,
          fileInfo.protocolState.generation,
        )) return;
        updateState({ error: `文件数据校验失败: ${receiveError.message}`, isTransferring: false });
        fileInfo.writeError = receiveError;
        const errorSent = connectionRef.current.sendMessage({
          type: 'file-error',
          payload: {
            fileId: scopedFileId,
            generation: ownerScope.generation,
            error: receiveError.message,
          },
        }, CHANNEL_NAME, ownerScope.transportEpoch);
        if (!errorSent) updateState({ error: `文件数据校验失败且无法通知发送方: ${receiveError.message}` });
        await disposeReceiveFile(scopedFileId, ownerScope.generation, receiveError).catch(() => undefined);
        return;
      }
      updateState({ error: `文件数据校验失败: ${receiveError.message}`, isTransferring: false });
    }
  }, [disposeReceiveFile, processIncomingData, updateState]);

  useEffect(() => {
    // 使用共享连接的注册方式
    const unregisterMessage = connectionRef.current.registerMessageHandler(CHANNEL_NAME, handleMessage);
    const unregisterData = connectionRef.current.registerDataHandler(CHANNEL_NAME, handleData);

    return () => {
      unregisterMessage();
      unregisterData();
    };
  }, [handleData, handleMessage]);

  // 监听连接状态变化 (直接使用 connection 的状态)
  useEffect(() => {
    setState(prev => {
      const failures = reduceTransferFailures({
        connectionError: prev.connectionError,
        fileFailures: prev.fileFailures,
      }, { type: 'connection-changed', error: connection.error });
      return {
        ...prev,
        ...failures,
        isConnecting: connection.isConnecting,
        isConnected: connection.isConnected,
        isWebSocketConnected: connection.isWebSocketConnected,
      };
    });
  }, [connection.isConnecting, connection.isConnected, connection.isWebSocketConnected, connection.error]);

  useEffect(() => {
    connection.setTransferActivity(state.isTransferring);
    return () => {
      connection.setTransferActivity(false);
    };
  }, [connection, state.isTransferring]);

  // 连接
  const connect = useCallback((roomCode: string, role: 'sender' | 'receiver') => {
    return connectionRef.current.connect(roomCode, role);
  }, []);

  const calculateIntegrityAtChunk = useCallback(async (
    file: File,
    endChunk: number,
    chunkSize: number,
  ) => {
    let integrityHash = ZERO_INTEGRITY_HASH;
    for (let chunkIndex = 0; chunkIndex < endChunk; chunkIndex++) {
      const start = chunkIndex * chunkSize;
      const bytes = await file.slice(start, Math.min(start + chunkSize, file.size)).arrayBuffer();
      integrityHash = await advanceIntegrityHash(integrityHash, await sha256Hex(bytes));
    }
    return integrityHash;
  }, []);

  const sendFileGeneration = useCallback(async (
    file: File,
    fileId: string,
    requestedCheckpoint: ResumeCheckpointV2,
    resume: boolean,
  ): Promise<boolean> => {
    const conn = connectionRef.current;
    if (conn.getChannelState() !== 'open') {
      updateState({ error: '连接未就绪' });
      return false;
    }
    const chunkSize = requestedCheckpoint.chunkSize;
    if (!isSupportedFileChunkSize(chunkSize)) {
      updateState({ error: '文件分片协商结果无效' });
      return false;
    }
    const totalChunks = Math.ceil(file.size / chunkSize);
    const startChunk = requestedCheckpoint.committedChunks;
    if (!Number.isInteger(startChunk) || startChunk < 0 || startChunk > totalChunks) {
      updateState({ error: '恢复位置非法' });
      return false;
    }

    const expectedEpoch = conn.transportEpoch;
    const generation = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
    let settleGeneration!: () => void;
    const settledGeneration = new Promise<void>(resolve => { settleGeneration = resolve; });
    const generationLifecycle = outgoingGenerations.current.captureLifecycle();
    let generationController: AbortController;
    try {
      await outgoingGenerationCleanupBarrier.current;
      generationController = await outgoingGenerations.current.begin(
        fileId,
        generation,
        settledGeneration,
        generationLifecycle,
      );
    } catch (error) {
      settleGeneration();
      console.warn('[文件传输] 发送代次在启动前已失效:', error);
      return false;
    }
    activeOutgoingTransfers.current.add(fileId);
    const assertGenerationActive = () => {
      if (generationController.signal.aborted || !outgoingGenerations.current.isCurrent(fileId, generation)) {
        throw new Error('文件发送任务已被新的传输代次替换');
      }
    };
    const initialProgress = totalChunks > 0 ? Math.min(99.9, (startChunk / totalChunks) * 100) : 0;
    updateState({ isTransferring: true, progress: initialProgress, error: null });

    const nowInit = Date.now();
    const status: TransferStatus = {
      fileId,
      fileName: file.name,
      totalChunks,
      lastChunkTime: nowInit,
      speedWindowBytes: 0,
      speedWindowStart: nowInit,
      lastReportedSpeed: 0,
      lastReportedEta: 0,
      lastSpeedReportTime: 0,
      lastProgressEmitTime: nowInit,
      lastProgressEmitProgress: initialProgress,
    };
    transferStatus.current.set(fileId, status);

    try {
      const startIntegrityHash = await calculateIntegrityAtChunk(file, startChunk, chunkSize);
      assertGenerationActive();
      if (
        requestedCheckpoint.protocolVersion !== PROTOCOL_VERSION
        || requestedCheckpoint.totalChunks !== totalChunks
        || requestedCheckpoint.committedBytes !== Math.min(file.size, startChunk * chunkSize)
        || requestedCheckpoint.integrityHash !== startIntegrityHash
      ) {
        throw new Error('恢复请求的字节或完整性断点与发送文件不一致');
      }
      const metadata: FileMetadataV2 = validateFileMetadata({
        protocolVersion: PROTOCOL_VERSION,
        id: fileId,
        name: file.name,
        size: file.size,
        type: file.type,
        chunkSize,
        totalChunks,
        resume,
        startChunk,
        startBytes: requestedCheckpoint.committedBytes,
        startIntegrityHash,
        awaitingCompletion: requestedCheckpoint.awaitingCompletion,
      });
      const initialSendState = createSendTransferState(metadata, expectedEpoch, generation);
      const tuning = calculateTransferTuning(file.size, resume, chunkSize);
      flowControl.current.set(fileId, {
        state: initialSendState,
        window: tuning.flowWindowChunks,
        waiters: new Set(),
        error: null,
      });

      assertTransferEpoch(initialSendState, connectionRef.current.transportEpoch);
      if (!connectionRef.current.sendMessage({
        type: 'file-metadata',
        payload: { ...metadata, generation },
      }, CHANNEL_NAME, expectedEpoch)) {
        throw new Error('数据通道不可用，无法发送文件元数据');
      }

      const waitForFlowAck = (): Promise<void> => {
        const flow = flowControl.current.get(fileId);
        if (!flow || flow.state.generation !== generation) {
          return Promise.reject(new Error('文件发送任务已失效'));
        }
        if (flow.error) return Promise.reject(flow.error);
        return new Promise((resolve, reject) => {
          const waiter = {
            generation,
            resolve,
            reject,
            timer: undefined as unknown as ReturnType<typeof setTimeout>,
            epochTimer: undefined as unknown as ReturnType<typeof setInterval>,
          };
          waiter.timer = setTimeout(() => {
            clearInterval(waiter.epochTimer);
            flow.waiters.delete(waiter);
            reject(new Error('等待接收方进度确认超时，请检查网络后恢复传输'));
          }, FLOW_ACK_WAIT_TIMEOUT_MS);
          waiter.epochTimer = setInterval(() => {
            if (connectionRef.current.transportEpoch === expectedEpoch) return;
            clearTimeout(waiter.timer);
            clearInterval(waiter.epochTimer);
            flow.waiters.delete(waiter);
            reject(new Error('传输通道已切换，请从接收端已确认的断点恢复'));
          }, 100);
          flow.waiters.add(waiter);
        });
      };

      for (let chunkIndex = startChunk; chunkIndex < totalChunks; chunkIndex++) {
        assertGenerationActive();
        const flow = flowControl.current.get(fileId);
        if (!flow || flow.state.generation !== generation) throw new Error('文件发送任务已失效');
        if (flow.error) throw flow.error;
        assertTransferEpoch(flow.state, connectionRef.current.transportEpoch);
        await connectionRef.current.waitForBufferDrain(BUFFER_HIGH_WATER, expectedEpoch);

        while (chunkIndex - flow.state.acknowledgedChunks >= flow.window) {
          await waitForFlowAck();
          if (flow.error) throw flow.error;
          assertTransferEpoch(flow.state, connectionRef.current.transportEpoch);
        }

        const start = chunkIndex * chunkSize;
        const bytes = await file.slice(start, Math.min(start + chunkSize, file.size)).arrayBuffer();
        assertGenerationActive();
        assertTransferEpoch(flow.state, connectionRef.current.transportEpoch);
        const encoded = await encodeFileChunkFrameWithHash({
          fileId,
          chunkIndex,
          totalChunks,
          byteLength: bytes.byteLength,
        }, bytes);
        const { frame: encodedFrame, chunkHash } = encoded;
        const nextIntegrityHash = await advanceIntegrityHash(flow.state.integrityHash, chunkHash);
        const nextSentChunks = chunkIndex + 1;
        const nextSentBytes = flow.state.sentBytes + bytes.byteLength;
        let nextCheckpoints = flow.state.checkpoints;
        if (
          nextSentChunks % tuning.flowAckIntervalChunks === 0
          || nextSentChunks === totalChunks
        ) {
          const checkpointUpdate = new Map(nextCheckpoints);
          checkpointUpdate.set(nextSentChunks, {
            bytes: nextSentBytes,
            integrityHash: nextIntegrityHash,
          });
          nextCheckpoints = checkpointUpdate;
        }

        if (flow.error) throw flow.error;
        assertTransferEpoch(flow.state, connectionRef.current.transportEpoch);
        if (!connectionRef.current.sendData(encodedFrame, expectedEpoch)) {
          throw new Error('发送文件数据失败，传输通道已不可用');
        }
        const latestFlow = flowControl.current.get(fileId);
        if (!latestFlow || latestFlow.state.generation !== generation) throw new Error('文件发送任务已失效');
        latestFlow.state = {
          ...latestFlow.state,
          sentChunks: nextSentChunks,
          sentBytes: nextSentBytes,
          integrityHash: nextIntegrityHash,
          checkpoints: nextCheckpoints,
        };
        const now = Date.now();
        status.speedWindowBytes += bytes.byteLength;
        const windowElapsed = now - status.speedWindowStart;
        if (windowElapsed >= SPEED_WINDOW_MS && windowElapsed > 0) {
          const speedBps = (status.speedWindowBytes / windowElapsed) * 1000;
          status.lastReportedSpeed = speedBps;
          status.lastReportedEta = speedBps > 0 ? Math.max(0, (file.size - nextSentBytes) / speedBps) : 0;
          status.speedWindowBytes = 0;
          status.speedWindowStart = now;
        }
        status.lastChunkTime = now;
        const rawProgress = totalChunks > 0 ? (nextSentChunks / totalChunks) * 100 : 0;
        const progress = Math.min(99.9, rawProgress);
        const reportSpeed = now - status.lastSpeedReportTime >= SPEED_REPORT_INTERVAL_MS;
        const emitProgress = rawProgress >= 100
          || now - status.lastProgressEmitTime >= PROGRESS_EMIT_INTERVAL_MS
          || progress - status.lastProgressEmitProgress >= PROGRESS_EMIT_MIN_DELTA;
        if (emitProgress) updateState({ progress });
        if (emitProgress || reportSpeed) {
          fileProgressCallbacks.current.forEach(cb => cb({
            fileId,
            fileName: file.name,
            progress,
            speed: reportSpeed ? status.lastReportedSpeed : undefined,
            eta: reportSpeed ? status.lastReportedEta : undefined,
            receivedChunks: nextSentChunks,
            totalChunks,
          }));
        }
        if (reportSpeed) status.lastSpeedReportTime = now;
        if (emitProgress) {
          status.lastProgressEmitTime = now;
          status.lastProgressEmitProgress = progress;
        }
      }

      const finalFlow = flowControl.current.get(fileId);
      if (!finalFlow || finalFlow.state.generation !== generation) throw new Error('文件发送任务已失效');
      if (finalFlow.error) throw finalFlow.error;
      assertTransferEpoch(finalFlow.state, connectionRef.current.transportEpoch);
      await connectionRef.current.waitForBufferDrain(0, expectedEpoch);
      if (finalFlow.error) throw finalFlow.error;
      assertTransferEpoch(finalFlow.state, connectionRef.current.transportEpoch);
      const completionPromise = new Promise<FileSendTransferState>((resolve, reject) => {
        const timer = setTimeout(() => {
          const waiter = completionWaiters.current.get(fileId);
          if (waiter?.generation === generation) {
            clearInterval(waiter.epochTimer);
            completionWaiters.current.delete(fileId);
          }
          reject(new Error('等待接收方文件落盘确认超时，可稍后恢复传输'));
        }, FILE_COMPLETION_ACK_TIMEOUT_MS);
        const epochTimer = setInterval(() => {
          if (connectionRef.current.transportEpoch === expectedEpoch) return;
          clearTimeout(timer);
          clearInterval(epochTimer);
          const waiter = completionWaiters.current.get(fileId);
          if (waiter?.generation === generation) completionWaiters.current.delete(fileId);
          reject(new Error('传输通道已切换，请从接收端已确认的断点恢复'));
        }, 100);
        completionWaiters.current.set(fileId, { generation, file, resolve, reject, timer, epochTimer });
      });
      const completionSent = connectionRef.current.sendMessage({
        type: 'file-complete',
        payload: {
          protocolVersion: PROTOCOL_VERSION,
          fileId,
          generation,
          size: file.size,
          totalChunks,
          integrityHash: finalFlow.state.integrityHash,
        },
      }, CHANNEL_NAME, expectedEpoch);
      if (!completionSent) {
        rejectOutgoingTransfer(fileId, new Error('无法发送文件完成确认请求'));
      }
      const completedState = await completionPromise;
      if (!completedState.completionAcknowledged) throw new Error('接收方未确认文件完整落盘');

      updateState({ isTransferring: false, progress: 100, error: null });
      fileProgressCallbacks.current.forEach(cb => cb({
        fileId,
        fileName: file.name,
        progress: 100,
        receivedChunks: totalChunks,
        totalChunks,
      }));
      const room = connectionRef.current.currentRoom;
      if (room) {
        reportAudit({
          room_code: room.code,
          role: room.role,
          feature_type: 'file_transfer',
          file_name: file.name,
          file_size: file.size,
          file_type: file.type,
          action: 'file_send',
        });
      }
      if (outgoingGenerations.current.isCurrent(fileId, generation)) {
        transferStatus.current.delete(fileId);
        flowControl.current.delete(fileId);
        activeOutgoingTransfers.current.delete(fileId);
      }
      return true;
    } catch (error) {
      const sendError = error instanceof Error ? error : new Error(String(error));
      console.error('安全发送文件失败:', sendError);
      rejectOutgoingTransfer(fileId, sendError);
      updateState({ error: sendError.message, isTransferring: false });
      if (connectionRef.current.transportEpoch === expectedEpoch) {
        const abortSent = connectionRef.current.sendMessage({
          type: 'file-abort',
          payload: { fileId, generation },
        }, CHANNEL_NAME, expectedEpoch);
        if (!abortSent) console.warn('[文件传输] 无法发送旧代次中止消息:', fileId, generation);
      }
      if (outgoingGenerations.current.isCurrent(fileId, generation)) {
        transferStatus.current.delete(fileId);
        flowControl.current.delete(fileId);
        activeOutgoingTransfers.current.delete(fileId);
      }
      return false;
    } finally {
      settleGeneration();
      await outgoingGenerations.current.finish(fileId, generation);
    }
  }, [calculateIntegrityAtChunk, rejectOutgoingTransfer, updateState]);

  const sendFile = useCallback(async (file: File, fileId?: string): Promise<boolean> => {
    const actualFileId = fileId || `file_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
    if (outgoingGenerations.current.get(actualFileId)) {
      updateState({ error: '该文件已有正在运行的发送任务' });
      return false;
    }
    const peerMaxChunkSize = requestedPeerChunkLimits.current.get(actualFileId);
    requestedPeerChunkLimits.current.delete(actualFileId);
    const chunkSize = negotiateFileChunkSize(
      connectionRef.current.getMaxMessageSize(),
      peerMaxChunkSize,
    );
    console.log(`[文件传输] 动态分片协商完成: ${chunkSize / 1024} KiB`);
    return sendFileGeneration(
      file,
      actualFileId,
      createEmptyCheckpoint(file.size, chunkSize),
      false,
    );
  }, [sendFileGeneration, updateState]);

  // 发送文件列表
  const sendFileList = useCallback((fileList: FileInfo[]) => {
    // 检查连接状态 - 优先检查数据通道状态，因为 P2P 连接可能已经建立但状态未及时更新
    const conn = connectionRef.current;
    const channelState = conn.getChannelState();
    const peerConnected = conn.isPeerConnected;

    console.log('发送文件列表检查:', {
      channelState,
      peerConnected,
      fileListLength: fileList.length
    });

    if (channelState !== 'open' && !peerConnected) {
      console.log('P2P连接未建立，文件列表将进入有界重试');
    }
    return sendValidatedCatalog('file-list', fileList, message => (
      sendControlMessageWithRetry('file-list', message)
    ));
  }, [sendControlMessageWithRetry]);

  const sendFolderList = useCallback((payload: FolderSyncPayload) => {
    return sendValidatedCatalog('folder-list', payload, message => (
      sendControlMessageWithRetry('folder-list', message)
    ));
  }, [sendControlMessageWithRetry]);

  const sendTransferKind = useCallback((kind: 'file' | 'folder') => {
    const conn = connectionRef.current;
    const channelState = conn.getChannelState();
    const peerConnected = conn.isPeerConnected;
    if (channelState === 'open' || peerConnected) {
      sendControlMessageWithRetry('transfer-kind', { type: 'transfer-kind', payload: kind });
    } else {
      sendControlMessageWithRetry('transfer-kind', { type: 'transfer-kind', payload: kind });
    }
  }, [sendControlMessageWithRetry]);

  const requestFolderList = useCallback(() => {
    const conn = connectionRef.current;
    const channelState = conn.getChannelState();
    const peerConnected = conn.isPeerConnected;
    if (channelState === 'open' || peerConnected) {
      sendControlMessageWithRetry('folder-list-request', { type: 'folder-list-request', payload: {} });
    } else {
      sendControlMessageWithRetry('folder-list-request', { type: 'folder-list-request', payload: {} });
    }
  }, [sendControlMessageWithRetry]);

  // 请求文件
  const requestFile = useCallback((fileId: string, fileName: string) => {
    const conn = connectionRef.current;
    if (conn.getChannelState() !== 'open') {
      throw new Error('数据通道未就绪，请稍后重试');
    }

    console.log('请求文件:', fileName, fileId);

    const maxChunkSize = calculateLocalFileChunkLimit(conn.getMaxMessageSize());
    requestedLocalChunkLimits.current.set(fileId, maxChunkSize);

    const sent = conn.sendMessage({
      type: 'file-request',
      payload: { fileId, fileName, maxChunkSize }
    }, CHANNEL_NAME);
    if (!sent) {
      requestedLocalChunkLimits.current.delete(fileId);
      throw new Error('文件请求发送失败，请检查连接后重试');
    }
    const recoveryFailureGeneration = captureRecoveryFailureGeneration(
      fileFailuresRef.current,
      fileId,
    );
    if (recoveryFailureGeneration) {
      requestedFileRecoveryFailures.current.set(fileId, recoveryFailureGeneration);
    } else {
      requestedFileRecoveryFailures.current.delete(fileId);
    }
  }, []);

  // 注册流式写入器（在请求文件前由 UI 层调用）
  // 用于 File System Access API: 直接把接收到的数据写入磁盘
  const registerStreamWriter = useCallback((
    fileId: string,
    writer: FileSystemWritableFileStream,
    handle: FileSystemFileHandle,
    expected: PersistedResumeIdentity,
    expectedEpoch?: number,
  ): Promise<string> => registerPendingWriter(
    fileId,
    writer,
    handle,
    expected,
    expectedEpoch,
  ), [registerPendingWriter]);

  const unregisterStreamWriter = useCallback((fileId: string, ownerGeneration?: string): Promise<void> => (
    unregisterPendingWriter(fileId, ownerGeneration)
  ), [unregisterPendingWriter]);

  // 注册回调函数
  const onFileReceived = useCallback((callback: FileReceivedCallback) => {
    fileReceivedCallbacks.current.add(callback);
    return () => { fileReceivedCallbacks.current.delete(callback); };
  }, []);

  const onFileRequested = useCallback((callback: FileRequestedCallback) => {
    fileRequestedCallbacks.current.add(callback);
    return () => { fileRequestedCallbacks.current.delete(callback); };
  }, []);

  const onFileProgress = useCallback((callback: FileProgressCallback) => {
    fileProgressCallbacks.current.add(callback);
    return () => { fileProgressCallbacks.current.delete(callback); };
  }, []);

  const onFileFailed = useCallback((callback: FileFailedCallback) => {
    fileFailedCallbacks.current.add(callback);
    return () => { fileFailedCallbacks.current.delete(callback); };
  }, []);

  const onFileListReceived = useCallback((callback: FileListReceivedCallback) => {
    fileListCallbacks.current.add(callback);
    return () => { fileListCallbacks.current.delete(callback); };
  }, []);

  const onFolderListReceived = useCallback((callback: FolderListReceivedCallback) => {
    folderListCallbacks.current.add(callback);
    return () => { folderListCallbacks.current.delete(callback); };
  }, []);

  const onTransferKind = useCallback((callback: TransferKindCallback) => {
    transferKindCallbacks.current.add(callback);
    return () => { transferKindCallbacks.current.delete(callback); };
  }, []);

  const onFolderListRequested = useCallback((callback: FolderListRequestedCallback) => {
    folderListRequestedCallbacks.current.add(callback);
    return () => { folderListRequestedCallbacks.current.delete(callback); };
  }, []);

  // === 断点续传功能 ===

  // 发送方追踪已发送的文件
  const trackSentFile = useCallback((file: File, fileId: string) => {
    const room = connectionRef.current.currentRoom;
    if (room) {
      sentFilesRef.current.set(fileId, {
        file,
        fileId,
        fileName: file.name,
        roomCode: room.code,
      });
      console.log(`[断点续传] 追踪发送文件: ${file.name}, fileId: ${fileId}`);
    }
  }, []);

  // 发送方取消追踪已发送的文件
  const untrackSentFile = useCallback((fileId: string) => {
    sentFilesRef.current.delete(fileId);
    console.log(`[断点续传] 取消追踪文件: ${fileId}`);
  }, []);

  // 发送方从指定块开始发送（断点续传）
  const sendFileFromChunk = useCallback(async (
    file: File,
    fileId: string,
    checkpoint: ResumeCheckpointV2,
  ): Promise<boolean> => sendFileGeneration(file, fileId, checkpoint, true), [sendFileGeneration]);

  // 发送方接受恢复请求
  const acceptResume = useCallback(async (request: ResumeRequestPayload): Promise<boolean> => {
    const { fileId } = request;
    const sentFile = sentFilesRef.current.get(fileId);
    if (!sentFile) {
      console.error('[断点续传] 找不到已发送的文件:', fileId);
      const rejected = connectionRef.current.sendMessage({
        type: 'resume-reject',
        payload: { fileId, reason: '文件已失效，无法恢复', requestGeneration: request.requestGeneration }
      }, CHANNEL_NAME);
      if (!rejected) updateState({ error: '无法发送恢复拒绝消息' });
      return false;
    }

    const chunkSize = request.chunkSize;
    const chunkSizeValid = isSupportedFileChunkSize(chunkSize);
    const currentTransportChunkLimit = calculateLocalFileChunkLimit(
      connectionRef.current.getMaxMessageSize(),
    );
    const totalChunks = chunkSizeValid
      ? Math.ceil(sentFile.file.size / chunkSize)
      : 0;
    const expectedBytes = chunkSizeValid
      ? Math.min(sentFile.file.size, request.committedChunks * chunkSize)
      : 0;
    const identityMatches = request.protocolVersion === PROTOCOL_VERSION
      && chunkSizeValid
      && chunkSize <= currentTransportChunkLimit
      && request.totalChunks === totalChunks
      && request.fileName === sentFile.file.name
      && request.fileSize === sentFile.file.size
      && request.fileType === sentFile.file.type
      && Number.isSafeInteger(request.committedChunks)
      && request.committedChunks >= 0
      && request.committedChunks <= totalChunks
      && request.committedBytes === expectedBytes
      && (!request.awaitingCompletion || request.committedChunks === totalChunks);
    const expectedIntegrity = identityMatches
      ? await calculateIntegrityAtChunk(sentFile.file, request.committedChunks, chunkSize)
      : '';
    if (!identityMatches || request.integrityHash !== expectedIntegrity) {
      console.error('[断点续传] 恢复检查点非法:', request);
      const rejected = connectionRef.current.sendMessage({
        type: 'resume-reject',
        payload: { fileId, reason: '恢复检查点与原文件不一致', requestGeneration: request.requestGeneration }
      }, CHANNEL_NAME);
      if (!rejected) updateState({ error: '无法发送恢复检查点拒绝消息' });
      return false;
    }

    const activeOwner = outgoingGenerations.current.get(fileId);
    if (activeOwner) {
      const aborted = connectionRef.current.sendMessage({
        type: 'file-abort',
        payload: { fileId, generation: activeOwner.generation },
      }, CHANNEL_NAME, connectionRef.current.transportEpoch);
      if (!aborted) {
        updateState({ error: '无法安全中止旧传输，暂不开始恢复' });
        return false;
      }
      rejectOutgoingTransfer(fileId, new Error('resume generation requested'));
      await outgoingGenerations.current.abort(
        fileId,
        activeOwner.generation,
        new Error('resume generation requested'),
      );
    }

    // 发送恢复确认
    const sent = connectionRef.current.sendMessage({
      type: 'resume-accept',
      payload: request,
    }, CHANNEL_NAME);

    if (sent) {
      console.log(`[断点续传] 发送恢复确认: ${fileId}, 从块 ${request.committedChunks} 开始`);
      void sendFileFromChunk(sentFile.file, fileId, request).then(ok => {
        if (!ok) console.warn('[断点续传] 恢复发送未完成:', fileId);
      });
      return true;
    }

    return false;
  }, [calculateIntegrityAtChunk, rejectOutgoingTransfer, sendFileFromChunk, updateState]);

  // 发送方拒绝恢复请求
  const rejectResume = useCallback((fileId: string, reason: string, requestGeneration: string) => {
    const sent = connectionRef.current.sendMessage({
      type: 'resume-reject',
      payload: { fileId, reason, requestGeneration }
    }, CHANNEL_NAME);

    if (sent) {
      console.log(`[断点续传] 发送恢复拒绝: ${fileId}, 原因: ${reason}`);
    } else {
      updateState({ error: `无法发送恢复拒绝: ${reason}` });
    }
    return sent;
  }, [updateState]);

  // 接收方请求恢复传输
  const requestResume = useCallback((
    checkpoint: PersistedResumeIdentity,
    ownerGeneration: string,
    expectedEpoch?: number,
  ): Promise<boolean> => {
    return sendTrackedResumeRequest(checkpoint, ownerGeneration, 'manual', expectedEpoch);
  }, [sendTrackedResumeRequest]);

  // 回调注册 - 断点续传
  const onResumeRequest = useCallback((callback: ResumeRequestCallback) => {
    resumeRequestCallbacks.current.add(callback);
    return () => { resumeRequestCallbacks.current.delete(callback); };
  }, []);

  const onResumeAccept = useCallback((callback: ResumeAcceptCallback) => {
    resumeAcceptCallbacks.current.add(callback);
    return () => { resumeAcceptCallbacks.current.delete(callback); };
  }, []);

  const onResumeReject = useCallback((callback: ResumeRejectCallback) => {
    resumeRejectCallbacks.current.add(callback);
    return () => { resumeRejectCallbacks.current.delete(callback); };
  }, []);

  const onProgressUpdate = useCallback((callback: ProgressUpdateCallback) => {
    progressUpdateCallbacks.current.add(callback);
    return () => { progressUpdateCallbacks.current.delete(callback); };
  }, []);

  const onCompletionConfirmed = useCallback((callback: CompletionConfirmedCallback) => {
    completionConfirmedCallbacks.current.add(callback);
    return () => { completionConfirmedCallbacks.current.delete(callback); };
  }, []);

  return {
    // 文件传输状态（包括连接状态）
    ...state,

    // 操作方法
    connect,
    disconnect: connectionRef.current.disconnect,
    sendFile,
    sendFileList,
    sendFolderList,
    sendTransferKind,
    requestFolderList,
    requestFile,
    registerStreamWriter,
    unregisterStreamWriter,
    retainFailedStreamWriter: retainFailedPendingWriter,

    // 回调注册
    onFileReceived,
    onFileRequested,
    onFileProgress,
    onFileFailed,
    onFileListReceived,
    onFolderListReceived,
    onTransferKind,
    onFolderListRequested,

    // 断点续传
    trackSentFile,
    untrackSentFile,
    sendFileFromChunk,
    acceptResume,
    rejectResume,
    requestResume,
    onResumeRequest,
    onResumeAccept,
    onResumeReject,
    onProgressUpdate,
    onCompletionConfirmed,
  };
}
