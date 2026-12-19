import { useCallback, type Dispatch, type SetStateAction } from 'react';
import type { FileInfo, FolderSyncPayload } from '@/types';
import { admitFolderFileWriter, folderLeafFileName } from '@/lib/transfer/folderWriterAdmission';
import { selectFolderFiles } from '@/lib/transfer/folderTraversal';
import { MAX_IN_MEMORY_FILE_BYTES } from '@/lib/transfer/protocolV2';
import type { useFileTransferBusiness } from './useFileTransferBusiness';
import type { PendingTransferInfo, useResumeTransfer } from './useResumeTransfer';
import type { useFolderDownloadQueue } from './useFolderDownloadQueue';

type BusinessWriterApi = Pick<
  ReturnType<typeof useFileTransferBusiness>,
  'registerStreamWriter' | 'unregisterStreamWriter' | 'retainFailedStreamWriter'
>;

type ResumeWriterApi = Pick<ReturnType<typeof useResumeTransfer>,
  'initTransfer' | 'discardTransfer' | 'pendingById' | 'resumingTransfer' | 'rememberPausedTransfer'>;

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
  onResume(info: PendingTransferInfo): Promise<boolean>;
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
  onResume,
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

    const catalog = receiveType === 'folder' ? receivedFolderPayload.files : fileList;
    const fileInfo = catalog.find(file => file.id === fileId);
    if (!fileInfo || fileInfo.status === 'downloading' || resume.resumingTransfer?.fileId === fileId) return;
    const pending = resume.pendingById.get(fileId);
    if (pending) {
      if (pending.fileName !== fileInfo.name.split('/').at(-1)
        || pending.fileSize !== fileInfo.size || pending.fileType !== fileInfo.type) {
        showToast('文件信息已变化，无法使用原断点', 'error');
        return;
      }
      await onResume(pending);
      return;
    }

    let handle: FileSystemFileHandle | undefined;
    if (typeof window !== 'undefined' && window.showSaveFilePicker) {
      try {
        handle = await window.showSaveFilePicker({
          suggestedName: receiveType === 'folder' ? folderLeafFileName(fileInfo.name) : fileInfo.name,
        });
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') return;
        console.warn('保存选择器不可用', error);
      }
    }
    if (!handle) {
      if (fileInfo.size > MAX_IN_MEMORY_FILE_BYTES) {
        showToast('该浏览器不支持大文件直接保存，请更换支持的浏览器', 'error');
        return;
      }
      requestFile(fileId);
      return;
    }

    // 选择保存位置后，写入器或断点冲突不能触发从零开始的内存下载。
    try {
      await admitFolderFileWriter({
        fileInfo,
        catalogPath: fileInfo.name,
        handle,
        initTransfer: resume.initTransfer,
        registerWriter: (writer: FileSystemWritableFileStream, fileHandle, expected) => (
          business.registerStreamWriter(fileId, writer, fileHandle, expected)
        ),
        requestFile: () => requestFile(fileId),
        unregisterWriter: ownerGeneration => business.unregisterStreamWriter(fileId, ownerGeneration),
        retainFailedWriter: writer => business.retainFailedStreamWriter(fileId, writer),
        rollbackTransfer: expected => resume.discardTransfer(fileId, expected.checkpointGeneration),
      });
    } catch (error) {
      console.error('文件保存初始化失败', error);
      await resume.rememberPausedTransfer(fileId);
      showToast('无法开始保存，请检查文件权限或使用已有断点继续传输', 'error');
    }
  }, [
    business,
    downloadBufferedFile,
    downloadedFiles,
    fileList,
    notifyDirectoryApiUnsupported,
    onResume,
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
