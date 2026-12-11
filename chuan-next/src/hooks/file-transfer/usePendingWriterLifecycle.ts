import { useCallback, type MutableRefObject } from 'react';
import type { WebRTCConnection } from '../connection/types';
import {
  createEmptyCheckpoint,
  type PersistedResumeIdentity,
} from '@/lib/transfer/resumeCheckpoint';
import { disposeWriter } from '@/lib/transfer/writerOwnership';
import { runWriterTransaction } from '@/lib/transfer/writerTransaction';
import {
  sendTrackedResumeRequest as trackResumeRequestSend,
  type ResumeRequestOrigin,
  type TrackedResumeRequest,
} from '@/lib/transfer/resumeRequestTracking';
import { captureRecoveryFailureGeneration } from '@/lib/transfer/transferFailureState';
import type { FileTransferRuntime } from './fileTransferRuntime';
import { FILE_TRANSFER_CHANNEL } from './fileTransferBusinessTypes';

type PendingStreamWriter = NonNullable<
  ReturnType<FileTransferRuntime['pendingStreamWriters']['get']>
>;

/** Owns pending disk writers until incoming metadata claims them. */
export function usePendingWriterLifecycle(
  runtime: FileTransferRuntime,
  connectionRef: MutableRefObject<WebRTCConnection>,
) {
  const registerPendingWriter = useCallback(async (
    fileId: string,
    writer: FileSystemWritableFileStream,
    handle: FileSystemFileHandle,
    expected: PersistedResumeIdentity,
    expectedEpoch: number = connectionRef.current.transportEpoch,
  ): Promise<string> => {
    const lifecycle = runtime.pendingWriterOwnership.captureLifecycle();
    await runtime.pendingWriterCleanupBarrier;
    if (
      connectionRef.current.transportEpoch !== expectedEpoch
      || !runtime.pendingWriterOwnership.isLifecycleCurrent(lifecycle)
    ) {
      try {
        await disposeWriter(writer, new Error('注册写入器前生命周期或传输通道已切换'));
      } catch (error) {
        await runtime.orphanedWriterOwnership.replace(
          fileId,
          `orphan_${++runtime.pendingWriterSequence}`,
          writer,
        );
        throw error;
      }
      throw new Error('注册写入器前传输通道已切换');
    }

    const ownerGeneration = `pending_${++runtime.pendingWriterSequence}`;
    await runtime.pendingWriterOwnership.replace(fileId, ownerGeneration, writer, lifecycle);
    if (
      connectionRef.current.transportEpoch !== expectedEpoch
      || !runtime.pendingWriterOwnership.isLifecycleCurrent(lifecycle)
    ) {
      await runtime.pendingWriterOwnership.abort(
        fileId,
        ownerGeneration,
        new Error('注册写入器时传输通道已切换'),
      );
      throw new Error('注册写入器时传输通道已切换');
    }
    runtime.pendingStreamWriters.set(fileId, {
      ownerGeneration,
      lifecycle,
      handle,
      expected,
    });
    return ownerGeneration;
  }, [connectionRef, runtime]);

  const unregisterPendingWriter = useCallback(async (
    fileId: string,
    ownerGeneration?: string,
  ): Promise<void> => {
    const pending = runtime.pendingStreamWriters.get(fileId);
    if (!pending || (ownerGeneration !== undefined && pending.ownerGeneration !== ownerGeneration)) {
      return;
    }
    await runtime.pendingWriterOwnership.abort(
      fileId,
      pending.ownerGeneration,
      new Error('pending writer cancelled'),
    );
    if (runtime.pendingStreamWriters.get(fileId) === pending) {
      runtime.pendingStreamWriters.delete(fileId);
    }
    console.log('注销流式写入器:', fileId, pending.ownerGeneration);
  }, [runtime]);

  const retainFailedPendingWriter = useCallback(async (
    fileId: string,
    writer: FileSystemWritableFileStream,
  ): Promise<void> => {
    await runtime.orphanedWriterOwnership.replace(
      fileId,
      `orphan_${++runtime.pendingWriterSequence}`,
      writer,
    );
  }, [runtime]);

  const installPendingWriter = useCallback(async (
    fileId: string,
    handle: FileSystemFileHandle,
    expected: PersistedResumeIdentity,
  ): Promise<string> => {
    const result = await runWriterTransaction({
      createWriter: () => handle.createWritable({ keepExistingData: true }),
      prepareWriter: async writer => {
        await writer.truncate(expected.committedBytes);
        await writer.seek(expected.committedBytes);
      },
      registerWriter: writer => registerPendingWriter(fileId, writer, handle, expected),
      sendRequest: () => true,
      unregisterWriter: ownerGeneration => unregisterPendingWriter(fileId, ownerGeneration),
      retainFailedWriter: writer => retainFailedPendingWriter(fileId, writer),
    });
    return result.ownerGeneration;
  }, [registerPendingWriter, retainFailedPendingWriter, unregisterPendingWriter]);

  const sendTrackedResumeRequest = useCallback(async (
    checkpoint: PersistedResumeIdentity,
    ownerGeneration: string,
    origin: ResumeRequestOrigin,
    expectedEpoch: number = connectionRef.current.transportEpoch,
  ): Promise<boolean> => {
    const clientId = localStorage.getItem('chuan-client-id') || '';
    runtime.acceptedCompletionResumes.delete(checkpoint.fileId);
    const request: TrackedResumeRequest<PersistedResumeIdentity> = {
      checkpoint,
      ownerGeneration,
      requestGeneration: ownerGeneration,
      origin,
      recoveryFailureGeneration: captureRecoveryFailureGeneration(
        runtime.fileFailures,
        checkpoint.fileId,
      ),
    };
    const sent = await trackResumeRequestSend(
      runtime.requestedResumeCheckpoints,
      request,
      () => connectionRef.current.sendMessage({
        type: 'resume-request',
        payload: { clientId, ...checkpoint, requestGeneration: request.requestGeneration },
      }, FILE_TRANSFER_CHANNEL, expectedEpoch),
      unregisterPendingWriter,
    );
    if (sent) {
      console.log(`[断点续传] 发送恢复请求: ${checkpoint.fileId}, 已接收块: ${checkpoint.committedChunks}`);
    }
    return sent;
  }, [connectionRef, runtime, unregisterPendingWriter]);

  const restartPendingWriterAtZero = useCallback(async (
    fileId: string,
    pending: PendingStreamWriter,
    reason: string,
  ): Promise<void> => {
    console.warn('[断点续传] 恢复元数据不匹配，按零断点重启:', fileId, reason);
    await unregisterPendingWriter(fileId, pending.ownerGeneration);
    const checkpoint = createEmptyCheckpoint(
      pending.expected.fileSize,
      pending.expected.chunkSize,
    );
    const restartGeneration = `reset_${Date.now()}_${++runtime.pendingWriterSequence}`;
    const expected: PersistedResumeIdentity = {
      ...pending.expected,
      ...checkpoint,
      checkpointGeneration: restartGeneration,
    };
    await runWriterTransaction({
      persist: async () => {
        await runtime.events.progressUpdate.emitAsync(
          fileId,
          checkpoint,
          true,
          restartGeneration,
          {
            expectedGeneration: pending.expected.checkpointGeneration,
            ...(pending.expected.awaitingCompletion
              ? { resetAwaitingCompletion: true }
              : {}),
          },
        );
      },
      createWriter: () => pending.handle.createWritable({ keepExistingData: true }),
      prepareWriter: async writer => {
        await writer.truncate(0);
        await writer.seek(0);
      },
      registerWriter: writer => registerPendingWriter(fileId, writer, pending.handle, expected),
      sendRequest: ownerGeneration => (
        sendTrackedResumeRequest(expected, ownerGeneration, 'metadata-restart')
      ),
      unregisterWriter: ownerGeneration => unregisterPendingWriter(fileId, ownerGeneration),
      retainFailedWriter: writer => retainFailedPendingWriter(fileId, writer),
    });
  }, [
    registerPendingWriter,
    retainFailedPendingWriter,
    runtime,
    sendTrackedResumeRequest,
    unregisterPendingWriter,
  ]);

  return {
    installPendingWriter,
    registerPendingWriter,
    restartPendingWriterAtZero,
    retainFailedPendingWriter,
    sendTrackedResumeRequest,
    unregisterPendingWriter,
  };
}
