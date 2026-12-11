import { useCallback, type MutableRefObject } from 'react';
import type { WebRTCConnection, WebRTCMessage } from '../connection/types';
import { attemptControlSend } from '@/lib/transfer/controlRetry';
import type { ScopedTransferFailure, TransferFailureKind } from '@/lib/transfer/transferFailureState';
import type {
  CompletedOutgoingResponder,
  CompletedReceiveReceipt,
  FileTransferRuntime,
} from './fileTransferRuntime';
import {
  COMPLETION_ACK_RETRY_MAX,
  COMPLETION_CONFIRM_RETRY_MAX,
  COMPLETION_RECEIPT_TTL_MS,
  COMPLETION_RESPONDER_TTL_MS,
  CONTROL_BUFFER_DRAIN_THRESHOLD,
  CONTROL_MAX_RETRY,
  CONTROL_RETRY_DELAY_MS,
  FILE_TRANSFER_CHANNEL,
} from './fileTransferBusinessTypes';

interface FileCompletionHandshakeOptions {
  runtime: FileTransferRuntime;
  connectionRef: MutableRefObject<WebRTCConnection>;
  markRecoverableFileFailure(failure: ScopedTransferFailure): void;
  clearRecoveredFileFailure(fileId: string, generation: string, kind: TransferFailureKind): void;
  releaseCompletedOutgoingSource(responder: CompletedOutgoingResponder): void;
}

/** Reliable control sends and the two-sided file completion handshake. */
export function useFileCompletionHandshake({
  runtime,
  connectionRef,
  markRecoverableFileFailure,
  clearRecoveredFileFailure,
  releaseCompletedOutgoingSource,
}: FileCompletionHandshakeOptions) {
  const clearControlRetry = useCallback((key: string, clearPending: boolean) => {
    const timer = runtime.controlRetryTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      runtime.controlRetryTimers.delete(key);
    }
    runtime.controlRetryAttempts.delete(key);
    if (clearPending) runtime.pendingControlMessages.delete(key);
  }, [runtime]);

  const scheduleControlRetry = useCallback((key: string) => {
    if (runtime.controlRetryTimers.has(key)) return;

    const timer = setTimeout(async () => {
      runtime.controlRetryTimers.delete(key);
      if (!runtime.pendingControlMessages.has(key)) {
        clearControlRetry(key, true);
        return;
      }

      const sent = await attemptControlSend({
        waitForDrain: async () => {
          const connection = connectionRef.current;
          if (connection.getChannelState() === 'open') {
            await connection.waitForBufferDrain(CONTROL_BUFFER_DRAIN_THRESHOLD);
          }
        },
        send: () => {
          const message = runtime.pendingControlMessages.get(key);
          return message
            ? connectionRef.current.sendMessage(message, FILE_TRANSFER_CHANNEL)
            : false;
        },
      });
      if (sent || !runtime.pendingControlMessages.has(key)) {
        clearControlRetry(key, true);
        return;
      }

      const attempts = (runtime.controlRetryAttempts.get(key) || 0) + 1;
      if (attempts >= CONTROL_MAX_RETRY) {
        console.warn('[控制消息] 发送失败，达到最大重试次数:', key);
        clearControlRetry(key, true);
        return;
      }
      runtime.controlRetryAttempts.set(key, attempts);
      scheduleControlRetry(key);
    }, CONTROL_RETRY_DELAY_MS);

    runtime.controlRetryTimers.set(key, timer);
  }, [clearControlRetry, connectionRef, runtime]);

  const sendControlMessageWithRetry = useCallback((key: string, message: WebRTCMessage) => {
    runtime.pendingControlMessages.set(key, message);
    runtime.controlRetryAttempts.set(key, 0);
    const connection = connectionRef.current;
    if (connection.getChannelState() !== 'open' && !connection.isPeerConnected) {
      scheduleControlRetry(key);
      return false;
    }

    const sent = connection.sendMessage(message, FILE_TRANSFER_CHANNEL);
    if (sent) clearControlRetry(key, true);
    else scheduleControlRetry(key);
    return sent;
  }, [clearControlRetry, connectionRef, runtime, scheduleControlRetry]);

  const trySendCompletionMessage = useCallback((
    message: WebRTCMessage,
    expectedEpoch: number,
  ): boolean => {
    try {
      return connectionRef.current.sendMessage(
        message,
        FILE_TRANSFER_CHANNEL,
        expectedEpoch,
      );
    } catch (error) {
      console.warn('[文件传输] 完成握手消息发送失败，将等待下一次重试:', error);
      return false;
    }
  }, [connectionRef]);

  const scheduleCompletionAckRetry = useCallback((
    fileId: string,
    generation: string,
    resetAttempts = false,
  ): void => {
    const initial = runtime.completedReceipts.getExact(fileId, generation);
    if (!initial || runtime.completedReceipts.isCommitted(fileId, generation)) return;
    if (resetAttempts) {
      if (initial.ackRetryTimer) clearTimeout(initial.ackRetryTimer);
      initial.ackRetryTimer = undefined;
      initial.ackRetryAttempts = 0;
    }

    const scheduleNext = () => {
      const receipt = runtime.completedReceipts.getExact(fileId, generation);
      if (
        !receipt
        || runtime.completedReceipts.isCommitted(fileId, generation)
        || receipt.ackRetryTimer
        || receipt.ackRetryAttempts >= COMPLETION_ACK_RETRY_MAX
      ) return;
      receipt.ackRetryTimer = setTimeout(() => {
        const current = runtime.completedReceipts.getExact(fileId, generation);
        if (!current || current !== receipt) return;
        current.ackRetryTimer = undefined;
        if (runtime.completedReceipts.isCommitted(fileId, generation)) return;
        current.ackRetryAttempts += 1;
        if (connectionRef.current.transportEpoch === current.transportEpoch) {
          const sent = trySendCompletionMessage(
            { type: 'file-complete-ack', payload: current.ack },
            current.transportEpoch,
          );
          if (sent) clearRecoveredFileFailure(fileId, generation, 'completion-ack');
          else {
            markRecoverableFileFailure({
              fileId,
              generation,
              kind: 'completion-ack',
              reason: '文件已落盘，正在重试完成确认',
            });
          }
        }
        scheduleNext();
      }, CONTROL_RETRY_DELAY_MS);
    };
    scheduleNext();
  }, [
    clearRecoveredFileFailure,
    connectionRef,
    markRecoverableFileFailure,
    runtime,
    trySendCompletionMessage,
  ]);

  const retainCompletedReceipt = useCallback((
    receipt: CompletedReceiveReceipt,
    startRetry = true,
  ): void => {
    const previous = runtime.completedReceipts.set(receipt);
    if (previous?.ackRetryTimer) clearTimeout(previous.ackRetryTimer);
    if (previous?.ttlTimer) clearTimeout(previous.ttlTimer);
    receipt.ttlTimer = setTimeout(() => {
      const removed = runtime.completedReceipts.remove(receipt.fileId, receipt.generation);
      if (removed?.ackRetryTimer) clearTimeout(removed.ackRetryTimer);
    }, COMPLETION_RECEIPT_TTL_MS);
    if (startRetry) scheduleCompletionAckRetry(receipt.fileId, receipt.generation);
  }, [runtime, scheduleCompletionAckRetry]);

  const scheduleCompletionConfirmationRetry = useCallback((
    fileId: string,
    generation: string,
    resetAttempts = false,
  ): void => {
    const initial = runtime.completedOutgoingResponders.getExact(fileId, generation);
    if (!initial) return;
    if (resetAttempts) {
      if (initial.retryTimer) clearTimeout(initial.retryTimer);
      initial.retryTimer = undefined;
      initial.retryAttempts = 0;
    }

    const sendAndSchedule = () => {
      const responder = runtime.completedOutgoingResponders.getExact(fileId, generation);
      if (!responder || responder.retryAttempts >= COMPLETION_CONFIRM_RETRY_MAX) return;
      responder.retryAttempts += 1;
      if (connectionRef.current.transportEpoch === responder.transportEpoch) {
        trySendCompletionMessage(responder.confirmation, responder.transportEpoch);
      }
      if (responder.retryAttempts >= COMPLETION_CONFIRM_RETRY_MAX) return;
      responder.retryTimer = setTimeout(() => {
        const current = runtime.completedOutgoingResponders.getExact(fileId, generation);
        if (!current || current !== responder) return;
        current.retryTimer = undefined;
        sendAndSchedule();
      }, CONTROL_RETRY_DELAY_MS);
    };
    sendAndSchedule();
  }, [connectionRef, runtime, trySendCompletionMessage]);

  const retainCompletedOutgoingResponder = useCallback((
    responder: CompletedOutgoingResponder,
  ): void => {
    const previous = runtime.completedOutgoingResponders.set(responder);
    if (previous) {
      if (previous.retryTimer) clearTimeout(previous.retryTimer);
      if (previous.ttlTimer) clearTimeout(previous.ttlTimer);
    }
    responder.ttlTimer = setTimeout(() => {
      const expired = runtime.completedOutgoingResponders.acknowledgeFinal(
        responder.fileId,
        responder.generation,
      );
      if (expired) releaseCompletedOutgoingSource(expired);
    }, COMPLETION_RESPONDER_TTL_MS);
    scheduleCompletionConfirmationRetry(responder.fileId, responder.generation, true);
  }, [releaseCompletedOutgoingSource, runtime, scheduleCompletionConfirmationRetry]);

  return {
    retainCompletedOutgoingResponder,
    retainCompletedReceipt,
    scheduleCompletionAckRetry,
    scheduleCompletionConfirmationRetry,
    sendControlMessageWithRetry,
    trySendCompletionMessage,
  };
}
