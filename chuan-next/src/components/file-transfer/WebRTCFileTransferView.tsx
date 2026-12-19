'use client';

import type { ComponentProps, RefObject } from 'react';
import { Download, FolderSync, Upload } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { WebRTCFileUpload } from '@/components/webrtc/WebRTCFileUpload';
import { WebRTCFileReceive } from '@/components/webrtc/WebRTCFileReceive';
import { WebRTCFolderSend } from '@/components/webrtc/WebRTCFolderSend';
import { WebRTCFolderReceive } from '@/components/webrtc/WebRTCFolderReceive';
import { FileTransferDialogs } from '@/components/dialogs/FileTransferDialogs';

export interface FileTransferTabTarget {
  mode: 'send' | 'receive';
  sendMode?: 'file' | 'folder';
}

interface WebRTCFileTransferViewProps {
  mode: 'send' | 'receive';
  sendMode: 'file' | 'folder';
  receiveType: 'unknown' | 'file' | 'folder';
  onTabChange(target: FileTransferTabTarget): void;
  onRejoin?: () => void;
  fileUpload: ComponentProps<typeof WebRTCFileUpload>;
  folderSend: ComponentProps<typeof WebRTCFolderSend>;
  folderReceive: ComponentProps<typeof WebRTCFolderReceive>;
  fileReceive: ComponentProps<typeof WebRTCFileReceive>;
  fileInputRef: RefObject<HTMLInputElement | null>;
  onFilesSelected(files: File[]): void;
  dialogs: ComponentProps<typeof FileTransferDialogs>;
}

/** Pure page layout. Transfer orchestration remains in the parent controller. */
export function WebRTCFileTransferView({
  mode,
  sendMode,
  receiveType,
  onTabChange,
  onRejoin,
  fileUpload,
  folderSend,
  folderReceive,
  fileReceive,
  fileInputRef,
  onFilesSelected,
  dialogs,
}: WebRTCFileTransferViewProps) {
  return (
    <div className="space-y-4 sm:space-y-6">
      <div className="flex justify-center mb-4 sm:mb-6">
        <div className="bg-white/80 backdrop-blur-sm rounded-xl p-1 shadow-lg">
          <Button
            variant={(mode === 'send' && sendMode === 'folder') || (mode === 'receive' && receiveType === 'folder') ? 'default' : 'ghost'}
            onClick={() => onTabChange({ mode: 'send', sendMode: 'folder' })}
            className="px-4 sm:px-6 py-2 rounded-lg text-sm"
          >
            <FolderSync className="w-4 h-4 mr-1.5 sm:mr-2" />
            同步目录
          </Button>
          <Button
            variant={mode === 'send' && sendMode === 'file' ? 'default' : 'ghost'}
            onClick={() => onTabChange({ mode: 'send', sendMode: 'file' })}
            className="px-4 sm:px-6 py-2 rounded-lg text-sm"
          >
            <Upload className="w-4 h-4 mr-1.5 sm:mr-2" />
            发送文件
          </Button>
          <Button
            variant={mode === 'receive' && receiveType !== 'folder' ? 'default' : 'ghost'}
            onClick={() => onTabChange({ mode: 'receive' })}
            className="px-4 sm:px-6 py-2 rounded-lg text-sm"
          >
            <Download className="w-4 h-4 mr-1.5 sm:mr-2" />
            接收文件
          </Button>
        </div>
      </div>

      {mode === 'send' && sendMode === 'file' ? (
        <div className="bg-white/80 backdrop-blur-sm rounded-xl p-4 sm:p-6 shadow-lg border border-white/20 animate-fade-in-up">
          <WebRTCFileUpload {...fileUpload} />
        </div>
      ) : mode === 'send' && sendMode === 'folder' ? (
        <div className="bg-white/80 backdrop-blur-sm rounded-xl p-4 sm:p-6 shadow-lg border border-white/20 animate-fade-in-up">
          <WebRTCFolderSend {...folderSend} />
        </div>
      ) : (
        <div className="bg-white/80 backdrop-blur-sm rounded-xl p-4 sm:p-6 shadow-lg border border-white/20 animate-fade-in-up">
          {onRejoin && (
            <div role="status" className="mb-4 flex items-center justify-between gap-3 rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-900">
              连接已断开，重新加入后可检查续传进度。
              <Button variant="outline" size="sm" onClick={onRejoin}>重新加入</Button>
            </div>
          )}
          {receiveType === 'folder' ? (
            <WebRTCFolderReceive {...folderReceive} />
          ) : (
            <WebRTCFileReceive {...fileReceive} />
          )}
        </div>
      )}

      <input
        ref={fileInputRef}
        type="file"
        multiple
        onChange={event => onFilesSelected(Array.from(event.target.files || []))}
        className="hidden"
      />

      <FileTransferDialogs {...dialogs} />
    </div>
  );
}
