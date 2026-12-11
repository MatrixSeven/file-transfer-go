import { useCallback, useEffect, useRef } from 'react';
import type { PendingTransferInfo } from './useResumeTransfer';
import type { FileInfo } from '@/types';

const RESUME_RETRY_DELAY_MS = 1200;
const MAX_RESUME_RETRY = 3;

interface UseResumeRetryOptions {
  mode: 'send' | 'receive';
  isConnected: boolean;
  getChannelState: () => string;
  checkPendingTransfers: () => Promise<PendingTransferInfo[]>;
  resumeTransfer: (info: PendingTransferInfo) => Promise<boolean>;
  updateFileStatus: (
    fileId: string,
    status: FileInfo['status'],
    progress?: number,
  ) => void;
  showToast: (message: string, type: 'success' | 'error') => void;
}

export function useResumeRetry({
  mode,
  isConnected,
  getChannelState,
  checkPendingTransfers,
  resumeTransfer,
  updateFileStatus,
  showToast,
}: UseResumeRetryOptions) {
  const timersRef = useRef<Map<string, number>>(new Map());
  const attemptsRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    const timers = timersRef.current;
    const attempts = attemptsRef.current;
    return () => {
      timers.forEach(timerId => window.clearTimeout(timerId));
      timers.clear();
      attempts.clear();
    };
  }, []);

  const clearResumeRetry = useCallback((fileId: string) => {
    const timerId = timersRef.current.get(fileId);
    if (timerId !== undefined) {
      window.clearTimeout(timerId);
      timersRef.current.delete(fileId);
    }
    attemptsRef.current.delete(fileId);
  }, []);

  const scheduleResumeRetry = useCallback((fileId: string) => {
    if (timersRef.current.has(fileId)) return;
    const attempts = attemptsRef.current.get(fileId) || 0;
    if (attempts >= MAX_RESUME_RETRY) return;
    attemptsRef.current.set(fileId, attempts + 1);

    const timerId = window.setTimeout(async () => {
      timersRef.current.delete(fileId);
      if (mode !== 'receive') return;
      if (!isConnected || getChannelState() !== 'open') {
        scheduleResumeRetry(fileId);
        return;
      }

      const refreshedTransfers = await checkPendingTransfers();
      const target = refreshedTransfers.find(item => item.fileId === fileId);
      if (!target) {
        clearResumeRetry(fileId);
        return;
      }

      const ok = await resumeTransfer(target);
      if (ok) {
        clearResumeRetry(fileId);
        updateFileStatus(target.fileId, 'downloading', target.progress);
        showToast(`已自动重试恢复 ${target.fileName}`, 'success');
      } else {
        scheduleResumeRetry(fileId);
      }
    }, RESUME_RETRY_DELAY_MS);

    timersRef.current.set(fileId, timerId);
  }, [
    checkPendingTransfers,
    clearResumeRetry,
    getChannelState,
    isConnected,
    mode,
    resumeTransfer,
    showToast,
    updateFileStatus,
  ]);

  return { clearResumeRetry, scheduleResumeRetry };
}
