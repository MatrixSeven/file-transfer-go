import { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import type { WebRTCConnection, WebRTCMessage } from '../connection/types';
import type { FileInfo, FolderSyncPayload } from '@/types';
import { abortIssue, monitorProgress, safeWaitMs, senderIssue, type ReceiveIssue } from '@/lib/transfer/monitorProgress';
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
import { calculateTransferTuning, checkpointWaitMs, preferFastLan, shouldSaveReceiveCheckpoint } from '@/lib/transfer/transferTuning';
import {
  FileIntegrityError,
  ZERO_INTEGRITY_HASH,
  assertTransferEpoch,
  commitReceivedChunk,
  createReceiveTransferState,
  createSendTransferState,
  isDuplicateReceiveMetadata,
  type FileReceiveTransferState,
} from '@/lib/transfer/fileTransferState';
import {
  createEmptyCheckpoint,
  rebaseEmptyCheckpointForMetadata,
  validateCheckpointAgainstMetadata,
  type PersistedResumeIdentity,
  type ResumeCheckpointV2,
} from '@/lib/transfer/resumeCheckpoint';
import { dispatchCatalogMessage, sendValidatedCatalog } from '@/lib/transfer/catalogProtocol';
import {
  consumeTrackedResumeReject,
} from '@/lib/transfer/resumeRequestTracking';
import {
  captureReceiveOwner,
  isCurrentReceiveOwner,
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
import {
  type FileFailedCallback,
  type ResumeAcceptPayload,
  type ResumeRejectPayload,
  type ResumeRequestPayload,
} from './fileTransferEvents';
import {
  createFileTransferRuntime,
  type FileTransferRuntime,
  type TransferStatus,
} from './fileTransferRuntime';
import {
  BUFFER_HIGH_WATER,
  FILE_RESULT_IDLE_MS,
  FILE_DRAIN_IDLE_MS,
  FILE_TRANSFER_CHANNEL,
  FLOW_ACK_WAIT_TIMEOUT_MS,
  PROGRESS_EMIT_INTERVAL_MS,
  PROGRESS_EMIT_MIN_DELTA,
  PROGRESS_LOG_INTERVAL,
  SPEED_REPORT_INTERVAL_MS,
  SPEED_WINDOW_MS,
  ScopedFileDataError,
  checkpointFromReceiveState,
  sameResumeIdentity,
  type FileTransferState,
} from './fileTransferBusinessTypes';
import { createFileTransferSubscriptions } from './fileTransferSubscriptions';
import { useFileTransferRuntimeLifecycle } from './useFileTransferRuntimeLifecycle';
import { discardStaleWriter, usePendingWriterLifecycle } from './usePendingWriterLifecycle';
import { useFileCatalogControl } from './useFileCatalogControl';
import { FileSendSession } from '@/lib/transfer/fileSendSession';
import { closeAndSaveCheckpoint, saveReceivedFile } from './saveReceivedFile';
import { IntegrityCheckpointCache } from '@/lib/transfer/integrityCheckpointCache';

const CHANNEL_NAME = FILE_TRANSFER_CHANNEL;

interface PreparedOutgoingChunk {
  readonly byteLength: number;
  readonly frame: ArrayBuffer;
  readonly chunkHash: string;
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
  });
  const runtimeRef = useRef<FileTransferRuntime | null>(null);
  if (!runtimeRef.current) runtimeRef.current = createFileTransferRuntime();
  const runtime = runtimeRef.current;
  const events = runtime.events;
  const hasActiveFiles = useCallback(() =>
    runtime.receivingFiles.size > 0 || runtime.activeOutgoingTransfers.size > 0, [runtime]);
  const setTransferActivity = connection.setTransferActivity;

  const updateState = useCallback((updates: Partial<FileTransferState>) => {
    setState(prev => ({ ...prev, ...updates }));
  }, []);

  const updateFailureState = useCallback((action: TransferFailureAction): void => {
    const nextRefState = reduceTransferFailures({
      connectionError: null,
      fileFailures: runtime.fileFailures,
    }, action);
    runtime.fileFailures = nextRefState.fileFailures;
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
  }, [runtime]);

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
    updateState({ isTransferring: hasActiveFiles() });
    await events.fileFailed.emitAsync(payload);
  }, [events, hasActiveFiles, markRecoverableFileFailure, updateState]);

  const connectionRef = useRef(connection);
  useEffect(() => {
    connectionRef.current = connection;
  }, [connection]);

  const { disposeReceiveFile, takeReceiveFile } = useFileTransferRuntimeLifecycle(runtime, connection);
  const sendControlMessageWithRetry = useFileCatalogControl(runtime, connectionRef);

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

  const {
    installPendingWriter,
    registerPendingWriter,
    retainFailedPendingWriter,
    sendTrackedResumeRequest,
    unregisterPendingWriter,
  } = usePendingWriterLifecycle(runtime, connectionRef);

  const finalizeReceive = useCallback(async (fileId: string, generation: string, digest: unknown) => {
    const receive = runtime.receivingFiles.get(fileId);
    if (!receive || receive.protocolState.generation !== generation
      || receive.protocolState.phase !== 'receiving') return;
    const scope = captureReceiveOwner(fileId, receive, receive.transportEpoch, generation);
    const current = () => isCurrentReceiveOwner(
      runtime.receivingFiles.get(fileId), connectionRef.current.transportEpoch, scope,
      runtime.receivingFiles.get(fileId)?.protocolState.generation,
    );
    const assertCurrent = () => {
      if (!current()) throw new Error('旧传输代次的完成操作已失效');
    };

    const saving = receive.writeChain.then(() =>
      saveReceivedFile(receive, digest, assertCurrent, events.progressUpdate));
    receive.writeChain = saving.then(() => undefined, () => undefined);
    let result: Awaited<typeof saving>;
    try {
      result = await saving;
    } catch (error) {
      if (!current()) return;
      const reason = error instanceof Error ? error.message : String(error);
      connectionRef.current.reportProgress?.({
        id: fileId + ':' + generation, status: 'failed',
        issue: error instanceof FileIntegrityError ? 'integrity' : 'receive-failed',
      });
      sendReceiveFailure(fileId, reason, receive.protocolState, scope.transportEpoch, generation);
      await disposeReceiveFile(fileId, generation, error).catch(() => undefined);
      await emitFileFailure({ fileId, generation, reason: `文件接收失败: ${reason}`, origin: 'receive' });
      return;
    }
    if (!current()) return;
    // Terminal before any notification. Neither a lost result nor a local
    // history cleanup failure can reopen this file or rewind its writer.
    const saved = receive.protocolState;
    runtime.receivingFiles.delete(fileId);
    runtime.savedGenerations.set(fileId, generation);
    runtime.receiveProgress.delete(fileId);
    if (runtime.activeReceiveFile === fileId) runtime.activeReceiveFile = null;
    if (runtime.activeMemoryReceiveFile === fileId) runtime.activeMemoryReceiveFile = null;
    const { committedChunks, committedBytes, integrityHash, metadata } = saved;
    const conn = connectionRef.current;
    const sent = conn.sendMessage({
      type: 'file-complete-ack',
      payload: { fileId, generation, success: true, committedChunks, committedBytes, integrityHash, final: true },
    }, CHANNEL_NAME, scope.transportEpoch);
    if (!sent) console.warn('[文件传输] 文件已保存，未能通知发送方', fileId);
    conn.reportProgress?.(monitorProgress(saved, 0, true));
    if (conn.currentRoom) {
      reportAudit({
        room_code: conn.currentRoom.code, role: conn.currentRoom.role,
        feature_type: 'file_transfer', file_name: metadata.name, file_size: metadata.size,
        file_type: metadata.type, action: 'file_receive',
      });
    }
    updateState({ isTransferring: hasActiveFiles(), progress: 100 });
    events.fileProgress.emit({
      fileId, fileName: metadata.name, progress: 100, speed: 0, eta: 0,
      receivedChunks: committedChunks, totalChunks: metadata.totalChunks,
    });
    events.fileReceived.emit(result);
    if (result.streamed) {
      try {
        await events.fileSaved.emitAsync(fileId, generation);
      } catch (error) {
        markRecoverableFileFailure({
          fileId, generation, kind: 'completion-delete',
          reason: `文件已保存，清理续传记录失败: ${String(error)}`,
        });
      }
    }
  }, [disposeReceiveFile, emitFileFailure, events, hasActiveFiles, markRecoverableFileFailure, runtime, sendReceiveFailure, updateState]);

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
        const transportEpoch = connectionRef.current.transportEpoch;
        let metadata: FileMetadataV2 | null = null;
        let pending = typeof message.payload?.id === 'string'
          ? runtime.pendingStreamWriters.get(message.payload.id)
          : undefined;
        const completionOnlyRequest = typeof message.payload?.id === 'string'
          ? runtime.acceptedCompletionResumes.get(message.payload.id)
          : undefined;
        try {
          metadata = validateFileMetadata(message.payload);
          const requestedChunkLimit = runtime.requestedLocalChunkLimits.get(metadata.id);
          if (!metadata.resume && requestedChunkLimit !== undefined && metadata.chunkSize > requestedChunkLimit) {
            throw new Error('发送方选择的文件分片超过接收方声明的上限');
          }
          if (runtime.savedGenerations.get(metadata.id) === message.payload.generation) break;
          if (pending?.continuation && !metadata.resume) {
            throw new Error('自动续传需要匹配的恢复元数据');
          }
          const existingFile = runtime.receivingFiles.get(metadata.id);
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
            await disposeReceiveFile(metadata.id, existingFile.protocolState.generation, new Error('resume generation replaced'));
            if (connectionRef.current.transportEpoch !== transportEpoch) return;
            const resumeExpected: PersistedResumeIdentity = {
              fileId: existingFile.metadata.id,
              fileName: existingFile.metadata.name,
              fileSize: existingFile.metadata.size,
              fileType: existingFile.metadata.type,
              checkpointGeneration: existingFile.protocolState.generation,
              ...existingFile.durableCheckpoint,
            };
            if (resumeHandle) {
              await installPendingWriter(metadata.id, resumeHandle, resumeExpected, transportEpoch);
              if (connectionRef.current.transportEpoch !== transportEpoch) return;
            }
          }

          pending = runtime.pendingStreamWriters.get(metadata.id);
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
          const streaming = Boolean(pending || acceptedCompletionOnly);
          const protocolState = createReceiveTransferState(metadata, {
            streaming,
            activeMemoryFileId: runtime.activeMemoryReceiveFile,
            generation: message.payload.generation,
          });
          const tuning = calculateTransferTuning(metadata.size, metadata.resume, metadata.chunkSize);
          // The peer resumes at the live offset. IndexedDB may only adopt the
          // last closed prefix when ownership moves to the new generation.
          const continuation = pending?.continuation;
          const durableCheckpoint = continuation?.durableCheckpoint
            ?? checkpointFromReceiveState(protocolState, acceptedCompletionOnly);
          if (acceptedCompletionOnly) {
            if (pending) throw new Error('已保存的文件不能重新写入');
            await claimCompletionOnlyReceiptMetadata({
              metadata, request: completionOnlyRequest, senderGeneration: protocolState.generation,
              checkpoint: durableCheckpoint,
              persist: (id, checkpoint, generation, expectedGeneration) =>
                events.progressUpdate.emitAsync(id, checkpoint, false, generation, { expectedGeneration }),
            });
          } else if (pending) {
            await events.progressUpdate.emitAsync(
              metadata.id, durableCheckpoint, false, protocolState.generation,
              { expectedGeneration: pending.expected.checkpointGeneration },
            );
          }
          const ownedWriter = pending
            ? await runtime.pendingWriterOwnership.take(
                metadata.id,
                pending.ownerGeneration,
                pending.lifecycle,
              )
            : undefined;
          // Claiming the saved position and taking its writer both yield. An
          // older request must never become an active file on a new channel.
          if (connectionRef.current.transportEpoch !== transportEpoch
            || (pending && runtime.pendingStreamWriters.get(metadata.id) !== pending)
            || (acceptedCompletionOnly && runtime.acceptedCompletionResumes.get(metadata.id) !== completionOnlyRequest)) {
            if (pending && runtime.pendingStreamWriters.get(metadata.id) === pending) {
              runtime.pendingStreamWriters.delete(metadata.id);
            }
            if (ownedWriter) await discardStaleWriter(runtime, metadata.id, ownedWriter.writer);
            return;
          }
          if (pending && !ownedWriter) throw new Error('流式写入器已失效');
          if (pending) {
            runtime.pendingStreamWriters.delete(metadata.id);
            console.log('使用流式写入模式（直接写入磁盘）:', metadata.name);
          } else if (acceptedCompletionOnly && completionOnlyRequest) {
            runtime.acceptedCompletionResumes.delete(metadata.id);
            console.log('使用完成确认恢复模式（无需重新打开写入器）:', metadata.name);
          } else {
            runtime.activeMemoryReceiveFile = metadata.id;
          }
          runtime.receivingFiles.set(metadata.id, {
            metadata,
            protocolState,
            transportEpoch,
            chunks: [],
            streamWriter: ownedWriter?.writer as FileSystemWritableFileStream | undefined,
            streamHandle: pending?.handle,
            retriesAtCheckpoint: continuation?.retriesAtCheckpoint ?? 0,
            durableCheckpoint,
            lastCheckpointAt: continuation?.lastCheckpointAt ?? performance.now(),
            checkpointMs: continuation?.checkpointMs,
            flowAckInterval: tuning.flowAckIntervalChunks,
            writeChain: Promise.resolve(),
            completionOnly: acceptedCompletionOnly,
          });
          runtime.requestedLocalChunkLimits.delete(metadata.id);
          const admittedRecoveryGeneration = runtime.requestedFileRecoveryFailures.get(metadata.id);
          if (admittedRecoveryGeneration) {
            runtime.requestedFileRecoveryFailures.delete(metadata.id);
            clearRecoveredFileFailure(metadata.id, admittedRecoveryGeneration, 'recovery');
          }

          console.log('开始接收文件:', metadata.name);
          if (metadata.startChunk > 0) {
            console.log(`[断点续传] 恢复接收: ${metadata.name}, 从块 ${metadata.startChunk}/${metadata.totalChunks} 开始`);
          }

          const nowInit = Date.now();
          const initialProgress = metadata.totalChunks > 0
            ? Math.min(99.9, (protocolState.committedChunks / metadata.totalChunks) * 100)
            : 0;
          runtime.receiveProgress.set(metadata.id, {
            fastLanSamples: [],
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

          connectionRef.current.reportProgress?.({
            ...monitorProgress(protocolState, 0),
            resumeKind: metadata.resume ? (continuation ? 'live' : acceptedCompletionOnly ? 'receipt' : 'disk') : undefined,
          });
          runtime.activeReceiveFile = metadata.id;
          updateState({ isTransferring: true, progress: initialProgress, error: null });
        } catch (error) {
          if (connectionRef.current.transportEpoch !== transportEpoch) return;
          const fileId = typeof message.payload?.id === 'string' ? message.payload.id : '';
          const reason = error instanceof Error ? error.message : String(error);
          console.error('拒绝文件元数据:', reason);
          const generation = typeof message.payload?.generation === 'string' ? message.payload.generation : 'unknown';
          const active = fileId ? runtime.receivingFiles.get(fileId) : undefined;
          if (
            fileId
            && completionOnlyRequest
            && runtime.acceptedCompletionResumes.get(fileId) === completionOnlyRequest
          ) {
            runtime.acceptedCompletionResumes.delete(fileId);
          }
          if (active?.protocolState.generation === generation) {
            await disposeReceiveFile(fileId, generation, error).catch(() => undefined);
          }
          if (fileId) sendReceiveFailure(fileId, `文件元数据无效: ${reason}`, undefined, transportEpoch, generation);
          if (fileId) runtime.requestedLocalChunkLimits.delete(fileId);
          if (fileId && pending) {
            // A bad resume offer must never truncate a known good checkpoint.
            await unregisterPendingWriter(fileId, pending.ownerGeneration);
          }
          if (fileId && (!active || active.protocolState.generation === generation)) {
            await emitFileFailure({ fileId, generation, reason: `无法接收文件: ${reason}`, origin: 'metadata' });
          }
        }
        break;
      }

      case 'file-complete': {
        const { fileId, generation } = message.payload ?? {};
        await finalizeReceive(fileId, generation, message.payload);
        break;
      }

      case 'file-checkpoint':
      case 'file-complete-ack':
      case 'file-error':
      case 'file-flow-ack': {
        const { fileId, generation } = message.payload ?? {};
        const flow = runtime.flowControl.get(fileId);
        if (!flow || flow.state.generation !== generation
          || flow.state.transportEpoch !== connectionRef.current.transportEpoch) break;
        try {
          if (message.type === 'file-checkpoint') {
            flow.saving(message.payload.committedChunks, message.payload.previousMs);
          } else if (message.type === 'file-error' || message.payload.success === false) {
            const reason = message.payload.error;
            flow.fail(new Error(typeof reason === 'string' ? reason : '接收方拒绝了文件'));
          } else if (message.type === 'file-flow-ack') {
            flow.progress(message.payload);
          } else if (flow.phase === 'awaiting-result') {
            flow.result(message.payload);
            // Older v2 receivers only delete their checkpoint on this message.
            if (message.payload.final !== true) {
              connectionRef.current.sendMessage({
                type: 'file-complete-confirmed', payload: { fileId, generation },
              }, CHANNEL_NAME, flow.state.transportEpoch);
            }
          }
        } catch (error) {
          flow.fail(error instanceof Error ? error : new Error(String(error)));
        }
        break;
      }

      case 'file-complete-confirmed': {
        // Retire a legacy sender's retry timer. No local state change.
        const { fileId, generation } = message.payload ?? {};
        if (generation && runtime.savedGenerations.get(fileId) === generation) {
          connectionRef.current.sendMessage({
            type: 'file-complete-confirmed-ack', payload: { fileId, generation },
          }, CHANNEL_NAME, connectionRef.current.transportEpoch);
        }
        break;
      }

      case 'file-abort': {
        const fileId = typeof message.payload?.fileId === 'string' ? message.payload.fileId : '';
        const generation = typeof message.payload?.generation === 'string' ? message.payload.generation : '';
        if (fileId && generation) {
          const receive = runtime.receivingFiles.get(fileId);
          if (!receive || receive.protocolState.generation !== generation
            || receive.transportEpoch !== connectionRef.current.transportEpoch) break;
          const id = fileId + ':' + generation;
          const issue = abortIssue(message.payload?.issue);
          const { protocolState, streamHandle, streamWriter, durableCheckpoint, lastCheckpointAt } = receive;
          const diagnostic = {
            id, issue, bytes: protocolState.committedBytes, durableBytes: durableCheckpoint.committedBytes,
            waitMs: safeWaitMs(message.payload?.waitMs), checkpointMs: receive.checkpointMs,
          } as const;
          if (message.payload.recover === false) {
            await disposeReceiveFile(fileId, generation, new Error('发送已中止'), true);
            connectionRef.current.reportProgress?.({ ...diagnostic, status: 'failed' });
            await emitFileFailure({ fileId, generation, reason: '发送已中止，已保留可用断点', origin: 'receive' });
            break;
          }
          if (streamHandle && streamWriter) {
            // The ordered channel delivers abort after all preceding writes.
            // Reuse that exact stream and digest without copying the prefix.
            const retriesAtCheckpoint = protocolState.committedBytes === receive.metadata.startBytes
              ? receive.retriesAtCheckpoint : 0;
            connectionRef.current.reportProgress?.({ ...diagnostic, status: 'reconnecting' });
            const expected: PersistedResumeIdentity = {
              fileId,
              fileName: receive.metadata.name,
              fileSize: receive.metadata.size,
              fileType: receive.metadata.type,
              checkpointGeneration: generation,
              ...checkpointFromReceiveState(protocolState, false),
            };
            const recovery = await runAbortRecovery({
              retriesAtCheckpoint,
              pause: async () => {
                await disposeReceiveFile(fileId, generation, new Error('已暂停自动续传'), true);
              },
              registerWriter: () => {
                takeReceiveFile(fileId, generation);
                return registerPendingWriter(fileId, streamWriter, streamHandle, expected, receive.transportEpoch, {
                  durableCheckpoint, lastCheckpointAt, checkpointMs: receive.checkpointMs, retriesAtCheckpoint: retriesAtCheckpoint + 1,
                });
              },
              sendRequest: ownerGeneration => sendTrackedResumeRequest(
                expected,
                ownerGeneration,
                'abort-recovery',
                receive.transportEpoch,
              ),
              unregisterWriter: ownerGeneration => unregisterPendingWriter(fileId, ownerGeneration),
              onFailure: error => emitFileFailure({
                fileId,
                generation,
                reason: `文件自动恢复失败: ${error.message}`,
                origin: 'abort-recovery',
              }),
            });
            if (recovery === 'failed' || recovery === 'paused') {
              connectionRef.current.reportProgress?.({
                ...diagnostic, status: 'failed', issue: recovery === 'paused' ? 'retry-limit' : 'recovery-failed',
              });
            }
          } else {
            connectionRef.current.reportProgress?.({ ...diagnostic, status: 'failed' });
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
              events.fileListReceived.emit(files);
            },
            onFolderList: payload => {
              events.folderListReceived.emit(payload);
            },
          });
        } catch (catalogError) {
          console.error('拒绝不安全或过大的文件目录列表:', catalogError);
          updateState({ error: '收到不安全或过大的文件列表，已拒绝同步' });
        }
        break;

      case 'folder-list-request':
        events.folderListRequested.emit();
        break;

      case 'transfer-kind':
        if (message.payload === 'file' || message.payload === 'folder') {
          events.transferKind.emit(message.payload);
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
          runtime.requestedPeerChunkLimits.set(requestedFileId, message.payload.maxChunkSize);
        } else {
          runtime.requestedPeerChunkLimits.delete(requestedFileId);
        }
        console.log('收到文件请求:', fileName, requestedFileId);
        events.fileRequested.emit(requestedFileId, fileName);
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
        events.resumeRequest.emit(resumePayload);
        break;
      }

      case 'resume-accept': {
        // 接收方收到恢复确认
        const acceptPayload = message.payload as ResumeAcceptPayload;
        const requested = runtime.requestedResumeCheckpoints.get(acceptPayload.fileId);
        if (!requested || requested.requestGeneration !== acceptPayload.requestGeneration) break;
        if (!sameResumeIdentity(requested.checkpoint, acceptPayload)) {
          if (runtime.requestedResumeCheckpoints.get(acceptPayload.fileId) === requested) {
            runtime.requestedResumeCheckpoints.delete(acceptPayload.fileId);
          }
          await unregisterPendingWriter(acceptPayload.fileId, requested.ownerGeneration);
          updateState({ error: '发送方返回的恢复断点与本地请求不一致，已拒绝恢复' });
          break;
        }
        if (
          requested.checkpoint.awaitingCompletion
          && requested.checkpoint.committedChunks === requested.checkpoint.totalChunks
        ) {
          runtime.acceptedCompletionResumes.set(acceptPayload.fileId, requested);
        } else {
          runtime.acceptedCompletionResumes.delete(acceptPayload.fileId);
        }
        if (runtime.requestedResumeCheckpoints.get(acceptPayload.fileId) === requested) {
          runtime.requestedResumeCheckpoints.delete(acceptPayload.fileId);
        }
        if (requested.recoveryFailureGeneration) {
          clearRecoveredFileFailure(
            acceptPayload.fileId,
            requested.recoveryFailureGeneration,
            'recovery',
          );
        }
        console.log('[断点续传] 收到恢复确认:', acceptPayload);
        events.resumeAccept.emit(acceptPayload);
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
          requests: runtime.requestedResumeCheckpoints,
          fileId: rejectPayload.fileId,
          requestGeneration: rejectPayload.requestGeneration,
          disposeOwner: unregisterPendingWriter,
          afterDispose: async request => {
            const previous = request.checkpoint.checkpointGeneration;
            if (previous) {
              connectionRef.current.reportProgress?.({ id: rejectPayload.fileId + ':' + previous, status: 'failed', issue: 'resume-rejected' });
            }
            // Refusal ends this request only. The receiver keeps ownership
            // of its checkpoint and decides whether to try again or discard it.
            await emitFileFailure({
              fileId: rejectPayload.fileId,
              generation: previous ?? request.requestGeneration,
              reason: `无法继续传输: ${rejectPayload.reason}`,
              origin: 'resume-reject',
            });
          },
        });
        if (!consumed) break;
        console.log('[断点续传] 收到恢复拒绝:', rejectPayload);
        break;
      }
    }
  }, [clearRecoveredFileFailure, disposeReceiveFile, emitFileFailure, events, finalizeReceive, installPendingWriter, registerPendingWriter, runtime, takeReceiveFile, sendReceiveFailure, sendTrackedResumeRequest, unregisterPendingWriter, updateState]);

  const processIncomingData = useCallback(async (data: ArrayBuffer) => {
    let frame;
    try {
      frame = parseFileChunkFrame(data);
    } catch (error) {
      const fileId = error instanceof FileChunkDecodeError ? error.fileId : undefined;
      if (!fileId) throw error;
      const owner = runtime.receivingFiles.get(fileId);
      const ownerScope = owner
        ? captureReceiveOwner(fileId, owner, owner.transportEpoch, owner.protocolState.generation)
        : undefined;
      throw new ScopedFileDataError(fileId, error, ownerScope);
    }

    const { fileId, chunkIndex } = frame.header;
    const fileInfo = runtime.receivingFiles.get(fileId);
    if (!fileInfo) throw new ScopedFileDataError(fileId, new Error(`未找到文件 ${fileId} 的接收元数据`));
    const ownerScope = captureReceiveOwner(
      fileId,
      fileInfo,
      fileInfo.transportEpoch,
      fileInfo.protocolState.generation,
    );
    const isCurrentOwner = () => {
      const current = runtime.receivingFiles.get(fileId);
      return isCurrentReceiveOwner(
        current,
        connectionRef.current.transportEpoch,
        ownerScope,
        current?.protocolState.generation,
      );
    };
    const assertCurrentOwner = () => {
      if (!isCurrentOwner()) throw new Error('旧传输代次的数据操作已失效');
    };

    let stage: ReceiveIssue = 'receive-failed';
    const operation = fileInfo.writeChain.then(async () => {
      assertCurrentOwner();
      const nextProtocolState = await commitReceivedChunk(fileInfo.protocolState, frame);
      assertCurrentOwner();
      const progressInfo = runtime.receiveProgress.get(fileId);
      let savedCheckpoint = false;
      const { streamWriter: activeWriter, streamHandle } = fileInfo;
      if (nextProtocolState.streaming) {
        if (!activeWriter || !streamHandle) throw new Error('流式接收缺少有效写入器或文件句柄');
        const writePayload: Uint8Array<ArrayBuffer> = frame.payload.buffer instanceof ArrayBuffer
          ? new Uint8Array(
            frame.payload.buffer,
            frame.payload.byteOffset,
            frame.payload.byteLength,
          )
          : new Uint8Array(frame.payload);
        stage = 'receive-write';
        await activeWriter.write({
          type: 'write',
          position: chunkIndex * fileInfo.metadata.chunkSize,
          data: writePayload,
        });
        assertCurrentOwner();
      } else {
        fileInfo.chunks[chunkIndex] = frame.payload.slice().buffer;
      }

      const conn = connectionRef.current;
      let skipCheckpoint = false;
      if (progressInfo) {
        const sampledAt = Date.now();
        const elapsed = sampledAt - progressInfo.speedWindowStart;
        progressInfo.speedWindowBytes += frame.payload.byteLength;
        const speed = elapsed >= SPEED_WINDOW_MS ? progressInfo.speedWindowBytes * 1000 / elapsed : undefined;
        if (nextProtocolState.streaming) {
          const fresh = conn.transportMode === 'p2p' && sampledAt - progressInfo.lastChunkTime < SPEED_WINDOW_MS;
          skipCheckpoint = preferFastLan(
            progressInfo.fastLanSamples, progressInfo.fileSize, fresh ? conn.routeSnapshot : undefined,
            conn.serverNetworkHint?.sameEgress, ownerScope.transportEpoch, sampledAt, speed,
          );
        }
        progressInfo.lastChunkTime = sampledAt;
        if (speed !== undefined) {
          progressInfo.lastReportedSpeed = speed;
          progressInfo.lastReportedEta = (progressInfo.fileSize - nextProtocolState.committedBytes) / speed;
          progressInfo.speedWindowBytes = 0;
          progressInfo.speedWindowStart = sampledAt;
        }
      }

      if (nextProtocolState.streaming && streamHandle && !skipCheckpoint && shouldSaveReceiveCheckpoint({
        fileSize: fileInfo.metadata.size,
        committedBytes: nextProtocolState.committedBytes,
        checkpointBytes: fileInfo.durableCheckpoint.committedBytes,
        elapsedMs: performance.now() - fileInfo.lastCheckpointAt,
      })) {
        stage = 'checkpoint-save';
        const started = performance.now();
        const previousMs = fileInfo.checkpointMs ?? 0;
        conn.sendMessage({
          type: 'file-checkpoint',
          payload: { fileId, generation: ownerScope.generation, committedChunks: nextProtocolState.committedChunks, previousMs },
        }, CHANNEL_NAME, ownerScope.transportEpoch);
        conn.reportProgress?.({
          ...monitorProgress(nextProtocolState, 0),
          checkpointWaitMs: checkpointWaitMs(previousMs),
          durableBytes: fileInfo.durableCheckpoint.committedBytes,
        });
        await closeAndSaveCheckpoint(fileInfo, nextProtocolState, events.progressUpdate);
        assertCurrentOwner();
        stage = 'checkpoint-reopen';
        const replacementWriter = await streamHandle.createWritable({ keepExistingData: true });
        if (!isCurrentOwner()) {
          await discardStaleWriter(runtime, fileId, replacementWriter);
          return;
        }
        fileInfo.streamWriter = replacementWriter;
        fileInfo.lastCheckpointAt = performance.now();
        fileInfo.checkpointMs = Math.round(fileInfo.lastCheckpointAt - started);
        savedCheckpoint = true;
      }

      assertCurrentOwner();
      stage = 'receive-failed';
      fileInfo.protocolState = nextProtocolState;

      // The final result covers the last chunk. Intermediate ACKs only open
      // the flow window while the sender still has data to send.
      if (nextProtocolState.committedChunks < fileInfo.metadata.totalChunks
        && nextProtocolState.committedChunks % fileInfo.flowAckInterval === 0) {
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

      if (!progressInfo) return;
      const rawProgress = progressInfo.totalChunks > 0
        ? (nextProtocolState.committedChunks / progressInfo.totalChunks) * 100
        : 0;
      progressInfo.progress = Math.min(99.9, rawProgress);
      const now = Date.now();
      const reportSpeed = savedCheckpoint || now - progressInfo.lastSpeedReportTime >= SPEED_REPORT_INTERVAL_MS;
      const emitProgress = rawProgress >= 100
        || now - progressInfo.lastProgressEmitTime >= PROGRESS_EMIT_INTERVAL_MS
        || progressInfo.progress - progressInfo.lastProgressEmitProgress >= PROGRESS_EMIT_MIN_DELTA;
      if (runtime.activeReceiveFile === fileId && emitProgress) {
        updateState({ progress: progressInfo.progress });
      }
      if (emitProgress || reportSpeed) {
        events.fileProgress.emit({
          fileId,
          fileName: progressInfo.fileName,
          progress: progressInfo.progress,
          speed: reportSpeed ? progressInfo.lastReportedSpeed : undefined,
          eta: reportSpeed ? progressInfo.lastReportedEta : undefined,
          receivedChunks: nextProtocolState.committedChunks,
          totalChunks: progressInfo.totalChunks,
        });
      }
      if (reportSpeed) {
        progressInfo.lastSpeedReportTime = now;
        connectionRef.current.reportProgress?.(monitorProgress(nextProtocolState, progressInfo.lastReportedSpeed));
      }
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
      throw new ScopedFileDataError(fileId, error, ownerScope, stage);
    }
  }, [events, runtime, updateState]);

  const handleData = useCallback(async (data: ArrayBuffer) => {
    try {
      await processIncomingData(data);
    } catch (error) {
      const receiveError = error instanceof Error ? error : new Error(String(error));
      console.error('拒绝文件数据帧:', receiveError);
      const scopedFileId = error instanceof ScopedFileDataError ? error.fileId : null;
      const ownerScope = error instanceof ScopedFileDataError ? error.ownerScope : undefined;
      if (scopedFileId && ownerScope) {
        const fileInfo = runtime.receivingFiles.get(scopedFileId);
        if (!fileInfo || !isCurrentReceiveOwner(
          fileInfo,
          connectionRef.current.transportEpoch,
          ownerScope,
          fileInfo.protocolState.generation,
        )) return;
        connectionRef.current.reportProgress?.({
          id: scopedFileId + ':' + ownerScope.generation, status: 'failed',
          issue: receiveError.cause instanceof FileIntegrityError ? 'integrity'
            : error instanceof ScopedFileDataError ? error.stage : 'receive-failed',
          bytes: fileInfo.protocolState.committedBytes, durableBytes: fileInfo.durableCheckpoint.committedBytes,
        });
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
        await emitFileFailure({
          fileId: scopedFileId, generation: ownerScope.generation,
          reason: `文件数据校验失败: ${receiveError.message}`, origin: 'receive',
        });
        return;
      }
      updateState({ error: `文件数据校验失败: ${receiveError.message}`, isTransferring: hasActiveFiles() });
    }
  }, [disposeReceiveFile, emitFileFailure, hasActiveFiles, processIncomingData, runtime, updateState]);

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
    const active = connection.isConnected && hasActiveFiles();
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
        isTransferring: active,
        isWebSocketConnected: connection.isWebSocketConnected,
      };
    });
  }, [connection.isConnecting, connection.isConnected, connection.isWebSocketConnected, connection.error, connection.transportEpoch, hasActiveFiles]);

  useEffect(() => {
    setTransferActivity(state.isTransferring);
    return () => {
      setTransferActivity(false);
    };
  }, [setTransferActivity, state.isTransferring]);

  // 连接
  const connect = useCallback((roomCode: string, role: 'sender' | 'receiver') => {
    return connectionRef.current.connect(roomCode, role);
  }, []);

  const calculateIntegrityAtChunk = useCallback(async (
    file: File,
    endChunk: number,
    chunkSize: number,
    cache: IntegrityCheckpointCache,
  ) => {
    const epoch = connectionRef.current.transportEpoch;
    const nearest = cache.nearest(chunkSize, endChunk);
    let integrityHash = nearest.integrityHash;
    for (let chunkIndex = nearest.chunkIndex; chunkIndex < endChunk; chunkIndex++) {
      const start = chunkIndex * chunkSize;
      const bytes = await file.slice(start, Math.min(start + chunkSize, file.size)).arrayBuffer();
      integrityHash = await advanceIntegrityHash(integrityHash, await sha256Hex(bytes));
      connectionRef.current.noteResumeProgress(epoch);
    }
    cache.record(chunkSize, endChunk, integrityHash);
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
    const generationLifecycle = runtime.outgoingGenerations.captureLifecycle();
    let generationController: AbortController;
    try {
      await runtime.outgoingGenerationCleanupBarrier;
      generationController = await runtime.outgoingGenerations.begin(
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
    runtime.activeOutgoingTransfers.add(fileId);
    const assertGenerationActive = () => {
      generationController.signal.throwIfAborted();
      if (!runtime.outgoingGenerations.isCurrent(fileId, generation)) {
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
    let flow: FileSendSession | undefined;
    let waitStarted = 0;
    let queueFull = false;
    const noteQueueFull = () => { queueFull = true; };
    const relay = conn.transportMode === 'relay';
    try {
      events.fileProgress.emit({ fileId, fileName: file.name, progress: initialProgress, receivedChunks: startChunk, totalChunks });
      // The relay permits one active declaration per connection. P2P
      // transfers keep independent windows and can proceed concurrently.
      if (relay) {
        const previous = runtime.relaySendTail;
        runtime.relaySendTail = settledGeneration;
        await previous;
        assertGenerationActive();
      }
      const trackedFile = runtime.sentFiles.get(fileId);
      const integrityCheckpoints = trackedFile?.file === file
        ? trackedFile.integrityCheckpoints
        : new IntegrityCheckpointCache();
      const tuning = calculateTransferTuning(file.size, resume, chunkSize);
      const startIntegrityHash = await calculateIntegrityAtChunk(
        file,
        startChunk,
        chunkSize,
        integrityCheckpoints,
      );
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
      flow = new FileSendSession(initialSendState, generationController);
      runtime.flowControl.set(fileId, flow);

      assertTransferEpoch(initialSendState, connectionRef.current.transportEpoch);
      if (!connectionRef.current.sendMessage({
        type: 'file-metadata',
        payload: { ...metadata, generation },
      }, CHANNEL_NAME, expectedEpoch)) {
        throw new Error('数据通道不可用，无法发送文件元数据');
      }

      const prepareChunk = (chunkIndex: number): Promise<PreparedOutgoingChunk> => {
        const preparation = (async () => {
          const start = chunkIndex * chunkSize;
          const bytes = await file.slice(
            start,
            Math.min(start + chunkSize, file.size),
          ).arrayBuffer().catch(() => { throw new Error('读取发送文件失败', { cause: 'file-read' }); });
          const encoded = await encodeFileChunkFrameWithHash({
            fileId,
            chunkIndex,
            totalChunks,
            byteLength: bytes.byteLength,
          }, bytes);
          return {
            byteLength: bytes.byteLength,
            frame: encoded.frame,
            chunkHash: encoded.chunkHash,
          };
        })();
        void preparation.catch(() => undefined);
        return preparation;
      };

      let preparedChunk = startChunk < totalChunks
        ? prepareChunk(startChunk)
        : null;

      for (let chunkIndex = startChunk; chunkIndex < totalChunks; chunkIndex++) {
        assertGenerationActive();
        assertTransferEpoch(flow.state, connectionRef.current.transportEpoch);
        waitStarted = performance.now();
        await connectionRef.current.waitForBufferDrain(BUFFER_HIGH_WATER, expectedEpoch, {
          idleTimeoutMs: FILE_DRAIN_IDLE_MS,
          checkpointRemaining: flow.checkpointRemaining,
          signal: generationController.signal,
        });

        while (chunkIndex - flow.state.acknowledgedChunks >= tuning.flowWindowChunks) {
          waitStarted = performance.now();
          await flow.waitForProgress(FLOW_ACK_WAIT_TIMEOUT_MS);
          assertGenerationActive();
          assertTransferEpoch(flow.state, connectionRef.current.transportEpoch);
        }

        if (!preparedChunk) throw new Error('文件分片预读取状态无效');
        const prepared = await preparedChunk;
        preparedChunk = chunkIndex + 1 < totalChunks
          ? prepareChunk(chunkIndex + 1)
          : null;
        assertGenerationActive();
        assertTransferEpoch(flow.state, connectionRef.current.transportEpoch);
        const nextIntegrityHash = await advanceIntegrityHash(
          flow.state.integrityHash,
          prepared.chunkHash,
        );
        const nextSentChunks = chunkIndex + 1;
        const nextSentBytes = flow.state.sentBytes + prepared.byteLength;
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
        if (
          nextSentChunks % tuning.integrityCacheIntervalChunks === 0
          || nextSentChunks === totalChunks
        ) {
          integrityCheckpoints.record(chunkSize, nextSentChunks, nextIntegrityHash);
        }

        assertGenerationActive();
        assertTransferEpoch(flow.state, connectionRef.current.transportEpoch);
        if (!connectionRef.current.sendData(prepared.frame, expectedEpoch, noteQueueFull)) {
          if (queueFull) throw new Error('发送队列已满', { cause: 'queue-full' });
          throw new Error('发送文件数据失败', { cause: 'frame-send' });
        }
        flow.state = {
          ...flow.state,
          sentChunks: nextSentChunks,
          sentBytes: nextSentBytes,
          integrityHash: nextIntegrityHash,
          checkpoints: nextCheckpoints,
        };
        const now = Date.now();
        status.speedWindowBytes += prepared.byteLength;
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
          events.fileProgress.emit({
            fileId,
            fileName: file.name,
            progress,
            speed: reportSpeed ? status.lastReportedSpeed : undefined,
            eta: reportSpeed ? status.lastReportedEta : undefined,
            receivedChunks: nextSentChunks,
            totalChunks,
          });
        }
        if (reportSpeed) status.lastSpeedReportTime = now;
        if (emitProgress) {
          status.lastProgressEmitTime = now;
          status.lastProgressEmitProgress = progress;
        }
      }

      assertGenerationActive();
      assertTransferEpoch(flow.state, connectionRef.current.transportEpoch);
      // One ordered channel carries data and its digest. Other files may
      // continue to enqueue bytes before this receiver returns its result.
      if (!connectionRef.current.sendMessage({
        type: 'file-complete',
        payload: {
          protocolVersion: PROTOCOL_VERSION, fileId, generation, size: file.size,
          totalChunks, integrityHash: flow.state.integrityHash,
        },
      }, CHANNEL_NAME, expectedEpoch)) {
        throw new Error('无法发送文件完整性摘要');
      }
      await flow.submitted(connectionRef.current.captureBufferedSend(), FILE_RESULT_IDLE_MS);
      assertGenerationActive();
      assertTransferEpoch(flow.state, connectionRef.current.transportEpoch);
      if (runtime.sentFiles.get(fileId)?.file === file) runtime.sentFiles.delete(fileId);
      updateState({ progress: 100, error: null });
      events.fileProgress.emit({
        fileId,
        fileName: file.name,
        progress: 100,
        receivedChunks: totalChunks,
        totalChunks,
      });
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
      return true;
    } catch (error) {
      const replaced = generationController.signal.aborted && flow?.phase !== 'failed';
      const current = connectionRef.current;
      const live = current.transportEpoch === expectedEpoch && runtime.outgoingGenerations.isCurrent(fileId, generation);
      if (live && flow) {
        const incomplete = flow.state.sentChunks < totalChunks;
        const recover = !replaced && incomplete && (flow.phase === 'sending' || flow.phase === 'waiting-progress');
        // An unfinished WS declaration must be released even on rejection.
        // The receiver must never turn that cleanup into an automatic retry.
        if (recover || (relay && incomplete) || (!replaced && flow.phase === 'sending')) {
          const issue = senderIssue(error, flow.phase);
          const waitMs = issue === 'send-timeout' || issue === 'ack-timeout'
            ? Math.round(performance.now() - waitStarted) : undefined;
          current.sendMessage({
            type: 'file-abort', payload: { fileId, generation, issue, recover, waitMs },
          }, CHANNEL_NAME, expectedEpoch);
        }
      }
      if (replaced || !live) return false;
      const reason = error instanceof Error ? error.message : String(error);
      await events.fileFailed.emitAsync({ fileId, generation, reason, origin: 'send' });
      return false;
    } finally {
      if (runtime.outgoingGenerations.isCurrent(fileId, generation)) {
        runtime.flowControl.delete(fileId);
        runtime.activeOutgoingTransfers.delete(fileId);
        updateState({ isTransferring: hasActiveFiles() });
      }
      settleGeneration();
      await runtime.outgoingGenerations.finish(fileId, generation);
    }
  }, [calculateIntegrityAtChunk, events, hasActiveFiles, runtime, updateState]);

  const sendFile = useCallback(async (file: File, fileId?: string): Promise<boolean> => {
    const actualFileId = fileId || `file_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
    if (runtime.outgoingGenerations.get(actualFileId)) {
      updateState({ error: '该文件已有正在运行的发送任务' });
      return false;
    }
    const peerMaxChunkSize = runtime.requestedPeerChunkLimits.get(actualFileId);
    runtime.requestedPeerChunkLimits.delete(actualFileId);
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
  }, [runtime, sendFileGeneration, updateState]);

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
    sendControlMessageWithRetry('transfer-kind', { type: 'transfer-kind', payload: kind });
  }, [sendControlMessageWithRetry]);

  const requestFolderList = useCallback(() => {
    sendControlMessageWithRetry('folder-list-request', { type: 'folder-list-request', payload: {} });
  }, [sendControlMessageWithRetry]);

  // 请求文件
  const requestFile = useCallback((fileId: string, fileName: string) => {
    const conn = connectionRef.current;
    if (conn.getChannelState() !== 'open') {
      throw new Error('数据通道未就绪，请稍后重试');
    }

    console.log('请求文件:', fileName, fileId);

    const maxChunkSize = calculateLocalFileChunkLimit(conn.getMaxMessageSize());
    runtime.requestedLocalChunkLimits.set(fileId, maxChunkSize);

    const sent = conn.sendMessage({
      type: 'file-request',
      payload: { fileId, fileName, maxChunkSize }
    }, CHANNEL_NAME);
    if (!sent) {
      runtime.requestedLocalChunkLimits.delete(fileId);
      throw new Error('文件请求发送失败，请检查连接后重试');
    }
    const recoveryFailureGeneration = captureRecoveryFailureGeneration(
      runtime.fileFailures,
      fileId,
    );
    if (recoveryFailureGeneration) {
      runtime.requestedFileRecoveryFailures.set(fileId, recoveryFailureGeneration);
    } else {
      runtime.requestedFileRecoveryFailures.delete(fileId);
    }
  }, [runtime]);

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

  // === 断点续传功能 ===

  // 发送方追踪已发送的文件
  const trackSentFile = useCallback((file: File, fileId: string) => {
    const room = connectionRef.current.currentRoom;
    if (room) {
      const existing = runtime.sentFiles.get(fileId);
      runtime.sentFiles.set(fileId, {
        file,
        fileId,
        fileName: file.name,
        roomCode: room.code,
        integrityCheckpoints: existing?.file === file
          ? existing.integrityCheckpoints
          : new IntegrityCheckpointCache(),
      });
      console.log(`[断点续传] 追踪发送文件: ${file.name}, fileId: ${fileId}`);
    }
  }, [runtime]);

  // 发送方取消追踪已发送的文件
  const untrackSentFile = useCallback((fileId: string) => {
    runtime.sentFiles.delete(fileId);
    console.log(`[断点续传] 取消追踪文件: ${fileId}`);
  }, [runtime]);

  // 发送方从指定块开始发送（断点续传）
  const sendFileFromChunk = useCallback(async (
    file: File,
    fileId: string,
    checkpoint: ResumeCheckpointV2,
  ): Promise<boolean> => sendFileGeneration(file, fileId, checkpoint, true), [sendFileGeneration]);

  // 发送方接受恢复请求
  const acceptResume = useCallback(async (request: ResumeRequestPayload): Promise<boolean> => {
    const { fileId } = request;
    const sentFile = runtime.sentFiles.get(fileId);
    const { currentRoom: room, transportEpoch: epoch } = connectionRef.current;
    const stillCurrent = () => connectionRef.current.transportEpoch === epoch
      && connectionRef.current.currentRoom?.code === room?.code
      && runtime.sentFiles.get(fileId) === sentFile;
    if (!sentFile || !room || sentFile.roomCode !== room.code || room.role !== 'sender') {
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
      ? await calculateIntegrityAtChunk(
          sentFile.file,
          request.committedChunks,
          chunkSize,
          sentFile.integrityCheckpoints,
        )
      : '';
    if (!stillCurrent()) return false;
    if (!identityMatches || request.integrityHash !== expectedIntegrity) {
      console.error('[断点续传] 恢复检查点非法:', request);
      const rejected = connectionRef.current.sendMessage({
        type: 'resume-reject',
        payload: { fileId, reason: '恢复检查点与原文件不一致', requestGeneration: request.requestGeneration }
      }, CHANNEL_NAME);
      if (!rejected) updateState({ error: '无法发送恢复检查点拒绝消息' });
      return false;
    }

    const activeOwner = runtime.outgoingGenerations.get(fileId);
    if (activeOwner) {
      // The receiver already owns the chosen checkpoint. Aborting the old
      // local generation must not trigger a second automatic resume request.
      await runtime.outgoingGenerations.abort(
        fileId, activeOwner.generation, new Error('已从新的断点继续传输'),
      );
      if (!stillCurrent()) return false;
    }

    // 发送恢复确认
    const sent = connectionRef.current.sendMessage({
      type: 'resume-accept',
      payload: request,
    }, CHANNEL_NAME, epoch);

    if (sent) {
      console.log(`[断点续传] 发送恢复确认: ${fileId}, 从块 ${request.committedChunks} 开始`);
      void sendFileFromChunk(sentFile.file, fileId, request).then(ok => {
        if (!ok) console.warn('[断点续传] 恢复发送未完成:', fileId);
      });
      return true;
    }

    return false;
  }, [calculateIntegrityAtChunk, runtime, sendFileFromChunk, updateState]);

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

  const disconnect = useCallback(() => {
    runtime.sentFiles.clear();
    connectionRef.current.disconnect();
  }, [runtime]);

  const subscriptions = useMemo(() => createFileTransferSubscriptions(events), [events]);

  return {
    // 文件传输状态（包括连接状态）
    ...state,

    // 操作方法
    connect,
    disconnect,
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
    ...subscriptions,

    // 断点续传
    trackSentFile,
    untrackSentFile,
    sendFileFromChunk,
    acceptResume,
    rejectResume,
    requestResume,
  };
}
