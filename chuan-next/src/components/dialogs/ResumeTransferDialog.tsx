'use client';

import React from 'react';
import { Button } from '@/components/ui/button';
import { FileDown, X, RotateCcw, SkipForward } from 'lucide-react';
import type { PendingTransferInfo } from '@/hooks/file-transfer/useResumeTransfer';

interface ResumeTransferDialogProps {
  open: boolean;
  pendingTransfers: PendingTransferInfo[];
  resumingTransfer: PendingTransferInfo | null;
  onResume: (info: PendingTransferInfo) => Promise<boolean>;
  onSkip: (info: PendingTransferInfo) => Promise<void>;
  onSkipAll: () => Promise<void>;
  onClose: () => void;
}

const formatFileSize = (bytes: number): string => {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
};

export function ResumeTransferDialog({
  open,
  pendingTransfers,
  resumingTransfer,
  onResume,
  onSkip,
  onSkipAll,
  onClose,
}: ResumeTransferDialogProps) {
  if (!open || pendingTransfers.length === 0) return null;

  return (
    <div className="fixed inset-0 bg-black/50 backdrop-blur-sm z-50 flex items-center justify-center p-4">
      <div className="bg-white/95 backdrop-blur-md rounded-2xl shadow-2xl border border-white/20 max-w-md w-full mx-4 animate-in zoom-in-95 duration-200">
        {/* Header */}
        <div className="flex items-center space-x-4 p-6 pb-4">
          <div className="flex-shrink-0">
            <FileDown className="w-6 h-6 text-purple-500" />
          </div>
          <div>
            <h3 className="text-lg font-semibold text-slate-800">
              恢复传输
            </h3>
            <p className="text-sm text-slate-500">
              检测到 {pendingTransfers.length} 个未完成的文件传输
            </p>
          </div>
        </div>

        {/* File List */}
        <div className="px-6 pb-4 max-h-64 overflow-y-auto space-y-3">
          {pendingTransfers.map((transfer) => (
            <div
              key={transfer.id}
              className={`p-3 rounded-lg border transition-colors ${
                resumingTransfer?.id === transfer.id
                  ? 'border-purple-300 bg-purple-50'
                  : 'border-slate-200 bg-slate-50'
              }`}
            >
              <div className="flex items-start justify-between gap-2 mb-2">
                <div className="flex-1 min-w-0">
                  <p className="font-medium text-sm text-slate-700 truncate" title={transfer.fileName}>
                    {transfer.fileName}
                  </p>
                  <p className="text-xs text-slate-500">
                    {formatFileSize(transfer.fileSize)} · {transfer.progress.toFixed(1)}% 已完成
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-7 w-7 p-0 shrink-0"
                  onClick={() => onSkip(transfer)}
                  disabled={!!resumingTransfer}
                  title="跳过此文件"
                >
                  <X className="w-4 h-4" />
                </Button>
              </div>

              {/* Progress Bar */}
              <div className="w-full h-1.5 bg-slate-200 rounded-full overflow-hidden mb-2">
                <div
                  className="h-full bg-gradient-to-r from-purple-500 to-indigo-500 transition-all duration-300"
                  style={{ width: `${transfer.progress}%` }}
                />
              </div>

              <div className="flex justify-end">
                <Button
                  size="sm"
                  className="h-7 bg-gradient-to-r from-purple-500 to-indigo-500 hover:from-purple-600 hover:to-indigo-600 text-white"
                  onClick={() => onResume(transfer)}
                  disabled={!!resumingTransfer}
                >
                  <RotateCcw className="w-3.5 h-3.5 mr-1" />
                  恢复
                </Button>
              </div>
            </div>
          ))}
        </div>

        {/* Actions */}
        <div className="flex items-center justify-between px-6 pb-6 pt-2 border-t border-slate-100">
          <Button
            variant="ghost"
            size="sm"
            onClick={onSkipAll}
            disabled={!!resumingTransfer}
            className="text-slate-500 hover:text-slate-700"
          >
            <SkipForward className="w-4 h-4 mr-1" />
            跳过全部
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={onClose}
            disabled={!!resumingTransfer}
            className="px-4"
          >
            稍后处理
          </Button>
        </div>
      </div>
    </div>
  );
}
