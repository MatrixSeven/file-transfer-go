/**
 * 断点续传状态管理 Hook
 */

import { useState, useCallback, useEffect, useRef } from 'react';
import { transferStorage } from '@/services/transfer/TransferStorage';
import { createEmptyCheckpoint, type PersistedResumeIdentity, type ResumeCheckpointV2 } from '@/lib/transfer/resumeCheckpoint';
import { FILE_CHUNK_SIZE, advanceIntegrityHash, sha256Hex } from '@/lib/transfer/protocolV2';
import { resolveSafeResumeCheckpoint } from '@/lib/transfer/resumeRecovery';
import { runWriterTransaction } from '@/lib/transfer/writerTransaction';
import {
  prepareExactResumeRetry,
  ResumeSuppressionRegistry,
} from '@/lib/transfer/resumeSuppression';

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
  onSendResumeRequest: (checkpoint: PersistedResumeIdentity, ownerGeneration: string) => boolean;
  registerStreamWriter: (
    fileId: string,
    writer: FileSystemWritableFileStream,
    handle: FileSystemFileHandle,
    expected: PersistedResumeIdentity,
  ) => Promise<string>;
  unregisterStreamWriter: (fileId: string, ownerGeneration?: string) => Promise<void>;
}

const STALE_CLEANUP_MIN_AGE_MS = 30 * 60 * 1000;
const RESUME_REQUEST_RETRY_TIMES = 8;
const RESUME_REQUEST_RETRY_DELAY_MS = 150;
const HANDLE_PERMISSION_RETRY_DELAY_MS = 120;

async function calculateFileIntegrity(file: Blob, committedChunks: number): Promise<string> {
  let integrityHash = '0'.repeat(64);
  for (let chunk = 0; chunk < committedChunks; chunk += 1) {
    const start = chunk * FILE_CHUNK_SIZE;
    const bytes = await file.slice(start, Math.min(start + FILE_CHUNK_SIZE, file.size)).arrayBuffer();
    integrityHash = await advanceIntegrityHash(integrityHash, await sha256Hex(bytes));
  }
  return integrityHash;
}

export function useResumeTransfer({
  enabled,
  roomCode,
  isConnected,
  isDataChannelReady,
  onSendResumeRequest,
  registerStreamWriter,
  unregisterStreamWriter,
}: UseResumeTransferProps) {
  const [pendingTransfers, setPendingTransfers] = useState<PendingTransferInfo[]>([]);
  const [showResumeDialog, setShowResumeDialog] = useState(false);
  const [resumingTransfer, setResumingTransfer] = useState<PendingTransferInfo | null>(null);

  const showResumeDialogRef = useRef(false);
  const resumingTransferRef = useRef<PendingTransferInfo | null>(null);
  const resumeSuppressionsRef = useRef(new ResumeSuppressionRegistry());
  const resumeAttemptSequenceRef = useRef(0);

  useEffect(() => {
    showResumeDialogRef.current = showResumeDialog;
  }, [showResumeDialog]);

  useEffect(() => {
    resumingTransferRef.current = resumingTransfer;
  }, [resumingTransfer]);

  // 检查待恢复的传输
  const checkPendingTransfers = useCallback(async () => {
    if (!enabled || !roomCode) return [];

    try {
      // 清理过期记录
      await transferStorage.cleanupExpired();

      // 获取待恢复的传输
      const pending = await transferStorage.getPendingTransfers(roomCode);
      const pendingIdSet = new Set(pending.map(t => t.id));
      const suppressions = resumeSuppressionsRef.current;

      // 仅保留当前数据库中仍存在的抑制项，避免集合无限增长
      suppressions.retainOnly(pendingIdSet);

      const infos: PendingTransferInfo[] = pending.map(t => ({
        id: t.id,
        fileId: t.fileId,
        fileName: t.fileName,
        fileSize: t.fileSize,
        progress: t.totalChunks > 0 ? (t.committedChunks / t.totalChunks) * 100 : (t.awaitingCompletion ? 100 : 0),
        roomCode: t.roomCode,
      })).filter(info => !suppressions.isSuppressed(info.id));

      // 弹窗已打开时，避免被瞬时空结果清空导致“闪现后消失”
      setPendingTransfers(prev => {
        if (infos.length > 0) return infos;
        if (showResumeDialogRef.current && prev.length > 0) return prev;
        return infos;
      });

      if (infos.length > 0 && !resumingTransferRef.current) {
        setShowResumeDialog(true);
      }
      return infos;
    } catch (error) {
      console.error('[useResumeTransfer] 检查待恢复传输失败:', error);
      return [];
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
      resumeSuppressionsRef.current.clear();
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
  ): Promise<PersistedResumeIdentity> => {
    const expected: PersistedResumeIdentity = {
      fileId,
      fileName,
      fileSize,
      fileType,
      ...createEmptyCheckpoint(fileSize),
    };
    await transferStorage.saveTransfer({
      id: fileId,
      ...expected,
      roomCode,
      fileHandle: handle,
    });

    console.log(`[useResumeTransfer] 初始化传输记录: ${fileName}`);
    return expected;
  }, [roomCode]);

  // 更新传输进度（每收到一个块调用）
  const updateProgress = useCallback(async (
    fileId: string,
    checkpoint: ResumeCheckpointV2,
    allowReset: boolean = false,
    generation?: string,
  ) => {
    try {
      await transferStorage.updateCheckpoint(fileId, checkpoint, allowReset, generation);
    } catch (error) {
      console.error('[useResumeTransfer] 更新进度失败:', error);
      throw error;
    }
  }, []);

  // 标记传输完成
  const completeTransfer = useCallback(async (fileId: string, generation?: string) => {
    try {
      await transferStorage.completeTransfer(fileId, generation);
      resumeSuppressionsRef.current.release(fileId);
      setPendingTransfers(prev => prev.filter(t => t.id !== fileId));
      console.log(`[useResumeTransfer] 传输完成，已清理记录: ${fileId}`);
    } catch (error) {
      console.error('[useResumeTransfer] 标记完成失败:', error);
      throw error;
    }
  }, []);

  // 恢复传输
  const resumeTransfer = useCallback(async (info: PendingTransferInfo) => {
    // 检查 DataChannel 是否就绪
    if (!isDataChannelReady) {
      console.error('[useResumeTransfer] DataChannel 未就绪，请等待连接完成');
      return false;
    }

    const suppressions = resumeSuppressionsRef.current;
    let suppressionIdentity = `attempt_${++resumeAttemptSequenceRef.current}`;
    suppressions.suppress(info.id, suppressionIdentity);
    setPendingTransfers(prev => prev.filter(t => t.id !== info.id));
    resumingTransferRef.current = info;
    setResumingTransfer(info);
    showResumeDialogRef.current = false;
    setShowResumeDialog(false);

    const rollbackResumeAttempt = (options?: { reopenDialog?: boolean; restoreItem?: boolean }) => {
      if (!suppressions.releaseExact(info.id, suppressionIdentity)) return;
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

      // 任何磁盘读取、大小或完整性校验失败都必须先持久化为零断点，绝不沿用非零记录。
      const { checkpoint: safeCheckpoint, reset } = await resolveSafeResumeCheckpoint(record, {
        readCommittedFile: () => record.fileHandle.getFile(),
        calculateIntegrity: calculateFileIntegrity,
        persistReset: checkpoint => transferStorage.updateCheckpoint(record.id, checkpoint, true),
      });
      if (reset) {
        console.warn('[useResumeTransfer] 磁盘断点无法验证，已持久化为零并安全重启:', record.fileId);
      }

      // 注册写入器到业务层
      const expected: PersistedResumeIdentity = {
        fileId: record.fileId,
        fileName: record.fileName,
        fileSize: record.fileSize,
        fileType: record.fileType,
        ...safeCheckpoint,
      };
      await runWriterTransaction({
        createWriter: () => record.fileHandle.createWritable({ keepExistingData: true }),
        prepareWriter: async writable => {
          await writable.truncate(safeCheckpoint.committedBytes);
          await writable.seek(safeCheckpoint.committedBytes);
        },
        registerWriter: writable => registerStreamWriter(info.fileId, writable, record.fileHandle, expected),
        sendRequest: async ownerGeneration => {
          if (!suppressions.replaceExact(info.id, suppressionIdentity, ownerGeneration)) return false;
          suppressionIdentity = ownerGeneration;
          for (let attempt = 0; attempt < RESUME_REQUEST_RETRY_TIMES; attempt++) {
            if (onSendResumeRequest(expected, ownerGeneration)) return true;
            await new Promise(resolve => setTimeout(resolve, RESUME_REQUEST_RETRY_DELAY_MS));
          }
          return false;
        },
        unregisterWriter: ownerGeneration => unregisterStreamWriter(info.fileId, ownerGeneration),
      });

      console.log(`[useResumeTransfer] 开始恢复传输: ${info.fileName}, 从块 ${safeCheckpoint.committedChunks} 开始`);
      return true;
    } catch (error) {
      console.error('[useResumeTransfer] 恢复传输失败:', error);
      rollbackResumeAttempt({ reopenDialog: true, restoreItem: true });
      return false;
    } finally {
      resumingTransferRef.current = null;
      setResumingTransfer(null);
    }
  }, [isDataChannelReady, onSendResumeRequest, registerStreamWriter, unregisterStreamWriter]);

  // 跳过恢复
  const skipResume = useCallback(async (info: PendingTransferInfo) => {
    try {
      await transferStorage.completeTransfer(info.id);
      resumeSuppressionsRef.current.release(info.id);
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
        resumeSuppressionsRef.current.release(info.id);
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
      resumeSuppressionsRef.current.suppress(
        info.id,
        `dialog_${++resumeAttemptSequenceRef.current}`,
      );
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

  const prepareResumeRetry = useCallback((fileId: string, ownerGeneration: string) => (
    prepareExactResumeRetry(
      resumeSuppressionsRef.current,
      fileId,
      ownerGeneration,
      checkPendingTransfers,
    )
  ), [checkPendingTransfers]);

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
    prepareResumeRetry,
    skipResume,
    skipAllResume,
    closeResumeDialog,
    cleanupStaleTransfers,
  };
}
