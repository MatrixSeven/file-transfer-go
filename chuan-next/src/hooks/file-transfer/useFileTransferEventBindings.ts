import { useEffect, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { WebRTCConnection } from '../connection/types';
import type { FileInfo, FolderSyncPayload } from '@/types';
import type { useFileTransferBusiness } from './useFileTransferBusiness';
import type { useFileStateManager } from './useFileStateManager';
import type { useResumeTransfer } from './useResumeTransfer';

export interface FolderFileProgress {
  fileName: string;
  progress: number;
  speed?: number;
  eta?: number;
}

export interface FileSizeDialogState {
  open: boolean;
  fileName: string;
  fileSize: number;
  maxSize: number;
}

interface UseFileTransferEventBindingsOptions {
  business: ReturnType<typeof useFileTransferBusiness>;
  files: ReturnType<typeof useFileStateManager>;
  resume: ReturnType<typeof useResumeTransfer>;
  connection: WebRTCConnection;
  mode: 'send' | 'receive';
  sendMode: 'file' | 'folder';
  receiveType: 'unknown' | 'file' | 'folder';
  folderPayload: FolderSyncPayload;
  folderFileMapRef: RefObject<Map<string, File>>;
  connectionError: string | null;
  setReceiveType: Dispatch<SetStateAction<'unknown' | 'file' | 'folder'>>;
  setReceivedFolderPayload: Dispatch<SetStateAction<FolderSyncPayload>>;
  setSelectedFolderPath: Dispatch<SetStateAction<string | null>>;
  setStreamedFiles: Dispatch<SetStateAction<Set<string>>>;
  setFolderFileProgress: Dispatch<SetStateAction<Map<string, FolderFileProgress>>>;
  setFileSizeDialog: Dispatch<SetStateAction<FileSizeDialogState>>;
  getRelayMaxFileSize: () => string;
  completeFolderDownload: (fileId: string) => void;
  failFolderDownload: (fileId: string) => void;
  supportsDirectoryAccessApi: boolean;
  notifyDirectoryApiUnsupported: () => void;
  showCatalogSendFailure: (result: ReturnType<ReturnType<typeof useFileTransferBusiness>['sendFolderList']>) => void;
  showToast: (message: string, type?: 'success' | 'error' | 'info') => void;
}

export function useFileTransferEventBindings({
  business,
  files,
  resume,
  connection,
  mode,
  sendMode,
  receiveType,
  folderPayload,
  folderFileMapRef,
  connectionError,
  setReceiveType,
  setReceivedFolderPayload,
  setSelectedFolderPath,
  setStreamedFiles,
  setFolderFileProgress,
  setFileSizeDialog,
  getRelayMaxFileSize,
  completeFolderDownload,
  failFolderDownload,
  supportsDirectoryAccessApi,
  notifyDirectoryApiUnsupported,
  showCatalogSendFailure,
  showToast,
}: UseFileTransferEventBindingsOptions) {
  const {
    onFileListReceived,
    onFolderListReceived,
    onFileReceived,
    onFileProgress,
    onFileFailed,
    onProgressUpdate,
    onFileSaved,
    onFileRequested,
    onTransferKind,
    onFolderListRequested,
    onResumeAccept,
    onResumeRequest,
    sendFile,
    sendFolderList,
    requestFolderList,
    rejectResume,
    acceptResume,
    trackSentFile,
  } = business;
  const {
    setDownloadedFiles,
    setFileList,
    updateFileStatus,
    updateFileProgress,
    getSelectedFileById,
  } = files;
  const {
    updateProgress,
    completeTransfer,
    rememberPausedTransfer,
    cleanupStaleTransfers,
    checkPendingTransfers,
    showResumeDialog,
    resumingTransfer,
  } = resume;
  const { getChannelState, transportMode } = connection;

  useEffect(() => {
    const cleanups = [
      onFileListReceived((fileInfos: FileInfo[]) => {
        if (mode !== 'receive') return;
        if (!showResumeDialog && !resumingTransfer) {
          void (async () => {
            const removed = await cleanupStaleTransfers(fileInfos.map(file => file.id));
            if (removed > 0) await checkPendingTransfers();
          })();
        }
        if (receiveType === 'folder') return;
        setReceiveType('file');
        setFileList(fileInfos);
      }),
      onFolderListReceived((payload: FolderSyncPayload) => {
        if (mode !== 'receive') return;
        if (!showResumeDialog && !resumingTransfer) {
          void (async () => {
            const removed = await cleanupStaleTransfers(payload.files.map(file => file.id));
            if (removed > 0) await checkPendingTransfers();
          })();
        }
        setReceiveType('folder');
        setReceivedFolderPayload(payload);
        setSelectedFolderPath(payload.folders[0]?.path || null);
      }),
      onFileReceived(fileData => {
        if (fileData.streamed) {
          setStreamedFiles(previous => new Set(previous).add(fileData.id));
        } else {
          setDownloadedFiles(previous => {
            const next = new Map(previous);
            next.set(fileData.id, fileData.file);
            return next;
          });
        }
        updateFileStatus(fileData.id, 'completed', 100);
        completeFolderDownload(fileData.id);
      }),
      onFileFailed(async failure => {
        if ((failure.origin === 'send') !== (mode === 'send')) return;
        setFolderFileProgress(previous => {
          if (!previous.has(failure.fileId)) return previous;
          const next = new Map(previous);
          next.delete(failure.fileId);
          return next;
        });
        updateFileStatus(failure.fileId, 'ready', 0);
        showToast(failure.reason, 'error');
        if (mode === 'receive') {
          failFolderDownload(failure.fileId);
          const hasFileGeneration = failure.origin !== 'metadata';
          await rememberPausedTransfer(failure.fileId, hasFileGeneration ? failure.generation : undefined);
        }
      }),
      onFileProgress(progressInfo => {
        const completed = progressInfo.progress >= 100;
        if (connectionError && !completed) return;
        updateFileProgress(
          progressInfo.fileId,
          '',
          progressInfo.progress,
          progressInfo.speed,
          progressInfo.eta,
        );
        if (sendMode === 'folder' || receiveType === 'folder') {
          setFolderFileProgress(previous => {
            const existing = previous.get(progressInfo.fileId);
            const speed = completed ? undefined : (progressInfo.speed ?? existing?.speed);
            const eta = completed ? undefined : (progressInfo.eta ?? existing?.eta);
            if (
              existing
              && existing.fileName === progressInfo.fileName
              && existing.progress === progressInfo.progress
              && speed === existing.speed
              && eta === existing.eta
            ) return previous;
            const next = new Map(previous);
            next.set(progressInfo.fileId, {
              fileName: progressInfo.fileName,
              progress: progressInfo.progress,
              speed,
              eta,
            });
            return next;
          });
        }
      }),
      onProgressUpdate(async (fileId, checkpoint, allowReset, generation, transition) => {
        if (mode !== 'receive') return;
        await updateProgress(fileId, checkpoint, allowReset, generation, transition);
      }),
      onFileSaved(async (fileId, generation) => {
        if (mode !== 'receive') return;
        await completeTransfer(fileId, generation);
      }),
      onFileRequested((fileId: string, fileName: string) => {
        if (mode !== 'send') return;
        if (getChannelState() !== 'open') {
          showToast('连接未就绪，请稍后重试', 'error');
          return;
        }
        const file = sendMode === 'folder'
          ? folderFileMapRef.current.get(fileId)
          : getSelectedFileById(fileId);
        if (!file) {
          showToast(`无法找到文件: ${fileName}`, 'error');
          return;
        }
        if (transportMode === 'relay') {
          const maxMB = Number.parseInt(getRelayMaxFileSize() || '0', 10);
          if (maxMB > 0 && file.size > maxMB * 1024 * 1024) {
            setFileSizeDialog({
              open: true,
              fileName: file.name,
              fileSize: file.size,
              maxSize: maxMB * 1024 * 1024,
            });
            return;
          }
        }
        trackSentFile(file, fileId);
        void sendFile(file, fileId).catch(error => {
          console.error('发送文件失败:', error);
          showToast(`发送文件失败: ${fileName}，请检查连接后重试`, 'error');
          updateFileStatus(fileId, 'ready', 0);
        });
      }),
      onTransferKind(kind => {
        if (mode !== 'receive') return;
        setReceiveType(kind);
        if (kind !== 'folder') return;
        if (!supportsDirectoryAccessApi) notifyDirectoryApiUnsupported();
        requestFolderList();
      }),
      onFolderListRequested(() => {
        if (mode !== 'send' || sendMode !== 'folder' || folderPayload.files.length === 0) return;
        showCatalogSendFailure(sendFolderList(folderPayload));
      }),
      onResumeRequest(payload => {
        if (mode !== 'send') return;
        if (getChannelState() !== 'open') {
          rejectResume(payload.fileId, '连接未就绪', payload.requestGeneration);
          return;
        }
        void acceptResume(payload).then(success => {
          if (!success) showToast('无法恢复传输，文件可能已失效', 'error');
        });
      }),
      onResumeAccept(payload => {
        if (mode !== 'receive') return;
        const progress = payload.totalChunks > 0
          ? Math.min(99.9, (payload.committedChunks / payload.totalChunks) * 100)
          : 0;
        updateFileStatus(payload.fileId, 'downloading', progress);
        showToast(`开始恢复传输，从 ${payload.committedChunks} 块继续`, 'success');
      }),
    ];
    return () => cleanups.forEach(cleanup => cleanup());
  }, [
    acceptResume,
    checkPendingTransfers,
    cleanupStaleTransfers,
    completeFolderDownload,
    completeTransfer,
    rememberPausedTransfer,
    connectionError,
    failFolderDownload,
    folderFileMapRef,
    folderPayload,
    getChannelState,
    getRelayMaxFileSize,
    getSelectedFileById,
    mode,
    notifyDirectoryApiUnsupported,
    onFileSaved,
    onFileFailed,
    onFileListReceived,
    onFileProgress,
    onFileReceived,
    onFileRequested,
    onFolderListReceived,
    onFolderListRequested,
    onProgressUpdate,
    onResumeAccept,
    onResumeRequest,
    onTransferKind,
    receiveType,
    rejectResume,
    requestFolderList,
    resumingTransfer,
    sendFile,
    sendFolderList,
    sendMode,
    setDownloadedFiles,
    setFileList,
    setFileSizeDialog,
    setFolderFileProgress,
    setReceiveType,
    setReceivedFolderPayload,
    setSelectedFolderPath,
    setStreamedFiles,
    showCatalogSendFailure,
    showResumeDialog,
    showToast,
    supportsDirectoryAccessApi,
    trackSentFile,
    transportMode,
    updateFileProgress,
    updateFileStatus,
    updateProgress,
  ]);
}
