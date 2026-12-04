import { useCallback, useEffect, useRef } from 'react';
import type { WebRTCConnection } from '../connection/types';
import { disposeWriter } from '@/lib/transfer/writerOwnership';
import type { CompletedOutgoingResponder, FileTransferRuntime } from './fileTransferRuntime';

/** Owns teardown and transport replacement for one file-transfer runtime. */
export function useFileTransferRuntimeLifecycle(
  runtime: FileTransferRuntime,
  connection: WebRTCConnection,
) {
  const lastTransportEpochRef = useRef(connection.transportEpoch);

  const rejectOutgoingTransfer = useCallback((fileId: string, error: Error) => {
    const flow = runtime.flowControl.get(fileId);
    if (flow) {
      flow.error = error;
      for (const waiter of flow.waiters) {
        clearTimeout(waiter.timer);
        clearInterval(waiter.epochTimer);
        waiter.reject(error);
      }
      flow.waiters.clear();
    }
    const completion = runtime.completionWaiters.get(fileId);
    if (!completion) return;
    clearTimeout(completion.timer);
    clearInterval(completion.epochTimer);
    runtime.completionWaiters.delete(fileId);
    completion.reject(error);
  }, [runtime]);

  const releaseCompletedOutgoingSource = useCallback((responder: CompletedOutgoingResponder) => {
    if (responder.retryTimer) clearTimeout(responder.retryTimer);
    if (responder.ttlTimer) clearTimeout(responder.ttlTimer);
    const tracked = runtime.sentFiles.get(responder.fileId);
    if (tracked?.file === responder.file && !runtime.activeOutgoingTransfers.has(responder.fileId)) {
      runtime.sentFiles.delete(responder.fileId);
    }
  }, [runtime]);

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

  const disposeReceiveFile = useCallback(async (
    fileId: string,
    generation?: string,
    reason: unknown = new Error('receive transfer disposed'),
  ): Promise<boolean> => {
    const fileInfo = runtime.receivingFiles.get(fileId);
    if (!fileInfo || (generation !== undefined && fileInfo.protocolState.generation !== generation)) {
      return false;
    }
    runtime.receivingFiles.delete(fileId);
    await fileInfo.writeChain.catch(() => undefined);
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
    runtime.receiveProgress.delete(fileId);
    if (runtime.activeReceiveFile === fileId) runtime.activeReceiveFile = null;
    if (runtime.activeMemoryReceiveFile === fileId) runtime.activeMemoryReceiveFile = null;
    return true;
  }, [runtime]);

  useEffect(() => {
    const retryTimers = runtime.controlRetryTimers;
    const retryAttempts = runtime.controlRetryAttempts;
    const pendingMessages = runtime.pendingControlMessages;
    const outgoingFlow = runtime.flowControl;
    const outgoingCompletion = runtime.completionWaiters;
    const receipts = runtime.completedReceipts;
    const responders = runtime.completedOutgoingResponders;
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
      retryAttempts.clear();
      pendingMessages.clear();
      for (const fileId of outgoingFlow.keys()) {
        rejectOutgoingTransfer(fileId, new Error('页面已关闭，文件传输已取消'));
      }
      outgoingFlow.clear();
      outgoingCompletion.clear();
      for (const receipt of receipts.clear()) {
        if (receipt.ackRetryTimer) clearTimeout(receipt.ackRetryTimer);
        if (receipt.ttlTimer) clearTimeout(receipt.ttlTimer);
      }
      for (const responder of responders.clear()) releaseCompletedOutgoingSource(responder);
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
    rejectOutgoingTransfer,
    releaseCompletedOutgoingSource,
    runtime,
  ]);

  useEffect(() => {
    if (connection.isConnected) return;
    for (const fileId of runtime.activeOutgoingTransfers) {
      rejectOutgoingTransfer(fileId, new Error('连接已断开，文件可稍后恢复传输'));
    }
    void abortOutgoingGenerations(new Error('连接已断开')).catch(error => {
      console.warn('[文件传输] 连接断开时清理发送代次失败:', error);
    });
    for (const receipt of runtime.completedReceipts.clear()) {
      if (receipt.ackRetryTimer) clearTimeout(receipt.ackRetryTimer);
      if (receipt.ttlTimer) clearTimeout(receipt.ttlTimer);
    }
    for (const responder of runtime.completedOutgoingResponders.clear()) {
      releaseCompletedOutgoingSource(responder);
    }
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
    rejectOutgoingTransfer,
    releaseCompletedOutgoingSource,
    runtime,
  ]);

  useEffect(() => {
    if (lastTransportEpochRef.current === connection.transportEpoch) return;
    lastTransportEpochRef.current = connection.transportEpoch;
    for (const [fileId, receive] of runtime.receivingFiles) {
      void disposeReceiveFile(fileId, receive.protocolState.generation, new Error('传输通道已切换'));
    }
    runtime.requestedResumeCheckpoints.clear();
    runtime.acceptedCompletionResumes.clear();
    runtime.requestedFileRecoveryFailures.clear();
    runtime.requestedLocalChunkLimits.clear();
    runtime.requestedPeerChunkLimits.clear();
    void abortPendingWriters(new Error('传输通道已切换')).catch(error => {
      console.warn('[文件传输] 通道切换时清理待写入器失败:', error);
    });
    for (const receipt of runtime.completedReceipts.clear()) {
      if (receipt.ackRetryTimer) clearTimeout(receipt.ackRetryTimer);
      if (receipt.ttlTimer) clearTimeout(receipt.ttlTimer);
    }
    for (const responder of runtime.completedOutgoingResponders.clear()) {
      releaseCompletedOutgoingSource(responder);
    }
  }, [
    abortPendingWriters,
    connection.transportEpoch,
    disposeReceiveFile,
    releaseCompletedOutgoingSource,
    runtime,
  ]);

  return {
    rejectOutgoingTransfer,
    releaseCompletedOutgoingSource,
    abortPendingWriters,
    abortOutgoingGenerations,
    disposeReceiveFile,
  };
}
