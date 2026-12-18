'use client';

import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import PasswordDialog from '@/components/ui/password-dialog';
import { ResumeTransferDialog } from './ResumeTransferDialog';
import type { PendingTransferInfo } from '@/hooks/file-transfer/useResumeTransfer';
import type { RelayDialogType } from '@/hooks/connection/useRelayFallbackPolicy';

interface FileTransferDialogsProps {
  relay: { type: RelayDialogType; open: boolean };
  onRelayConfirm(): void;
  onRelayCancel(): void;
  fileSize: { open: boolean; fileName: string; fileSize: number; maxSize: number };
  onFileSizeClose(): void;
  tabSwitchOpen: boolean;
  onTabSwitchConfirm(): void;
  onTabSwitchCancel(): void;
  password: { open: boolean; loading: boolean; error: string };
  onPasswordConfirm(password: string): Promise<void>;
  onPasswordCancel(): void;
  resume: {
    open: boolean;
    pendingTransfers: PendingTransferInfo[];
    current: PendingTransferInfo | null;
  };
  onResume(info: PendingTransferInfo): Promise<boolean>;
  onResumeSkip(info: PendingTransferInfo): Promise<void>;
  onResumeSkipAll(): Promise<void>;
  onResumeClose(): void;
}

function formatFileSize(bytes: number): string {
  if (bytes === 0) return '0 Bytes';
  const unit = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB'];
  const index = Math.floor(Math.log(bytes) / Math.log(unit));
  return `${parseFloat((bytes / Math.pow(unit, index)).toFixed(2))} ${sizes[index]}`;
}

export function FileTransferDialogs({
  relay,
  onRelayConfirm,
  onRelayCancel,
  fileSize,
  onFileSizeClose,
  tabSwitchOpen,
  onTabSwitchConfirm,
  onTabSwitchCancel,
  password,
  onPasswordConfirm,
  onPasswordCancel,
  resume,
  onResume,
  onResumeSkip,
  onResumeSkipAll,
  onResumeClose,
}: FileTransferDialogsProps) {
  return (
    <>
      <ConfirmDialog
        isOpen={relay.open && relay.type === 'confirm'}
        onClose={onRelayCancel}
        onConfirm={onRelayConfirm}
        title="P2P 连接失败"
        message="P2P 直连失败，将要采用 WebSocket 传输。数据将以内存流式经过服务器进行传输，传输速度可能受限于服务器带宽。请确认是否继续传输？"
        confirmText="确认传输"
        cancelText="取消"
        type="warning"
      />

      <ConfirmDialog
        isOpen={relay.open && relay.type === 'blocked'}
        onClose={onRelayCancel}
        onConfirm={onRelayCancel}
        title="P2P 连接失败"
        message="P2P 直连失败，请检查网络 NAT 类型或自行配置 STUN/TURN 服务，也可以联系管理员开启 WebSocket 中转功能。"
        cancelText="关闭"
        type="danger"
        hideConfirm
        linkHref="/official/help#p2p-fail"
        linkText="查看更多"
      />

      <ConfirmDialog
        isOpen={fileSize.open}
        onClose={onFileSizeClose}
        onConfirm={onFileSizeClose}
        title="文件大小超出限制"
        message={`当前处于 WebSocket 中继模式，文件 "${fileSize.fileName}" 大小为 ${formatFileSize(fileSize.fileSize)}，超出管理员设置的最大传输限制 ${formatFileSize(fileSize.maxSize)}。请联系管理员调整限制或使用 P2P 直连方式传输。`}
        cancelText="关闭"
        type="warning"
        hideConfirm
      />

      <ConfirmDialog
        isOpen={tabSwitchOpen}
        onClose={onTabSwitchCancel}
        onConfirm={onTabSwitchConfirm}
        title="切换标签"
        message="切换将退出当前传输并关闭当前房间连接。确认后会断开所有连接并退出房间，是否继续？"
        confirmText="退出并切换"
        cancelText="取消"
        type="warning"
      />

      <PasswordDialog
        open={password.open}
        type="file_transfer"
        onConfirm={onPasswordConfirm}
        onCancel={onPasswordCancel}
        loading={password.loading}
        error={password.error}
      />

      <ResumeTransferDialog
        open={resume.open}
        pendingTransfers={resume.pendingTransfers}
        resumingTransfer={resume.current}
        onResume={onResume}
        onSkip={onResumeSkip}
        onSkipAll={onResumeSkipAll}
        onClose={onResumeClose}
      />
    </>
  );
}
