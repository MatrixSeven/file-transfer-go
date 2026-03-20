import { useState, useCallback, useRef, useEffect } from 'react';
import type { WebRTCConnection } from '../connection/types';
import type { FileInfo, FolderSyncPayload } from '@/types';
import { reportAudit } from '@/lib/audit-report';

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
interface FileMetadata {
  id: string;
  name: string;
  size: number;
  type: string;
}

interface FileMetadataPayload extends FileMetadata {
  resume?: boolean;
  startChunk?: number;
}

// 文件块信息
// 文件块元信息
interface FileChunk {
  fileId: string;
  chunkIndex: number;
  totalChunks: number;
}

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
const CHUNK_SIZE = 256 * 1024; // 256KB — WebRTC DataChannel 单次发送上限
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
    metadata: FileMetadata;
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
  }>>(new Map());

  // 预注册的流写入器（在请求文件前由 UI 层通过 showSaveFilePicker 创建）
  const pendingStreamWriters = useRef<Map<string, {
    writer: FileSystemWritableFileStream;
    handle?: FileSystemFileHandle;
  }>>(new Map());

  // 发送端流量控制状态（接收 file-flow-ack 后唤醒发送循环）
  const flowControl = useRef<Map<string, {
    lastAcked: number;                // 接收方已处理到的块索引
    window: number;                   // 该文件发送窗口（块）
    waiters: Array<() => void>;       // 等待 ACK 的 resolve 回调
  }>>(new Map());

  // 当前期望的文件块队列（按消息顺序匹配后续二进制数据）
  const expectedChunks = useRef<FileChunk[]>([]);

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

  // 清理控制消息重试定时器
  useEffect(() => {
    return () => {
      controlRetryTimers.current.forEach(timer => clearTimeout(timer));
      controlRetryTimers.current.clear();
      controlRetryAttempts.current.clear();
      pendingControlMessages.current.clear();
    };
  }, []);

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

  // 消息处理器
  const handleMessage = useCallback((message: any) => {
    const msgType = message?.type;
    const isFileMessage = typeof msgType === 'string' && msgType.startsWith('file-');
    const isResumeMessage = typeof msgType === 'string' && msgType.startsWith('resume-');
    const isFolderMessage = msgType === 'folder-list' || msgType === 'folder-list-request';
    const isTransferKindMessage = msgType === 'transfer-kind';
    if (!isFileMessage && !isResumeMessage && !isFolderMessage && !isTransferKindMessage) return;

    if (message.type !== 'file-chunk-info' && message.type !== 'file-flow-ack') {
      console.log('文件传输收到消息:', message.type);
    }
    switch (message.type) {
      case 'file-metadata': {
        const payload = message.payload as FileMetadataPayload;
        const metadata: FileMetadata = {
          id: payload.id,
          name: payload.name,
          size: payload.size,
          type: payload.type,
        };
        console.log('开始接收文件:', metadata.name);

        const existingFile = receivingFiles.current.get(metadata.id);
        if (existingFile && !existingFile.writeError) {
          if (payload.resume === true) {
            console.warn('[断点续传] 检测到同文件恢复元数据，重置旧接收状态:', {
              fileId: metadata.id,
              fileName: metadata.name,
            });
            if (existingFile.streamWriter) {
              existingFile.streamWriter.close().catch(closeErr => {
                console.warn('[断点续传] 关闭旧写入流失败:', closeErr);
              });
            }
            receivingFiles.current.delete(metadata.id);
          } else {
            console.warn('[接收] 忽略重复文件元数据，避免并发覆盖写入:', {
              fileId: metadata.id,
              fileName: metadata.name,
            });
            break;
          }
        }

        // 检查是否有预注册的流写入器（File System Access API）
        const preRegisteredWriter = pendingStreamWriters.current.get(metadata.id);
        if (preRegisteredWriter) {
          pendingStreamWriters.current.delete(metadata.id);
          console.log('使用流式写入模式（直接写入磁盘）:', metadata.name);
        }

        const totalChunks = Math.ceil(metadata.size / CHUNK_SIZE);
        const requestedStartChunk = payload.resume === true ? Number(payload.startChunk) || 0 : 0;
        const boundedStartChunk = Math.min(Math.max(0, requestedStartChunk), totalChunks);
        const effectiveStartChunk = preRegisteredWriter?.writer ? boundedStartChunk : 0;
        const isResumeTransfer = requestedStartChunk > 0;
        const flowAckInterval = isResumeTransfer ? FLOW_ACK_INTERVAL_RESUME : FLOW_ACK_INTERVAL_NORMAL;
        if (requestedStartChunk > 0 && !preRegisteredWriter) {
          console.warn('[断点续传] 未提供流式写入器，回退为从头接收:', metadata.name);
        }
        if (effectiveStartChunk > 0) {
          console.log(`[断点续传] 恢复接收: ${metadata.name}, 从块 ${effectiveStartChunk}/${totalChunks} 开始`);
        }

        receivingFiles.current.set(metadata.id, {
          metadata,
          chunks: [],
          receivedChunks: effectiveStartChunk,
          nextChunkToEnqueue: effectiveStartChunk,
          processedChunks: effectiveStartChunk,
          streamWriter: preRegisteredWriter?.writer,
          streamHandle: preRegisteredWriter?.handle,
          committedChunks: effectiveStartChunk,
          commitInterval: requestedStartChunk > 0 ? STREAM_COMMIT_INTERVAL_RESUME : STREAM_COMMIT_INTERVAL,
          flowAckInterval,
          writeChain: Promise.resolve(),
          writeError: null,
        });
        expectedChunks.current = [];

        // 初始化接收进度跟踪
        const nowInit = Date.now();
        receiveProgress.current.set(metadata.id, {
          fileId: metadata.id,
          fileName: metadata.name,
          totalChunks,
          progress: totalChunks > 0 ? (effectiveStartChunk / totalChunks) * 100 : 0,
          fileSize: metadata.size,
          startTime: nowInit,
          lastChunkTime: nowInit,
          speedWindowBytes: 0,
          speedWindowStart: nowInit,
          lastReportedSpeed: 0,
          lastReportedEta: 0,
          lastSpeedReportTime: 0,
          lastProgressEmitTime: nowInit,
          lastProgressEmitProgress: totalChunks > 0 ? (effectiveStartChunk / totalChunks) * 100 : 0
        });

        // 设置当前活跃的接收文件
        activeReceiveFile.current = metadata.id;
        updateState({
          isTransferring: true,
          progress: totalChunks > 0 ? (effectiveStartChunk / totalChunks) * 100 : 0
        });
        break;
      }

      case 'file-chunk-info': {
        const chunkInfo = message.payload as FileChunk;
        expectedChunks.current.push(chunkInfo);
        if (chunkInfo.chunkIndex % PROGRESS_LOG_INTERVAL === 0 || chunkInfo.chunkIndex === chunkInfo.totalChunks - 1) {
          console.log('准备接收文件块:', chunkInfo);
        }
        break;
      }

      case 'file-complete':
        const { fileId } = message.payload;
        const fileInfo = receivingFiles.current.get(fileId);

        if (fileInfo) {
          const finishReceive = (resultFile: File, streamed: boolean) => {
            console.log('文件接收完成:', fileInfo.metadata.name, streamed ? '(流式写入磁盘)' : '(内存模式)');

            // 审计上报：文件接收完成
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
              progress: 100
            }));

            fileReceivedCallbacks.current.forEach(cb => cb({ id: fileId, file: resultFile, streamed }));
            receivingFiles.current.delete(fileId);
            receiveProgress.current.delete(fileId);

            if (activeReceiveFile.current === fileId) {
              activeReceiveFile.current = null;
            }
            expectedChunks.current = [];
          };

          const failReceive = (err: unknown) => {
            console.error('文件接收失败:', fileInfo.metadata.name, err);
            if (fileInfo.streamWriter) {
              fileInfo.streamWriter.close().catch(closeErr => {
                console.warn('关闭失败写入流时出错:', closeErr);
              });
            }
            updateState({
              isTransferring: false,
              error: `文件写入失败: ${fileInfo.metadata.name}`
            });
            receivingFiles.current.delete(fileId);
            receiveProgress.current.delete(fileId);
            if (activeReceiveFile.current === fileId) {
              activeReceiveFile.current = null;
            }
            expectedChunks.current = [];
          };

          if (fileInfo.streamWriter) {
            // 流式模式：等待所有待写入块全部落盘，然后关闭写入流
            const expectedTotalChunks = Math.ceil(fileInfo.metadata.size / CHUNK_SIZE);
            fileInfo.writeChain
              .then(async () => {
                if (fileInfo.writeError) {
                  throw fileInfo.writeError;
                }
                if (fileInfo.processedChunks < expectedTotalChunks) {
                  throw new Error(`文件块未完整写入: ${fileInfo.processedChunks}/${expectedTotalChunks}`);
                }
                const finalWriter = fileInfo.streamWriter;
                if (!finalWriter) {
                  throw new Error('文件写入流已丢失');
                }
                await finalWriter.truncate(fileInfo.metadata.size);
                await finalWriter.close();
                fileInfo.streamWriter = undefined;
                fileInfo.committedChunks = expectedTotalChunks;
                progressUpdateCallbacks.current.forEach(cb => cb(fileId, expectedTotalChunks));
              })
              .then(() => {
                const placeholderFile = new File([], fileInfo.metadata.name, { type: fileInfo.metadata.type });
                finishReceive(placeholderFile, true);
              })
              .catch(failReceive);
          } else {
            // 内存模式：合并块为 Blob
            const blob = new Blob(fileInfo.chunks, { type: fileInfo.metadata.type });
            const file = new File([blob], fileInfo.metadata.name, {
              type: fileInfo.metadata.type
            });
            finishReceive(file, false);
          }
        }
        break;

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
        // 接收方流控 ACK — 唤醒发送循环
        const { fileId: ackFileId, acked } = message.payload;
        const fcState = flowControl.current.get(ackFileId);
        if (fcState) {
          if (typeof acked === 'number' && acked > fcState.lastAcked) {
            fcState.lastAcked = acked;
            // 唤醒所有等待的发送者（通常只有 1 个）
            const waiters = fcState.waiters.splice(0);
            waiters.forEach(resolve => resolve());
          } else {
            console.warn('[流控] 忽略非单调 ACK:', { fileId: ackFileId, acked, lastAcked: fcState.lastAcked });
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
  }, [updateState]);

  // 处理文件块数据 — 流式接收，无 CRC32（SCTP 已保证完整性）
  const handleData = useCallback((data: ArrayBuffer) => {
    const expectedChunk = expectedChunks.current.shift();
    if (!expectedChunk) {
      console.warn('收到数据但没有对应的块信息');
      return;
    }

    const { fileId, chunkIndex } = expectedChunk;
    const fileInfo = receivingFiles.current.get(fileId);

    if (fileInfo) {
      if (fileInfo.streamWriter) {
        if (fileInfo.writeError) {
          console.warn('[流式写入] 已处于失败状态，忽略后续数据块', { fileId, chunkIndex });
          return;
        }

        if (chunkIndex < fileInfo.nextChunkToEnqueue) {
          console.warn('[流式写入] 忽略重复块', {
            fileId,
            chunkIndex,
            nextChunkToEnqueue: fileInfo.nextChunkToEnqueue
          });
          return;
        }

        if (chunkIndex > fileInfo.nextChunkToEnqueue) {
          const outOfOrderErr = new Error(`收到乱序块: 期望 ${fileInfo.nextChunkToEnqueue}, 实际 ${chunkIndex}`);
          fileInfo.writeError = outOfOrderErr;
          console.error('[流式写入] 块顺序异常:', {
            fileId,
            expected: fileInfo.nextChunkToEnqueue,
            actual: chunkIndex
          });
          updateState({
            error: `文件块顺序异常: ${fileInfo.metadata.name}`,
            isTransferring: false
          });
          return;
        }

        // 块顺序正确，先推进入队游标，避免和异步落盘进度产生竞争
        fileInfo.nextChunkToEnqueue++;
        fileInfo.receivedChunks = fileInfo.nextChunkToEnqueue;

        // 流式模式：串行写入磁盘，前一个 write 完成后才开始下一个
        const currentFileId = fileId;
        const writePosition = chunkIndex * CHUNK_SIZE;
        fileInfo.writeChain = fileInfo.writeChain
          .then(async () => {
            const activeWriter = fileInfo.streamWriter;
            if (!activeWriter) {
              throw new Error('流式写入器不可用');
            }

            await activeWriter.write({ type: 'write', position: writePosition, data });

            // 写入磁盘完成后，更新已处理计数并发送流控 ACK
            fileInfo.processedChunks++;

            // 只有 checkpoint 成功后，才把进度持久化到断点续传记录
            if (fileInfo.streamHandle && fileInfo.processedChunks % fileInfo.commitInterval === 0) {
              await activeWriter.close();
              fileInfo.streamWriter = await fileInfo.streamHandle.createWritable({ keepExistingData: true });
              fileInfo.committedChunks = fileInfo.processedChunks;
              progressUpdateCallbacks.current.forEach(cb => cb(currentFileId, fileInfo.committedChunks));
            } else if (!fileInfo.streamHandle) {
              // 兼容未提供句柄的回退路径：无法做强一致 checkpoint，只能沿用块级进度
              fileInfo.committedChunks = fileInfo.processedChunks;
              progressUpdateCallbacks.current.forEach(cb => cb(currentFileId, fileInfo.committedChunks));
            }

            if (fileInfo.processedChunks % fileInfo.flowAckInterval === 0) {
              connectionRef.current.sendMessage({
                type: 'file-flow-ack',
                payload: { fileId: currentFileId, acked: fileInfo.processedChunks }
              }, CHANNEL_NAME);
            }
          })
          .catch(err => {
            const writeErr = err instanceof Error ? err : new Error(String(err));
            fileInfo.writeError = writeErr;
            console.error('流式写入失败:', writeErr);
          });
      } else {
        // 内存模式：保存到缓存
        const alreadyReceived = fileInfo.chunks[chunkIndex] !== undefined;
        fileInfo.chunks[chunkIndex] = data;
        if (!alreadyReceived) {
          fileInfo.receivedChunks++;
          // 内存模式也发送流控 ACK，避免发送方过快导致 GC 压力
          fileInfo.processedChunks++;
          progressUpdateCallbacks.current.forEach(cb => cb(fileId, fileInfo.processedChunks));
          if (fileInfo.processedChunks % fileInfo.flowAckInterval === 0) {
            connectionRef.current.sendMessage({
              type: 'file-flow-ack',
              payload: { fileId, acked: fileInfo.processedChunks }
            }, CHANNEL_NAME);
          }
        }
      }

      // 更新接收进度跟踪
      const progressInfo = receiveProgress.current.get(fileId);
      if (progressInfo) {
        progressInfo.progress = progressInfo.totalChunks > 0 ?
          (fileInfo.receivedChunks / progressInfo.totalChunks) * 100 : 0;

        // 滑动窗口累计字节
        const now = Date.now();
        progressInfo.speedWindowBytes += data.byteLength;
        progressInfo.lastChunkTime = now;

        const windowElapsed = now - progressInfo.speedWindowStart;

        if (windowElapsed >= SPEED_WINDOW_MS && windowElapsed > 0) {
          const speedBps = (progressInfo.speedWindowBytes / windowElapsed) * 1000;
          const receivedBytes = fileInfo.receivedChunks * CHUNK_SIZE;
          const remainingBytes = Math.max(0, progressInfo.fileSize - receivedBytes);
          const eta = speedBps > 0 ? remainingBytes / speedBps : 0;
          progressInfo.speedWindowBytes = 0;
          progressInfo.speedWindowStart = now;
          progressInfo.lastReportedSpeed = speedBps;
          progressInfo.lastReportedEta = Math.max(0, eta);
        }

        // 节流上报
        const timeSinceLastReport = now - progressInfo.lastSpeedReportTime;
        const reportSpeed = timeSinceLastReport >= SPEED_REPORT_INTERVAL_MS;
        const timeSinceLastProgressEmit = now - progressInfo.lastProgressEmitTime;
        const progressDelta = progressInfo.progress - progressInfo.lastProgressEmitProgress;
        const emitProgress = progressInfo.progress >= 100
          || timeSinceLastProgressEmit >= PROGRESS_EMIT_INTERVAL_MS
          || progressDelta >= PROGRESS_EMIT_MIN_DELTA;
        const shouldEmit = emitProgress || reportSpeed;

        // 只有当这个文件是当前活跃文件且需要刷新时才更新全局进度
        if (activeReceiveFile.current === fileId && emitProgress) {
          updateState({ progress: progressInfo.progress });
        }

        if (shouldEmit) {
          fileProgressCallbacks.current.forEach(cb => cb({
            fileId: fileId,
            fileName: progressInfo.fileName,
            progress: progressInfo.progress,
            speed: reportSpeed ? progressInfo.lastReportedSpeed : undefined,
            eta: reportSpeed ? progressInfo.lastReportedEta : undefined,
            receivedChunks: fileInfo.receivedChunks,
            totalChunks: progressInfo.totalChunks,
          }));
        }

        if (reportSpeed) {
          progressInfo.lastSpeedReportTime = now;
        }
        if (emitProgress) {
          progressInfo.lastProgressEmitTime = now;
          progressInfo.lastProgressEmitProgress = progressInfo.progress;
        }

        // 稀疏日志
        if (fileInfo.receivedChunks % PROGRESS_LOG_INTERVAL === 0) {
          console.log(`接收 ${progressInfo.fileName}: ${progressInfo.progress.toFixed(1)}%`);
        }
      }

    }
  }, [updateState]);

  useEffect(() => {
    // 使用共享连接的注册方式
    const unregisterMessage = connectionRef.current.registerMessageHandler(CHANNEL_NAME, handleMessage);
    const unregisterData = connectionRef.current.registerDataHandler(CHANNEL_NAME, handleData);

    return () => {
      unregisterMessage();
      unregisterData();
    };
  }, []); // 只依赖 connection 对象，不依赖处理函数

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

  // 安全发送文件 — 流式传输 + bufferedAmount 背压控制
  // DataChannel ordered+reliable 模式下 SCTP 保证按序可靠交付，无需逐块 ACK
  const sendFileSecure = useCallback(async (file: File, fileId?: string) => {
    // 始终从 ref 取最新引用，避免闭包捕获旧 connection 对象
    const conn = connectionRef.current;
    if (conn.getChannelState() !== 'open') {
      updateState({ error: '连接未就绪' });
      return;
    }

    const actualFileId = fileId || `file_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    if (activeOutgoingTransfers.current.has(actualFileId)) {
      console.warn('[发送] 文件已在传输中，忽略重复发送请求:', actualFileId);
      return;
    }
    activeOutgoingTransfers.current.add(actualFileId);
    const totalChunks = Math.ceil(file.size / CHUNK_SIZE);

    console.log('开始安全发送文件:', file.name, '文件ID:', actualFileId, '总块数:', totalChunks);

    updateState({ isTransferring: true, progress: 0, error: null });

    // 初始化传输状态
    const nowInit = Date.now();
    const status: TransferStatus = {
      fileId: actualFileId,
      fileName: file.name,
      totalChunks,
      sentChunks: new Set(),
      lastChunkTime: nowInit,
      speedWindowBytes: 0,
      speedWindowStart: nowInit,
      lastReportedSpeed: 0,
      lastReportedEta: 0,
      lastSpeedReportTime: 0,
      lastProgressEmitTime: nowInit,
      lastProgressEmitProgress: 0
    };
    transferStatus.current.set(actualFileId, status);

    // 初始化流量控制状态
    flowControl.current.set(actualFileId, {
      lastAcked: 0,
      window: FLOW_CONTROL_WINDOW_NORMAL,
      waiters: [],
    });

    // 等待接收方流控 ACK（返回的 Promise 在 ACK 到达后 resolve）
    const waitForFlowAck = (): Promise<void> => {
      return new Promise(resolve => {
        const fc = flowControl.current.get(actualFileId);
        if (fc) {
          const waiter = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            const state = flowControl.current.get(actualFileId);
            if (state) {
              state.waiters = state.waiters.filter(w => w !== waiter);
            }
            resolve();
          }, 1000);
          fc.waiters.push(waiter);
        } else {
          resolve();
        }
      });
    };

    try {
      // 1. 发送文件元数据（检查返回值，失败则立即中止）
      const metaSent = conn.sendMessage({
        type: 'file-metadata',
        payload: {
          id: actualFileId,
          name: file.name,
          size: file.size,
          type: file.type
        }
      }, CHANNEL_NAME);

      if (!metaSent) {
        throw new Error('数据通道不可用，无法发送文件元数据');
      }

      // 2. 流式分块发送 — 双重背压控制：DataChannel 缓冲 + 接收方流控 ACK
      for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
        // 检查数据通道状态（每次迭代从最新 ref 取）
        const channelState = connectionRef.current.getChannelState();
        if (channelState === 'closed') {
          throw new Error('数据通道已关闭');
        }

        // 背压控制 1：等待 DataChannel 缓冲区排空到阈值以下
        await connectionRef.current.waitForBufferDrain(BUFFER_HIGH_WATER);

        // 背压控制 2：接收方流控 — 不能领先接收方太多块
        // 接收方按文件级 ACK 周期反馈，发送方窗口按文件场景（普通/恢复）调整
        let fc = flowControl.current.get(actualFileId);
        const waitStart = Date.now();
        while (fc && (chunkIndex + 1 - fc.lastAcked) >= fc.window) {
          await waitForFlowAck();
          const stateNow = connectionRef.current.getChannelState();
          if (stateNow === 'closed') {
            throw new Error('数据通道已关闭');
          }
          if (Date.now() - waitStart > FLOW_ACK_WAIT_TIMEOUT_MS) {
            throw new Error('等待接收方 ACK 超时');
          }
          fc = flowControl.current.get(actualFileId);
        }

        const start = chunkIndex * CHUNK_SIZE;
        const end = Math.min(start + CHUNK_SIZE, file.size);
        const chunk = file.slice(start, end);
        const arrayBuffer = await chunk.arrayBuffer();

        // 发送块信息（不含校验和 — SCTP 层保证完整性）
        const chunkInfoSent = connectionRef.current.sendMessage({
          type: 'file-chunk-info',
          payload: {
            fileId: actualFileId,
            chunkIndex,
            totalChunks
          }
        }, CHANNEL_NAME);

        if (!chunkInfoSent) {
          throw new Error('发送块信息失败，数据通道已不可用');
        }

        // 发送块数据
        const dataSent = connectionRef.current.sendData(arrayBuffer);
        if (!dataSent) {
          throw new Error('发送文件数据失败，数据通道已不可用');
        }

        // 标记已发送
        status.sentChunks.add(chunkIndex);

        // 滑动窗口测速
        const now = Date.now();
        status.speedWindowBytes += arrayBuffer.byteLength;
        const windowElapsed = now - status.speedWindowStart;

        if (windowElapsed >= SPEED_WINDOW_MS && windowElapsed > 0) {
          const speedBps = (status.speedWindowBytes / windowElapsed) * 1000;
          status.lastReportedSpeed = speedBps;
          const remainingBytes = Math.max(0, file.size - (chunkIndex + 1) * CHUNK_SIZE);
          status.lastReportedEta = speedBps > 0 ? Math.max(0, remainingBytes / speedBps) : 0;
          status.speedWindowBytes = 0;
          status.speedWindowStart = now;
        }
        status.lastChunkTime = now;

        // 更新进度（节流）
        const progress = ((chunkIndex + 1) / totalChunks) * 100;
        const timeSinceLastReport = now - status.lastSpeedReportTime;
        const reportSpeed = timeSinceLastReport >= SPEED_REPORT_INTERVAL_MS;
        const timeSinceLastProgressEmit = now - status.lastProgressEmitTime;
        const progressDelta = progress - status.lastProgressEmitProgress;
        const emitProgress = progress >= 100
          || timeSinceLastProgressEmit >= PROGRESS_EMIT_INTERVAL_MS
          || progressDelta >= PROGRESS_EMIT_MIN_DELTA;
        const shouldEmit = emitProgress || reportSpeed;

        if (emitProgress) {
          updateState({ progress });
        }
        if (shouldEmit) {
          fileProgressCallbacks.current.forEach(cb => cb({
            fileId: actualFileId,
            fileName: file.name,
            progress,
            speed: reportSpeed ? status.lastReportedSpeed : undefined,
            eta: reportSpeed ? status.lastReportedEta : undefined,
            receivedChunks: chunkIndex + 1,
            totalChunks,
          }));
        }

        if (reportSpeed) {
          status.lastSpeedReportTime = now;
        }
        if (emitProgress) {
          status.lastProgressEmitTime = now;
          status.lastProgressEmitProgress = progress;
        }

        // 稀疏日志
        if (emitProgress && (chunkIndex % PROGRESS_LOG_INTERVAL === 0 || chunkIndex === totalChunks - 1)) {
          console.log(`发送进度 ${chunkIndex + 1}/${totalChunks} (${progress.toFixed(1)}%)`);
        }
      }

      // 3. 等待缓冲区完全排空，确保所有数据已发出
      await connectionRef.current.waitForBufferDrain(0);

      // 4. 发送完成信号
      connectionRef.current.sendMessage({
        type: 'file-complete',
        payload: { fileId: actualFileId }
      }, CHANNEL_NAME);

      updateState({ isTransferring: false, progress: 100 });
      const totalTime = (Date.now() - status.speedWindowStart) / 1000 || 1;
      console.log(`文件发送完成: ${file.name}, 平均速度: ${(file.size / 1024 / totalTime).toFixed(0)} KB/s`);

      // 审计上报：文件发送完成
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

      transferStatus.current.delete(actualFileId);
      flowControl.current.delete(actualFileId);
      activeOutgoingTransfers.current.delete(actualFileId);

    } catch (error) {
      console.error('安全发送文件失败:', error);
      updateState({
        error: error instanceof Error ? error.message : '发送失败',
        isTransferring: false
      });
      transferStatus.current.delete(actualFileId);
      flowControl.current.delete(actualFileId);
      activeOutgoingTransfers.current.delete(actualFileId);
    }
  }, [updateState]);

  // 保持原有的 sendFile 方法用于向后兼容
  const sendFile = useCallback(async (file: File, fileId?: string) => {
    // 默认使用新的安全发送方法
    return sendFileSecure(file, fileId);
  }, [sendFileSecure]);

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

    conn.sendMessage({
      type: 'file-request',
      payload: { fileId, fileName }
    }, CHANNEL_NAME);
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
  const sendFileFromChunk = useCallback(async (file: File, fileId: string, startChunk: number) => {
    const conn = connectionRef.current;
    if (conn.getChannelState() !== 'open') {
      console.error('[断点续传] 数据通道未就绪');
      return false;
    }
    if (activeOutgoingTransfers.current.has(fileId)) {
      console.warn('[断点续传] 文件已在传输中，忽略重复续传请求:', fileId);
      return false;
    }
    activeOutgoingTransfers.current.add(fileId);

    const totalChunks = Math.ceil(file.size / CHUNK_SIZE);

    if (startChunk >= totalChunks) {
      console.error('[断点续传] 起始块超出范围');
      activeOutgoingTransfers.current.delete(fileId);
      return false;
    }

    console.log(`[断点续传] 从块 ${startChunk} 开始发送: ${file.name}`);

    updateState({ isTransferring: true, progress: (startChunk / totalChunks) * 100, error: null });

    // 初始化传输状态（从 startChunk 开始）
    const nowInit = Date.now();
    const status: TransferStatus = {
      fileId,
      fileName: file.name,
      totalChunks,
      sentChunks: new Set(),
      lastChunkTime: nowInit,
      speedWindowBytes: 0,
      speedWindowStart: nowInit,
      lastReportedSpeed: 0,
      lastReportedEta: 0,
      lastSpeedReportTime: 0,
      lastProgressEmitTime: nowInit,
      lastProgressEmitProgress: (startChunk / totalChunks) * 100
    };
    // 标记已发送的块
    for (let i = 0; i < startChunk; i++) {
      status.sentChunks.add(i);
    }
    transferStatus.current.set(fileId, status);

    // 初始化流量控制状态
    flowControl.current.set(fileId, {
      lastAcked: startChunk,
      window: startChunk > 0 ? FLOW_CONTROL_WINDOW_RESUME : FLOW_CONTROL_WINDOW_NORMAL,
      waiters: [],
    });

    const waitForFlowAck = (): Promise<void> => {
      return new Promise(resolve => {
        const fc = flowControl.current.get(fileId);
        if (fc) {
          const waiter = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            const state = flowControl.current.get(fileId);
            if (state) {
              state.waiters = state.waiters.filter(w => w !== waiter);
            }
            resolve();
          }, 1000);
          fc.waiters.push(waiter);
        } else {
          resolve();
        }
      });
    };

    try {
      // 1. 发送文件元数据（告知接收方这是恢复传输）
      const metaSent = conn.sendMessage({
        type: 'file-metadata',
        payload: {
          id: fileId,
          name: file.name,
          size: file.size,
          type: file.type,
          resume: true,
          startChunk,
        }
      }, CHANNEL_NAME);

      if (!metaSent) {
        throw new Error('数据通道不可用');
      }

      // 2. 从 startChunk 开始发送
      for (let chunkIndex = startChunk; chunkIndex < totalChunks; chunkIndex++) {
        const channelState = connectionRef.current.getChannelState();
        if (channelState === 'closed') {
          throw new Error('数据通道已关闭');
        }

        await connectionRef.current.waitForBufferDrain(BUFFER_HIGH_WATER);

        let fc = flowControl.current.get(fileId);
        const waitStart = Date.now();
        while (fc && (chunkIndex + 1 - fc.lastAcked) >= fc.window) {
          await waitForFlowAck();
          const stateNow = connectionRef.current.getChannelState();
          if (stateNow === 'closed') {
            throw new Error('数据通道已关闭');
          }
          if (Date.now() - waitStart > FLOW_ACK_WAIT_TIMEOUT_MS) {
            throw new Error('等待接收方 ACK 超时');
          }
          fc = flowControl.current.get(fileId);
        }

        const start = chunkIndex * CHUNK_SIZE;
        const end = Math.min(start + CHUNK_SIZE, file.size);
        const chunk = file.slice(start, end);
        const arrayBuffer = await chunk.arrayBuffer();

        const chunkInfoSent = connectionRef.current.sendMessage({
          type: 'file-chunk-info',
          payload: { fileId, chunkIndex, totalChunks }
        }, CHANNEL_NAME);

        if (!chunkInfoSent) {
          throw new Error('发送块信息失败');
        }

        const dataSent = connectionRef.current.sendData(arrayBuffer);
        if (!dataSent) {
          throw new Error('发送文件数据失败');
        }

        status.sentChunks.add(chunkIndex);

        // 更新进度和速度
        const now = Date.now();
        status.speedWindowBytes += arrayBuffer.byteLength;
        const windowElapsed = now - status.speedWindowStart;

        if (windowElapsed >= SPEED_WINDOW_MS && windowElapsed > 0) {
          const speedBps = (status.speedWindowBytes / windowElapsed) * 1000;
          status.lastReportedSpeed = speedBps;
          const remainingBytes = Math.max(0, file.size - (chunkIndex + 1) * CHUNK_SIZE);
          status.lastReportedEta = speedBps > 0 ? Math.max(0, remainingBytes / speedBps) : 0;
          status.speedWindowBytes = 0;
          status.speedWindowStart = now;
        }
        status.lastChunkTime = now;

        const progress = ((chunkIndex + 1) / totalChunks) * 100;
        const timeSinceLastReport = now - status.lastSpeedReportTime;
        const reportSpeed = timeSinceLastReport >= SPEED_REPORT_INTERVAL_MS;
        const timeSinceLastProgressEmit = now - status.lastProgressEmitTime;
        const progressDelta = progress - status.lastProgressEmitProgress;
        const emitProgress = progress >= 100
          || timeSinceLastProgressEmit >= PROGRESS_EMIT_INTERVAL_MS
          || progressDelta >= PROGRESS_EMIT_MIN_DELTA;
        const shouldEmit = emitProgress || reportSpeed;

        if (emitProgress) {
          updateState({ progress });
        }
        if (shouldEmit) {
          fileProgressCallbacks.current.forEach(cb => cb({
            fileId,
            fileName: file.name,
            progress,
            speed: reportSpeed ? status.lastReportedSpeed : undefined,
            eta: reportSpeed ? status.lastReportedEta : undefined,
            receivedChunks: chunkIndex + 1,
            totalChunks,
          }));
        }

        if (reportSpeed) {
          status.lastSpeedReportTime = now;
        }
        if (emitProgress) {
          status.lastProgressEmitTime = now;
          status.lastProgressEmitProgress = progress;
        }

        if (emitProgress && (chunkIndex % PROGRESS_LOG_INTERVAL === 0 || chunkIndex === totalChunks - 1)) {
          console.log(`[断点续传] 发送进度 ${chunkIndex + 1}/${totalChunks} (${progress.toFixed(1)}%)`);
        }
      }

      // 3. 等待缓冲区排空
      await connectionRef.current.waitForBufferDrain(0);

      // 4. 发送完成信号
      connectionRef.current.sendMessage({
        type: 'file-complete',
        payload: { fileId }
      }, CHANNEL_NAME);

      updateState({ isTransferring: false, progress: 100 });
      console.log(`[断点续传] 文件发送完成: ${file.name}`);

      transferStatus.current.delete(fileId);
      flowControl.current.delete(fileId);
      sentFilesRef.current.delete(fileId);
      activeOutgoingTransfers.current.delete(fileId);

      return true;
    } catch (error) {
      console.error('[断点续传] 发送失败:', error);
      updateState({
        error: error instanceof Error ? error.message : '发送失败',
        isTransferring: false
      });
      transferStatus.current.delete(fileId);
      flowControl.current.delete(fileId);
      activeOutgoingTransfers.current.delete(fileId);
      return false;
    }
  }, [updateState]);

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
    if (!Number.isInteger(startChunk) || startChunk < 0 || startChunk >= totalChunks) {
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
      sendFileFromChunk(sentFile.file, fileId, startChunk);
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
