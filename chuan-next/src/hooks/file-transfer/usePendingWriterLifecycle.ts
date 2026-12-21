import { useCallback, type MutableRefObject } from 'react';
import type { WebRTCConnection } from '../connection/types';
import type { PersistedResumeIdentity } from '@/lib/transfer/resumeCheckpoint';
import { disposeWriter, WriterOwnershipTransferError, type DisposableWriter } from '@/lib/transfer/writerOwnership';
import { runWriterTransaction } from '@/lib/transfer/writerTransaction';
import {
  sendTrackedResumeRequest as trackResumeRequestSend,
  type ResumeRequestOrigin,
  type TrackedResumeRequest,
} from '@/lib/transfer/resumeRequestTracking';
import { captureRecoveryFailureGeneration } from '@/lib/transfer/transferFailureState';
import type { FileTransferRuntime, LiveContinuation } from './fileTransferRuntime';
import { FILE_TRANSFER_CHANNEL } from './fileTransferBusinessTypes';

/** A writer acquired during a connection switch has no current owner. */
export async function discardStaleWriter(runtime: FileTransferRuntime, fileId: string, writer: DisposableWriter) {
  try {
    await disposeWriter(writer, new Error('旧传输代次的写入器已失效'));
  } catch (error) {
    await runtime.orphanedWriterOwnership.replace(fileId, `orphan_${++runtime.pendingWriterSequence}`, writer);
    throw new WriterOwnershipTransferError('旧写入器清理失败', error);
  }
}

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
    continuation?: LiveContinuation,
  ): Promise<string> => {
    const lifecycle = runtime.pendingWriterOwnership.captureLifecycle();
    await runtime.pendingWriterCleanupBarrier;
    if (
      connectionRef.current.transportEpoch !== expectedEpoch
      || !runtime.pendingWriterOwnership.isLifecycleCurrent(lifecycle)
    ) {
      await discardStaleWriter(runtime, fileId, writer);
      throw new WriterOwnershipTransferError('注册写入器前传输通道已切换');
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
      throw new WriterOwnershipTransferError('注册写入器时传输通道已切换');
    }
    runtime.pendingStreamWriters.set(fileId, {
      continuation,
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
    expectedEpoch: number,
  ): Promise<string> => {
    const result = await runWriterTransaction({
      createWriter: () => handle.createWritable({ keepExistingData: true }),
      prepareWriter: async writer => {
        await writer.truncate(expected.committedBytes);
        await writer.seek(expected.committedBytes);
      },
      registerWriter: writer => registerPendingWriter(fileId, writer, handle, expected, expectedEpoch),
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

  return {
    installPendingWriter,
    registerPendingWriter,
    retainFailedPendingWriter,
    sendTrackedResumeRequest,
    unregisterPendingWriter,
  };
}
