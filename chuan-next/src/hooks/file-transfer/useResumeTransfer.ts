/**
 * 断点续传状态管理 Hook
 */

import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { getClientId } from '@/lib/client-id';
import { transferStorage, type PersistedTransfer } from '@/services/transfer/TransferStorage';
import { createEmptyCheckpoint, type PersistedResumeIdentity, type ResumeCheckpointV2 } from '@/lib/transfer/resumeCheckpoint';
import { advanceIntegrityHash, sha256Hex } from '@/lib/transfer/protocolV2';
import { resolveSafeResumeCheckpoint } from '@/lib/transfer/resumeRecovery';
import { ResumeSuppressionRegistry } from '@/lib/transfer/resumeSuppression';
import { ResumeGenerationRegistry } from '@/lib/transfer/resumeState';
import {
  deleteDurableGenerationThenAbortOwner,
  runResumeSetup,
} from '@/lib/transfer/resumeOrchestration';
import { ResumeRefreshGuard } from '@/lib/transfer/resumeRefresh';

export interface PendingTransferInfo {
  id: string;
  fileId: string;
  fileName: string;
  fileSize: number;
  fileType: string;
  generation: string | null;
  progress: number;           // 0-100
  roomCode: string;
}

function pendingInfo(record: PersistedTransfer): PendingTransferInfo {
  const { id, fileId, fileName, fileSize, fileType, generation, roomCode, committedBytes, awaitingCompletion } = record;
  return {
    id, fileId, fileName, fileSize, fileType, generation, roomCode,
    progress: fileSize ? (committedBytes / fileSize) * 100 : (awaitingCompletion ? 100 : 0),
  };
}

interface UseResumeTransferProps {
  enabled: boolean; // 仅接收端启用断点续传提示与恢复流程
  roomCode: string;
  isConnected: boolean;
  isDataChannelReady: boolean;  // DataChannel 是否就绪
  transportEpoch: number;
  noteResumeProgress: (expectedEpoch: number) => void;
  onSendResumeRequest: (
    checkpoint: PersistedResumeIdentity,
    ownerGeneration: string,
    expectedEpoch: number,
  ) => boolean | Promise<boolean>;
  registerStreamWriter: (
    fileId: string,
    writer: FileSystemWritableFileStream,
    handle: FileSystemFileHandle,
    expected: PersistedResumeIdentity,
    expectedEpoch?: number,
  ) => Promise<string>;
  unregisterStreamWriter: (fileId: string, ownerGeneration?: string) => Promise<void>;
  retainFailedStreamWriter: (
    fileId: string,
    writer: FileSystemWritableFileStream,
  ) => Promise<void>;
}

const STALE_CLEANUP_MIN_AGE_MS = 30 * 60 * 1000;
const HANDLE_PERMISSION_RETRY_DELAY_MS = 120;

async function calculateFileIntegrity(
  file: Blob,
  committedChunks: number,
  chunkSize: number,
  onVerifiedChunk: () => void,
): Promise<string> {
  let integrityHash = '0'.repeat(64);
  for (let chunk = 0; chunk < committedChunks; chunk += 1) {
    const start = chunk * chunkSize;
    const bytes = await file.slice(start, Math.min(start + chunkSize, file.size)).arrayBuffer();
    integrityHash = await advanceIntegrityHash(integrityHash, await sha256Hex(bytes));
    onVerifiedChunk();
  }
  return integrityHash;
}

export function useResumeTransfer({
  enabled,
  roomCode,
  isConnected,
  isDataChannelReady,
  transportEpoch,
  noteResumeProgress,
  onSendResumeRequest,
  registerStreamWriter,
  unregisterStreamWriter,
  retainFailedStreamWriter,
}: UseResumeTransferProps) {
  const [records, setPendingTransfers] = useState<PendingTransferInfo[]>([]);
  const pendingTransfers = useMemo(() => records.filter(info => info.roomCode === roomCode), [records, roomCode]);
  const pendingById = useMemo(() => new Map(pendingTransfers.map(info => [info.fileId, info])), [pendingTransfers]);
  const [showResumeDialog, setShowResumeDialog] = useState(false);
  const [resumingTransfer, setResumingTransfer] = useState<PendingTransferInfo | null>(null);

  const showResumeDialogRef = useRef(false);
  const resumingTransferRef = useRef<{ info: PendingTransferInfo; generation: string } | null>(null);
  const resumeSuppressionsRef = useRef(new ResumeSuppressionRegistry());
  const resumeGenerationsRef = useRef(new ResumeGenerationRegistry());
  const resumeAttemptSequenceRef = useRef(0);
  const refreshGuardRef = useRef(new ResumeRefreshGuard());
  const refreshScopeRef = useRef({ enabled, roomCode });
  const transportEpochRef = useRef(transportEpoch);
  const mountedRef = useRef(true);

  refreshScopeRef.current = { enabled, roomCode };
  transportEpochRef.current = transportEpoch;
  refreshGuardRef.current.synchronize(enabled, roomCode, mountedRef.current);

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
    const refreshGuard = refreshGuardRef.current;
    mountedRef.current = true;
    refreshGuard.synchronize(
      refreshScopeRef.current.enabled,
      refreshScopeRef.current.roomCode,
      true,
    );
    return () => {
      mountedRef.current = false;
      refreshGuard.synchronize(false, '', false);
      void resumeGenerations.abortAll(new Error('恢复组件已卸载')).catch(error => {
        console.warn('[useResumeTransfer] 卸载时清理恢复任务失败:', error);
      });
    };
  }, []);

  // 检查待恢复的传输
  const checkPendingTransfers = useCallback(async () => {
    if (!enabled || !roomCode) return [];
    const refreshGuard = refreshGuardRef.current;
    refreshGuard.synchronize(enabled, roomCode, mountedRef.current);
    const refreshToken = refreshGuard.begin();
    const isCurrentRefresh = () => refreshGuard.isCurrent(refreshToken);

    try {
      // 清理过期记录
      await transferStorage.cleanupExpired();
      if (!isCurrentRefresh()) return [];

      // 获取待恢复的传输
      const pending = await transferStorage.getPendingTransfers(roomCode);
      if (!isCurrentRefresh()) return [];
      const pendingIdSet = new Set(pending.map(t => t.id));
      const suppressions = resumeSuppressionsRef.current;

      // 仅保留当前数据库中仍存在的抑制项，避免集合无限增长
      suppressions.retainOnly(pendingIdSet);

      const infos = pending.filter(t => !suppressions.isSuppressed(t.id)).map(pendingInfo);

      // 弹窗已打开时，避免被瞬时空结果清空导致“闪现后消失”
      setPendingTransfers(prev => {
        if (!isCurrentRefresh()) return prev;
        if (infos.length > 0) return infos;
        if (showResumeDialogRef.current && prev.length > 0) return prev;
        return infos;
      });

      if (isCurrentRefresh() && infos.length > 0 && !resumingTransferRef.current) {
        setShowResumeDialog(true);
      }
      return infos;
    } catch (error) {
      console.error('[useResumeTransfer] 检查待恢复传输失败:', error);
      return [];
    }
  }, [enabled, roomCode]);

  // 仅恢复失败文件的行内入口，不打断同房间其他传输，也不主动弹窗或重试。
  const rememberPausedTransfer = useCallback(async (fileId: string, generation?: string) => {
    const scope = refreshScopeRef.current;
    if (!scope.enabled || !scope.roomCode) return;
    const epoch = transportEpochRef.current;
    try {
      const record = await transferStorage.getTransfer(fileId);
      if (!record || !mountedRef.current || !refreshScopeRef.current.enabled
        || (generation !== undefined && generation !== record.generation)
        || scope.roomCode !== refreshScopeRef.current.roomCode || epoch !== transportEpochRef.current
        || record.roomCode !== scope.roomCode || record.clientId !== getClientId()
        || record.fileId !== fileId || record.id !== fileId) return;
      resumeSuppressionsRef.current.release(fileId);
      setPendingTransfers(prev => [...prev.filter(t => t.fileId !== fileId), pendingInfo(record)]);
    } catch (error) {
      console.warn('[useResumeTransfer] 读取暂停断点失败', error);
    }
  }, []);

  // 房间连接后检查
  useEffect(() => {
    if (enabled && isConnected && isDataChannelReady && roomCode) {
      checkPendingTransfers();
    }
  }, [enabled, isConnected, isDataChannelReady, roomCode, transportEpoch, checkPendingTransfers]);

  useEffect(() => {
    if (isConnected) return;
    void resumeGenerationsRef.current.abortAll(new Error('文件传输连接已断开')).catch(error => {
      console.warn('[useResumeTransfer] 连接断开时清理恢复任务失败:', error);
    });
  }, [isConnected]);

  // 非接收模式下关闭恢复弹窗并清空展示状态
  useEffect(() => {
    if (!enabled) {
      refreshGuardRef.current.synchronize(false, '', mountedRef.current);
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
    const initialGeneration = `initial_${Date.now()}_${++resumeAttemptSequenceRef.current}`;
    const expected: PersistedResumeIdentity = {
      fileId,
      fileName,
      fileSize,
      fileType,
      checkpointGeneration: initialGeneration,
      ...createEmptyCheckpoint(fileSize),
    };
    await transferStorage.saveTransfer({
      id: fileId,
      ...expected,
      generation: initialGeneration,
      roomCode,
      fileHandle: handle,
    }, { createOnly: true });

    console.log(`[useResumeTransfer] 初始化传输记录: ${fileName}`);
    return expected;
  }, [roomCode]);

  // 每个文件只更新当前代次的持久化还原点。
  const updateProgress = useCallback(async (
    fileId: string,
    checkpoint: ResumeCheckpointV2,
    allowReset: boolean = false,
    generation?: string,
    transition?: { expectedGeneration: string | null; resetAwaitingCompletion?: boolean },
  ) => {
    try {
      await transferStorage.updateCheckpoint(fileId, checkpoint, allowReset, generation, transition);
      if (
        generation
        && typeof transition?.expectedGeneration === 'string'
        && transition.expectedGeneration !== generation
      ) {
        await resumeGenerationsRef.current.rebind(
          fileId,
          transition.expectedGeneration,
          generation,
        );
      }
    } catch (error) {
      console.error('[useResumeTransfer] 更新进度失败:', error);
      throw error;
    }
  }, []);

  // 标记传输完成
  const completeTransfer = useCallback(async (fileId: string, generation: string) => {
    try {
      await deleteDurableGenerationThenAbortOwner({
        fileId,
        generation,
        deleteDurable: (id, expectedGeneration) => transferStorage.completeTransfer(
          id,
          expectedGeneration,
        ),
        abortOwner: (id, expectedGeneration) => resumeGenerationsRef.current.abortExact(
          id,
          expectedGeneration,
          new Error('恢复记录已完成'),
        ),
      });
      resumeSuppressionsRef.current.release(fileId);
      setPendingTransfers(prev => prev.filter(t => t.id !== fileId));
      console.log(`[useResumeTransfer] 传输完成，已清理记录: ${fileId}`);
    } catch (error) {
      console.error('[useResumeTransfer] 标记完成失败:', error);
      throw error;
    }
  }, []);

  const discardTransfer = useCallback(async (fileId: string, generation: string | null) => {
    await transferStorage.discardTransfer(fileId, generation);
    if (generation) {
      await resumeGenerationsRef.current.abortExact(fileId, generation, new Error('恢复记录已丢弃'));
    }
    resumeSuppressionsRef.current.release(fileId);
    setPendingTransfers(prev => prev.filter(t => t.id !== fileId));
  }, []);

  // 恢复传输
  const resumeTransfer = useCallback(async (info: PendingTransferInfo) => {
    const inRoom = () => mountedRef.current && refreshScopeRef.current.enabled
      && !!info.roomCode && info.roomCode === refreshScopeRef.current.roomCode;
    if (!inRoom() || info.id !== info.fileId) return false;
    // 检查 DataChannel 是否就绪
    if (!isDataChannelReady) {
      console.error('[useResumeTransfer] DataChannel 未就绪，请等待连接完成');
      return false;
    }

    const attemptEpoch = transportEpochRef.current;
    await resumeGenerationsRef.current.synchronizeTransportEpoch(attemptEpoch);
    if (!inRoom() || transportEpochRef.current !== attemptEpoch || !isDataChannelReady) return false;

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
    const isCurrentAttempt = () => inRoom()
      && transportEpochRef.current === attemptEpoch
      && !attemptController.signal.aborted
      && resumeGenerationsRef.current.isCurrent(info.id, attemptGeneration, attemptEpoch);
    const assertCurrentAttempt = () => {
      if (!isCurrentAttempt()) throw new Error('恢复任务已因页面或传输通道变化而取消');
    };

    let suppressionIdentity = attemptGeneration;
    let retryInfo = info;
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
          prev.some(t => t.id === info.id) ? prev : [...prev, retryInfo]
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
      if (!record || record.roomCode !== info.roomCode || record.clientId !== getClientId()
        || record.generation !== info.generation || record.fileId !== info.fileId || record.fileName !== info.fileName
        || record.fileSize !== info.fileSize || record.fileType !== info.fileType) {
        console.error('[useResumeTransfer] 断点不存在或不属于当前文件');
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
        calculateIntegrity: (file, committedChunks) => calculateFileIntegrity(
          file,
          committedChunks,
          record.chunkSize,
          () => { if (isCurrentAttempt()) noteResumeProgress(attemptEpoch); },
        ),
        persistReset: checkpoint => transferStorage.updateCheckpoint(
          record.id,
          checkpoint,
          true,
          attemptGeneration,
          {
            expectedGeneration: record.generation,
            ...(record.awaitingCompletion ? { resetAwaitingCompletion: true } : {}),
          },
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
      retryInfo = { ...info, generation: attemptGeneration, progress: reset ? 0 : info.progress };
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
      const sendRequest = async (ownerGeneration: string) => {
        assertCurrentAttempt();
        if (!suppressions.replaceExact(info.id, suppressionIdentity, ownerGeneration)) return false;
        suppressionIdentity = ownerGeneration;
        return onSendResumeRequest(expected, ownerGeneration, attemptEpoch);
      };
      const transaction = await runResumeSetup({
        checkpoint: safeCheckpoint,
        completionOwnerGeneration: attemptGeneration,
        sendCompletionOnly: sendRequest,
        writer: {
          createWriter: () => record.fileHandle.createWritable({ keepExistingData: true }),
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
              await unregisterStreamWriter(info.fileId, ownerGeneration);
              throw error;
            }
            return ownerGeneration;
          },
          sendRequest,
          unregisterWriter: ownerGeneration => unregisterStreamWriter(info.fileId, ownerGeneration),
          retainFailedWriter: writer => retainFailedStreamWriter(info.fileId, writer),
        },
      });
      assertCurrentAttempt();
      resumeGenerationsRef.current.attachCleanup(info.id, attemptGeneration, async () => {
        suppressions.releaseExact(info.id, transaction.ownerGeneration);
        if (!transaction.completionOnly) {
          await unregisterStreamWriter(info.fileId, transaction.ownerGeneration);
        }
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
  }, [isDataChannelReady, noteResumeProgress, onSendResumeRequest, registerStreamWriter, retainFailedStreamWriter, unregisterStreamWriter]);

  // 跳过恢复
  const skipResume = useCallback(async (info: PendingTransferInfo) => {
    try {
      await discardTransfer(info.id, info.generation);
      if (pendingTransfers.length <= 1) {
        showResumeDialogRef.current = false;
        setShowResumeDialog(false);
      }
    } catch (error) {
      console.error('[useResumeTransfer] 跳过恢复失败:', error);
    }
  }, [discardTransfer, pendingTransfers.length]);

  // 跳过所有恢复
  const skipAllResume = useCallback(async () => {
    try {
      for (const info of pendingTransfers) {
        await discardTransfer(info.id, info.generation);
      }
      setPendingTransfers([]);
      showResumeDialogRef.current = false;
      setShowResumeDialog(false);
    } catch (error) {
      console.error('[useResumeTransfer] 跳过所有恢复失败:', error);
    }
  }, [discardTransfer, pendingTransfers]);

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

  return {
    // 状态
    pendingTransfers,
    pendingById,
    showResumeDialog,
    resumingTransfer,

    // 操作
    checkPendingTransfers,
    rememberPausedTransfer,
    initTransfer,
    updateProgress,
    completeTransfer,
    discardTransfer,
    resumeTransfer,
    skipResume,
    skipAllResume,
    closeResumeDialog,
    cleanupStaleTransfers,
  };
}
