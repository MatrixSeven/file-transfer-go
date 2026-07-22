/**
 * 断点续传状态管理 Hook
 */

import { useState, useCallback, useEffect, useRef } from 'react';
import { transferStorage } from '@/services/transfer/TransferStorage';
import { StreamFileWriter } from '@/services/transfer/StreamFileWriter';
import { createEmptyCheckpoint, type PersistedResumeIdentity, type ResumeCheckpointV2 } from '@/lib/transfer/resumeCheckpoint';
import { FILE_CHUNK_SIZE, advanceIntegrityHash, sha256Hex } from '@/lib/transfer/protocolV2';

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
  onSendResumeRequest: (checkpoint: PersistedResumeIdentity) => boolean;
  registerStreamWriter: (
    fileId: string,
    writer: FileSystemWritableFileStream,
    handle: FileSystemFileHandle,
    expected: PersistedResumeIdentity,
  ) => Promise<void>;
  unregisterStreamWriter: (fileId: string) => Promise<void>;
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
        progress: t.totalChunks > 0 ? (t.committedChunks / t.totalChunks) * 100 : (t.awaitingCompletion ? 100 : 0),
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
  const updateProgress = useCallback(async (fileId: string, checkpoint: ResumeCheckpointV2, allowReset: boolean = false) => {
    try {
      await transferStorage.updateCheckpoint(fileId, checkpoint, allowReset);
    } catch (error) {
      console.error('[useResumeTransfer] 更新进度失败:', error);
      throw error;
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

    let writerRegistered = false;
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
      let safeCheckpoint: ResumeCheckpointV2 = {
        protocolVersion: record.protocolVersion,
        chunkSize: record.chunkSize,
        totalChunks: record.totalChunks,
        committedChunks: record.committedChunks,
        committedBytes: record.committedBytes,
        integrityHash: record.integrityHash,
        awaitingCompletion: record.awaitingCompletion,
      };
      try {
        const committedFile = await record.fileHandle.getFile();
        const committedBytes = committedFile.size;
        const diskIntegrity = committedBytes >= record.committedBytes
          ? await calculateFileIntegrity(committedFile.slice(0, record.committedBytes), record.committedChunks)
          : '';
        if (committedBytes < record.committedBytes || diskIntegrity !== record.integrityHash) {
          safeCheckpoint = createEmptyCheckpoint(record.fileSize);
          console.warn('[useResumeTransfer] 磁盘数据与已验证断点不一致，安全重启:', {
            fileId: record.fileId,
            recordedBytes: record.committedBytes,
            committedBytes,
          });
          await transferStorage.saveTransfer({
            id: record.id,
            fileId: record.fileId,
            fileName: record.fileName,
            fileSize: record.fileSize,
            fileType: record.fileType,
            ...safeCheckpoint,
            roomCode: record.roomCode,
            fileHandle: record.fileHandle,
          });
        }
      } catch (error) {
        console.warn('[useResumeTransfer] 无法读取磁盘大小，使用最近一次完整落盘断点:', error);
      }

      // 验证文件句柄权限并创建恢复写入器
      const writer = new StreamFileWriter();
      const success = await writer.resume(record.fileHandle, safeCheckpoint.committedBytes);

      if (!success) {
        console.error('[useResumeTransfer] 恢复写入器失败');
        rollbackResumeAttempt({ reopenDialog: true, restoreItem: true });
        return false;
      }

      activeWriterRef.current = writer;
      const writable = writer.getWritable();

      if (!writable) {
        console.error('[useResumeTransfer] 获取写入流失败');
        await writer.abort(new Error('无法取得写入流'));
        activeWriterRef.current = null;
        rollbackResumeAttempt({ reopenDialog: true, restoreItem: true });
        return false;
      }

      // 注册写入器到业务层
      const expected: PersistedResumeIdentity = {
        fileId: record.fileId,
        fileName: record.fileName,
        fileSize: record.fileSize,
        fileType: record.fileType,
        ...safeCheckpoint,
      };
      await registerStreamWriter(info.fileId, writable, record.fileHandle, expected);
      writerRegistered = true;
      activeWriterRef.current = null;

      // 发送恢复请求
      let requestSent = false;
      for (let attempt = 0; attempt < RESUME_REQUEST_RETRY_TIMES; attempt++) {
        requestSent = onSendResumeRequest(expected);
        if (requestSent) break;
        await new Promise(resolve => setTimeout(resolve, RESUME_REQUEST_RETRY_DELAY_MS));
      }
      if (!requestSent) {
        console.error('[useResumeTransfer] 发送恢复请求失败');
        await unregisterStreamWriter(info.fileId);
        writerRegistered = false;
        rollbackResumeAttempt({ reopenDialog: true, restoreItem: true });
        return false;
      }

      console.log(`[useResumeTransfer] 开始恢复传输: ${info.fileName}, 从块 ${safeCheckpoint.committedChunks} 开始`);
      return true;
    } catch (error) {
      console.error('[useResumeTransfer] 恢复传输失败:', error);
      if (writerRegistered) await unregisterStreamWriter(info.fileId).catch(() => undefined);
      else await activeWriterRef.current?.abort(error);
      activeWriterRef.current = null;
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
