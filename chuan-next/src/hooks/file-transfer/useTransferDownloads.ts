import { useCallback, type Dispatch, type SetStateAction } from 'react';
import type { FileInfo, FolderSyncPayload } from '@/types';
import { admitFolderFileWriter, folderLeafFileName } from '@/lib/transfer/folderWriterAdmission';
import { selectFolderFiles } from '@/lib/transfer/folderTraversal';
import type { useFileTransferBusiness } from './useFileTransferBusiness';
import type { useResumeTransfer } from './useResumeTransfer';
import type { useFolderDownloadQueue } from './useFolderDownloadQueue';

type BusinessWriterApi = Pick<
  ReturnType<typeof useFileTransferBusiness>,
  'registerStreamWriter' | 'unregisterStreamWriter' | 'retainFailedStreamWriter'
>;

type ResumeWriterApi = Pick<ReturnType<typeof useResumeTransfer>, 'initTransfer' | 'discardTransfer'>;

interface TransferDownloadsOptions {
  receiveType: 'unknown' | 'file' | 'folder';
  supportsDirectoryAccessApi: boolean;
  notifyDirectoryApiUnsupported(): void;
  streamedFiles: Set<string>;
  downloadedFiles: Map<string, File>;
  setDownloadedFiles: Dispatch<SetStateAction<Map<string, File>>>;
  fileList: FileInfo[];
  receivedFolderPayload: FolderSyncPayload;
  business: BusinessWriterApi;
  resume: ResumeWriterApi;
  requestFile(fileId: string): boolean;
  enqueueFolderDownloads: ReturnType<typeof useFolderDownloadQueue>['enqueue'];
  showToast(message: string, type: 'success' | 'error'): void;
}

/** Browser download ownership for single files and directory synchronization. */
export function useTransferDownloads({
  receiveType,
  supportsDirectoryAccessApi,
  notifyDirectoryApiUnsupported,
  streamedFiles,
  downloadedFiles,
  setDownloadedFiles,
  fileList,
  receivedFolderPayload,
  business,
  resume,
  requestFile,
  enqueueFolderDownloads,
  showToast,
}: TransferDownloadsOptions) {
  const downloadBufferedFile = useCallback((fileId: string) => {
    const file = downloadedFiles.get(fileId);
    if (!file) return;

    const url = URL.createObjectURL(file);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = file.name;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    URL.revokeObjectURL(url);

    setDownloadedFiles(previous => {
      const next = new Map(previous);
      next.delete(fileId);
      return next;
    });
    showToast(`${file.name} 已保存到下载文件夹`, 'success');
  }, [downloadedFiles, setDownloadedFiles, showToast]);

  const handleDownloadRequest = useCallback(async (fileId: string) => {
    if (receiveType === 'folder' && !supportsDirectoryAccessApi) {
      notifyDirectoryApiUnsupported();
      return;
    }
    if (streamedFiles.has(fileId)) {
      showToast('文件已保存到磁盘', 'success');
      return;
    }
    if (downloadedFiles.has(fileId)) {
      downloadBufferedFile(fileId);
      return;
    }

    if (typeof window !== 'undefined' && window.showSaveFilePicker) {
      const fileInfo = fileList.find(file => file.id === fileId)
        || receivedFolderPayload.files.find(file => file.id === fileId);
      if (fileInfo) {
        try {
          const handle = await window.showSaveFilePicker({
            suggestedName: receiveType === 'folder'
              ? folderLeafFileName(fileInfo.name)
              : fileInfo.name,
          });
          await admitFolderFileWriter({
            fileInfo,
            catalogPath: fileInfo.name,
            handle,
            initTransfer: resume.initTransfer,
            registerWriter: (
              writer: FileSystemWritableFileStream,
              fileHandle: FileSystemFileHandle,
              expected,
            ) => (
              business.registerStreamWriter(fileId, writer, fileHandle, expected)
            ),
            requestFile: () => requestFile(fileId),
            unregisterWriter: ownerGeneration => (
              business.unregisterStreamWriter(fileId, ownerGeneration)
            ),
            retainFailedWriter: (writer: FileSystemWritableFileStream) => (
              business.retainFailedStreamWriter(fileId, writer)
            ),
            rollbackTransfer: expected => (
              resume.discardTransfer(fileId, expected.checkpointGeneration)
            ),
          });
          return;
        } catch (error) {
          if (error instanceof DOMException && error.name === 'AbortError') return;
          console.warn('File System Access API 不可用，回退到内存模式:', error);
        }
      }
    }

    requestFile(fileId);
  }, [
    business,
    downloadBufferedFile,
    downloadedFiles,
    fileList,
    notifyDirectoryApiUnsupported,
    receiveType,
    receivedFolderPayload.files,
    requestFile,
    resume,
    showToast,
    streamedFiles,
    supportsDirectoryAccessApi,
  ]);

  const handleSyncFolderAll = useCallback(async (folderPath: string | null) => {
    if (!supportsDirectoryAccessApi) {
      notifyDirectoryApiUnsupported();
      return;
    }

    let selectedFiles;
    try {
      selectedFiles = selectFolderFiles(receivedFolderPayload, folderPath);
    } catch (error) {
      console.error('拒绝不安全的目录路径:', error);
      showToast('目录列表包含不安全路径，已拒绝同步', 'error');
      return;
    }
    if (selectedFiles.length === 0) {
      showToast('该目录下无文件可同步', 'error');
      return;
    }

    if (typeof window === 'undefined' || !window.showDirectoryPicker) return;
    try {
      const rootHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
      enqueueFolderDownloads(selectedFiles.map(({ fileInfo, relativePath }) => ({
        id: fileInfo.id,
        fileInfo,
        rootHandle,
        relativePath,
      })));
      showToast(`已发起 ${selectedFiles.length} 个文件同步`, 'success');
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      console.error('目录选择失败:', error);
      showToast('目录同步初始化失败，请重试', 'error');
    }
  }, [
    enqueueFolderDownloads,
    notifyDirectoryApiUnsupported,
    receivedFolderPayload,
    showToast,
    supportsDirectoryAccessApi,
  ]);

  return { handleDownloadRequest, handleSyncFolderAll };
}
