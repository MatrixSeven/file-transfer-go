import { useCallback, type MutableRefObject } from 'react';
import type { WebRTCConnection, WebRTCMessage } from '../connection/types';
import { attemptControlSend } from '@/lib/transfer/controlRetry';
import type { FileTransferRuntime } from './fileTransferRuntime';
import {
  CONTROL_BUFFER_DRAIN_THRESHOLD,
  CONTROL_MAX_RETRY,
  CONTROL_RETRY_DELAY_MS,
  FILE_TRANSFER_CHANNEL,
} from './fileTransferBusinessTypes';

// Only catalog and room controls may be retried. File data and results never enter this queue.
export function useFileCatalogControl(
  runtime: FileTransferRuntime,
  connectionRef: MutableRefObject<WebRTCConnection>,
) {
  return useCallback((key: string, message: WebRTCMessage) => {
    const timers = runtime.controlRetryTimers;
    const previous = timers.get(key);
    if (previous !== undefined) {
      clearTimeout(previous);
      timers.delete(key);
    }

    const { currentRoom, transportEpoch } = connectionRef.current;
    const roomCode = currentRoom?.code;
    if (!roomCode) return false;
    const inScope = () => connectionRef.current.currentRoom?.code === roomCode
      && connectionRef.current.transportEpoch === transportEpoch;
    const send = () => connectionRef.current.sendMessage(message, FILE_TRANSFER_CHANNEL, transportEpoch);
    if (connectionRef.current.getChannelState() === 'open' && send()) return true;

    let attempts = 0;
    const schedule = () => {
      const timer = setTimeout(async () => {
        // Keep ownership during drain so a later catalog can supersede this one.
        const current = () => timers.get(key) === timer && inScope();
        const sent = current() && connectionRef.current.getChannelState() === 'open'
          && await attemptControlSend({
            waitForDrain: () => connectionRef.current.waitForBufferDrain(CONTROL_BUFFER_DRAIN_THRESHOLD, transportEpoch),
            send: () => current() && send(),
          });
        if (timers.get(key) !== timer) return;
        timers.delete(key);
        if (sent || !inScope()) return;
        if (++attempts < CONTROL_MAX_RETRY) schedule();
        else console.warn('[控制消息] 发送失败，达到最大重试次数', key);
      }, CONTROL_RETRY_DELAY_MS);
      timers.set(key, timer);
    };
    schedule();
    return false;
  }, [connectionRef, runtime]);
}
