import { useState, useCallback, useEffect, useRef, type SetStateAction } from 'react';
import type { FileInfo } from '@/types';
import { reconcileFileSelections, type FileSelection } from '@/lib/transfer/fileSelection';

interface UseFileStateManagerProps {
  mode: 'send' | 'receive';
  pickupCode: string;
  syncFileListToReceiver: (fileInfos: FileInfo[], reason: string) => void;
  isPeerConnected: boolean;
}

export const useFileStateManager = ({
  mode,
  pickupCode,
  syncFileListToReceiver,
  isPeerConnected
}: UseFileStateManagerProps) => {
  const [selectedFiles, setSelectedFilesState] = useState<File[]>([]);
  const selectionsRef = useRef<FileSelection[]>([]);
  const [selectionRevision, setSelectionRevision] = useState(0);
  const [fileList, setFileList] = useState<FileInfo[]>([]);
  const [downloadedFiles, setDownloadedFiles] = useState<Map<string, File>>(new Map());

  // 生成文件ID
  const generateFileId = useCallback(() => {
    return Date.now().toString(36) + Math.random().toString(36).substr(2);
  }, []);

  const setSelectedFiles = useCallback((action: SetStateAction<File[]>) => {
    const currentFiles = selectionsRef.current.map(selection => selection.file);
    const nextFiles = typeof action === 'function' ? action(currentFiles) : action;
    const nextSelections = reconcileFileSelections(selectionsRef.current, nextFiles, generateFileId);
    selectionsRef.current = nextSelections;
    setSelectedFilesState(nextFiles);
    setSelectionRevision(revision => revision + 1);
    setFileList(current => {
      const currentById = new Map(current.map(info => [info.id, info]));
      return nextSelections.map(({ id, file }) => currentById.get(id) ?? {
        id,
        name: file.name,
        size: file.size,
        type: file.type,
        status: 'ready' as const,
        progress: 0,
      });
    });
  }, [generateFileId]);

  const getSelectedFileById = useCallback((fileId: string): File | undefined => (
    selectionsRef.current.find(selection => selection.id === fileId)?.file
  ), []);

  // 文件选择处理
  const handleFileSelect = useCallback((files: File[]) => {
    console.log('=== 文件选择 ===');
    console.log('新文件:', files.map(f => f.name));
    
    setSelectedFiles(prev => [...prev, ...files]);
  }, [setSelectedFiles]);

  // 清空文件
  const clearFiles = useCallback(() => {
    console.log('=== 清空文件 ===');
    selectionsRef.current = [];
    setSelectedFiles([]);
    setFileList([]);
  }, [setSelectedFiles]);

  // 重置状态
  const resetFiles = useCallback(() => {
    console.log('=== 重置文件状态 ===');
    selectionsRef.current = [];
    setSelectedFiles([]);
    setFileList([]);
    setDownloadedFiles(new Map());
  }, [setSelectedFiles]);

  // 更新文件状态
  const updateFileStatus = useCallback((fileId: string, status: FileInfo['status'], progress?: number) => {
    setFileList(prev => prev.map(item => 
      item.id === fileId 
        ? { ...item, status, progress: progress ?? item.progress }
        : item
    ));
  }, []);

  // 更新文件进度
  const updateFileProgress = useCallback((fileId: string, _fileName: string, progress: number, speed?: number, eta?: number) => {
    const newStatus = progress >= 100 ? 'completed' as const : 'downloading' as const;
    setFileList(prev => {
      let changed = false;
      const next = prev.map(item => {
        if (item.id !== fileId) {
          return item;
        }
        const nextSpeed = newStatus === 'completed' ? undefined : (speed !== undefined ? speed : item.speed);
        const nextEta = newStatus === 'completed' ? undefined : (eta !== undefined ? eta : item.eta);
        if (
          item.progress === progress &&
          item.status === newStatus &&
          item.speed === nextSpeed &&
          item.eta === nextEta
        ) {
          return item;
        }
        changed = true;
        return {
          ...item,
          progress,
          status: newStatus,
          speed: nextSpeed,
          eta: nextEta
        };
      });
      return changed ? next : prev;
    });
  }, []);

  // 仅在文件选择结构或连接状态变化时同步目录，避免把高频进度更新发回接收端。
  useEffect(() => {
    if (isPeerConnected && mode === 'send' && pickupCode) {
      const catalog: FileInfo[] = selectionsRef.current.map(({ id, file }) => ({
        id,
        name: file.name,
        size: file.size,
        type: file.type,
        status: 'ready',
        progress: 0,
      }));
      syncFileListToReceiver(catalog, '文件选择变化');
    }
  }, [selectionRevision, isPeerConnected, mode, pickupCode, syncFileListToReceiver]);

  return {
    selectedFiles,
    setSelectedFiles,
    fileList,
    setFileList,
    downloadedFiles,
    setDownloadedFiles,
    handleFileSelect,
    getSelectedFileById,
    clearFiles,
    resetFiles,
    updateFileStatus,
    updateFileProgress
  };
};
