"use client";

import React, { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Download, File as FileIcon, Folder, FolderOpen, FolderSync } from 'lucide-react';
import { ConnectionStatus } from '@/components/ConnectionStatus';
import type { FolderSyncPayload } from '@/types';

interface FileProgress {
  fileName: string;
  progress: number;
  speed?: number;
  eta?: number;
}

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

interface WebRTCFolderReceiveProps {
  pickupCode?: string;
  payload: FolderSyncPayload;
  selectedFolderPath: string | null;
  onSelectFolderPath: (path: string | null) => void;
  onSyncFolderAll: (path: string | null) => void;
  onDownloadSingle: (fileId: string) => void;
  fileProgress?: Map<string, FileProgress>;
}

export function WebRTCFolderReceive({
  pickupCode,
  payload,
  selectedFolderPath,
  onSelectFolderPath,
  onSyncFolderAll,
  onDownloadSingle,
  fileProgress,
}: WebRTCFolderReceiveProps) {
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(new Set(['']));

  type TreeNode = {
    name: string;
    path: string;
    isDirectory: boolean;
    children: Map<string, TreeNode>;
    fileId?: string;
    fileSize?: number;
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
            fileId: isLeaf ? file.id : undefined,
            fileSize: isLeaf ? file.size : undefined,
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
    onSelectFolderPath(path || null);
  };

  // 总进度计算（只统计已开始传输的文件）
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
        const selectPath = node.path || null;
        const isActive = selectedFolderPath === selectPath;
        return (
          <div key={node.path || node.name}>
            <div
              className={`w-full flex items-center gap-1 text-left text-sm rounded px-2 py-1 ${isActive ? 'bg-emerald-50 border border-emerald-200' : 'hover:bg-slate-100'}`}
              style={{ paddingLeft: `${depth * 16 + 8}px` }}
            >
              <button
                type="button"
                onClick={() => toggleFolder(node.path)}
                className="flex items-center gap-1 min-w-0 flex-1 text-slate-700"
              >
                {expanded
                  ? <ChevronDown className="w-4 h-4 text-slate-400 flex-shrink-0" />
                  : <ChevronRight className="w-4 h-4 text-slate-400 flex-shrink-0" />}
                {expanded
                  ? <FolderOpen className="w-4 h-4 text-amber-500 flex-shrink-0" />
                  : <Folder className="w-4 h-4 text-amber-500 flex-shrink-0" />}
                <span className="truncate">{node.name}</span>
              </button>
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); onSyncFolderAll(selectPath); }}
                className="flex-shrink-0 p-1 rounded hover:bg-emerald-100 text-emerald-600 hover:text-emerald-700 transition-colors"
                title="全量同步"
              >
                <FolderSync className="w-3.5 h-3.5" />
              </button>
            </div>
            {expanded && children.length > 0 ? renderNodes(children, depth + 1) : null}
          </div>
        );
      }

      const prog = node.fileId ? fileProgress?.get(node.fileId) : undefined;
      const isDone = !!(prog && prog.progress >= 100);
      const isTransferring = !!(prog && prog.progress > 0 && prog.progress < 100);

      return (
        <div key={node.path}>
          <div
            className="flex items-center gap-2 text-sm text-slate-600 px-2 py-1 hover:bg-slate-50 rounded"
            style={{ paddingLeft: `${depth * 16 + 28}px` }}
          >
            <FileIcon className={`w-4 h-4 flex-shrink-0 ${isDone ? 'text-emerald-500' : isTransferring ? 'text-blue-400' : 'text-slate-400'}`} />
            <span className="truncate flex-1">{node.name}</span>
            <span className="text-xs text-slate-400 flex-shrink-0">{formatFileSize(node.fileSize || 0)}</span>
            {(isTransferring || isDone) && prog && (
              <div className="flex items-center gap-1 flex-shrink-0">
                <div className="w-14 bg-slate-200 rounded-full h-1">
                  <div
                    className={`h-1 rounded-full transition-all duration-300 ${isDone ? 'bg-emerald-500' : 'bg-blue-500'}`}
                    style={{ width: `${Math.min(prog.progress, 100)}%` }}
                  />
                </div>
                <span className={`text-[10px] tabular-nums font-mono w-6 text-right ${isDone ? 'text-emerald-600' : 'text-blue-500'}`}>
                  {isDone ? '✓' : `${prog.progress.toFixed(0)}%`}
                </span>
              </div>
            )}
            {node.fileId && (
              <button
                type="button"
                onClick={() => onDownloadSingle(node.fileId!)}
                className="flex-shrink-0 p-1 rounded hover:bg-blue-100 text-slate-400 hover:text-blue-600 transition-colors"
                title="下载"
              >
                <Download className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
      );
    });
  };

  return (
    <div className="space-y-4 sm:space-y-6">
      <div className="flex items-center justify-between mb-2">
        <div className="flex items-center space-x-3">
          <div className="w-10 h-10 bg-gradient-to-br from-emerald-500 to-teal-500 rounded-xl flex items-center justify-center">
            <FolderSync className="w-5 h-5 text-white" />
          </div>
          <div>
            <h3 className="text-lg font-semibold text-slate-800">目录同步（接收）</h3>
            <p className="text-sm text-slate-600">按目录全量同步或下载单个文件</p>
          </div>
        </div>
        <ConnectionStatus currentRoom={pickupCode ? { code: pickupCode, role: 'receiver' } : null} />
      </div>

      {/* 总进度条 */}
      {totalProgress && (
        <div className={`border rounded-lg px-4 py-3 ${totalProgress.hasActive ? 'bg-blue-50 border-blue-200' : 'bg-emerald-50 border-emerald-200'}`}>
          {totalProgress.hasActive && totalProgress.currentFileName && (
            <div className="mb-2 text-xs text-slate-600 truncate">
              当前文件: <span className="font-medium text-slate-800">{totalProgress.currentFileName}</span>
            </div>
          )}
          <div className="flex justify-between items-center text-xs mb-1.5">
            <span className={totalProgress.hasActive ? 'text-blue-700 font-medium' : 'text-emerald-700 font-medium'}>
              {totalProgress.hasActive ? '正在传输...' : '传输完成'}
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

      {payload.folders.length === 0 ? (
        <div className="text-sm text-slate-500">等待发送方同步目录列表...</div>
      ) : (
        <div className="space-y-2">
          <div className="text-xs text-slate-400 flex items-center gap-1.5">
            点击目录展开/折叠，
            <FolderSync className="w-3 h-3 text-emerald-500 inline" /> 全量同步，
            <Download className="w-3 h-3 text-blue-500 inline" /> 单文件下载
          </div>
          <div className="max-h-72 overflow-auto border border-slate-200 bg-white rounded-lg py-2">
            {renderNodes(fileTree.sortNode(fileTree.root), 0)}
          </div>
        </div>
      )}
    </div>
  );
}
