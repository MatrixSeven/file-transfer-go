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
}

// 文件元数据
interface FileMetadata {
  id: string;
  name: string;
  size: number;
  type: string;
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
}

// 回调类型
type FileReceivedCallback = (fileData: { id: string; file: File; streamed?: boolean }) => void;
type FileRequestedCallback = (fileId: string, fileName: string) => void;
type FileProgressCallback = (progressInfo: { fileId: string; fileName: string; progress: number; speed?: number; eta?: number }) => void;
type FileListReceivedCallback = (fileList: FileInfo[]) => void;
type FolderListReceivedCallback = (payload: FolderSyncPayload) => void;
type TransferKindCallback = (kind: 'file' | 'folder') => void;
type FolderListRequestedCallback = () => void;

const CHANNEL_NAME = 'file-transfer';
const CHUNK_SIZE = 256 * 1024; // 256KB — WebRTC DataChannel 单次发送上限
const SPEED_WINDOW_MS = 2000; // 速度计算滑动窗口 2 秒
const SPEED_REPORT_INTERVAL_MS = 1000; // 速度上报最小间隔 1 秒
const BUFFER_HIGH_WATER = 2 * 1024 * 1024; // 2MB — 发送背压阈值
const PROGRESS_LOG_INTERVAL = 50; // 每 50 个块打印一次日志

// === 接收方驱动的流量控制 ===
// 防止发送方以网速推数据，而接收方磁盘写入跟不上导致内存爆炸
const FLOW_CONTROL_WINDOW = 64;   // 发送方最多领先接收方 64 个块 = 16MB
const FLOW_ACK_INTERVAL = 32;     // 接收方每处理 32 个块发送一次 ACK = 8MB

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
    processedChunks: number;    // 已落盘/已存储的块数，用于流控 ACK
    streamWriter?: FileSystemWritableFileStream;  // 流式模式：直接写入磁盘
    writeChain: Promise<void>;  // 流式写入链：保证串行写入 + 背压控制
  }>>(new Map());

  // 预注册的流写入器（在请求文件前由 UI 层通过 showSaveFilePicker 创建）
  const pendingStreamWriters = useRef<Map<string, FileSystemWritableFileStream>>(new Map());

  // 发送端流量控制状态（接收 file-flow-ack 后唤醒发送循环）
  const flowControl = useRef<Map<string, {
    lastAcked: number;                // 接收方已处理到的块索引
    waiters: Array<() => void>;       // 等待 ACK 的 resolve 回调
  }>>(new Map());

  // 当前期望的文件块
  const expectedChunk = useRef<FileChunk | null>(null);

  // 回调存储
  const fileReceivedCallbacks = useRef<Set<FileReceivedCallback>>(new Set());
  const fileRequestedCallbacks = useRef<Set<FileRequestedCallback>>(new Set());
  const fileProgressCallbacks = useRef<Set<FileProgressCallback>>(new Set());
  const fileListCallbacks = useRef<Set<FileListReceivedCallback>>(new Set());
  const folderListCallbacks = useRef<Set<FolderListReceivedCallback>>(new Set());
  const transferKindCallbacks = useRef<Set<TransferKindCallback>>(new Set());
  const folderListRequestedCallbacks = useRef<Set<FolderListRequestedCallback>>(new Set());

  // 传输状态管理
  const transferStatus = useRef<Map<string, TransferStatus>>(new Map());

  // 接收文件进度跟踪
  const receiveProgress = useRef<Map<string, FileReceiveProgress>>(new Map());
  const activeReceiveFile = useRef<string | null>(null);

  const updateState = useCallback((updates: Partial<FileTransferState>) => {
    setState(prev => ({ ...prev, ...updates }));
  }, []);

  // 消息处理器
  const handleMessage = useCallback((message: any) => {
    const msgType = message?.type;
    const isFileMessage = typeof msgType === 'string' && msgType.startsWith('file-');
    const isFolderMessage = msgType === 'folder-list' || msgType === 'folder-list-request';
    const isTransferKindMessage = msgType === 'transfer-kind';
    if (!isFileMessage && !isFolderMessage && !isTransferKindMessage) return;

    console.log('文件传输收到消息:', message.type); switch (message.type) {
      case 'file-metadata':
        const metadata: FileMetadata = message.payload;
        console.log('开始接收文件:', metadata.name);

        // 检查是否有预注册的流写入器（File System Access API）
        const preRegisteredWriter = pendingStreamWriters.current.get(metadata.id);
        if (preRegisteredWriter) {
          pendingStreamWriters.current.delete(metadata.id);
          console.log('使用流式写入模式（直接写入磁盘）:', metadata.name);
        }

        receivingFiles.current.set(metadata.id, {
          metadata,
          chunks: [],
          receivedChunks: 0,
          processedChunks: 0,
          streamWriter: preRegisteredWriter,
          writeChain: Promise.resolve(),
        });

        // 初始化接收进度跟踪
        const totalChunks = Math.ceil(metadata.size / CHUNK_SIZE);
        const nowInit = Date.now();
        receiveProgress.current.set(metadata.id, {
          fileId: metadata.id,
          fileName: metadata.name,
          totalChunks,
          progress: 0,
          fileSize: metadata.size,
          startTime: nowInit,
          lastChunkTime: nowInit,
          speedWindowBytes: 0,
          speedWindowStart: nowInit,
          lastReportedSpeed: 0,
          lastReportedEta: 0,
          lastSpeedReportTime: 0
        });

        // 设置当前活跃的接收文件
        activeReceiveFile.current = metadata.id;
        updateState({ isTransferring: true, progress: 0 });
        break;

      case 'file-chunk-info':
        expectedChunk.current = message.payload;
        console.log('准备接收文件块:', message.payload);
        break;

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
          };

          if (fileInfo.streamWriter) {
            // 流式模式：等待所有待写入块全部落盘，然后关闭写入流
            const writer = fileInfo.streamWriter;
            fileInfo.writeChain
              .then(() => writer.close())
              .then(() => {
                const placeholderFile = new File([], fileInfo.metadata.name, { type: fileInfo.metadata.type });
                finishReceive(placeholderFile, true);
              })
              .catch(err => {
                console.error('关闭流写入器失败:', err);
                const placeholderFile = new File([], fileInfo.metadata.name, { type: fileInfo.metadata.type });
                finishReceive(placeholderFile, true);
              });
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
          fcState.lastAcked = acked;
          // 唤醒所有等待的发送者（通常只有 1 个）
          const waiters = fcState.waiters.splice(0);
          waiters.forEach(resolve => resolve());
        }
        break;
      }

      case 'file-chunk-ack':
        // 兼容旧版对端，不再依赖逐块 ACK（SCTP 保证可靠有序传输）
        break;
    }
  }, [updateState]);

  // 处理文件块数据 — 流式接收，无 CRC32（SCTP 已保证完整性）
  const handleData = useCallback((data: ArrayBuffer) => {
    if (!expectedChunk.current) {
      console.warn('收到数据但没有对应的块信息');
      return;
    }

    const { fileId, chunkIndex } = expectedChunk.current;
    const fileInfo = receivingFiles.current.get(fileId);

    if (fileInfo) {
      if (fileInfo.streamWriter) {
        // 流式模式：串行写入磁盘，前一个 write 完成后才开始下一个
        const writer = fileInfo.streamWriter;
        const currentFileId = fileId;
        fileInfo.writeChain = fileInfo.writeChain
          .then(() => writer.write(data))
          .then(() => {
            // 写入磁盘完成后，更新已处理计数并发送流控 ACK
            fileInfo.processedChunks++;
            if (fileInfo.processedChunks % FLOW_ACK_INTERVAL === 0) {
              connectionRef.current.sendMessage({
                type: 'file-flow-ack',
                payload: { fileId: currentFileId, acked: fileInfo.processedChunks }
              }, CHANNEL_NAME);
            }
          })
          .catch(err => console.error('流式写入失败:', err));
        fileInfo.receivedChunks++;
      } else {
        // 内存模式：保存到缓存
        const alreadyReceived = fileInfo.chunks[chunkIndex] !== undefined;
        fileInfo.chunks[chunkIndex] = data;
        if (!alreadyReceived) {
          fileInfo.receivedChunks++;
          // 内存模式也发送流控 ACK，避免发送方过快导致 GC 压力
          fileInfo.processedChunks++;
          if (fileInfo.processedChunks % FLOW_ACK_INTERVAL === 0) {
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

        // 只有当这个文件是当前活跃文件时才更新全局进度
        if (activeReceiveFile.current === fileId) {
          updateState({ progress: progressInfo.progress });
        }

        // 节流上报
        const timeSinceLastReport = now - progressInfo.lastSpeedReportTime;
        const reportSpeed = timeSinceLastReport >= SPEED_REPORT_INTERVAL_MS;

        fileProgressCallbacks.current.forEach(cb => cb({
          fileId: fileId,
          fileName: progressInfo.fileName,
          progress: progressInfo.progress,
          speed: reportSpeed ? progressInfo.lastReportedSpeed : undefined,
          eta: reportSpeed ? progressInfo.lastReportedEta : undefined
        }));

        if (reportSpeed) {
          progressInfo.lastSpeedReportTime = now;
        }

        // 稀疏日志
        if (fileInfo.receivedChunks % PROGRESS_LOG_INTERVAL === 0) {
          console.log(`接收 ${progressInfo.fileName}: ${progressInfo.progress.toFixed(1)}%`);
        }
      }

      expectedChunk.current = null;
    }
  }, [updateState]);

  const connectionRef = useRef(connection);
  useEffect(() => {
    connectionRef.current = connection;
  }, [connection]);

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
      lastSpeedReportTime: 0
    };
    transferStatus.current.set(actualFileId, status);

    // 初始化流量控制状态
    flowControl.current.set(actualFileId, { lastAcked: 0, waiters: [] });

    // 等待接收方流控 ACK（返回的 Promise 在 ACK 到达后 resolve）
    const waitForFlowAck = (): Promise<void> => {
      return new Promise(resolve => {
        const fc = flowControl.current.get(actualFileId);
        if (fc) {
          fc.waiters.push(resolve);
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
        // 接收方每写完 FLOW_ACK_INTERVAL 个块就发 ACK，发送方最多领先 FLOW_CONTROL_WINDOW 个块
        let fc = flowControl.current.get(actualFileId);
        while (fc && (chunkIndex + 1 - fc.lastAcked) >= FLOW_CONTROL_WINDOW) {
          await waitForFlowAck();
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

        // 更新进度
        const progress = ((chunkIndex + 1) / totalChunks) * 100;
        updateState({ progress });

        // 节流上报速度/ETA
        const timeSinceLastReport = now - status.lastSpeedReportTime;
        const reportSpeed = timeSinceLastReport >= SPEED_REPORT_INTERVAL_MS;

        fileProgressCallbacks.current.forEach(cb => cb({
          fileId: actualFileId,
          fileName: file.name,
          progress,
          speed: reportSpeed ? status.lastReportedSpeed : undefined,
          eta: reportSpeed ? status.lastReportedEta : undefined
        }));

        if (reportSpeed) {
          status.lastSpeedReportTime = now;
        }

        // 稀疏日志
        if (chunkIndex % PROGRESS_LOG_INTERVAL === 0 || chunkIndex === totalChunks - 1) {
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

    } catch (error) {
      console.error('安全发送文件失败:', error);
      updateState({
        error: error instanceof Error ? error.message : '发送失败',
        isTransferring: false
      });
      transferStatus.current.delete(actualFileId);
      flowControl.current.delete(actualFileId);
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

      conn.sendMessage({
        type: 'file-list',
        payload: fileList
      }, CHANNEL_NAME);
    } else {
      console.log('P2P连接未建立，等待连接后再发送文件列表');
    }
  }, []);

  const sendFolderList = useCallback((payload: FolderSyncPayload) => {
    const conn = connectionRef.current;
    const channelState = conn.getChannelState();
    const peerConnected = conn.isPeerConnected;
    if (channelState === 'open' || peerConnected) {
      conn.sendMessage({ type: 'folder-list', payload }, CHANNEL_NAME);
    }
  }, []);

  const sendTransferKind = useCallback((kind: 'file' | 'folder') => {
    const conn = connectionRef.current;
    const channelState = conn.getChannelState();
    const peerConnected = conn.isPeerConnected;
    if (channelState === 'open' || peerConnected) {
      conn.sendMessage({ type: 'transfer-kind', payload: kind }, CHANNEL_NAME);
    }
  }, []);

  const requestFolderList = useCallback(() => {
    const conn = connectionRef.current;
    const channelState = conn.getChannelState();
    const peerConnected = conn.isPeerConnected;
    if (channelState === 'open' || peerConnected) {
      conn.sendMessage({ type: 'folder-list-request', payload: {} }, CHANNEL_NAME);
    }
  }, []);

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
  const registerStreamWriter = useCallback((fileId: string, writer: FileSystemWritableFileStream) => {
    pendingStreamWriters.current.set(fileId, writer);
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
  };
}
