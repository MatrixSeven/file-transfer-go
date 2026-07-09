import { useState, useCallback, useRef, useEffect } from 'react';
import type { WebRTCConnection } from '../connection/types';
import type { FileInfo, FolderSyncPayload } from '@/types';
import { reportAudit } from '@/lib/audit-report';
import {
  FILE_CHUNK_SIZE,
  PROTOCOL_VERSION,
  advanceIntegrityHash,
  decodeFileChunkFrame,
  encodeFileChunkFrame,
  sha256Hex,
  validateFileMetadata,
  type FileMetadataV2,
} from '@/lib/transfer/protocolV2';
import {
  ZERO_INTEGRITY_HASH,
  applyFlowAck,
  assertTransferEpoch,
  commitReceivedChunk,
  createReceiveTransferState,
  createSendTransferState,
  validateCompletionAck,
  validateReceiveCompletion,
  type FileCompleteAckPayload,
  type FileReceiveTransferState,
  type FileSendTransferState,
} from '@/lib/transfer/fileTransferState';

// 文件传输状态
interface FileTransferState {
  isConnecting: boolean;
  isConnected: boolean;
  isWebSocketConnected: boolean;
  connectionError: string | null;
  isTransferring: boolean;
  progress: number;
  error: string | null;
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
  sentChunks: Set<number>;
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
type ResumeRequestCallback = (payload: { clientId: string; fileId: string; receivedChunks: number }) => void;
type ResumeAcceptCallback = (payload: { fileId: string; startChunk: number; totalChunks: number }) => void;
type ResumeRejectCallback = (payload: { fileId: string; reason: string }) => void;
type ProgressUpdateCallback = (fileId: string, receivedChunks: number) => void;

const CHANNEL_NAME = 'file-transfer';
const CHUNK_SIZE = FILE_CHUNK_SIZE;
const SPEED_WINDOW_MS = 2000; // 速度计算滑动窗口 2 秒
const SPEED_REPORT_INTERVAL_MS = 1000; // 速度上报最小间隔 1 秒
const BUFFER_HIGH_WATER = 8 * 1024 * 1024; // 8MB — 发送背压阈值，减少频繁等待
const PROGRESS_LOG_INTERVAL = 200; // 每 200 个块打印一次日志，避免主线程日志开销
const PROGRESS_EMIT_INTERVAL_MS = 200; // 进度事件最小上报间隔
const PROGRESS_EMIT_MIN_DELTA = 0.2; // 进度至少变化 0.2% 才上报一次

// === 接收方驱动的流量控制 ===
// 防止发送方以网速推数据，而接收方磁盘写入跟不上导致内存爆炸
const FLOW_CONTROL_WINDOW_NORMAL = 256;  // 普通传输最多领先 64MB
const FLOW_CONTROL_WINDOW_RESUME = 512;  // 恢复传输最多领先 128MB
const FLOW_ACK_INTERVAL_NORMAL = 64;     // 普通传输每 16MB ACK 一次
const FLOW_ACK_INTERVAL_RESUME = 128;    // 恢复传输每 32MB ACK 一次
const FLOW_ACK_WAIT_TIMEOUT_MS = 15000; // 最长等待 ACK 15 秒，超时视为链路异常
const STREAM_COMMIT_INTERVAL = 256; // 每 256 个块（64MB）提交一次 checkpoint，平衡吞吐与恢复精度
const STREAM_COMMIT_INTERVAL_RESUME = 512; // 恢复传输用更低频 checkpoint，降低 close/reopen 抖动
const ACTIVE_TRANSFER_STALE_MS = 4000; // 发送侧活跃传输超过该时间无进展，视为僵尸传输
const CONTROL_RETRY_DELAY_MS = 250; // 控制消息重试间隔
const CONTROL_MAX_RETRY = 20; // 控制消息最多重试次数
const CONTROL_BUFFER_DRAIN_THRESHOLD = 1024 * 1024; // 控制消息发送前等待缓冲区降到 1MB
const FILE_COMPLETION_ACK_TIMEOUT_MS = 30_000;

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
    receivedFiles: [],
  });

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
    commitInterval: number;     // 该文件使用的 checkpoint 间隔
    flowAckInterval: number;    // 该文件使用的 ACK 间隔
    writeChain: Promise<void>;  // 流式写入链：保证串行写入 + 背压控制
    writeError: Error | null;
    completionPending: boolean;
  }>>(new Map());
  const activeMemoryReceiveFile = useRef<string | null>(null);
  const completedReceipts = useRef<Map<string, {
    ack: FileCompleteAckPayload;
    transportEpoch: number;
    state: FileReceiveTransferState;
  }>>(new Map());
  const incomingDataChain = useRef<Promise<void>>(Promise.resolve());

  // 预注册的流写入器（在请求文件前由 UI 层通过 showSaveFilePicker 创建）
  const pendingStreamWriters = useRef<Map<string, {
    writer: FileSystemWritableFileStream;
    handle?: FileSystemFileHandle;
  }>>(new Map());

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
    resolve: (state: FileSendTransferState) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
    epochTimer: ReturnType<typeof setInterval>;
  }>>(new Map());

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
  const pendingControlMessages = useRef<Map<string, any>>(new Map());
  const controlRetryTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const controlRetryAttempts = useRef<Map<string, number>>(new Map());

  // 接收文件进度跟踪
  const receiveProgress = useRef<Map<string, FileReceiveProgress>>(new Map());
  const activeReceiveFile = useRef<string | null>(null);

  const updateState = useCallback((updates: Partial<FileTransferState>) => {
    setState(prev => ({ ...prev, ...updates }));
  }, []);

  const connectionRef = useRef(connection);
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

  // 清理控制消息重试定时器
  useEffect(() => {
    const retryTimers = controlRetryTimers.current;
    const retryAttempts = controlRetryAttempts.current;
    const pendingMessages = pendingControlMessages.current;
    const outgoingFlow = flowControl.current;
    const outgoingCompletion = completionWaiters.current;
    const receipts = completedReceipts.current;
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
      receipts.clear();
      activeMemoryReceiveFile.current = null;
    };
  }, [rejectOutgoingTransfer]);

  useEffect(() => {
    if (connection.isConnected || activeOutgoingTransfers.current.size === 0) return;
    for (const fileId of activeOutgoingTransfers.current) {
      rejectOutgoingTransfer(fileId, new Error('连接已断开，文件可稍后恢复传输'));
    }
  }, [connection.isConnected, rejectOutgoingTransfer]);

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

      const conn = connectionRef.current;
      if (conn.getChannelState() === 'open') {
        await conn.waitForBufferDrain(CONTROL_BUFFER_DRAIN_THRESHOLD);
      }

      const latestMessage = pendingControlMessages.current.get(key);
      if (!latestMessage) {
        clearControlRetry(key, true);
        return;
      }

      const sent = conn.sendMessage(latestMessage, CHANNEL_NAME);
      if (sent) {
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

  const sendControlMessageWithRetry = useCallback((key: string, message: any): boolean => {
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

  const sendReceiveFailure = useCallback((
    fileId: string,
    reason: string,
    protocolState?: FileReceiveTransferState,
    expectedEpoch?: number,
    generation?: string,
  ) => {
    const payload = {
      fileId,
      generation: generation ?? protocolState?.generation ?? 'unknown',
      success: false,
      error: reason,
      committedChunks: protocolState?.committedChunks ?? 0,
      committedBytes: protocolState?.committedBytes ?? 0,
      integrityHash: protocolState?.integrityHash ?? ZERO_INTEGRITY_HASH,
    };
    connectionRef.current.sendMessage({ type: 'file-complete-ack', payload }, CHANNEL_NAME, expectedEpoch);
  }, []);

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
        connectionRef.current.sendMessage(
          { type: 'file-complete-ack', payload: completed.ack },
          CHANNEL_NAME,
          completed.transportEpoch,
        );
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

    try {
      if (connectionRef.current.transportEpoch !== fileInfo.transportEpoch) {
        throw new Error('传输通道已切换，请从接收端已确认的断点恢复');
      }
      const completedState = validateReceiveCompletion(fileInfo.protocolState, completionPayload);
      await fileInfo.writeChain;
      if (fileInfo.writeError) throw fileInfo.writeError;

      let resultFile: File;
      let streamed = false;
      if (fileInfo.streamWriter) {
        const finalWriter = fileInfo.streamWriter;
        await finalWriter.truncate(fileInfo.metadata.size);
        await finalWriter.close();
        fileInfo.streamWriter = undefined;
        fileInfo.committedChunks = fileInfo.metadata.totalChunks;
        progressUpdateCallbacks.current.forEach(cb => cb(fileId, fileInfo.metadata.totalChunks));
        resultFile = new File([], fileInfo.metadata.name, { type: fileInfo.metadata.type });
        streamed = true;
      } else {
        const blob = new Blob(fileInfo.chunks, { type: fileInfo.metadata.type });
        if (blob.size !== fileInfo.metadata.size) {
          throw new Error(`内存文件字节数不匹配: ${blob.size}/${fileInfo.metadata.size}`);
        }
        resultFile = new File([blob], fileInfo.metadata.name, { type: fileInfo.metadata.type });
      }

      fileInfo.protocolState = completedState;
      const ack: FileCompleteAckPayload = {
        fileId,
        generation: completedState.generation,
        success: true,
        committedChunks: completedState.committedChunks,
        committedBytes: completedState.committedBytes,
        integrityHash: completedState.integrityHash,
      };
      completedReceipts.current.set(fileId, {
        ack,
        transportEpoch: fileInfo.transportEpoch,
        state: completedState,
      });
      connectionRef.current.sendMessage(
        { type: 'file-complete-ack', payload: ack },
        CHANNEL_NAME,
        fileInfo.transportEpoch,
      );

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
      receivingFiles.current.delete(fileId);
      receiveProgress.current.delete(fileId);
      if (activeReceiveFile.current === fileId) activeReceiveFile.current = null;
      if (activeMemoryReceiveFile.current === fileId) activeMemoryReceiveFile.current = null;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.error('文件接收失败:', fileInfo.metadata.name, error);
      fileInfo.completionPending = false;
      sendReceiveFailure(
        fileId,
        reason,
        fileInfo.protocolState,
        fileInfo.transportEpoch,
        requestedGeneration,
      );
      updateState({ isTransferring: false, error: `文件接收失败: ${reason}` });
    }
  }, [sendReceiveFailure, updateState]);

  // 消息处理器
  const handleMessage = useCallback((message: any) => {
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
        try {
          const metadata = validateFileMetadata(message.payload);
          const completed = completedReceipts.current.get(metadata.id);
          if (completed) {
            const isCompletionOnlyRetry = metadata.resume
              && metadata.startChunk === metadata.totalChunks
              && metadata.size === completed.state.metadata.size
              && metadata.name === completed.state.metadata.name
              && metadata.type === completed.state.metadata.type
              && metadata.totalChunks === completed.state.metadata.totalChunks
              && metadata.startIntegrityHash === completed.state.integrityHash;
            if (isCompletionOnlyRetry) {
              const retryState = createReceiveTransferState(metadata, {
                streaming: true,
                activeMemoryFileId: activeMemoryReceiveFile.current,
                generation: message.payload.generation,
              });
              completedReceipts.current.set(metadata.id, {
                transportEpoch: connectionRef.current.transportEpoch,
                state: { ...retryState, completionAccepted: true },
                ack: {
                  fileId: metadata.id,
                  generation: retryState.generation,
                  success: true,
                  committedChunks: retryState.committedChunks,
                  committedBytes: retryState.committedBytes,
                  integrityHash: retryState.integrityHash,
                },
              });
              break;
            }
            throw new Error('该文件 ID 已完成，不能复用于另一份文件');
          }
          const existingFile = receivingFiles.current.get(metadata.id);
          if (existingFile && !existingFile.writeError) {
            if (!metadata.resume) {
              throw new Error('同一文件已有活跃接收任务');
            }
            if (existingFile.streamWriter) {
              void existingFile.streamWriter.close().catch(closeError => {
                console.warn('[断点续传] 关闭旧写入流失败:', closeError);
              });
            }
            receivingFiles.current.delete(metadata.id);
            if (activeMemoryReceiveFile.current === metadata.id) activeMemoryReceiveFile.current = null;
          }

          const preRegisteredWriter = pendingStreamWriters.current.get(metadata.id);
          const streaming = Boolean(preRegisteredWriter?.writer);
          const protocolState = createReceiveTransferState(metadata, {
            streaming,
            activeMemoryFileId: activeMemoryReceiveFile.current,
            generation: message.payload.generation,
          });
          if (preRegisteredWriter) {
            pendingStreamWriters.current.delete(metadata.id);
            console.log('使用流式写入模式（直接写入磁盘）:', metadata.name);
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
            streamWriter: preRegisteredWriter?.writer,
            streamHandle: preRegisteredWriter?.handle,
            committedChunks: protocolState.committedChunks,
            commitInterval: metadata.resume ? STREAM_COMMIT_INTERVAL_RESUME : STREAM_COMMIT_INTERVAL,
            flowAckInterval: metadata.resume ? FLOW_ACK_INTERVAL_RESUME : FLOW_ACK_INTERVAL_NORMAL,
            writeChain: Promise.resolve(),
            writeError: null,
            completionPending: false,
          });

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
          if (fileId) sendReceiveFailure(fileId, `文件元数据无效: ${reason}`, undefined, undefined, generation);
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
        incomingDataChain.current = incomingDataChain.current
          .then(() => finalizeReceive(fileId, message.payload))
          .catch(error => {
            console.error('处理文件完成消息失败:', error);
          });
        break;
      }

      case 'file-complete-ack': {
        const fileId = typeof message.payload?.fileId === 'string' ? message.payload.fileId : '';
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
          completion.resolve(completedState);
        } catch (error) {
          const ackError = error instanceof Error ? error : new Error(String(error));
          rejectOutgoingTransfer(fileId, ackError);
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

      case 'file-chunk-info': {
        const fileId = typeof message.payload?.fileId === 'string' ? message.payload.fileId : '';
        if (fileId) {
          connectionRef.current.sendMessage({
            type: 'file-error',
            payload: { fileId, error: '协议版本不兼容：不接受旧版分离文件块' },
          }, CHANNEL_NAME);
          }
        break;
      }

      case 'file-list':
        console.log('收到文件列表:', message.payload);
        fileListCallbacks.current.forEach(cb => cb(message.payload));
        break;

      case 'folder-list':
        folderListCallbacks.current.forEach(cb => cb(message.payload));
        break;

      case 'folder-list-request':
        folderListRequestedCallbacks.current.forEach(cb => cb());
        break;

      case 'transfer-kind':
        if (message.payload === 'file' || message.payload === 'folder') {
          transferKindCallbacks.current.forEach(cb => cb(message.payload));
        }
        break;

      case 'file-request':
        const { fileId: requestedFileId, fileName } = message.payload;
        console.log('收到文件请求:', fileName, requestedFileId);
        fileRequestedCallbacks.current.forEach(cb => cb(requestedFileId, fileName));
        break;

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
      case 'resume-request':
        // 发送方收到恢复请求
        const resumePayload = message.payload as { clientId: string; fileId: string; receivedChunks: number };
        console.log('[断点续传] 收到恢复请求:', resumePayload);
        resumeRequestCallbacks.current.forEach(cb => cb(resumePayload));
        break;

      case 'resume-accept':
        // 接收方收到恢复确认
        const acceptPayload = message.payload as { fileId: string; startChunk: number; totalChunks: number };
        console.log('[断点续传] 收到恢复确认:', acceptPayload);
        resumeAcceptCallbacks.current.forEach(cb => cb(acceptPayload));
        break;

      case 'resume-reject':
        // 接收方收到恢复拒绝
        const rejectPayload = message.payload as { fileId: string; reason: string };
        console.log('[断点续传] 收到恢复拒绝:', rejectPayload);
        resumeRejectCallbacks.current.forEach(cb => cb(rejectPayload));
        break;
    }
  }, [finalizeReceive, rejectOutgoingTransfer, sendReceiveFailure, updateState]);

  const processIncomingData = useCallback(async (data: ArrayBuffer) => {
    const frame = await decodeFileChunkFrame(data);
    const { fileId, chunkIndex } = frame.header;
    const fileInfo = receivingFiles.current.get(fileId);
    if (!fileInfo) throw new Error(`未找到文件 ${fileId} 的接收元数据`);
    if (fileInfo.writeError) throw fileInfo.writeError;
    if (connectionRef.current.transportEpoch !== fileInfo.transportEpoch) {
      throw new Error('传输通道已切换，请从已确认断点恢复');
    }

    const nextProtocolState = await commitReceivedChunk(fileInfo.protocolState, frame);
    const committedPayload = new Uint8Array(frame.payload.byteLength);
    committedPayload.set(frame.payload);
    const payloadBuffer = committedPayload.buffer;
    if (fileInfo.streamWriter) {
      const activeWriter = fileInfo.streamWriter;
      await activeWriter.write({
        type: 'write',
        position: chunkIndex * CHUNK_SIZE,
        data: payloadBuffer,
      });
      if (fileInfo.streamHandle && nextProtocolState.committedChunks % fileInfo.commitInterval === 0) {
        await activeWriter.close();
        fileInfo.streamWriter = await fileInfo.streamHandle.createWritable({ keepExistingData: true });
        fileInfo.committedChunks = nextProtocolState.committedChunks;
        progressUpdateCallbacks.current.forEach(cb => cb(fileId, fileInfo.committedChunks));
      } else if (!fileInfo.streamHandle) {
        fileInfo.committedChunks = nextProtocolState.committedChunks;
        progressUpdateCallbacks.current.forEach(cb => cb(fileId, fileInfo.committedChunks));
      }
    } else {
      fileInfo.chunks[chunkIndex] = payloadBuffer;
      fileInfo.committedChunks = nextProtocolState.committedChunks;
      progressUpdateCallbacks.current.forEach(cb => cb(fileId, fileInfo.committedChunks));
    }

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
          generation: fileInfo.protocolState.generation,
          committedChunks: nextProtocolState.committedChunks,
          committedBytes: nextProtocolState.committedBytes,
          integrityHash: nextProtocolState.integrityHash,
        },
      }, CHANNEL_NAME, fileInfo.transportEpoch);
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
  }, [updateState]);

  const handleData = useCallback((data: ArrayBuffer) => {
    const task = incomingDataChain.current.then(() => processIncomingData(data));
    incomingDataChain.current = task.catch(error => {
      const receiveError = error instanceof Error ? error : new Error(String(error));
      console.error('拒绝文件数据帧:', receiveError);
      updateState({ error: `文件数据校验失败: ${receiveError.message}`, isTransferring: false });
      const activeFileId = activeReceiveFile.current;
      if (activeFileId) {
        const fileInfo = receivingFiles.current.get(activeFileId);
        if (fileInfo) {
          fileInfo.writeError = receiveError;
          connectionRef.current.sendMessage({
            type: 'file-error',
            payload: {
              fileId: activeFileId,
              generation: fileInfo.protocolState.generation,
              error: receiveError.message,
            },
          }, CHANNEL_NAME, fileInfo.transportEpoch);
        }
      }
    });
  }, [processIncomingData, updateState]);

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
    // 同步连接状态
    updateState({
      isConnecting: connection.isConnecting,
      isConnected: connection.isConnected,
      isWebSocketConnected: connection.isWebSocketConnected,
      connectionError: connection.error
    });
  }, [connection.isConnecting, connection.isConnected, connection.isWebSocketConnected, connection.error, updateState]);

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

  const calculateIntegrityAtChunk = useCallback(async (file: File, endChunk: number) => {
    let integrityHash = ZERO_INTEGRITY_HASH;
    for (let chunkIndex = 0; chunkIndex < endChunk; chunkIndex++) {
      const start = chunkIndex * CHUNK_SIZE;
      const bytes = await file.slice(start, Math.min(start + CHUNK_SIZE, file.size)).arrayBuffer();
      integrityHash = await advanceIntegrityHash(integrityHash, await sha256Hex(bytes));
    }
    return integrityHash;
  }, []);

  const sendFileGeneration = useCallback(async (
    file: File,
    fileId: string,
    startChunk: number,
    resume: boolean,
  ): Promise<boolean> => {
    const conn = connectionRef.current;
    if (conn.getChannelState() !== 'open') {
      updateState({ error: '连接未就绪' });
      return false;
    }
    if (activeOutgoingTransfers.current.has(fileId)) {
      updateState({ error: '该文件已有正在运行的发送任务' });
      return false;
    }

    const totalChunks = Math.ceil(file.size / CHUNK_SIZE);
    if (!Number.isInteger(startChunk) || startChunk < 0 || startChunk > totalChunks) {
      updateState({ error: '恢复位置非法' });
      return false;
    }

    activeOutgoingTransfers.current.add(fileId);
    const expectedEpoch = conn.transportEpoch;
    const generation = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const initialProgress = totalChunks > 0 ? Math.min(99.9, (startChunk / totalChunks) * 100) : 0;
    updateState({ isTransferring: true, progress: initialProgress, error: null });

    const nowInit = Date.now();
    const status: TransferStatus = {
      fileId,
      fileName: file.name,
      totalChunks,
      sentChunks: new Set(Array.from({ length: startChunk }, (_, index) => index)),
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
      const startIntegrityHash = await calculateIntegrityAtChunk(file, startChunk);
      const metadata: FileMetadataV2 = validateFileMetadata({
        protocolVersion: PROTOCOL_VERSION,
        id: fileId,
        name: file.name,
        size: file.size,
        type: file.type,
        chunkSize: CHUNK_SIZE,
        totalChunks,
        resume,
        startChunk,
        startIntegrityHash,
      });
      const initialSendState = createSendTransferState(metadata, expectedEpoch, generation);
      flowControl.current.set(fileId, {
        state: initialSendState,
        window: resume ? FLOW_CONTROL_WINDOW_RESUME : FLOW_CONTROL_WINDOW_NORMAL,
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

        const start = chunkIndex * CHUNK_SIZE;
        const bytes = await file.slice(start, Math.min(start + CHUNK_SIZE, file.size)).arrayBuffer();
        assertTransferEpoch(flow.state, connectionRef.current.transportEpoch);
        const chunkHash = await sha256Hex(bytes);
        const encodedFrame = await encodeFileChunkFrame({
          fileId,
          chunkIndex,
          totalChunks,
          byteLength: bytes.byteLength,
          chunkHash,
        }, bytes);
        const nextIntegrityHash = await advanceIntegrityHash(flow.state.integrityHash, chunkHash);
        const nextSentChunks = chunkIndex + 1;
        const nextSentBytes = flow.state.sentBytes + bytes.byteLength;
        const nextCheckpoints = new Map(flow.state.checkpoints);
        nextCheckpoints.set(nextSentChunks, { bytes: nextSentBytes, integrityHash: nextIntegrityHash });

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
        status.sentChunks.add(chunkIndex);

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
        completionWaiters.current.set(fileId, { generation, resolve, reject, timer, epochTimer });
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
      transferStatus.current.delete(fileId);
      flowControl.current.delete(fileId);
      sentFilesRef.current.delete(fileId);
      activeOutgoingTransfers.current.delete(fileId);
      return true;
    } catch (error) {
      const sendError = error instanceof Error ? error : new Error(String(error));
      console.error('安全发送文件失败:', sendError);
      rejectOutgoingTransfer(fileId, sendError);
      updateState({ error: sendError.message, isTransferring: false });
      transferStatus.current.delete(fileId);
      flowControl.current.delete(fileId);
      activeOutgoingTransfers.current.delete(fileId);
      return false;
    }
  }, [calculateIntegrityAtChunk, rejectOutgoingTransfer, updateState]);

  const sendFile = useCallback(async (file: File, fileId?: string): Promise<boolean> => {
    const actualFileId = fileId || `file_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
    return sendFileGeneration(file, actualFileId, 0, false);
  }, [sendFileGeneration]);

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

    // 如果数据通道已打开或者 P2P 已连接，就可以发送文件列表
    if (channelState === 'open' || peerConnected) {
      console.log('发送文件列表:', fileList);
      sendControlMessageWithRetry('file-list', {
        type: 'file-list',
        payload: fileList
      });
    } else {
      console.log('P2P连接未建立，等待连接后再发送文件列表');
      sendControlMessageWithRetry('file-list', {
        type: 'file-list',
        payload: fileList
      });
    }
  }, [sendControlMessageWithRetry]);

  const sendFolderList = useCallback((payload: FolderSyncPayload) => {
    const conn = connectionRef.current;
    const channelState = conn.getChannelState();
    const peerConnected = conn.isPeerConnected;
    if (channelState === 'open' || peerConnected) {
      sendControlMessageWithRetry('folder-list', { type: 'folder-list', payload });
    } else {
      sendControlMessageWithRetry('folder-list', { type: 'folder-list', payload });
    }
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

    const sent = conn.sendMessage({
      type: 'file-request',
      payload: { fileId, fileName }
    }, CHANNEL_NAME);
    if (!sent) throw new Error('文件请求发送失败，请检查连接后重试');
  }, []);

  // 注册流式写入器（在请求文件前由 UI 层调用）
  // 用于 File System Access API: 直接把接收到的数据写入磁盘
  const registerStreamWriter = useCallback((
    fileId: string,
    writer: FileSystemWritableFileStream,
    handle?: FileSystemFileHandle
  ) => {
    pendingStreamWriters.current.set(fileId, { writer, handle });
    console.log('注册流式写入器:', fileId);
  }, []);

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
    startChunk: number,
  ): Promise<boolean> => sendFileGeneration(file, fileId, startChunk, true), [sendFileGeneration]);

  // 发送方接受恢复请求
  const acceptResume = useCallback((fileId: string, startChunk: number) => {
    if (activeOutgoingTransfers.current.has(fileId)) {
      const status = transferStatus.current.get(fileId);
      const idleMs = status ? Date.now() - status.lastChunkTime : Infinity;
      if (idleMs >= ACTIVE_TRANSFER_STALE_MS) {
        console.warn('[断点续传] 检测到僵尸传输，释放 busy 状态并接管恢复:', {
          fileId,
          idleMs,
        });
        activeOutgoingTransfers.current.delete(fileId);
        transferStatus.current.delete(fileId);
        flowControl.current.delete(fileId);
      } else {
        console.warn('[断点续传] 发送端仍在处理该文件，拒绝本次恢复请求:', fileId);
        connectionRef.current.sendMessage({
          type: 'resume-reject',
          payload: { fileId, reason: '发送端繁忙，请稍后重试' }
        }, CHANNEL_NAME);
        return false;
      }
    }

    const sentFile = sentFilesRef.current.get(fileId);
    if (!sentFile) {
      console.error('[断点续传] 找不到已发送的文件:', fileId);
      connectionRef.current.sendMessage({
        type: 'resume-reject',
        payload: { fileId, reason: '文件已失效，无法恢复' }
      }, CHANNEL_NAME);
      return false;
    }

    const totalChunks = Math.ceil(sentFile.file.size / CHUNK_SIZE);
    if (!Number.isInteger(startChunk) || startChunk < 0 || startChunk > totalChunks) {
      console.error('[断点续传] 恢复块索引非法:', { fileId, startChunk, totalChunks });
      connectionRef.current.sendMessage({
        type: 'resume-reject',
        payload: { fileId, reason: '恢复位置非法' }
      }, CHANNEL_NAME);
      return false;
    }

    // 发送恢复确认
    const sent = connectionRef.current.sendMessage({
      type: 'resume-accept',
      payload: { fileId, startChunk, totalChunks }
    }, CHANNEL_NAME);

    if (sent) {
      console.log(`[断点续传] 发送恢复确认: ${fileId}, 从块 ${startChunk} 开始`);
      // 开始从 startChunk 发送
      void sendFileFromChunk(sentFile.file, fileId, startChunk).then(ok => {
        if (!ok) console.warn('[断点续传] 恢复发送未完成:', fileId);
      });
      return true;
    }

    return false;
  }, [sendFileFromChunk]);

  // 发送方拒绝恢复请求
  const rejectResume = useCallback((fileId: string, reason: string) => {
    const sent = connectionRef.current.sendMessage({
      type: 'resume-reject',
      payload: { fileId, reason }
    }, CHANNEL_NAME);

    if (sent) {
      console.log(`[断点续传] 发送恢复拒绝: ${fileId}, 原因: ${reason}`);
    }
  }, []);

  // 接收方请求恢复传输
  const requestResume = useCallback((fileId: string, receivedChunks: number) => {
    const clientId = localStorage.getItem('chuan-client-id') || '';
    const sent = connectionRef.current.sendMessage({
      type: 'resume-request',
      payload: { clientId, fileId, receivedChunks }
    }, CHANNEL_NAME);

    if (sent) {
      console.log(`[断点续传] 发送恢复请求: ${fileId}, 已接收块: ${receivedChunks}`);
    }
    return sent;
  }, []);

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

    // 回调注册
    onFileReceived,
    onFileRequested,
    onFileProgress,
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
  };
}
