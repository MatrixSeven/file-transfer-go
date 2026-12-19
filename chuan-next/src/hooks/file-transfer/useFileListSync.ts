import { useRef, useCallback, useEffect } from 'react';
import type { FileInfo } from '@/types';
import { surfaceCatalogSendResult, type CatalogSendResult } from '@/lib/transfer/catalogProtocol';

interface UseFileListSyncProps {
  sendFileList: (fileInfos: FileInfo[]) => CatalogSendResult;
  onSyncError: (message: string) => void;
  mode: 'send' | 'receive';
  pickupCode: string;
  isConnected: boolean;
  isPeerConnected: boolean;
  getChannelState: () => string;
}

export const useFileListSync = ({
  sendFileList,
  onSyncError,
  mode,
  pickupCode,
  isConnected,
  isPeerConnected,
  getChannelState
}: UseFileListSyncProps) => {
  const syncTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 退出当前房间或断线时，旧列表不能再发给下一个接收方。
  useEffect(() => () => {
    if (syncTimeoutRef.current !== null) clearTimeout(syncTimeoutRef.current);
    syncTimeoutRef.current = null;
  }, [mode, pickupCode, isConnected, isPeerConnected]);

  const syncFileListToReceiver = useCallback((fileInfos: FileInfo[], reason: string) => {
    if (mode !== 'send' || !pickupCode || !isConnected || !isPeerConnected) return;
    if (syncTimeoutRef.current !== null) clearTimeout(syncTimeoutRef.current);
    const timer = setTimeout(() => {
      if (syncTimeoutRef.current !== timer) return;
      syncTimeoutRef.current = null;
      if (getChannelState() !== 'open') return;
      console.log(`发送文件列表到接收方 (${reason})，共 ${fileInfos.length} 项`);
      surfaceCatalogSendResult(sendFileList(fileInfos), onSyncError);
    }, 150);
    syncTimeoutRef.current = timer;
  }, [mode, pickupCode, isConnected, isPeerConnected, getChannelState, sendFileList, onSyncError]);

  return {
    syncFileListToReceiver
  };
};
