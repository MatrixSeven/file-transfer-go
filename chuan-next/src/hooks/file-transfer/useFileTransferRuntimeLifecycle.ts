import { useCallback, useEffect, useRef } from 'react';
import type { WebRTCConnection } from '../connection/types';
import { closeAndSaveCheckpoint } from './saveReceivedFile';
import { disposeWriter } from '@/lib/transfer/writerOwnership';
import type { FileTransferRuntime } from './fileTransferRuntime';

/** Owns teardown and transport replacement for one file-transfer runtime. */
export function useFileTransferRuntimeLifecycle(
  runtime: FileTransferRuntime,
  connection: WebRTCConnection,
) {
  const lastTransportEpochRef = useRef(connection.transportEpoch);

  const roomCode = connection.currentRoom?.code;
  useEffect(() => {
    for (const [id, source] of runtime.sentFiles) {
      if (source.roomCode === connection.closedRoomCode || (roomCode && source.roomCode !== roomCode)) {
        runtime.sentFiles.delete(id);
      }
    }
  }, [connection.closedRoomCode, roomCode, runtime]);

  const abortPendingWriters = useCallback((
    reason: unknown,
    close: boolean = false,
  ): Promise<void> => {
    runtime.pendingStreamWriters.clear();
    const previousBarrier = runtime.pendingWriterCleanupBarrier;
    const aborting = runtime.pendingWriterOwnership.abortAll(reason, close);
    const orphaned = runtime.orphanedWriterOwnership.abortAll(reason, close);
    const barrier = Promise.all([
      previousBarrier.catch(() => undefined),
      aborting.then(errors => {
        if (errors.length > 0) throw new AggregateError(errors, 'pending writer cleanup failed');
      }),
      orphaned.then(errors => {
        if (errors.length > 0) throw new AggregateError(errors, 'orphaned writer cleanup failed');
      }),
    ]).then(() => undefined);
    runtime.pendingWriterCleanupBarrier = barrier.catch(() => undefined);
    return barrier;
  }, [runtime]);

  const abortOutgoingGenerations = useCallback((
    reason: unknown,
    close: boolean = false,
  ): Promise<void> => {
    const previous = runtime.outgoingGenerationCleanupBarrier;
    const cleanup = runtime.outgoingGenerations.abortAll(reason, close);
    const barrier = Promise.all([previous.catch(() => undefined), cleanup]).then(() => undefined);
    runtime.outgoingGenerationCleanupBarrier = barrier.catch(() => undefined);
    return barrier;
  }, [runtime]);

  const takeReceiveFile = useCallback((fileId: string, generation?: string) => {
    const file = runtime.receivingFiles.get(fileId);
    if (!file || (generation !== undefined && file.protocolState.generation !== generation)) return;
    runtime.receivingFiles.delete(fileId);
    runtime.receiveProgress.delete(fileId);
    if (runtime.activeReceiveFile === fileId) runtime.activeReceiveFile = null;
    if (runtime.activeMemoryReceiveFile === fileId) runtime.activeMemoryReceiveFile = null;
    return file;
  }, [runtime]);

  const disposeReceiveFile = useCallback(async (
    fileId: string,
    generation?: string,
    reason: unknown = new Error('receive transfer disposed'),
    savePrefix = false,
  ): Promise<boolean> => {
    const fileInfo = takeReceiveFile(fileId, generation);
    if (!fileInfo) return false;
    await fileInfo.writeChain.catch(() => undefined);
    const state = fileInfo.protocolState;
    // A real transport change ends this writer. Commit only verified chunks,
    // never an unverified final file or bytes from an in-flight write.
    if (savePrefix && fileInfo.streamWriter && state.phase === 'receiving'
      && state.committedBytes > fileInfo.durableCheckpoint.committedBytes
      && state.committedBytes < state.metadata.size) {
      try {
        await fileInfo.streamWriter.truncate(state.committedBytes);
        await closeAndSaveCheckpoint(fileInfo, state, runtime.events.progressUpdate);
        return true;
      } catch (error) {
        console.warn('[文件传输] 未能保存中断位置，将沿用上次持久化断点', error);
      }
    }
    if (fileInfo.streamWriter) {
      const writer = fileInfo.streamWriter;
      try {
        await disposeWriter(writer, reason);
        fileInfo.streamWriter = undefined;
      } catch (error) {
        await runtime.orphanedWriterOwnership.replace(
          fileId,
          fileInfo.protocolState.generation,
          writer,
        );
        throw error;
      }
    }
    return true;
  }, [runtime, takeReceiveFile]);

  useEffect(() => {
    const retryTimers = runtime.controlRetryTimers;
    const outgoingFlow = runtime.flowControl;
    const receiveOwners = runtime.receivingFiles;
    const orphanedWriters = runtime.orphanedWriterOwnership;
    const resumeRequests = runtime.requestedResumeCheckpoints;
    const acceptedCompletion = runtime.acceptedCompletionResumes;
    const fileRecoveryRequests = runtime.requestedFileRecoveryFailures;
    runtime.pendingWriterOwnership.reopen();
    orphanedWriters.reopen();
    runtime.outgoingGenerations.reopen();
    return () => {
      runtime.events.clear();
      retryTimers.forEach(timer => clearTimeout(timer));
      retryTimers.clear();
      outgoingFlow.clear();
      runtime.sentFiles.clear();
      runtime.savedGenerations.clear();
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
          if (!receive.streamWriter) return;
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
        }).catch(error => console.warn('[文件传输] 清理写入器失败:', error));
      }
      runtime.activeMemoryReceiveFile = null;
    };
  }, [
    abortOutgoingGenerations,
    abortPendingWriters,
    runtime,
  ]);

  useEffect(() => {
    if (connection.isConnected) return;
    void abortOutgoingGenerations(new Error('连接已断开')).catch(error => {
      console.warn('[文件传输] 连接断开时清理发送代次失败:', error);
    });
    runtime.savedGenerations.clear();
    void abortPendingWriters(new Error('连接已断开，文件写入已取消')).catch(error => {
      console.warn('[文件传输] 连接断开时清理待写入器失败:', error);
    });
    runtime.requestedResumeCheckpoints.clear();
    runtime.acceptedCompletionResumes.clear();
    runtime.requestedFileRecoveryFailures.clear();
    runtime.requestedLocalChunkLimits.clear();
    runtime.requestedPeerChunkLimits.clear();
  }, [
    abortOutgoingGenerations,
    abortPendingWriters,
    connection.isConnected,
    runtime,
  ]);

  useEffect(() => {
    if (lastTransportEpochRef.current === connection.transportEpoch) return;
    lastTransportEpochRef.current = connection.transportEpoch;
    for (const [fileId, receive] of runtime.receivingFiles) {
      if (receive.transportEpoch !== connection.transportEpoch) {
        void disposeReceiveFile(fileId, receive.protocolState.generation, new Error('传输通道已切换'), true)
          .catch(error => console.warn('[文件传输] 清理旧接收任务失败', error));
      }
    }
    runtime.requestedResumeCheckpoints.clear();
    runtime.acceptedCompletionResumes.clear();
    runtime.requestedFileRecoveryFailures.clear();
    runtime.requestedLocalChunkLimits.clear();
    runtime.requestedPeerChunkLimits.clear();
    void abortPendingWriters(new Error('传输通道已切换')).catch(error => {
      console.warn('[文件传输] 通道切换时清理待写入器失败:', error);
    });
    runtime.savedGenerations.clear();
    for (const flow of runtime.flowControl.values()) {
      if (flow.state.transportEpoch !== connection.transportEpoch) {
        flow.fail(new Error('传输通道已切换，请从断点继续'));
      }
    }
  }, [
    abortPendingWriters,
    connection.transportEpoch,
    disposeReceiveFile,
    runtime,
  ]);

  return {
    abortPendingWriters,
    abortOutgoingGenerations,
    disposeReceiveFile,
    takeReceiveFile,
  };
}
