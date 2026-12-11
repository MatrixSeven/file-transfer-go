import { useCallback, useState } from 'react';
import type { FileInfo, FolderSyncPayload } from '@/types';
import {
  createRoomWithPassword,
  isPasswordRequired,
  type SecurityConfig,
} from '../settings/useSecurityConfig';
import { normalizeFolderSyncPayload } from '@/lib/transfer/folderTraversal';
import { normalizeFileCatalog } from '@/lib/transfer/catalogProtocol';

export interface PasswordDialogState {
  open: boolean;
  loading: boolean;
  error: string;
}

interface TransferRoomCreationOptions {
  sendMode: 'file' | 'folder';
  selectedFileCount: number;
  fileList: FileInfo[];
  folderPayload: FolderSyncPayload;
  securityConfig: SecurityConfig;
  supportsDirectoryAccessApi: boolean;
  notifyDirectoryApiUnsupported(): void;
  connect(roomCode: string, role: 'sender' | 'receiver'): Promise<void> | void;
  setPickupCode(code: string): void;
  showToast(message: string, type: 'success' | 'error'): void;
}

function roomCreationError(error: unknown): string {
  if (!(error instanceof Error)) return '创建房间失败';
  if (error.message.includes('network') || error.message.includes('fetch')) {
    return '网络连接失败，请检查网络后重试';
  }
  if (error.message.includes('timeout')) return '请求超时，请重试';
  if (error.message.includes('server') || error.message.includes('500')) {
    return '服务器错误，请稍后重试';
  }
  return error.message;
}

/** Owns validation, password challenge and connection for a sender room. */
export function useTransferRoomCreation({
  sendMode,
  selectedFileCount,
  fileList,
  folderPayload,
  securityConfig,
  supportsDirectoryAccessApi,
  notifyDirectoryApiUnsupported,
  connect,
  setPickupCode,
  showToast,
}: TransferRoomCreationOptions) {
  const [passwordDialog, setPasswordDialog] = useState<PasswordDialogState>({
    open: false,
    loading: false,
    error: '',
  });

  const createRoom = useCallback(async (password = '') => {
    try {
      const data = await createRoomWithPassword(password, 'file_transfer');
      if (!data.success) {
        if (data.password_required) {
          setPasswordDialog({ open: true, loading: false, error: data.message || '' });
          return;
        }
        throw new Error(data.message || '创建房间失败');
      }

      const code = data.code;
      if (!code) throw new Error('服务器未返回取件码');

      setPasswordDialog({ open: false, loading: false, error: '' });
      await connect(code, 'sender');
      setPickupCode(code);
      showToast(`房间创建成功，取件码: ${code}`, 'success');
    } catch (error) {
      console.error('创建房间失败:', error);
      showToast(roomCreationError(error), 'error');
    }
  }, [connect, setPickupCode, showToast]);

  const generateCode = useCallback(async () => {
    if (sendMode === 'folder' && !supportsDirectoryAccessApi) {
      notifyDirectoryApiUnsupported();
      return;
    }

    const hasFiles = sendMode === 'folder'
      ? folderPayload.files.length > 0
      : selectedFileCount > 0;
    if (!hasFiles) {
      showToast(
        sendMode === 'folder'
          ? '需要选择目录才能创建同步房间'
          : '需要选择文件才能创建传输房间',
        'error',
      );
      return;
    }

    try {
      if (sendMode === 'folder') normalizeFolderSyncPayload(folderPayload);
      else normalizeFileCatalog(fileList);
    } catch (error) {
      showToast(
        `文件列表无法发送: ${error instanceof Error ? error.message : String(error)}`,
        'error',
      );
      return;
    }

    if (isPasswordRequired(securityConfig, 'file_transfer')) {
      setPasswordDialog({ open: true, loading: false, error: '' });
      return;
    }
    await createRoom();
  }, [
    createRoom,
    fileList,
    folderPayload,
    notifyDirectoryApiUnsupported,
    securityConfig,
    selectedFileCount,
    sendMode,
    showToast,
    supportsDirectoryAccessApi,
  ]);

  const confirmPassword = useCallback(async (password: string) => {
    setPasswordDialog(previous => ({ ...previous, loading: true, error: '' }));
    await createRoom(password);
  }, [createRoom]);

  const cancelPassword = useCallback(() => {
    setPasswordDialog({ open: false, loading: false, error: '' });
  }, []);

  return {
    passwordDialog,
    generateCode,
    confirmPassword,
    cancelPassword,
  };
}
