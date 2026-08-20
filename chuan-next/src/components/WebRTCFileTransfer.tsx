"use client";

import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useSharedWebRTCManager, useRoomConnection } from '@/hooks/connection';
import { useFileTransferBusiness, useFileListSync, useFileStateManager, useResumeTransfer } from '@/hooks/file-transfer';
import { useURLHandler } from '@/hooks/ui';
import { Button } from '@/components/ui/button';
import { useToast } from '@/components/ui/toast-simple';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Upload, Download, FolderSync } from 'lucide-react';
import { WebRTCFileUpload } from '@/components/webrtc/WebRTCFileUpload';
import { WebRTCFileReceive } from '@/components/webrtc/WebRTCFileReceive';
import { WebRTCFolderSend } from '@/components/webrtc/WebRTCFolderSend';
import { WebRTCFolderReceive } from '@/components/webrtc/WebRTCFolderReceive';
import { generateShortUrl } from '@/lib/short-code';
import { advanceFolderAfterFailure, LazyFolderQueue } from '@/lib/transfer/lazyFolderQueue';
import { runWriterTransaction } from '@/lib/transfer/writerTransaction';
import { canRequestFile, shouldClearTransferQueue } from '@/lib/transfer/transferFailureState';
import { normalizeFolderSyncPayload, normalizeRelativePath, selectFolderFiles } from '@/lib/transfer/folderTraversal';
import { admitFolderFileWriter, folderLeafFileName } from '@/lib/transfer/folderWriterAdmission';
import {
  normalizeFileCatalog,
  surfaceCatalogSendResult,
  type CatalogSendResult,
} from '@/lib/transfer/catalogProtocol';
import { useSiteFeatures, isFeatureEnabled } from '@/hooks/useSiteFeatures';
import { useSecurityConfig, isPasswordRequired, createRoomWithPassword } from '@/hooks/settings/useSecurityConfig';
import PasswordDialog from '@/components/ui/password-dialog';
import { ResumeTransferDialog } from '@/components/dialogs/ResumeTransferDialog';
import type { FileInfo, FolderSyncPayload } from '@/types';
import type { PendingTransferInfo } from '@/hooks/file-transfer/useResumeTransfer';

const formatFileSize = (bytes: number): string => {
  if (bytes === 0) return '0 Bytes';
  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
};

const RESUME_RETRY_DELAY_MS = 1200;
const MAX_RESUME_RETRY = 3;
const DIRECTORY_API_UNSUPPORTED_MESSAGE = '当前浏览器不支持目录访问 API，请使用最新版 Chrome/Edge';

interface FolderDownloadDescriptor {
  id: string;
  fileInfo: FileInfo;
  rootHandle: FileSystemDirectoryHandle;
  relativePath: string;
}

async function ensureNestedDirectory(root: FileSystemDirectoryHandle, segments: string[]) {
  let current = root;
  for (const segment of segments) {
    normalizeRelativePath(segment);
    current = await current.getDirectoryHandle(segment, { create: true });
  }
  return current;
}

export const WebRTCFileTransfer: React.FC = () => {
  const { showToast } = useToast();

  type TabTarget = {
    mode: 'send' | 'receive';
    sendMode?: 'file' | 'folder';
  };
  
  // 站点功能配置
  const { features, config } = useSiteFeatures();
  const { securityConfig } = useSecurityConfig();
  
  // 密码弹窗状态
  const [passwordDialog, setPasswordDialog] = useState<{
    open: boolean;
    loading: boolean;
    error: string;
  }>({ open: false, loading: false, error: '' });
  
  // 基础状态
  const [mode, setMode] = useState<'send' | 'receive'>('send');
  const [sendMode, setSendMode] = useState<'file' | 'folder'>('file');
  const [receiveType, setReceiveType] = useState<'unknown' | 'file' | 'folder'>('unknown');
  const [pickupCode, setPickupCode] = useState('');
  const [currentTransferFile, setCurrentTransferFile] = useState<{
    fileId: string;
    fileName: string;
    progress: number;
  } | null>(null);
  
  // 中继降级弹窗状态
  const [relayDialog, setRelayDialog] = useState<{
    type: 'confirm' | 'blocked';
    open: boolean;
    resolver?: (allowed: boolean) => void;
  }>({ type: 'confirm', open: false });

  // 文件大小超限弹窗状态
  const [fileSizeDialog, setFileSizeDialog] = useState<{
    open: boolean;
    fileName: string;
    fileSize: number;
    maxSize: number;
  }>({ open: false, fileName: '', fileSize: 0, maxSize: 0 });
  const [tabSwitchDialog, setTabSwitchDialog] = useState<{
    open: boolean;
    target: TabTarget | null;
  }>({ open: false, target: null });
  
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderFileMapRef = useRef<Map<string, File>>(new Map());
  const [folderPayload, setFolderPayload] = useState<FolderSyncPayload>({ folders: [], files: [] });
  const [receivedFolderPayload, setReceivedFolderPayload] = useState<FolderSyncPayload>({ folders: [], files: [] });
  const [selectedFolderPath, setSelectedFolderPath] = useState<string | null>(null);
  const [folderFileProgress, setFolderFileProgress] = useState<Map<string, {
    fileName: string;
    progress: number;
    speed?: number;
    eta?: number;
  }>>(new Map());
  const supportsDirectoryAccessApi = useMemo(() => {
    if (typeof window === 'undefined') return false;
    return typeof window.showDirectoryPicker === 'function';
  }, []);
  const folderDownloadQueueRef = useRef(new LazyFolderQueue<FolderDownloadDescriptor>());
  const resumeRetryTimersRef = useRef<Map<string, number>>(new Map());
  const resumeRetryCountsRef = useRef<Map<string, number>>(new Map());
  const directoryApiToastShownRef = useRef(false);

  // 创建共享连接
  const connection = useSharedWebRTCManager();
  
  // 使用共享连接创建业务层
  const {
    isConnected,
    isConnecting,
    isWebSocketConnected,
    error,
    connectionError,
    connect,
    disconnect,
    sendFile,
    sendFileList,
    sendFolderList,
    sendTransferKind,
    requestFolderList,
    requestFile: requestFileFromHook,
    registerStreamWriter,
    unregisterStreamWriter,
    retainFailedStreamWriter,
    onFileReceived,
    onFileListReceived,
    onFolderListReceived,
    onTransferKind,
    onFolderListRequested,
    onFileRequested,
    onFileProgress,
    onFileFailed,
    // 断点续传
    trackSentFile,
    acceptResume,
    rejectResume,
    requestResume,
    onResumeRequest,
    onResumeAccept,
    onResumeReject,
    onProgressUpdate,
    onCompletionConfirmed,
  } = useFileTransferBusiness(connection);

  const showCatalogSendFailure = useCallback((result: CatalogSendResult) => {
    surfaceCatalogSendResult(result, message => showToast(message, 'error'));
  }, [showToast]);
  const showCatalogSyncError = useCallback((message: string) => {
    showToast(message, 'error');
  }, [showToast]);

  // 使用自定义 hooks
  const { syncFileListToReceiver } = useFileListSync({
    sendFileList,
    onSyncError: showCatalogSyncError,
    mode,
    pickupCode,
    isConnected,
    isPeerConnected: connection.isPeerConnected,
    getChannelState: connection.getChannelState
  });

  // 已流式写入磁盘的文件集合（不占用内存）
  const [streamedFiles, setStreamedFiles] = useState<Set<string>>(new Set());

  const {
    selectedFiles,
    setSelectedFiles,
    fileList,
    setFileList,
    downloadedFiles,
    setDownloadedFiles,
    handleFileSelect,
    getSelectedFileById,
    clearFiles,
    updateFileStatus,
    updateFileProgress
  } = useFileStateManager({
    mode,
    pickupCode,
    syncFileListToReceiver,
    isPeerConnected: connection.isPeerConnected
  });

  // === 断点续传功能 ===
  const {
    pendingTransfers,
    showResumeDialog,
    resumingTransfer,
    checkPendingTransfers,
    initTransfer,
    updateProgress,
    completeTransfer,
    deleteTransferRecord,
    finalizeDiscardedTransfer,
    discardTransfer,
    resumeTransfer,
    prepareResumeRetry,
    skipResume,
    skipAllResume,
    closeResumeDialog,
    cleanupStaleTransfers,
  } = useResumeTransfer({
    enabled: mode === 'receive',
    roomCode: pickupCode,
    isConnected,
    isDataChannelReady: connection.getChannelState() === 'open',
    transportEpoch: connection.transportEpoch,
    onSendResumeRequest: requestResume,
    registerStreamWriter,
    unregisterStreamWriter,
    retainFailedStreamWriter,
  });

  useEffect(() => {
    const retryTimers = resumeRetryTimersRef.current;
    const retryCounts = resumeRetryCountsRef.current;
    return () => {
      retryTimers.forEach(timerId => window.clearTimeout(timerId));
      retryTimers.clear();
      retryCounts.clear();
    };
  }, []);

  const clearResumeRetry = useCallback((fileId: string) => {
    const timerId = resumeRetryTimersRef.current.get(fileId);
    if (timerId !== undefined) {
      window.clearTimeout(timerId);
      resumeRetryTimersRef.current.delete(fileId);
    }
    resumeRetryCountsRef.current.delete(fileId);
  }, []);

  const notifyDirectoryApiUnsupported = useCallback(() => {
    if (directoryApiToastShownRef.current) return;
    directoryApiToastShownRef.current = true;
    showToast(DIRECTORY_API_UNSUPPORTED_MESSAGE, 'error');
  }, [showToast]);

  useEffect(() => {
    directoryApiToastShownRef.current = false;
  }, [pickupCode, mode, sendMode]);

  const scheduleResumeRetry = useCallback((fileId: string) => {
    if (resumeRetryTimersRef.current.has(fileId)) return;
    const attempts = resumeRetryCountsRef.current.get(fileId) || 0;
    if (attempts >= MAX_RESUME_RETRY) return;
    resumeRetryCountsRef.current.set(fileId, attempts + 1);

    const timerId = window.setTimeout(async () => {
      resumeRetryTimersRef.current.delete(fileId);
      if (mode !== 'receive') return;
      if (!isConnected || connection.getChannelState() !== 'open') {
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

    resumeRetryTimersRef.current.set(fileId, timerId);
  }, [mode, isConnected, connection, checkPendingTransfers, resumeTransfer, clearResumeRetry, updateFileStatus, showToast]);

  const { joinRoom: originalJoinRoom } = useRoomConnection({
    connect,
    isConnecting,
    isConnected
  });

  useEffect(() => {
    if (mode !== 'receive' || !pickupCode) return;
    if (!isConnected || !connection.isPeerConnected) return;
    void checkPendingTransfers();
  }, [mode, pickupCode, isConnected, connection.isPeerConnected, connection.transportMode, checkPendingTransfers]);

  // 包装joinRoom函数以便设置pickupCode
  const joinRoom = useCallback(async (code: string) => {
    setPickupCode(code);
    setReceiveType('unknown');
    setReceivedFolderPayload({ folders: [], files: [] });
    setSelectedFolderPath('');
    await originalJoinRoom(code);
  }, [originalJoinRoom]);

  const { updateMode } = useURLHandler({
    featureType: 'webrtc',
    onModeChange: setMode,
    onAutoJoinRoom: joinRoom
  });

  const applyTabTarget = useCallback((target: TabTarget) => {
    if (target.mode === 'receive') {
      updateMode('receive');
      return;
    }

    setSendMode(target.sendMode || 'file');
    updateMode('send');
  }, [updateMode]);

  // === 中继降级拦截器：根据站点配置决定 P2P 失败后的行为 ===
  const configRef = useRef(config);
  const featuresRef = useRef(features);
  useEffect(() => { configRef.current = config; }, [config]);
  useEffect(() => { featuresRef.current = features; }, [features]);

  useEffect(() => {
    const interceptor = async (): Promise<boolean> => {
      const cfg = configRef.current;
      const feats = featuresRef.current;
      const relayEnabled = isFeatureEnabled(feats, 'relay_enabled', cfg);
      const autoFallback = cfg.relay_auto_fallback !== 'false'; // 默认 true

      if (!relayEnabled) {
        // WS 中继完全关闭 → 弹窗提示并阻止降级
        return new Promise<boolean>((resolve) => {
          setRelayDialog({ type: 'blocked', open: true, resolver: resolve });
        });
      }

      if (!autoFallback) {
        // 中继开启但自动降级关闭 → 弹窗确认
        return new Promise<boolean>((resolve) => {
          setRelayDialog({ type: 'confirm', open: true, resolver: resolve });
        });
      }

      // 自动降级开启 → 直接允许
      return true;
    };

    connection.setRelayFallbackInterceptor(interceptor);
    return () => {
      connection.setRelayFallbackInterceptor(null);
    };
  }, [connection]);

  // 注册 P2P 失败通知回调：当收到对方的降级通知时，根据本地配置决定弹窗行为
  useEffect(() => {
    connection.setP2PFailedNotify((reason) => {
      // 对方已明确拒绝中继 → 始终显示 blocked
      if (reason === 'p2p-failed') {
        setRelayDialog(prev => {
          if (prev.open) return prev;
          return { type: 'blocked', open: true };
        });
        return;
      }

      // reason === 'fallback-notify'：对方正在决定，本地按自身配置处理
      const cfg = configRef.current;
      const feats = featuresRef.current;
      const relayEnabled = isFeatureEnabled(feats, 'relay_enabled', cfg);
      const autoFallback = cfg.relay_auto_fallback !== 'false';

      if (!relayEnabled) {
        // 本地也关闭了中继 → blocked
        setRelayDialog(prev => {
          if (prev.open) return prev;
          return { type: 'blocked', open: true };
        });
      } else if (!autoFallback) {
        // 中继开启但自动降级关闭 → 显示与发起方相同的确认弹窗
        setRelayDialog(prev => {
          if (prev.open) return prev;
          return { type: 'confirm', open: true };
        });
      }
      // else: 自动降级开启 → 不弹窗，等待 relay-request 自动完成中继连接
    });
    return () => {
      connection.setP2PFailedNotify(null);
    };
  }, [connection]);

  // 中继弹窗确认/关闭处理
  const handleRelayDialogConfirm = useCallback(() => {
    relayDialog.resolver?.(true);
    setRelayDialog(prev => ({ ...prev, open: false, resolver: undefined }));
  }, [relayDialog.resolver]);

  const handleRelayDialogClose = useCallback(() => {
    relayDialog.resolver?.(false);
    setRelayDialog(prev => ({ ...prev, open: false, resolver: undefined }));
    // P2P 已失败且用户拒绝中继，断开连接并提示
    disconnect();
    showToast('连接已取消', 'error');
  }, [relayDialog.resolver, disconnect, showToast]);

  // 中继连接建立后自动关闭降级弹窗（接收方可能尚未点击确认）
  useEffect(() => {
    if (relayDialog.open && connection.isPeerConnected && connection.transportMode === 'relay') {
      relayDialog.resolver?.(true);
      setRelayDialog(prev => ({ ...prev, open: false, resolver: undefined }));
    }
  }, [connection.isPeerConnected, connection.transportMode, relayDialog.open, relayDialog.resolver]);

  // 创建房间 (发送模式) - 内部实现
  const doCreateRoom = async (password?: string) => {
    try {
      console.log('=== 创建房间 ===');
      console.log('选中文件数:', selectedFiles.length);
      
      // 创建后端房间 - 支持密码验证
      const data = await createRoomWithPassword(password || '', 'file_transfer');
      
      if (!data.success) {
        if (data.password_required) {
          // 需要密码但未提供或密码错误
          setPasswordDialog({ open: true, loading: false, error: data.message || '' });
          return;
        }
        throw new Error(data.message || '创建房间失败');
      }

      const code = data.code!;
      console.log('房间创建成功，取件码:', code);
      
      // 关闭密码弹窗
      setPasswordDialog({ open: false, loading: false, error: '' });
      
      // 先连接WebRTC作为发送方，再设置取件码
      await connect(code, 'sender');
      setPickupCode(code);
      
      showToast(`房间创建成功，取件码: ${code}`, "success");
    } catch (error) {
      console.error('创建房间失败:', error);
      let errorMessage = '创建房间失败';
      
      if (error instanceof Error) {
        if (error.message.includes('network') || error.message.includes('fetch')) {
          errorMessage = '网络连接失败，请检查网络后重试';
        } else if (error.message.includes('timeout')) {
          errorMessage = '请求超时，请重试';
        } else if (error.message.includes('server') || error.message.includes('500')) {
          errorMessage = '服务器错误，请稍后重试';
        } else {
          errorMessage = error.message;
        }
      }
      
      showToast(errorMessage, "error");
    }
  };

  // 创建房间 (入口)
  const generateCode = async () => {
    if (sendMode === 'folder' && !supportsDirectoryAccessApi) {
      notifyDirectoryApiUnsupported();
      return;
    }

    const hasFiles = sendMode === 'folder' ? folderPayload.files.length > 0 : selectedFiles.length > 0;
    if (!hasFiles) {
      showToast(sendMode === 'folder' ? '需要选择目录才能创建同步房间' : '需要选择文件才能创建传输房间', "error");
      return;
    }

    try {
      if (sendMode === 'folder') {
        normalizeFolderSyncPayload(folderPayload);
      } else {
        normalizeFileCatalog(fileList);
      }
    } catch (catalogError) {
      showToast(`文件列表无法发送: ${catalogError instanceof Error ? catalogError.message : String(catalogError)}`, 'error');
      return;
    }

    // 检查是否需要密码
    if (isPasswordRequired(securityConfig, 'file_transfer')) {
      setPasswordDialog({ open: true, loading: false, error: '' });
      return;
    }

    await doCreateRoom();
  };

  // 密码确认回调
  const handlePasswordConfirm = async (password: string) => {
    setPasswordDialog(prev => ({ ...prev, loading: true, error: '' }));
    await doCreateRoom(password);
  };

  // 重置连接状态 (用于连接失败后重新输入)
  const clearTransferState = useCallback(() => {
    setPickupCode('');
    setCurrentTransferFile(null);
    setSelectedFiles([]);
    setFileList([]);
    setDownloadedFiles(new Map());
    setStreamedFiles(new Set());
    setFolderPayload({ folders: [], files: [] });
    setReceivedFolderPayload({ folders: [], files: [] });
    setSelectedFolderPath(null);
    setReceiveType('unknown');
    setFolderFileProgress(new Map());
    folderFileMapRef.current = new Map();
    folderDownloadQueueRef.current.clear();
  }, [setSelectedFiles, setFileList, setDownloadedFiles]);

  const leaveCurrentRoom = useCallback(() => {
    disconnect();
    clearTransferState();
  }, [disconnect, clearTransferState]);

  const resetConnection = () => {
    console.log('=== 重置连接状态 ===');
    leaveCurrentRoom();

    // 如果是接收模式，需要手动更新URL
    // URL处理逻辑已经移到 hook 中
  };

  const requestFile = useCallback((fileId: string): boolean => {
    if (mode !== 'receive') {
      console.error('requestFile只能在接收模式下调用');
      return false;
    }

    if (!canRequestFile({ mode, isConnected, connectionError })) {
      showToast('连接已断开，请重新连接后再试', "error");
      return false;
    }

    const fileInfo = fileList.find(f => f.id === fileId) || receivedFolderPayload.files.find(f => f.id === fileId);
    if (!fileInfo) {
      console.error('找不到文件信息:', fileId);
      showToast('找不到文件信息', "error");
      return false;
    }

    if (connection.transportMode === 'relay') {
      const maxMB = parseInt(configRef.current.relay_max_file_size || '0', 10);
      if (maxMB > 0 && fileInfo.size > maxMB * 1024 * 1024) {
        setFileSizeDialog({ open: true, fileName: fileInfo.name, fileSize: fileInfo.size, maxSize: maxMB * 1024 * 1024 });
        return false;
      }
    }

    console.log('=== 开始请求文件 ===');
    console.log('文件信息:', { name: fileInfo.name, id: fileId, size: fileInfo.size });
    console.log('当前文件状态:', fileInfo.status);
    console.log('WebRTC连接状态:', { isConnected, isTransferring: !!currentTransferFile });

    setFileList(prev => {
      if (!prev.some(item => item.id === fileId)) {
        return prev;
      }
      const updated = prev.map(item =>
        item.id === fileId
          ? { ...item, status: 'downloading' as const, progress: 0 }
          : item
      );
      console.log('更新后的文件列表:', updated.find(f => f.id === fileId));
      return updated;
    });

    console.log('调用hook的requestFile...');
    try {
      requestFileFromHook(fileId, fileInfo.name);
      return true;
    } catch (requestError) {
      console.error('请求文件失败:', requestError);
      showToast(`请求文件失败: ${fileInfo.name}`, "error");

      setFileList(prev => prev.map(item =>
        item.id === fileId
          ? { ...item, status: 'ready' as const, progress: 0 }
          : item
      ));
      return false;
    }
  }, [mode, isConnected, connectionError, fileList, receivedFolderPayload.files, connection.transportMode, currentTransferFile, requestFileFromHook, showToast, setFileList]);

  const startNextFolderDownload = useCallback(async () => {
    if (mode !== 'receive') return;
    while (!folderDownloadQueueRef.current.active) {
      const descriptor = folderDownloadQueueRef.current.takeNext();
      if (!descriptor) return;
      const { fileInfo, rootHandle, relativePath } = descriptor;
      const assertDescriptorActive = () => {
        if (folderDownloadQueueRef.current.active !== descriptor) {
          throw new Error('目录下载任务已取消');
        }
      };
      let expected: Awaited<ReturnType<typeof initTransfer>> | undefined;
      let destinationHandle: FileSystemFileHandle | undefined;
      try {
        const safeRelativePath = normalizeRelativePath(relativePath);
        await runWriterTransaction({
          persist: async () => {
            assertDescriptorActive();
            const parts = safeRelativePath.split('/');
            const filename = parts.pop();
            if (!filename) throw new Error('目录文件路径缺少文件名');
            const directory = await ensureNestedDirectory(rootHandle, parts);
            destinationHandle = await directory.getFileHandle(filename, { create: true });
            assertDescriptorActive();
            expected = await initTransfer(fileInfo.id, filename, fileInfo.size, fileInfo.type, destinationHandle);
          },
          createWriter: async () => {
            assertDescriptorActive();
            if (!destinationHandle) throw new Error('目录文件句柄未初始化');
            return destinationHandle.createWritable({ keepExistingData: true });
          },
          prepareWriter: async writer => {
            assertDescriptorActive();
            await writer.truncate(0);
            await writer.seek(0);
          },
          registerWriter: async writer => {
            assertDescriptorActive();
            if (!expected || !destinationHandle) throw new Error('目录文件传输记录未初始化');
            return registerStreamWriter(fileInfo.id, writer, destinationHandle, expected);
          },
          sendRequest: () => {
            assertDescriptorActive();
            return requestFile(fileInfo.id);
          },
          unregisterWriter: ownerGeneration => unregisterStreamWriter(fileInfo.id, ownerGeneration),
          retainFailedWriter: writer => retainFailedStreamWriter(fileInfo.id, writer),
          rollbackPersistence: async () => {
            if (expected) await discardTransfer(fileInfo.id, expected.checkpointGeneration);
          },
        });
        return;
      } catch (folderError) {
        console.error('目录文件初始化失败:', fileInfo.name, folderError);
        if (folderDownloadQueueRef.current.fail(fileInfo.id)) {
          updateFileStatus(fileInfo.id, 'ready', 0);
          showToast(`目录文件初始化失败: ${fileInfo.name}`, 'error');
          continue;
        }
        return;
      }
    }
  }, [discardTransfer, initTransfer, mode, registerStreamWriter, requestFile, retainFailedStreamWriter, showToast, unregisterStreamWriter, updateFileStatus]);

  // === 注册所有数据通道回调 ===
  useEffect(() => {
    const cleanups = [
      onFileListReceived((fileInfos: FileInfo[]) => {
        if (mode !== 'receive') return;
        if (!showResumeDialog && !resumingTransfer) {
          void (async () => {
            const removed = await cleanupStaleTransfers(fileInfos.map(f => f.id));
            if (removed > 0) {
              await checkPendingTransfers();
            }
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
            const removed = await cleanupStaleTransfers(payload.files.map(f => f.id));
            if (removed > 0) {
              await checkPendingTransfers();
            }
          })();
        }
        setReceiveType('folder');
        setReceivedFolderPayload(payload);
        setSelectedFolderPath(payload.folders[0]?.path || null);
      }),
      onFileReceived((fileData) => {
        clearResumeRetry(fileData.id);
        if (fileData.streamed) {
          // 流式写入完成，文件已在磁盘上，不存到内存
          setStreamedFiles(prev => new Set(prev).add(fileData.id));
        } else {
          // 内存模式，保存 File 对象以供后续下载
          setDownloadedFiles(prev => {
            const next = new Map(prev);
            next.set(fileData.id, fileData.file);
            return next;
          });
        }
        updateFileStatus(fileData.id, 'completed', 100);
        // 完成记录保留到完成 ACK 至少成功重试一次，以支持断线后的 completion-only 恢复。
        if (folderDownloadQueueRef.current.complete(fileData.id)) {
          void startNextFolderDownload();
        }
      }),
      onFileFailed((failure) => {
        if (mode !== 'receive') return;
        clearResumeRetry(failure.fileId);
        updateFileStatus(failure.fileId, 'ready', 0);
        showToast(failure.reason, 'error');
        advanceFolderAfterFailure(folderDownloadQueueRef.current, failure.fileId, () => {
          void startNextFolderDownload();
        });
      }),
      onFileProgress((progressInfo) => {
        if (connectionError) return;
        setCurrentTransferFile(prev => {
          if (
            prev &&
            prev.fileId === progressInfo.fileId &&
            prev.fileName === progressInfo.fileName &&
            Math.abs(prev.progress - progressInfo.progress) < 0.05
          ) {
            return prev;
          }
          return {
            fileId: progressInfo.fileId,
            fileName: progressInfo.fileName,
            progress: progressInfo.progress
          };
        });
        // 协议 v2 的 fileId 是唯一身份；空名称禁用旧版按文件名回退，避免同名文件串进度。
        updateFileProgress(progressInfo.fileId, '', progressInfo.progress, progressInfo.speed, progressInfo.eta);
        if (sendMode === 'folder' || receiveType === 'folder') {
          setFolderFileProgress(prev => {
            const existing = prev.get(progressInfo.fileId);
            if (
              existing &&
              existing.fileName === progressInfo.fileName &&
              existing.progress === progressInfo.progress &&
              (progressInfo.speed ?? existing.speed) === existing.speed &&
              (progressInfo.eta ?? existing.eta) === existing.eta
            ) {
              return prev;
            }
            const next = new Map(prev);
            next.set(progressInfo.fileId, {
              fileName: progressInfo.fileName,
              progress: progressInfo.progress,
              speed: progressInfo.speed ?? existing?.speed,
              eta: progressInfo.eta ?? existing?.eta,
            });
            return next;
          });
        }
        if (progressInfo.progress >= 100 && mode === 'send') {
          setCurrentTransferFile(null);
        }
      }),
      onProgressUpdate(async (fileId, checkpoint, allowReset, generation, transition) => {
        if (mode !== 'receive') return;
        await updateProgress(fileId, checkpoint, allowReset, generation, transition);
      }),
      onCompletionConfirmed(async (fileId, generation) => {
        if (mode !== 'receive') return;
        await completeTransfer(fileId, generation);
      }),
      onFileRequested((fileId: string, fileName: string) => {
        if (mode !== 'send') return;
        // 使用 getChannelState()（稳定函数，读取 ref）替代 connection.isPeerConnected（闭包捕获值，可能过时）
        if (connection.getChannelState() !== 'open') {
          showToast('连接未就绪，请稍后重试', "error");
          return;
        }
        const file = sendMode === 'folder'
          ? folderFileMapRef.current.get(fileId)
          : getSelectedFileById(fileId);
        if (!file) {
          showToast(`无法找到文件: ${fileName}`, "error");
          return;
        }
        // 中继模式下检查文件大小限制
        if (connection.transportMode === 'relay') {
          const maxMB = parseInt(configRef.current.relay_max_file_size || '0', 10);
          if (maxMB > 0 && file.size > maxMB * 1024 * 1024) {
            setFileSizeDialog({ open: true, fileName: file.name, fileSize: file.size, maxSize: maxMB * 1024 * 1024 });
            return;
          }
        }
        // 断点续传：追踪发送的文件
        trackSentFile(file, fileId);
        updateFileStatus(fileId, 'downloading', 0);
        void (async () => {
          try {
            const sent = await sendFile(file, fileId);
            if (!sent) {
              showToast(`发送未完成: ${fileName}，请检查连接后重试或恢复传输`, "error");
              updateFileStatus(fileId, 'ready', 0);
            }
          } catch (sendError) {
            console.error('发送文件失败:', sendError);
            showToast(`发送文件失败: ${fileName}，请检查连接后重试`, "error");
            updateFileStatus(fileId, 'ready', 0);
          }
        })();
      }),
      onTransferKind((kind) => {
        if (mode !== 'receive') return;
        setReceiveType(kind);
        if (kind === 'folder') {
          if (!supportsDirectoryAccessApi) {
            notifyDirectoryApiUnsupported();
          }
          requestFolderList();
        }
      }),
      onFolderListRequested(() => {
        if (mode !== 'send' || sendMode !== 'folder') return;
        if (folderPayload.files.length === 0) return;
        showCatalogSendFailure(sendFolderList(folderPayload));
      }),
      // 断点续传：处理发送方收到的恢复请求
      onResumeRequest((payload) => {
        if (mode !== 'send') return;
        console.log('[断点续传] 收到恢复请求:', payload);
        // 检查连接状态
        if (connection.getChannelState() !== 'open') {
          console.error('[断点续传] DataChannel 未就绪，拒绝恢复');
          rejectResume(payload.fileId, '连接未就绪', payload.requestGeneration);
          return;
        }
        // 接受恢复请求，从指定块开始发送
        void acceptResume(payload).then(success => {
          if (!success) showToast('无法恢复传输，文件可能已失效', 'error');
        });
      }),
      // 断点续传：处理接收方收到恢复确认
      onResumeAccept((payload) => {
        if (mode !== 'receive') return;
        clearResumeRetry(payload.fileId);
        console.log('[断点续传] 发送方确认恢复:', payload);
        const resumedProgress = payload.totalChunks > 0 ? (payload.committedChunks / payload.totalChunks) * 100 : 100;
        updateFileStatus(payload.fileId, 'downloading', resumedProgress);
        showToast(`开始恢复传输，从 ${payload.committedChunks} 块继续`, 'success');
      }),
      // 断点续传：处理接收方收到恢复拒绝
      onResumeReject(async (payload, phase) => {
        if (mode !== 'receive') return;
        const nonTerminalReasons = ['繁忙', '稍后重试', '连接未就绪'];
        const shouldKeepRecord = nonTerminalReasons.some(keyword => payload.reason.includes(keyword));
        if (phase === 'before-dispose') {
          if (payload.origin === 'manual' && !shouldKeepRecord) {
            await deleteTransferRecord(payload.fileId, payload.checkpointGeneration);
          }
          return;
        }

        console.log('[断点续传] 发送方拒绝恢复:', payload);
        if (payload.origin !== 'manual') {
          clearResumeRetry(payload.fileId);
          return;
        }
        if (!shouldKeepRecord) {
          showToast(`无法恢复传输: ${payload.reason}`, 'error');
          clearResumeRetry(payload.fileId);
          await finalizeDiscardedTransfer(
            payload.fileId,
            payload.checkpointGeneration,
            payload.ownerGeneration,
          );
        } else {
          const refreshed = await prepareResumeRetry(payload.fileId, payload.ownerGeneration);
          if (!refreshed) return;
          showToast(`恢复暂不可用，自动重试中: ${payload.reason}`, 'info');
          scheduleResumeRetry(payload.fileId);
        }
      })
    ];
    return () => cleanups.forEach(cleanup => cleanup());
  }, [onFileListReceived, onFolderListReceived, onFileReceived, onFileProgress, onFileFailed, onProgressUpdate, onCompletionConfirmed, onFileRequested, onTransferKind, onFolderListRequested,
      mode, receiveType, sendMode, sendFile, showToast, updateFileStatus, updateFileProgress, updateProgress,
      folderPayload, sendFolderList, requestFolderList, connectionError, receivedFolderPayload.files, startNextFolderDownload, rejectResume, acceptResume, completeTransfer, deleteTransferRecord, finalizeDiscardedTransfer, discardTransfer, prepareResumeRetry, cleanupStaleTransfers, checkPendingTransfers, clearResumeRetry, scheduleResumeRetry, showResumeDialog, resumingTransfer, supportsDirectoryAccessApi, notifyDirectoryApiUnsupported, trackSentFile, getSelectedFileById,
      connection, onResumeAccept, onResumeReject, onResumeRequest, setDownloadedFiles, setFileList, showCatalogSendFailure]);

  useEffect(() => {
    if (mode !== 'send') return;
    if (!pickupCode || !isConnected || !connection.isPeerConnected) return;
    sendTransferKind(sendMode === 'folder' ? 'folder' : 'file');
    if (sendMode === 'folder' && folderPayload.files.length > 0) {
      showCatalogSendFailure(sendFolderList(folderPayload));
    }
  }, [mode, pickupCode, isConnected, connection.isPeerConnected, sendMode, sendTransferKind, sendFolderList, folderPayload, showCatalogSendFailure]);

  // === 错误处理和连接状态清理 ===
  const lastErrorRef = useRef<string>('');
  useEffect(() => {
    // 处理新错误
    const visibleError = connectionError || error;
    if (visibleError && visibleError !== lastErrorRef.current) {
      lastErrorRef.current = visibleError;
      const errorMap: [string, string][] = [
        ['WebSocket', '服务器连接失败，请检查网络连接或稍后重试'],
        ['数据通道', '数据通道连接失败，请重新尝试连接'],
        ['连接超时', '连接超时，请检查网络状况或重新尝试'],
        ['连接失败', 'WebRTC连接失败，可能是网络环境限制，请尝试刷新页面'],
        ['信令错误', '信令服务器错误，请稍后重试'],
        ['创建连接失败', '无法建立P2P连接，请检查网络设置'],
      ];
      const matched = errorMap.find(([key]) => visibleError.includes(key));
      showToast(matched ? matched[1] : visibleError, "error");
    }

    // 连接断开时清理传输状态
    const isDisconnected = shouldClearTransferQueue({
      hasRoom: Boolean(pickupCode),
      isConnecting,
      isConnected,
      connectionError,
    });
    if (isDisconnected && (fileList.length > 0 || currentTransferFile)) {
      if (!connectionError && !isWebSocketConnected) {
        showToast('与服务器的连接已断开，请重新连接', "error");
      }
      setCurrentTransferFile(null);
      folderDownloadQueueRef.current.clear();
      setFileList(prev => {
        const hasDownloading = prev.some(item => item.status === 'downloading');
        return hasDownloading
          ? prev.map(item => item.status === 'downloading' ? { ...item, status: 'ready' as const, progress: 0 } : item)
          : prev;
      });
    }
  }, [connectionError, error, isConnected, isConnecting, isWebSocketConnected, pickupCode, showToast, currentTransferFile, fileList.length, setFileList]);

  // 复制取件码
  const copyCode = () => {
    navigator.clipboard.writeText(pickupCode);
    showToast("取件码已复制", "success");
  };

  // 复制链接
  const copyLink = () => {
    const link = generateShortUrl(window.location.origin, { type: 'webrtc', mode: 'receive', code: pickupCode });
    navigator.clipboard.writeText(link);
    showToast("取件链接已复制", "success");
  };

  // 重置状态
  const resetRoom = () => {
    console.log('=== 重置房间 ===');
    leaveCurrentRoom();
  };

  const handleTabChange = useCallback((target: TabTarget) => {
    if (target.mode === 'send' && target.sendMode === 'folder' && !supportsDirectoryAccessApi) {
      notifyDirectoryApiUnsupported();
      return;
    }

    const isSameTab = target.mode === mode && (target.mode === 'receive' || target.sendMode === sendMode);
    if (isSameTab) return;

    const hasActiveRoom = Boolean(pickupCode);
    if (hasActiveRoom) {
      setTabSwitchDialog({ open: true, target });
      return;
    }

    applyTabTarget(target);
  }, [mode, sendMode, pickupCode, applyTabTarget, supportsDirectoryAccessApi, notifyDirectoryApiUnsupported]);

  const handleTabSwitchConfirm = useCallback(() => {
    const target = tabSwitchDialog.target;
    if (!target) {
      setTabSwitchDialog({ open: false, target: null });
      return;
    }

    leaveCurrentRoom();
    applyTabTarget(target);
    setTabSwitchDialog({ open: false, target: null });
  }, [tabSwitchDialog.target, leaveCurrentRoom, applyTabTarget]);

  const handleTabSwitchCancel = useCallback(() => {
    setTabSwitchDialog({ open: false, target: null });
  }, []);

  // 添加更多文件
  const addMoreFiles = () => {
    fileInputRef.current?.click();
  };

  const handleFolderPayloadChange = (payload: FolderSyncPayload, fileMap: Map<string, File>) => {
    folderFileMapRef.current = fileMap;
    setFolderPayload(payload);
    if (mode === 'send' && pickupCode && isConnected && connection.isPeerConnected) {
      sendTransferKind('folder');
      showCatalogSendFailure(sendFolderList(payload));
    }
  };

  // 下载文件到本地（内存模式回退方案）
  const downloadFile = (fileId: string) => {
    const file = downloadedFiles.get(fileId);
    if (!file) return;
    
    const url = URL.createObjectURL(file);
    const a = document.createElement('a');
    a.href = url;
    a.download = file.name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);

    // 下载后释放内存中的 File 对象
    setDownloadedFiles(prev => {
      const next = new Map(prev);
      next.delete(fileId);
      return next;
    });
    
    showToast(`${file.name} 已保存到下载文件夹`, "success");
  };

  // 处理下载请求（接收模式）
  // 优先使用 File System Access API 流式写入磁盘，回退到内存模式
  const handleDownloadRequest = async (fileId: string) => {
    if (receiveType === 'folder' && !supportsDirectoryAccessApi) {
      notifyDirectoryApiUnsupported();
      return;
    }

    // 已通过流式写入保存的文件
    if (streamedFiles.has(fileId)) {
      showToast('文件已保存到磁盘', 'success');
      return;
    }

    // 已在内存中的文件，触发浏览器下载
    const file = downloadedFiles.get(fileId);
    if (file) {
      downloadFile(fileId);
      return;
    }

    // 尝试使用 File System Access API 流式下载（Chrome/Edge）
    if (typeof window !== 'undefined' && window.showSaveFilePicker) {
      const fileInfo = fileList.find(f => f.id === fileId) || receivedFolderPayload.files.find(f => f.id === fileId);
      if (fileInfo) {
        try {
          const suggestedName = receiveType === 'folder'
            ? folderLeafFileName(fileInfo.name)
            : fileInfo.name;
          const handle = await window.showSaveFilePicker({
            suggestedName,
          });
          await admitFolderFileWriter({
            fileInfo,
            catalogPath: fileInfo.name,
            handle,
            initTransfer,
            registerWriter: (
              writer: FileSystemWritableFileStream,
              fileHandle: FileSystemFileHandle,
              expected,
            ) => (
              registerStreamWriter(fileId, writer, fileHandle, expected)
            ),
            requestFile: () => requestFile(fileId),
            unregisterWriter: ownerGeneration => unregisterStreamWriter(fileId, ownerGeneration),
            retainFailedWriter: (writer: FileSystemWritableFileStream) => retainFailedStreamWriter(fileId, writer),
            rollbackTransfer: expected => discardTransfer(fileId, expected.checkpointGeneration),
          });
          return;
        } catch (e: unknown) {
          // 用户取消文件保存对话框
          if (e instanceof DOMException && e.name === 'AbortError') return;
          console.warn('File System Access API 不可用，回退到内存模式:', e);
        }
      }
    }

    // 回退：内存模式（Firefox/Safari）
    if (receiveType === 'folder') {
      requestFile(fileId);
      return;
    }

    requestFile(fileId);
  };

  const handleSyncFolderAll = async (folderPath: string | null) => {
    if (!supportsDirectoryAccessApi) {
      notifyDirectoryApiUnsupported();
      return;
    }

    let selectedFiles;
    try {
      selectedFiles = selectFolderFiles(receivedFolderPayload, folderPath);
    } catch (pathError) {
      console.error('拒绝不安全的目录路径:', pathError);
      showToast('目录列表包含不安全路径，已拒绝同步', 'error');
      return;
    }
    if (selectedFiles.length === 0) {
      showToast('该目录下无文件可同步', 'error');
      return;
    }

    if (typeof window !== 'undefined' && window.showDirectoryPicker) {
      try {
        const rootHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
        const descriptors = selectedFiles.map(({ fileInfo, relativePath }) => ({
          id: fileInfo.id,
          fileInfo,
          rootHandle,
          relativePath,
        }));
        folderDownloadQueueRef.current.enqueue(descriptors);
        void startNextFolderDownload();
        showToast(`已发起 ${selectedFiles.length} 个文件同步`, 'success');
        return;
      } catch (e: unknown) {
        if (e instanceof DOMException && e.name === 'AbortError') return;
        console.error('目录选择失败:', e);
        showToast('目录同步初始化失败，请重试', 'error');
        return;
      }
    }
  };

  const pickupLink = pickupCode ? generateShortUrl(typeof window !== 'undefined' ? window.location.origin : '', { type: 'webrtc', mode: 'receive', code: pickupCode }) : '';

  const handleResumeFromDialog = useCallback(async (info: PendingTransferInfo) => {
    clearResumeRetry(info.fileId);
    const ok = await resumeTransfer(info);
    if (ok) {
      updateFileStatus(info.fileId, 'downloading', info.progress);
      showToast(`已请求恢复 ${info.fileName}，等待发送方确认`, 'success');
    } else {
      showToast(`恢复请求失败: ${info.fileName}`, 'error');
    }
    return ok;
  }, [resumeTransfer, updateFileStatus, showToast, clearResumeRetry]);

  return (
    <div className="space-y-4 sm:space-y-6">
      {/* 模式切换 */}
      <div className="flex justify-center mb-4 sm:mb-6">
        <div className="bg-white/80 backdrop-blur-sm rounded-xl p-1 shadow-lg">
          <Button
            variant={(mode === 'send' && sendMode === 'folder') || (mode === 'receive' && receiveType === 'folder') ? 'default' : 'ghost'}
            onClick={() => handleTabChange({ mode: 'send', sendMode: 'folder' })}
            className="px-4 sm:px-6 py-2 rounded-lg text-sm"
          >
            <FolderSync className="w-4 h-4 mr-1.5 sm:mr-2" />
            同步目录
          </Button>
          <Button
            variant={mode === 'send' && sendMode === 'file' ? 'default' : 'ghost'}
            onClick={() => handleTabChange({ mode: 'send', sendMode: 'file' })}
            className="px-4 sm:px-6 py-2 rounded-lg text-sm"
          >
            <Upload className="w-4 h-4 mr-1.5 sm:mr-2" />
            发送文件
          </Button>
          <Button
            variant={mode === 'receive' && receiveType !== 'folder' ? 'default' : 'ghost'}
            onClick={() => handleTabChange({ mode: 'receive' })}
            className="px-4 sm:px-6 py-2 rounded-lg text-sm"
          >
            <Download className="w-4 h-4 mr-1.5 sm:mr-2" />
            接收文件
          </Button>
        </div>
      </div>

      {mode === 'send' && sendMode === 'file' ? (
        <div className="bg-white/80 backdrop-blur-sm rounded-xl p-4 sm:p-6 shadow-lg border border-white/20 animate-fade-in-up">
          {/* 连接状态显示 */}

          <WebRTCFileUpload
            selectedFiles={selectedFiles}
            fileList={fileList}
            onFilesChange={setSelectedFiles}
            onGenerateCode={generateCode}
            pickupCode={pickupCode}
            pickupLink={pickupLink}
            onCopyCode={copyCode}
            onCopyLink={copyLink}
            onAddMoreFiles={addMoreFiles}
            onRemoveFile={setSelectedFiles}
            onClearFiles={clearFiles}
            onReset={resetRoom}
            disabled={!!currentTransferFile}
          />
        </div>
      ) : mode === 'send' && sendMode === 'folder' ? (
        <div className="bg-white/80 backdrop-blur-sm rounded-xl p-4 sm:p-6 shadow-lg border border-white/20 animate-fade-in-up">
          <WebRTCFolderSend
            pickupCode={pickupCode}
            pickupLink={pickupLink}
            payload={folderPayload}
            onPayloadChange={handleFolderPayloadChange}
            onGenerateCode={generateCode}
            onReset={resetRoom}
            onCopyCode={copyCode}
            onCopyLink={copyLink}
            fileProgress={folderFileProgress}
          />
        </div>
      ) : (
        <div className="bg-white/80 backdrop-blur-sm rounded-xl p-4 sm:p-6 shadow-lg border border-white/20 animate-fade-in-up">
          {receiveType === 'folder' ? (
            <WebRTCFolderReceive
              pickupCode={pickupCode}
              payload={receivedFolderPayload}
              selectedFolderPath={selectedFolderPath}
              onSelectFolderPath={setSelectedFolderPath}
              onSyncFolderAll={handleSyncFolderAll}
              onDownloadSingle={handleDownloadRequest}
              fileProgress={folderFileProgress}
            />
          ) : (
            <WebRTCFileReceive
              onJoinRoom={joinRoom}
              files={fileList}
              onDownloadFile={handleDownloadRequest}
              isConnected={isConnected}
              isConnecting={isConnecting}
              isWebSocketConnected={isWebSocketConnected}
              downloadedFiles={downloadedFiles}
              error={error}
              pickupCode={pickupCode}
            />
          )}
        </div>
      )}

      <input
        ref={fileInputRef}
        type="file"
        multiple
        onChange={(e) => handleFileSelect(Array.from(e.target.files || []))}
        className="hidden"
      />

      {/* 中继降级确认弹窗：中继开启 + 自动降级关闭 */}
      <ConfirmDialog
        isOpen={relayDialog.open && relayDialog.type === 'confirm'}
        onClose={handleRelayDialogClose}
        onConfirm={handleRelayDialogConfirm}
        title="P2P 连接失败"
        message="P2P 直连失败，将要采用 WebSocket 传输。数据将以内存流式经过服务器进行传输，传输速度可能受限于服务器带宽。请确认是否继续传输？"
        confirmText="确认传输"
        cancelText="取消"
        type="warning"
      />

      {/* 中继完全关闭弹窗 */}
      <ConfirmDialog
        isOpen={relayDialog.open && relayDialog.type === 'blocked'}
        onClose={handleRelayDialogClose}
        onConfirm={handleRelayDialogClose}
        title="P2P 连接失败"
        message="P2P 直连失败，请检查网络 NAT 类型或自行配置 STUN/TURN 服务，也可以联系管理员开启 WebSocket 中转功能。"
        cancelText="关闭"
        type="danger"
        hideConfirm
        linkHref="/official/help"
        linkText="查看更多"
      />

      {/* 文件大小超限弹窗 */}
      <ConfirmDialog
        isOpen={fileSizeDialog.open}
        onClose={() => setFileSizeDialog(prev => ({ ...prev, open: false }))}
        onConfirm={() => setFileSizeDialog(prev => ({ ...prev, open: false }))}
        title="文件大小超出限制"
        message={`当前处于 WebSocket 中继模式，文件 "${fileSizeDialog.fileName}" 大小为 ${formatFileSize(fileSizeDialog.fileSize)}，超出管理员设置的最大传输限制 ${formatFileSize(fileSizeDialog.maxSize)}。请联系管理员调整限制或使用 P2P 直连方式传输。`}
        cancelText="关闭"
        type="warning"
        hideConfirm
      />

      <ConfirmDialog
        isOpen={tabSwitchDialog.open}
        onClose={handleTabSwitchCancel}
        onConfirm={handleTabSwitchConfirm}
        title="切换标签"
        message="切换将退出当前传输并关闭当前房间连接。确认后会断开所有连接并退出房间，是否继续？"
        confirmText="退出并切换"
        cancelText="取消"
        type="warning"
      />

      {/* 安全密码弹窗 */}
      <PasswordDialog
        open={passwordDialog.open}
        type="file_transfer"
        onConfirm={handlePasswordConfirm}
        onCancel={() => setPasswordDialog({ open: false, loading: false, error: '' })}
        loading={passwordDialog.loading}
        error={passwordDialog.error}
      />

      {/* 断点续传弹窗 */}
      <ResumeTransferDialog
        open={showResumeDialog}
        pendingTransfers={pendingTransfers}
        resumingTransfer={resumingTransfer}
        onResume={handleResumeFromDialog}
        onSkip={skipResume}
        onSkipAll={skipAllResume}
        onClose={closeResumeDialog}
      />
    </div>
  );
};
