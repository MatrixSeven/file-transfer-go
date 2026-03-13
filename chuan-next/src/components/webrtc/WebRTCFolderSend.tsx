"use client";

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { ChevronDown, ChevronRight, File as FileIcon, Folder, FolderOpen, FolderSync, Upload } from 'lucide-react';
import RoomInfoDisplay from '@/components/RoomInfoDisplay';
import { ConnectionStatus } from '@/components/ConnectionStatus';
import type { FileInfo, FolderNode, FolderSyncPayload } from '@/types';

interface FileProgress {
  fileName: string;
  progress: number;
  speed?: number;
  eta?: number;
}

interface WebRTCFolderSendProps {
  pickupCode?: string;
  pickupLink?: string;
  payload: FolderSyncPayload;
  onPayloadChange: (payload: FolderSyncPayload, fileMap: Map<string, File>) => void;
  onGenerateCode: () => void;
  onReset: () => void;
  onCopyCode: () => void;
  onCopyLink: () => void;
  fileProgress?: Map<string, FileProgress>;
}

export function WebRTCFolderSend({
  pickupCode,
  pickupLink,
  payload,
  onPayloadChange,
  onGenerateCode,
  onReset,
  onCopyCode,
  onCopyLink,
  fileProgress,
}: WebRTCFolderSendProps) {
  const folderInputRef = useRef<HTMLInputElement>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [supportsDirectoryDrop, setSupportsDirectoryDrop] = useState(false);
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(new Set(['']));

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const hasWebkitEntry =
      typeof DataTransferItem !== 'undefined' &&
      typeof DataTransferItem.prototype.webkitGetAsEntry === 'function';
    const hasFsHandle =
      typeof DataTransferItem !== 'undefined' &&
      typeof (DataTransferItem.prototype as DataTransferItem & { getAsFileSystemHandle?: unknown }).getAsFileSystemHandle === 'function';
    setSupportsDirectoryDrop(hasWebkitEntry || hasFsHandle);
  }, []);

  const formatFileSize = (bytes: number): string => {
    if (bytes === 0) return '0 Bytes';
    const k = 1024;
    const sizes = ['Bytes', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
  };

  const formatSpeed = (bps: number): string => {
    if (!bps || bps <= 0) return '';
    const k = 1024;
    if (bps < k * k) return `${(bps / k).toFixed(1)} KB/s`;
    return `${(bps / k / k).toFixed(2)} MB/s`;
  };

  const formatETA = (s: number): string => {
    if (!s || s <= 0 || !isFinite(s)) return '';
    const total = Math.ceil(s);
    const m = Math.floor(total / 60);
    const sec = total % 60;
    if (m >= 60) return `${Math.floor(m / 60)}h ${m % 60}m`;
    return `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  };

  const buildPayload = (files: File[]): { payload: FolderSyncPayload; map: Map<string, File> } => {
    const folderMap = new Map<string, FolderNode>();
    const fileMap = new Map<string, File>();
    const now = Date.now();

    const generatedFiles: FileInfo[] = files.map((file, index) => {
      const relativePath = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
      const normalizedPath = relativePath.replace(/^\/+/, '');
      const segments = normalizedPath.split('/');
      const folderPath = segments.length > 1 ? segments.slice(0, -1).join('/') : '(根目录)';

      const node = folderMap.get(folderPath) || {
        path: folderPath,
        name: folderPath === '(根目录)' ? folderPath : segments.slice(-2, -1)[0] || folderPath,
        fileCount: 0,
        totalSize: 0,
      };
      node.fileCount += 1;
      node.totalSize += file.size;
      folderMap.set(folderPath, node);

      const id = `folder_${now}_${index}_${Math.random().toString(36).slice(2, 8)}`;
      fileMap.set(id, file);

      return {
        id,
        name: normalizedPath,
        size: file.size,
        type: file.type,
        status: 'ready',
        progress: 0,
        lastModified: file.lastModified,
      };
    });

    return {
      payload: {
        folders: Array.from(folderMap.values()).sort((a, b) => a.path.localeCompare(b.path)),
        files: generatedFiles,
      },
      map: fileMap,
    };
  };

  const handleFolderInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    if (files.length === 0) return;
    const built = buildPayload(files);
    onPayloadChange(built.payload, built.map);
  };

  const handleDragOver = (e: React.DragEvent) => {
    if (!supportsDirectoryDrop) return;
    e.preventDefault();
    setIsDragOver(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    if (!supportsDirectoryDrop) return;
    e.preventDefault();
    if (!e.currentTarget.contains(e.relatedTarget as Node)) {
      setIsDragOver(false);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    if (!supportsDirectoryDrop) return;
    e.preventDefault();
    setIsDragOver(false);
    const files = Array.from(e.dataTransfer.files || []);
    if (files.length === 0) return;
    const built = buildPayload(files);
    onPayloadChange(built.payload, built.map);
  };

  const summary = useMemo(() => {
    const totalSize = payload.files.reduce((acc, f) => acc + f.size, 0);
    return {
      folderCount: payload.folders.length,
      fileCount: payload.files.length,
      totalSize,
    };
  }, [payload]);

  type TreeNode = {
    name: string;
    path: string;
    isDirectory: boolean;
    children: Map<string, TreeNode>;
    fileSize?: number;
    fileId?: string;
  };

  const fileTree = useMemo(() => {
    const root: TreeNode = {
      name: '(root)',
      path: '',
      isDirectory: true,
      children: new Map(),
    };

    payload.files.forEach((file) => {
      const segments = file.name.split('/').filter(Boolean);
      let current = root;
      segments.forEach((segment, index) => {
        const isLeaf = index === segments.length - 1;
        const nextPath = current.path ? `${current.path}/${segment}` : segment;
        if (!current.children.has(segment)) {
          current.children.set(segment, {
            name: segment,
            path: nextPath,
            isDirectory: !isLeaf,
            children: new Map(),
            fileSize: isLeaf ? file.size : undefined,
            fileId: isLeaf ? file.id : undefined,
          });
        }
        current = current.children.get(segment)!;
      });
    });

    const sortNode = (node: TreeNode): TreeNode[] => {
      return Array.from(node.children.values()).sort((a, b) => {
        if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
    };

    return { root, sortNode };
  }, [payload.files]);

  useEffect(() => {
    const firstLevel = fileTree.sortNode(fileTree.root)
      .filter(node => node.isDirectory)
      .map(node => node.path);
    setExpandedFolders(new Set(['', ...firstLevel]));
  }, [fileTree, payload.files]);

  const toggleFolder = (path: string) => {
    setExpandedFolders(prev => {
      const next = new Set(prev);
      if (next.has(path)) {
        next.delete(path);
      } else {
        next.add(path);
      }
      return next;
    });
  };

  const totalProgress = useMemo(() => {
    if (!fileProgress || fileProgress.size === 0) return null;
    let totalBytes = 0;
    let completedBytes = 0;
    let latestSpeed = 0;
    let latestEta = 0;
    let hasActive = false;
    let currentFileName = '';
    payload.files.forEach(file => {
      const prog = fileProgress.get(file.id);
      if (prog) {
        totalBytes += file.size;
        completedBytes += (prog.progress / 100) * file.size;
        if (prog.progress < 100) {
          hasActive = true;
          currentFileName = prog.fileName;
          if (prog.speed) latestSpeed = prog.speed;
          if (prog.eta) latestEta = prog.eta;
        }
      }
    });
    if (totalBytes === 0 || completedBytes === 0) return null;
    const pct = (completedBytes / totalBytes) * 100;
    // 平滑到 100KB 步长，避免显示疯狂抖动
    const SMOOTH = 100 * 1024;
    const smoothedCompleted = Math.round(completedBytes / SMOOTH) * SMOOTH;
    return { pct, completedBytes: smoothedCompleted, totalBytes, speed: latestSpeed, eta: latestEta, hasActive, currentFileName };
  }, [fileProgress, payload.files]);

  const renderNodes = (nodes: TreeNode[], depth: number): React.ReactNode => {
    return nodes.map((node) => {
      if (node.isDirectory) {
        const expanded = expandedFolders.has(node.path);
        const children = fileTree.sortNode(node);
        return (
          <div key={node.path || node.name}>
            <button
              type="button"
              onClick={() => toggleFolder(node.path)}
              className="w-full flex items-center gap-1 text-left text-sm text-slate-700 hover:bg-slate-100 rounded px-2 py-1"
              style={{ paddingLeft: `${depth * 16 + 8}px` }}
            >
              {expanded ? <ChevronDown className="w-4 h-4 text-slate-500" /> : <ChevronRight className="w-4 h-4 text-slate-500" />}
              {expanded ? <FolderOpen className="w-4 h-4 text-amber-500" /> : <Folder className="w-4 h-4 text-amber-500" />}
              <span className="truncate">{node.name}</span>
            </button>
            {expanded && children.length > 0 ? renderNodes(children, depth + 1) : null}
          </div>
        );
      }

      return (
        <div key={node.path}>
          <div
            className="flex items-center gap-2 text-sm text-slate-600 px-2 py-1 hover:bg-slate-50 rounded"
            style={{ paddingLeft: `${depth * 16 + 28}px` }}
          >
            {(() => {
              const prog = node.fileId ? fileProgress?.get(node.fileId) : undefined;
              const isDone = !!(prog && prog.progress >= 100);
              const isTransferring = !!(prog && prog.progress > 0 && prog.progress < 100);
              return (
                <>
                  <FileIcon className={`w-4 h-4 flex-shrink-0 ${isDone ? 'text-emerald-500' : isTransferring ? 'text-blue-400' : 'text-slate-400'}`} />
                  <span className="truncate flex-1">{node.name}</span>
                  <span className="text-xs text-slate-400 flex-shrink-0">{formatFileSize(node.fileSize || 0)}</span>
                  {(isTransferring || isDone) && prog && (
                    <div className="flex items-center gap-1 flex-shrink-0">
                      <div className="w-16 bg-slate-200 rounded-full h-1">
                        <div
                          className={`h-1 rounded-full transition-all duration-300 ${isDone ? 'bg-emerald-500' : 'bg-blue-500'}`}
                          style={{ width: `${Math.min(prog.progress, 100)}%` }}
                        />
                      </div>
                      <span className={`text-[10px] tabular-nums font-mono ${isDone ? 'text-emerald-600' : 'text-blue-500'}`}>
                        {isDone ? '✓' : `${prog.progress.toFixed(0)}%`}
                      </span>
                    </div>
                  )}
                </>
              );
            })()}
          </div>
        </div>
      );
    });
  };

  return (
    <div className="space-y-4 sm:space-y-6">
      {payload.files.length === 0 && !pickupCode ? (
        <>
          <div className="flex items-center justify-between mb-4 sm:mb-6">
            <div className="flex items-center space-x-3">
              <div className="w-10 h-10 bg-gradient-to-br from-emerald-500 to-teal-500 rounded-xl flex items-center justify-center">
                <FolderSync className="w-5 h-5 text-white" />
              </div>
              <div>
                <h2 className="text-lg font-semibold text-slate-800">选择目录</h2>
                <p className="text-sm text-slate-600">拖拽目录到下方区域或点击选择目录</p>
              </div>
            </div>
            <ConnectionStatus currentRoom={null} />
          </div>

          <div
            className={`upload-area rounded-xl p-6 sm:p-8 md:p-12 text-center cursor-pointer ${
              supportsDirectoryDrop && isDragOver ? 'drag-active' : ''
            }`}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
            onClick={() => folderInputRef.current?.click()}
          >
            <div className={`transition-all duration-300 ${supportsDirectoryDrop && isDragOver ? 'scale-110' : ''}`}>
              <div className="w-12 h-12 sm:w-16 sm:h-16 md:w-20 md:h-20 mx-auto mb-3 sm:mb-4 md:mb-6 bg-gradient-to-br from-emerald-100 to-teal-100 rounded-full flex items-center justify-center">
                <Upload className={`w-6 h-6 sm:w-8 sm:h-8 md:w-10 md:h-10 transition-colors duration-300 ${
                  supportsDirectoryDrop && isDragOver ? 'text-emerald-600' : 'text-slate-400'
                }`} />
              </div>
              <div className="space-y-2">
                <p className="text-lg sm:text-xl font-medium text-slate-700">
                  {supportsDirectoryDrop
                    ? (isDragOver ? '释放目录' : '拖拽目录到这里')
                    : '点击选择目录'}
                </p>
                {supportsDirectoryDrop && (
                  <p className="text-sm sm:text-base text-slate-500">
                    或者 <span className="text-emerald-600 font-medium underline">点击选择目录</span>
                  </p>
                )}
                <p className="text-xs sm:text-sm text-slate-400 mt-4">
                  支持目录结构同步，WebRTC 点对点传输
                </p>
              </div>
            </div>
          </div>
        </>
      ) : (
        <>
          <div className="flex items-center justify-between mb-4 sm:mb-6">
            <div className="flex items-center space-x-3">
              <div className="w-10 h-10 bg-gradient-to-br from-emerald-500 to-teal-500 rounded-xl flex items-center justify-center">
                <FolderSync className="w-5 h-5 text-white" />
              </div>
              <div>
                <h3 className="text-lg font-semibold text-slate-800">已选择目录</h3>
                <p className="text-sm text-slate-600">{summary.folderCount} 个目录，{summary.fileCount} 个文件准备同步</p>
              </div>
            </div>
            <ConnectionStatus currentRoom={pickupCode ? { code: pickupCode, role: 'sender' } : null} />
          </div>

          <div className="bg-gradient-to-r from-slate-50 to-blue-50 border border-slate-200 rounded-xl p-4 space-y-3">
            <div className="text-sm text-slate-700">
              已选择 <span className="font-semibold">{summary.folderCount}</span> 个目录，
              <span className="font-semibold"> {summary.fileCount} </span>个文件，
              总大小 <span className="font-semibold">{formatFileSize(summary.totalSize)}</span>
            </div>
            {totalProgress && (
              <div className={`border rounded-lg px-3 py-2.5 ${totalProgress.hasActive ? 'bg-blue-50 border-blue-200' : 'bg-emerald-50 border-emerald-200'}`}>
                {totalProgress.hasActive && totalProgress.currentFileName && (
                  <div className="mb-2 text-xs text-slate-600 truncate">
                    当前文件: <span className="font-medium text-slate-800">{totalProgress.currentFileName}</span>
                  </div>
                )}
                <div className="flex justify-between items-center text-xs mb-1.5">
                  <span className={totalProgress.hasActive ? 'text-blue-700 font-medium' : 'text-emerald-700 font-medium'}>
                    {totalProgress.hasActive ? '正在发送...' : '发送完成'}
                  </span>
                  <div className="flex items-center gap-2 tabular-nums font-mono">
                    {totalProgress.hasActive && totalProgress.speed > 0 && (
                      <span className="text-slate-500">{formatSpeed(totalProgress.speed)}</span>
                    )}
                    {totalProgress.hasActive && totalProgress.eta > 0 && (
                      <span className="text-slate-500">{formatETA(totalProgress.eta)}</span>
                    )}
                    <span className={`font-semibold ${totalProgress.hasActive ? 'text-blue-600' : 'text-emerald-600'}`}>
                      {totalProgress.pct.toFixed(1)}%
                    </span>
                  </div>
                </div>
                <div className={`rounded-full h-2 ${totalProgress.hasActive ? 'bg-blue-200' : 'bg-emerald-200'}`}>
                  <div
                    className={`h-2 rounded-full transition-all duration-300 ${totalProgress.hasActive ? 'bg-blue-500' : 'bg-emerald-500'}`}
                    style={{ width: `${Math.min(totalProgress.pct, 100)}%` }}
                  />
                </div>
                <div className="text-[10px] text-slate-400 mt-1 tabular-nums font-mono">
                  {formatFileSize(totalProgress.completedBytes)} / {formatFileSize(totalProgress.totalBytes)}
                </div>
              </div>
            )}
            <div className="max-h-64 overflow-auto border border-slate-200 bg-white rounded-lg py-2">
              {renderNodes(fileTree.sortNode(fileTree.root), 0)}
            </div>
          </div>

          <div className="flex flex-col sm:flex-row gap-3">
            {!pickupCode ? (
              <>
                <Button
                  onClick={onGenerateCode}
                  disabled={payload.files.length === 0}
                  className="button-primary text-white px-6 sm:px-8 py-3 rounded-xl font-medium flex-1 min-w-0 shadow-lg"
                >
                  <FolderSync className="w-4 h-4 mr-2" />
                  生成同步码
                </Button>
                <Button
                  variant="outline"
                  onClick={() => folderInputRef.current?.click()}
                  className="px-6 sm:px-8 py-3 rounded-xl font-medium"
                >
                  重新选择目录
                </Button>
                <Button
                  variant="outline"
                  onClick={onReset}
                  className="text-red-600 hover:bg-red-50 px-6 sm:px-8 py-3 rounded-xl font-medium"
                >
                  重新选择
                </Button>
              </>
            ) : (
              <>
                <Button
                  variant="outline"
                  onClick={() => folderInputRef.current?.click()}
                  className="px-6 py-3 rounded-xl border-slate-300 text-slate-600 hover:bg-slate-50 flex-1"
                >
                  重新选择目录
                </Button>
                <Button
                  variant="outline"
                  onClick={onReset}
                  className="px-6 py-3 rounded-xl border-red-300 text-red-600 hover:bg-red-50"
                >
                  关闭房间
                </Button>
              </>
            )}
          </div>
        </>
      )}

      <input
        ref={folderInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={handleFolderInput}
        {...({ webkitdirectory: '', directory: '' } as Record<string, string>)}
      />

      {pickupCode && pickupLink && (
        <RoomInfoDisplay
          code={pickupCode}
          link={pickupLink}
          icon={FolderSync}
          iconColor="from-emerald-500 to-teal-500"
          codeColor="from-emerald-600 to-teal-600"
          title="同步码生成成功！"
          subtitle="分享以下信息给接收方"
          codeLabel="同步码"
          qrLabel="扫码同步"
          copyButtonText="复制同步码"
          copyButtonColor="bg-emerald-500 hover:bg-emerald-600"
          qrButtonText="使用手机扫码快速访问"
          linkButtonText="复制链接"
          onCopyCode={onCopyCode}
          onCopyLink={onCopyLink}
        />
      )}
    </div>
  );
}
