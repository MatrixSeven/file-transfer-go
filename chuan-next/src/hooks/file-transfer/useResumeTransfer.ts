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
import { ResumeGenerationRegistry } from '@/lib/transfer/resumeState';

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
  transportEpoch: number;
  onSendResumeRequest: (
    checkpoint: PersistedResumeIdentity,
    ownerGeneration: string,
    expectedEpoch: number,
  ) => boolean;
  registerStreamWriter: (
    fileId: string,
    writer: FileSystemWritableFileStream,
    handle: FileSystemFileHandle,
    expected: PersistedResumeIdentity,
    expectedEpoch?: number,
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
  transportEpoch,
  onSendResumeRequest,
  registerStreamWriter,
  unregisterStreamWriter,
}: UseResumeTransferProps) {
  const [pendingTransfers, setPendingTransfers] = useState<PendingTransferInfo[]>([]);
  const [showResumeDialog, setShowResumeDialog] = useState(false);
  const [resumingTransfer, setResumingTransfer] = useState<PendingTransferInfo | null>(null);

  const showResumeDialogRef = useRef(false);
  const resumingTransferRef = useRef<{ info: PendingTransferInfo; generation: string } | null>(null);
  const resumeSuppressionsRef = useRef(new ResumeSuppressionRegistry());
  const resumeGenerationsRef = useRef(new ResumeGenerationRegistry());
  const resumeAttemptSequenceRef = useRef(0);
  const transportEpochRef = useRef(transportEpoch);
  const mountedRef = useRef(true);

  transportEpochRef.current = transportEpoch;

  useEffect(() => {
    showResumeDialogRef.current = showResumeDialog;
  }, [showResumeDialog]);

  useEffect(() => {
    if (!resumingTransfer) resumingTransferRef.current = null;
  }, [resumingTransfer]);

  useEffect(() => {
    void resumeGenerationsRef.current.synchronizeTransportEpoch(transportEpoch).catch(error => {
      console.warn('[useResumeTransfer] 切换传输通道时清理恢复任务失败:', error);
    });
  }, [transportEpoch]);

  useEffect(() => {
    const resumeGenerations = resumeGenerationsRef.current;
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      void resumeGenerations.abortAll(new Error('恢复组件已卸载')).catch(error => {
        console.warn('[useResumeTransfer] 卸载时清理恢复任务失败:', error);
      });
    };
  }, []);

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

  useEffect(() => {
    if (isConnected) return;
    void resumeGenerationsRef.current.abortAll(new Error('文件传输连接已断开')).catch(error => {
      console.warn('[useResumeTransfer] 连接断开时清理恢复任务失败:', error);
    });
  }, [isConnected]);

  // 非接收模式下关闭恢复弹窗并清空展示状态
  useEffect(() => {
    if (!enabled) {
      void resumeGenerationsRef.current.abortAll(new Error('已退出文件接收模式')).catch(error => {
        console.warn('[useResumeTransfer] 退出接收模式时清理恢复任务失败:', error);
      });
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
      checkpointGeneration: null,
      ...createEmptyCheckpoint(fileSize),
    };
    await transferStorage.saveTransfer({
      id: fileId,
      ...expected,
      generation: null,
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
    transition?: { expectedGeneration: string | null },
  ) => {
    try {
      await transferStorage.updateCheckpoint(fileId, checkpoint, allowReset, generation, transition);
    } catch (error) {
      console.error('[useResumeTransfer] 更新进度失败:', error);
      throw error;
    }
  }, []);

  // 标记传输完成
  const completeTransfer = useCallback(async (fileId: string, generation?: string) => {
    try {
      await resumeGenerationsRef.current.abort(fileId, new Error('恢复记录已完成'));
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

    const attemptEpoch = transportEpochRef.current;
    await resumeGenerationsRef.current.synchronizeTransportEpoch(attemptEpoch);
    if (!mountedRef.current || transportEpochRef.current !== attemptEpoch || !isDataChannelReady) return false;

    const suppressions = resumeSuppressionsRef.current;
    const attemptGeneration = `resume_${Date.now()}_${++resumeAttemptSequenceRef.current}`;
    let settleAttempt!: () => void;
    const settledAttempt = new Promise<void>(resolve => { settleAttempt = resolve; });
    const attemptController = await resumeGenerationsRef.current.begin(
      info.id,
      attemptGeneration,
      attemptEpoch,
      settledAttempt,
    );
    const isCurrentAttempt = () => mountedRef.current
      && transportEpochRef.current === attemptEpoch
      && !attemptController.signal.aborted
      && resumeGenerationsRef.current.isCurrent(info.id, attemptGeneration, attemptEpoch);
    const assertCurrentAttempt = () => {
      if (!isCurrentAttempt()) throw new Error('恢复任务已因页面或传输通道变化而取消');
    };

    let suppressionIdentity = attemptGeneration;
    suppressions.suppress(info.id, suppressionIdentity);
    setPendingTransfers(prev => prev.filter(t => t.id !== info.id));
    resumingTransferRef.current = { info, generation: attemptGeneration };
    setResumingTransfer(info);
    showResumeDialogRef.current = false;
    setShowResumeDialog(false);

    const rollbackResumeAttempt = (options?: { reopenDialog?: boolean; restoreItem?: boolean }) => {
      if (!suppressions.releaseExact(info.id, suppressionIdentity)) return;
      if (!isCurrentAttempt()) return;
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
      assertCurrentAttempt();
      if (!record) {
        console.error('[useResumeTransfer] 找不到传输记录');
        rollbackResumeAttempt();
        return false;
      }

      // 先验证权限，避免在无权限上下文直接触发 getFile 抛错
      let hasPermission = await transferStorage.verifyFileHandlePermission(record.fileHandle);
      assertCurrentAttempt();
      if (!hasPermission) {
        // 某些浏览器在页面恢复后首轮权限检查可能暂时失败，短暂等待后重试一次
        await new Promise(resolve => setTimeout(resolve, HANDLE_PERMISSION_RETRY_DELAY_MS));
        assertCurrentAttempt();
        hasPermission = await transferStorage.verifyFileHandlePermission(record.fileHandle);
        assertCurrentAttempt();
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
        persistReset: checkpoint => transferStorage.updateCheckpoint(
          record.id,
          checkpoint,
          true,
          attemptGeneration,
          { expectedGeneration: record.generation },
        ),
      });
      assertCurrentAttempt();
      if (!reset) {
        await transferStorage.updateCheckpoint(
          record.id,
          safeCheckpoint,
          false,
          attemptGeneration,
          { expectedGeneration: record.generation },
        );
        assertCurrentAttempt();
      }
      if (reset) {
        console.warn('[useResumeTransfer] 磁盘断点无法验证，已持久化为零并安全重启:', record.fileId);
      }

      // 注册写入器到业务层
      const expected: PersistedResumeIdentity = {
        fileId: record.fileId,
        fileName: record.fileName,
        fileSize: record.fileSize,
        fileType: record.fileType,
        checkpointGeneration: attemptGeneration,
        ...safeCheckpoint,
      };
      const transaction = await runWriterTransaction({
        createWriter: async () => {
          const writable = await record.fileHandle.createWritable({ keepExistingData: true });
          try {
            assertCurrentAttempt();
          } catch (error) {
            await writable.abort(error).catch(() => undefined);
            throw error;
          }
          return writable;
        },
        prepareWriter: async writable => {
          assertCurrentAttempt();
          await writable.truncate(safeCheckpoint.committedBytes);
          assertCurrentAttempt();
          await writable.seek(safeCheckpoint.committedBytes);
          assertCurrentAttempt();
        },
        registerWriter: async writable => {
          assertCurrentAttempt();
          const ownerGeneration = await registerStreamWriter(
            info.fileId,
            writable,
            record.fileHandle,
            expected,
            attemptEpoch,
          );
          try {
            assertCurrentAttempt();
          } catch (error) {
            await unregisterStreamWriter(info.fileId, ownerGeneration).catch(() => undefined);
            throw error;
          }
          return ownerGeneration;
        },
        sendRequest: async ownerGeneration => {
          assertCurrentAttempt();
          if (!suppressions.replaceExact(info.id, suppressionIdentity, ownerGeneration)) return false;
          suppressionIdentity = ownerGeneration;
          for (let attempt = 0; attempt < RESUME_REQUEST_RETRY_TIMES; attempt++) {
            assertCurrentAttempt();
            if (onSendResumeRequest(expected, ownerGeneration, attemptEpoch)) return true;
            await new Promise(resolve => setTimeout(resolve, RESUME_REQUEST_RETRY_DELAY_MS));
          }
          return false;
        },
        unregisterWriter: ownerGeneration => unregisterStreamWriter(info.fileId, ownerGeneration),
      });
      assertCurrentAttempt();
      resumeGenerationsRef.current.attachCleanup(info.id, attemptGeneration, async () => {
        suppressions.releaseExact(info.id, transaction.ownerGeneration);
        await unregisterStreamWriter(info.fileId, transaction.ownerGeneration);
      });

      console.log(`[useResumeTransfer] 开始恢复传输: ${info.fileName}, 从块 ${safeCheckpoint.committedChunks} 开始`);
      return true;
    } catch (error) {
      console.error('[useResumeTransfer] 恢复传输失败:', error);
      rollbackResumeAttempt({ reopenDialog: true, restoreItem: true });
      return false;
    } finally {
      const retained = resumeGenerationsRef.current.isCurrent(info.id, attemptGeneration, attemptEpoch)
        && Boolean(resumeGenerationsRef.current.finish(info.id, attemptGeneration, true));
      settleAttempt();
      if (!retained) resumeGenerationsRef.current.finish(info.id, attemptGeneration);
      if (resumingTransferRef.current?.generation === attemptGeneration) {
        resumingTransferRef.current = null;
        if (mountedRef.current) setResumingTransfer(null);
      }
    }
  }, [isDataChannelReady, onSendResumeRequest, registerStreamWriter, unregisterStreamWriter]);

  // 跳过恢复
  const skipResume = useCallback(async (info: PendingTransferInfo) => {
    try {
      await resumeGenerationsRef.current.abort(info.id, new Error('用户跳过恢复'));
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
        await resumeGenerationsRef.current.abort(info.id, new Error('用户跳过全部恢复'));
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
