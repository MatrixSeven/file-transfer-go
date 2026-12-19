"use client";

import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  useRelayFallbackPolicy,
  useRoomConnection,
  useSharedWebRTCManager,
} from '@/hooks/connection';
import {
  useFileTransferBusiness,
  useFileListSync,
  useFileStateManager,
  useResumeTransfer,
  useDirectoryAccessSupport,
  useFileTransferEventBindings,
  useFolderDownloadQueue,
  useResumeRetry,
  useTransferRoomCreation,
  useTransferDownloads,
} from '@/hooks/file-transfer';
import { useURLHandler } from '@/hooks/ui';
import { useToast } from '@/components/ui/toast-simple';
import { generateShortUrl } from '@/lib/short-code';
import { canRequestFile, shouldClearTransferQueue } from '@/lib/transfer/transferFailureState';
import { surfaceCatalogSendResult, type CatalogSendResult } from '@/lib/transfer/catalogProtocol';
import { useSiteFeatures } from '@/hooks/useSiteFeatures';
import { useSecurityConfig } from '@/hooks/settings/useSecurityConfig';
import {
  WebRTCFileTransferView,
  type FileTransferTabTarget,
} from '@/components/file-transfer/WebRTCFileTransferView';
import type { FolderSyncPayload } from '@/types';
import type { PendingTransferInfo } from '@/hooks/file-transfer/useResumeTransfer';

export const WebRTCFileTransfer: React.FC = () => {
  const { showToast } = useToast();

  // 站点功能配置
  const { features, config } = useSiteFeatures();
  const { securityConfig } = useSecurityConfig();
  const configRef = useRef(config);
  useEffect(() => { configRef.current = config; }, [config]);
  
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
  
  // 文件大小超限弹窗状态
  const [fileSizeDialog, setFileSizeDialog] = useState<{
    open: boolean;
    fileName: string;
    fileSize: number;
    maxSize: number;
  }>({ open: false, fileName: '', fileSize: 0, maxSize: 0 });
  const [tabSwitchDialog, setTabSwitchDialog] = useState<{
    open: boolean;
    target: FileTransferTabTarget | null;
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
  const handleDirectoryApiUnsupported = useCallback((message: string) => {
    showToast(message, 'error');
  }, [showToast]);
  const {
    supportsDirectoryAccessApi,
    notifyDirectoryApiUnsupported,
  } = useDirectoryAccessSupport({
    resetKey: `${pickupCode}|${mode}|${sendMode}`,
    onUnsupported: handleDirectoryApiUnsupported,
  });

  // 创建共享连接
  const connection = useSharedWebRTCManager();
  const {
    getChannelState,
    isPeerConnected,
    transportEpoch,
    transportMode,
  } = connection;
  
  // 使用共享连接创建业务层
  const fileTransferBusiness = useFileTransferBusiness(connection);
  const {
    isConnected,
    isConnecting,
    isWebSocketConnected,
    error,
    connectionError,
    connect,
    disconnect,
    sendFileList,
    sendFolderList,
    sendTransferKind,
    requestFile: requestFileFromHook,
    registerStreamWriter,
    unregisterStreamWriter,
    retainFailedStreamWriter,
    // 断点续传
    requestResume,
  } = fileTransferBusiness;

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
    isPeerConnected,
    getChannelState,
  });

  // 已流式写入磁盘的文件集合（不占用内存）
  const [streamedFiles, setStreamedFiles] = useState<Set<string>>(new Set());

  const fileState = useFileStateManager({
    mode,
    pickupCode,
    syncFileListToReceiver,
    isPeerConnected,
  });
  const {
    selectedFiles,
    setSelectedFiles,
    fileList,
    setFileList,
    downloadedFiles,
    setDownloadedFiles,
    handleFileSelect,
    clearFiles,
    updateFileStatus,
  } = fileState;

  const {
    passwordDialog,
    generateCode,
    confirmPassword: handlePasswordConfirm,
    cancelPassword,
  } = useTransferRoomCreation({
    sendMode,
    selectedFileCount: selectedFiles.length,
    fileList,
    folderPayload,
    securityConfig,
    supportsDirectoryAccessApi,
    notifyDirectoryApiUnsupported,
    connect,
    setPickupCode,
    showToast,
  });

  // === 断点续传功能 ===
  const resume = useResumeTransfer({
    enabled: mode === 'receive',
    roomCode: pickupCode,
    isConnected,
    isDataChannelReady: getChannelState() === 'open',
    transportEpoch,
    noteResumeProgress: connection.noteResumeProgress,
    onSendResumeRequest: requestResume,
    registerStreamWriter,
    unregisterStreamWriter,
    retainFailedStreamWriter,
  });
  const {
    pendingTransfers,
    showResumeDialog,
    resumingTransfer,
    checkPendingTransfers,
    initTransfer,
    discardTransfer,
    resumeTransfer,
    skipResume,
    skipAllResume,
    closeResumeDialog,
  } = resume;

  const { clearResumeRetry, scheduleResumeRetry } = useResumeRetry({
    mode,
    isConnected,
    getChannelState,
    checkPendingTransfers,
    resumeTransfer,
    updateFileStatus,
    showToast,
  });

  const { joinRoom: originalJoinRoom } = useRoomConnection({
    connect,
    isConnecting,
    isConnected
  });

  useEffect(() => {
    if (mode !== 'receive' || !pickupCode) return;
    if (!isConnected || !isPeerConnected) return;
    void checkPendingTransfers();
  }, [mode, pickupCode, isConnected, isPeerConnected, transportMode, checkPendingTransfers]);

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

  const applyTabTarget = useCallback((target: FileTransferTabTarget) => {
    if (target.mode === 'receive') {
      updateMode('receive');
      return;
    }

    setSendMode(target.sendMode || 'file');
    updateMode('send');
  }, [updateMode]);

  const handleRelayCancelled = useCallback(() => {
    disconnect();
    showToast('连接已取消', 'error');
  }, [disconnect, showToast]);
  const {
    dialog: relayDialog,
    confirm: handleRelayDialogConfirm,
    cancel: handleRelayDialogClose,
  } = useRelayFallbackPolicy({
    connection,
    features,
    config,
    onCancelled: handleRelayCancelled,
  });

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

    if (transportMode === 'relay') {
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
  }, [mode, isConnected, connectionError, fileList, receivedFolderPayload.files, transportMode, currentTransferFile, requestFileFromHook, showToast, setFileList]);

  const {
    enqueue: enqueueFolderDownloads,
    complete: completeFolderDownload,
    fail: failFolderDownload,
    clear: clearFolderDownloads,
  } = useFolderDownloadQueue({
    mode,
    initTransfer,
    registerStreamWriter,
    unregisterStreamWriter,
    retainFailedStreamWriter,
    discardTransfer,
    requestFile,
    updateFileStatus,
    showToast,
  });

  const { handleDownloadRequest, handleSyncFolderAll } = useTransferDownloads({
    receiveType,
    supportsDirectoryAccessApi,
    notifyDirectoryApiUnsupported,
    streamedFiles,
    downloadedFiles,
    setDownloadedFiles,
    fileList,
    receivedFolderPayload,
    business: fileTransferBusiness,
    resume,
    requestFile,
    enqueueFolderDownloads,
    showToast,
  });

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
    clearFolderDownloads();
  }, [clearFolderDownloads, setDownloadedFiles, setFileList, setSelectedFiles]);

  useEffect(() => {
    if (!pickupCode || connection.closedRoomCode !== pickupCode) return;
    // Retain selected sources for a new invitation and keep unsaved local
    // downloads accessible even after the server expires the room.
    if (mode === 'send') setPickupCode('');
    else if (!downloadedFiles.size) clearTransferState();
  }, [clearTransferState, connection.closedRoomCode, downloadedFiles.size, mode, pickupCode]);

  const leaveCurrentRoom = useCallback(() => {
    disconnect();
    clearTransferState();
  }, [disconnect, clearTransferState]);

  const getRelayMaxFileSize = useCallback(() => (
    configRef.current.relay_max_file_size || '0'
  ), []);

  useFileTransferEventBindings({
    business: fileTransferBusiness,
    files: fileState,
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
    setCurrentTransferFile,
    setFolderFileProgress,
    setFileSizeDialog,
    getRelayMaxFileSize,
    clearResumeRetry,
    scheduleResumeRetry,
    completeFolderDownload,
    failFolderDownload,
    supportsDirectoryAccessApi,
    notifyDirectoryApiUnsupported,
    showCatalogSendFailure,
    showToast,
  });

  useEffect(() => {
    if (mode !== 'send') return;
    if (!pickupCode || !isConnected || !isPeerConnected) return;
    sendTransferKind(sendMode === 'folder' ? 'folder' : 'file');
    if (sendMode === 'folder' && folderPayload.files.length > 0) {
      showCatalogSendFailure(sendFolderList(folderPayload));
    }
  }, [mode, pickupCode, isConnected, isPeerConnected, sendMode, sendTransferKind, sendFolderList, folderPayload, showCatalogSendFailure]);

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
      clearFolderDownloads();
      setFileList(prev => {
        const hasDownloading = prev.some(item => item.status === 'downloading');
        return hasDownloading
          ? prev.map(item => item.status === 'downloading' ? { ...item, status: 'ready' as const, progress: 0 } : item)
          : prev;
      });
    }
  }, [clearFolderDownloads, connectionError, error, isConnected, isConnecting, isWebSocketConnected, pickupCode, showToast, currentTransferFile, fileList.length, setFileList]);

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

  const handleTabChange = useCallback((target: FileTransferTabTarget) => {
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
    if (mode === 'send' && pickupCode && isConnected && isPeerConnected) {
      sendTransferKind('folder');
      showCatalogSendFailure(sendFolderList(payload));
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

  return <WebRTCFileTransferView
    mode={mode}
    sendMode={sendMode}
    receiveType={receiveType}
    onTabChange={handleTabChange}
    onRejoin={pickupCode && connection.canRetry && !isConnected && !isConnecting && !isWebSocketConnected
      ? () => void originalJoinRoom(pickupCode)
      : undefined}
    fileUpload={{
      selectedFiles,
      fileList,
      onFilesChange: setSelectedFiles,
      onGenerateCode: generateCode,
      pickupCode,
      pickupLink,
      onCopyCode: copyCode,
      onCopyLink: copyLink,
      onAddMoreFiles: addMoreFiles,
      onRemoveFile: setSelectedFiles,
      onClearFiles: clearFiles,
      onReset: resetRoom,
      disabled: Boolean(currentTransferFile),
    }}
    folderSend={{
      pickupCode,
      pickupLink,
      payload: folderPayload,
      onPayloadChange: handleFolderPayloadChange,
      onGenerateCode: generateCode,
      onReset: resetRoom,
      onCopyCode: copyCode,
      onCopyLink: copyLink,
      fileProgress: folderFileProgress,
    }}
    folderReceive={{
      pickupCode,
      payload: receivedFolderPayload,
      selectedFolderPath,
      onSelectFolderPath: setSelectedFolderPath,
      onSyncFolderAll: handleSyncFolderAll,
      onDownloadSingle: handleDownloadRequest,
      fileProgress: folderFileProgress,
    }}
    fileReceive={{
      onJoinRoom: joinRoom,
      files: fileList,
      onDownloadFile: handleDownloadRequest,
      isConnected,
      isConnecting,
      downloadedFiles,
      error,
      pickupCode,
    }}
    fileInputRef={fileInputRef}
    onFilesSelected={handleFileSelect}
    dialogs={{
      relay: relayDialog,
      onRelayConfirm: handleRelayDialogConfirm,
      onRelayCancel: handleRelayDialogClose,
      fileSize: fileSizeDialog,
      onFileSizeClose: () => setFileSizeDialog(previous => ({ ...previous, open: false })),
      tabSwitchOpen: tabSwitchDialog.open,
      onTabSwitchConfirm: handleTabSwitchConfirm,
      onTabSwitchCancel: handleTabSwitchCancel,
      password: passwordDialog,
      onPasswordConfirm: handlePasswordConfirm,
      onPasswordCancel: cancelPassword,
      resume: {
        open: showResumeDialog,
        pendingTransfers,
        current: resumingTransfer,
      },
      onResume: handleResumeFromDialog,
      onResumeSkip: skipResume,
      onResumeSkipAll: skipAllResume,
      onResumeClose: closeResumeDialog,
    }}
  />;
};
