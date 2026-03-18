/**
 * 断点续传状态管理 Hook
 */

import { useState, useCallback, useEffect, useRef } from 'react';
import { transferStorage } from '@/services/transfer/TransferStorage';
import { StreamFileWriter } from '@/services/transfer/StreamFileWriter';

export interface PendingTransferInfo {
  id: string;
  fileId: string;
  fileName: string;
  fileSize: number;
  progress: number;           // 0-100
  roomCode: string;
}

interface UseResumeTransferProps {
  enabled: boolean; // 仅接收端启用断点续传提示与恢复流程
  roomCode: string;
  isConnected: boolean;
  isDataChannelReady: boolean;  // DataChannel 是否就绪
  onSendResumeRequest: (fileId: string, receivedChunks: number) => boolean;
  registerStreamWriter: (
    fileId: string,
    writer: FileSystemWritableFileStream,
    handle?: FileSystemFileHandle
  ) => void;
}

const CHUNK_SIZE = 256 * 1024;
const STREAM_COMMIT_INTERVAL = 256;
const STALE_CLEANUP_MIN_AGE_MS = 30 * 60 * 1000;
const RESUME_REQUEST_RETRY_TIMES = 8;
const RESUME_REQUEST_RETRY_DELAY_MS = 150;
const HANDLE_PERMISSION_RETRY_DELAY_MS = 120;

export function useResumeTransfer({
  enabled,
  roomCode,
  isConnected,
  isDataChannelReady,
  onSendResumeRequest,
  registerStreamWriter,
}: UseResumeTransferProps) {
  const [pendingTransfers, setPendingTransfers] = useState<PendingTransferInfo[]>([]);
  const [showResumeDialog, setShowResumeDialog] = useState(false);
  const [resumingTransfer, setResumingTransfer] = useState<PendingTransferInfo | null>(null);

  // 当前活跃的写入器
  const activeWriterRef = useRef<StreamFileWriter | null>(null);
  const showResumeDialogRef = useRef(false);
  const resumingTransferRef = useRef<PendingTransferInfo | null>(null);
  const suppressedPendingIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    showResumeDialogRef.current = showResumeDialog;
  }, [showResumeDialog]);

  useEffect(() => {
    resumingTransferRef.current = resumingTransfer;
  }, [resumingTransfer]);

  // 检查待恢复的传输
  const checkPendingTransfers = useCallback(async () => {
    if (!enabled || !roomCode) return;

    try {
      // 清理过期记录
      await transferStorage.cleanupExpired();

      // 获取待恢复的传输
      const pending = await transferStorage.getPendingTransfers(roomCode);
      const pendingIdSet = new Set(pending.map(t => t.id));
      const suppressedIds = suppressedPendingIdsRef.current;

      // 仅保留当前数据库中仍存在的抑制项，避免集合无限增长
      suppressedIds.forEach(id => {
        if (!pendingIdSet.has(id)) {
          suppressedIds.delete(id);
        }
      });

      const infos: PendingTransferInfo[] = pending.map(t => ({
        id: t.id,
        fileId: t.fileId,
        fileName: t.fileName,
        fileSize: t.fileSize,
        progress: (t.receivedChunks / t.totalChunks) * 100,
        roomCode: t.roomCode,
      })).filter(info => !suppressedIds.has(info.id));

      // 弹窗已打开时，避免被瞬时空结果清空导致“闪现后消失”
      setPendingTransfers(prev => {
        if (infos.length > 0) return infos;
        if (showResumeDialogRef.current && prev.length > 0) return prev;
        return infos;
      });

      if (infos.length > 0 && !resumingTransferRef.current) {
        setShowResumeDialog(true);
      }
    } catch (error) {
      console.error('[useResumeTransfer] 检查待恢复传输失败:', error);
    }
  }, [enabled, roomCode]);

  // 房间连接后检查
  useEffect(() => {
    if (enabled && isConnected && isDataChannelReady && roomCode) {
      checkPendingTransfers();
    }
  }, [enabled, isConnected, isDataChannelReady, roomCode, checkPendingTransfers]);

  // 非接收模式下关闭恢复弹窗并清空展示状态
  useEffect(() => {
    if (!enabled) {
      suppressedPendingIdsRef.current.clear();
      showResumeDialogRef.current = false;
      resumingTransferRef.current = null;
      setShowResumeDialog(false);
      setPendingTransfers([]);
      setResumingTransfer(null);
    }
  }, [enabled]);

  // 初始化新传输（接收方开始接收时调用）
  const initTransfer = useCallback(async (
    fileId: string,
    fileName: string,
    fileSize: number,
    fileType: string,
    handle: FileSystemFileHandle
  ): Promise<void> => {
    const totalChunks = Math.ceil(fileSize / CHUNK_SIZE);

    await transferStorage.saveTransfer({
      id: fileId,
      fileId,
      fileName,
      fileSize,
      fileType,
      totalChunks,
      receivedChunks: 0,
      roomCode,
      fileHandle: handle,
    });

    console.log(`[useResumeTransfer] 初始化传输记录: ${fileName}`);
  }, [roomCode]);

  // 更新传输进度（每收到一个块调用）
  const updateProgress = useCallback(async (fileId: string, receivedChunks: number) => {
    try {
      await transferStorage.updateProgress(fileId, receivedChunks);
    } catch (error) {
      console.error('[useResumeTransfer] 更新进度失败:', error);
    }
  }, []);

  // 标记传输完成
  const completeTransfer = useCallback(async (fileId: string) => {
    try {
      await transferStorage.completeTransfer(fileId);
      suppressedPendingIdsRef.current.delete(fileId);
      setPendingTransfers(prev => prev.filter(t => t.id !== fileId));
      console.log(`[useResumeTransfer] 传输完成，已清理记录: ${fileId}`);
    } catch (error) {
      console.error('[useResumeTransfer] 标记完成失败:', error);
    }
  }, []);

  // 恢复传输
  const resumeTransfer = useCallback(async (info: PendingTransferInfo) => {
    // 检查 DataChannel 是否就绪
    if (!isDataChannelReady) {
      console.error('[useResumeTransfer] DataChannel 未就绪，请等待连接完成');
      return false;
    }

    const suppressedIds = suppressedPendingIdsRef.current;
    suppressedIds.add(info.id);
    setPendingTransfers(prev => prev.filter(t => t.id !== info.id));
    resumingTransferRef.current = info;
    setResumingTransfer(info);
    showResumeDialogRef.current = false;
    setShowResumeDialog(false);

    const rollbackResumeAttempt = (options?: { reopenDialog?: boolean; restoreItem?: boolean }) => {
      suppressedIds.delete(info.id);
      if (options?.restoreItem) {
        setPendingTransfers(prev => (
          prev.some(t => t.id === info.id) ? prev : [...prev, info]
        ));
      }
      if (options?.reopenDialog) {
        showResumeDialogRef.current = true;
        setShowResumeDialog(true);
      }
    };

    try {
      // 获取完整记录
      const record = await transferStorage.getTransfer(info.id);
      if (!record) {
        console.error('[useResumeTransfer] 找不到传输记录');
        rollbackResumeAttempt();
        return false;
      }

      // 先验证权限，避免在无权限上下文直接触发 getFile 抛错
      let hasPermission = await transferStorage.verifyFileHandlePermission(record.fileHandle);
      if (!hasPermission) {
        // 某些浏览器在页面恢复后首轮权限检查可能暂时失败，短暂等待后重试一次
        await new Promise(resolve => setTimeout(resolve, HANDLE_PERMISSION_RETRY_DELAY_MS));
        hasPermission = await transferStorage.verifyFileHandlePermission(record.fileHandle);
      }
      if (!hasPermission) {
        console.error('[useResumeTransfer] 文件句柄权限不足，无法恢复');
        rollbackResumeAttempt({ reopenDialog: true, restoreItem: true });
        return false;
      }

      // 关键：断点续传必须以“磁盘已提交大小”为准，而不是仅依赖内存中的 receivedChunks 记录。
      // FileSystemWritableFileStream 在 close 前可能尚未把数据提交到最终文件。
      let safeResumeChunks = record.receivedChunks;
      try {
        const committedFile = await record.fileHandle.getFile();
        const committedBytes = committedFile.size;
        const committedChunks = Math.floor(committedBytes / CHUNK_SIZE);
        safeResumeChunks = Math.min(record.receivedChunks, committedChunks);
        if (safeResumeChunks !== record.receivedChunks) {
          console.warn('[useResumeTransfer] 检测到进度与磁盘不一致，回退续传点:', {
            fileId: record.fileId,
            recordedChunks: record.receivedChunks,
            committedChunks: safeResumeChunks,
            committedBytes,
          });
          // 注意：updateProgress 为单调递增，这里需要强制回写更小的安全断点
          await transferStorage.saveTransfer({
            id: record.id,
            fileId: record.fileId,
            fileName: record.fileName,
            fileSize: record.fileSize,
            fileType: record.fileType,
            totalChunks: record.totalChunks,
            receivedChunks: safeResumeChunks,
            roomCode: record.roomCode,
            fileHandle: record.fileHandle,
          });
        }
      } catch (error) {
        // 某些浏览器/上下文下 getFile 会抛 NotAllowedError
        // 为避免使用历史“非 checkpoint 进度”造成文件损坏，降级为 checkpoint 对齐点
        const fallbackChunks = record.receivedChunks > 0 && record.receivedChunks % STREAM_COMMIT_INTERVAL === 0
          ? record.receivedChunks
          : 0;
        if (fallbackChunks !== record.receivedChunks) {
          console.warn('[useResumeTransfer] 无法验证磁盘大小且进度非 checkpoint，对齐为安全起点:', {
            fileId: record.fileId,
            recordedChunks: record.receivedChunks,
            fallbackChunks,
          });
          await transferStorage.saveTransfer({
            id: record.id,
            fileId: record.fileId,
            fileName: record.fileName,
            fileSize: record.fileSize,
            fileType: record.fileType,
            totalChunks: record.totalChunks,
            receivedChunks: fallbackChunks,
            roomCode: record.roomCode,
            fileHandle: record.fileHandle,
          });
        } else {
          console.warn('[useResumeTransfer] 无法读取磁盘已提交大小，使用 checkpoint 进度恢复:', {
            fileId: record.fileId,
            safeResumeChunks: fallbackChunks,
          });
        }
        safeResumeChunks = fallbackChunks;
      }

      const safeResumeBytes = safeResumeChunks * CHUNK_SIZE;

      // 验证文件句柄权限并创建恢复写入器
      const writer = new StreamFileWriter();
      const success = await writer.resume(record.fileHandle, safeResumeBytes);

      if (!success) {
        console.error('[useResumeTransfer] 恢复写入器失败');
        rollbackResumeAttempt({ reopenDialog: true, restoreItem: true });
        return false;
      }

      activeWriterRef.current = writer;
      const writable = writer.getWritable();

      if (!writable) {
        console.error('[useResumeTransfer] 获取写入流失败');
        rollbackResumeAttempt({ reopenDialog: true, restoreItem: true });
        return false;
      }

      // 注册写入器到业务层
      registerStreamWriter(info.fileId, writable, record.fileHandle);

      // 发送恢复请求
      let requestSent = false;
      for (let attempt = 0; attempt < RESUME_REQUEST_RETRY_TIMES; attempt++) {
        requestSent = onSendResumeRequest(info.fileId, safeResumeChunks);
        if (requestSent) break;
        await new Promise(resolve => setTimeout(resolve, RESUME_REQUEST_RETRY_DELAY_MS));
      }
      if (!requestSent) {
        console.error('[useResumeTransfer] 发送恢复请求失败');
        rollbackResumeAttempt({ reopenDialog: true, restoreItem: true });
        return false;
      }

      console.log(`[useResumeTransfer] 开始恢复传输: ${info.fileName}, 从块 ${safeResumeChunks} 开始`);
      return true;
    } catch (error) {
      console.error('[useResumeTransfer] 恢复传输失败:', error);
      rollbackResumeAttempt({ reopenDialog: true, restoreItem: true });
      return false;
    } finally {
      resumingTransferRef.current = null;
      setResumingTransfer(null);
    }
  }, [isDataChannelReady, onSendResumeRequest, registerStreamWriter]);

  // 跳过恢复
  const skipResume = useCallback(async (info: PendingTransferInfo) => {
    try {
      await transferStorage.completeTransfer(info.id);
      suppressedPendingIdsRef.current.delete(info.id);
      setPendingTransfers(prev => prev.filter(t => t.id !== info.id));
      if (pendingTransfers.length <= 1) {
        showResumeDialogRef.current = false;
        setShowResumeDialog(false);
      }
    } catch (error) {
      console.error('[useResumeTransfer] 跳过恢复失败:', error);
    }
  }, [pendingTransfers.length]);

  // 跳过所有恢复
  const skipAllResume = useCallback(async () => {
    try {
      for (const info of pendingTransfers) {
        await transferStorage.completeTransfer(info.id);
        suppressedPendingIdsRef.current.delete(info.id);
      }
      setPendingTransfers([]);
      showResumeDialogRef.current = false;
      setShowResumeDialog(false);
    } catch (error) {
      console.error('[useResumeTransfer] 跳过所有恢复失败:', error);
    }
  }, [pendingTransfers]);

  // 关闭对话框
  const closeResumeDialog = useCallback(() => {
    pendingTransfers.forEach(info => {
      suppressedPendingIdsRef.current.add(info.id);
    });
    showResumeDialogRef.current = false;
    setShowResumeDialog(false);
  }, [pendingTransfers]);

  // 按当前可用文件列表清理无效缓存
  const cleanupStaleTransfers = useCallback(async (validFileIds: string[]) => {
    if (!enabled || !roomCode) return 0;
    try {
      return await transferStorage.cleanupRoomStaleTransfers(roomCode, validFileIds, STALE_CLEANUP_MIN_AGE_MS);
    } catch (error) {
      console.error('[useResumeTransfer] 清理无效断点记录失败:', error);
      return 0;
    }
  }, [enabled, roomCode]);

  // 获取当前活跃的写入器
  const getActiveWriter = useCallback(() => {
    return activeWriterRef.current;
  }, []);

  return {
    // 状态
    pendingTransfers,
    showResumeDialog,
    resumingTransfer,

    // 操作
    checkPendingTransfers,
    initTransfer,
    updateProgress,
    completeTransfer,
    resumeTransfer,
    skipResume,
    skipAllResume,
    closeResumeDialog,
    getActiveWriter,
    cleanupStaleTransfers,
  };
}
