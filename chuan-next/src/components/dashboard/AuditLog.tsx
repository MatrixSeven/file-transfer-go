"use client";

import React, { useEffect, useState, useCallback } from "react";
import {
  FileText,
  RefreshCw,
  Trash2,
  ChevronLeft,
  ChevronRight,
  Search,
  Filter,
  Upload,
  MessageSquare,
  Monitor,
  Wifi,
  Globe,
  Link,
  ArrowUpCircle,
  ArrowDownCircle,
} from "lucide-react";
import {
  dashboardApi,
  AuditLog as AuditLogType,
  AuditLogsQuery,
} from "@/lib/dashboard-api";

const featureLabels: Record<string, { label: string; icon: React.ReactNode; color: string }> = {
  webrtc: { label: "WebRTC", icon: <Globe className="w-3.5 h-3.5" />, color: "bg-slate-100 text-slate-700" },
  relay: { label: "WS 中继", icon: <Wifi className="w-3.5 h-3.5" />, color: "bg-blue-50 text-blue-700" },
  file_transfer: { label: "文件传输", icon: <Upload className="w-3.5 h-3.5" />, color: "bg-blue-50 text-blue-700" },
  text_transfer: { label: "文本传输", icon: <MessageSquare className="w-3.5 h-3.5" />, color: "bg-slate-100 text-slate-700" },
  desktop_share: { label: "桌面共享", icon: <Monitor className="w-3.5 h-3.5" />, color: "bg-blue-50 text-blue-700" },
};

const actionLabels: Record<string, { label: string; icon: React.ReactNode; color: string }> = {
  connect: { label: "连接", icon: <Link className="w-3 h-3" />, color: "text-blue-700 bg-blue-50" },
  file_send: { label: "发送文件", icon: <ArrowUpCircle className="w-3 h-3" />, color: "text-blue-700 bg-blue-50" },
  file_receive: { label: "接收文件", icon: <ArrowDownCircle className="w-3 h-3" />, color: "text-blue-700 bg-blue-50" },
  text_send: { label: "发送文本", icon: <ArrowUpCircle className="w-3 h-3" />, color: "text-slate-700 bg-slate-100" },
  text_receive: { label: "接收文本", icon: <ArrowDownCircle className="w-3 h-3" />, color: "text-slate-700 bg-slate-100" },
  desktop_share_start: { label: "桌面共享", icon: <Monitor className="w-3 h-3" />, color: "text-blue-700 bg-blue-50" },
};

const roleLabels: Record<string, string> = {
  sender: "发送方",
  receiver: "接收方",
};

function formatFileSize(bytes: number): string {
  if (!bytes || bytes === 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatTime(dateStr: string): string {
  try {
    const d = new Date(dateStr);
    return d.toLocaleString("zh-CN", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "-";
  }
}

export default function AuditLog() {
  const [logs, setLogs] = useState<AuditLogType[]>([]);
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [clearing, setClearing] = useState(false);
  const [filters, setFilters] = useState<AuditLogsQuery>({});
  const pageSize = 20;

  const fetchLogs = useCallback(async () => {
    try {
      const res = await dashboardApi.getAuditLogs(page, pageSize, filters);
      if (res.success) {
        setLogs(res.logs || []);
        setTotal(res.total);
      }
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  }, [page, filters]);

  useEffect(() => {
    fetchLogs();
  }, [fetchLogs]);

  const handleClear = async () => {
    if (!confirm("确定要清空所有运行日志吗？此操作不可恢复。")) return;
    setClearing(true);
    try {
      const res = await dashboardApi.clearAuditLogs();
      if (res.success) {
        setLogs([]);
        setTotal(0);
        setPage(1);
      }
    } catch {
      // ignore
    } finally {
      setClearing(false);
    }
  };

  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  const updateFilter = (key: keyof AuditLogsQuery, value: string) => {
    setPage(1);
    setFilters((prev) => ({ ...prev, [key]: value }));
  };

  const resetFilters = () => {
    setPage(1);
    setFilters({});
  };

  if (loading) {
    return (
      <div className="space-y-4">
        {[...Array(5)].map((_, i) => (
          <div
            key={i}
            className="rounded-lg bg-gray-50 p-4 animate-pulse"
          >
            <div className="h-3 bg-gray-200 rounded w-48 mb-2" />
            <div className="h-3 bg-gray-200 rounded w-64" />
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-col space-y-4">
      <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
        <h3 className="text-sm font-semibold text-slate-800">运行日志</h3>
        <p className="mt-0.5 text-xs text-slate-500">审计连接、传输与会话行为，支持按房间、IP、功能类型快速筛选定位。</p>
      </div>
      {/* 头部 */}
      <div className="rounded-2xl border border-slate-200/80 bg-white p-4 shadow-sm">
        <div className="flex items-center justify-between gap-3 mb-3">
          <div className="flex items-center gap-2 text-gray-700">
            <Filter className="w-4 h-4" />
            <span className="text-sm font-medium">查询筛选</span>
          </div>
          <button
            onClick={resetFilters}
            className="text-xs text-slate-500 hover:text-slate-700"
          >
            重置筛选
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-5 gap-3">
          <div className="relative">
            <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
            <input
              placeholder="文件名/房间号"
              value={filters.keyword || ""}
              onChange={(e) => updateFilter("keyword", e.target.value)}
              className="w-full pl-9 pr-3 py-2 text-sm rounded-lg border border-gray-200 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-400"
            />
          </div>
          <input
            placeholder="房间号"
            value={filters.room_code || ""}
            onChange={(e) => updateFilter("room_code", e.target.value)}
            className="w-full px-3 py-2 text-sm rounded-lg border border-gray-200 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-400"
          />
          <input
            placeholder="IP"
            value={filters.client_ip || ""}
            onChange={(e) => updateFilter("client_ip", e.target.value)}
            className="w-full px-3 py-2 text-sm rounded-lg border border-gray-200 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-400"
          />
          <select
            value={filters.feature || ""}
            onChange={(e) => updateFilter("feature", e.target.value)}
            className="w-full px-3 py-2 text-sm rounded-lg border border-gray-200 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-400"
          >
            <option value="">全部功能</option>
            <option value="webrtc">WebRTC</option>
            <option value="relay">WS 中继</option>
            <option value="file_transfer">文件传输</option>
            <option value="text_transfer">文本传输</option>
            <option value="desktop_share">桌面共享</option>
          </select>
          <select
            value={filters.action || ""}
            onChange={(e) => updateFilter("action", e.target.value)}
            className="w-full px-3 py-2 text-sm rounded-lg border border-gray-200 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-400"
          >
            <option value="">全部操作</option>
            <option value="connect">连接</option>
            <option value="file_send">发送文件</option>
            <option value="file_receive">接收文件</option>
            <option value="text_send">发送文本</option>
            <option value="text_receive">接收文本</option>
            <option value="desktop_share_start">桌面共享</option>
          </select>
        </div>
      </div>

      <div className="flex items-center justify-between">
        <p className="text-sm text-slate-500">
          记录连接、文件传输等操作的 IP 地址、时间、文件名、大小等元数据
        </p>
        <div className="flex items-center gap-2">
          {total > 0 && (
            <button
              onClick={handleClear}
              disabled={clearing}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-red-600 hover:text-red-700 bg-gray-50 border border-red-200 rounded-lg hover:bg-red-50 transition-colors disabled:opacity-50"
            >
              <Trash2 className="w-3.5 h-3.5" />
              清空
            </button>
          )}
          <button
            onClick={fetchLogs}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-gray-600 hover:text-gray-900 bg-gray-50 rounded-lg hover:bg-gray-100 transition-colors"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            刷新
          </button>
        </div>
      </div>

      {/* 日志列表 */}
      {logs.length > 0 ? (
        <div className="min-h-0 rounded-2xl border border-slate-200/80 bg-white overflow-hidden shadow-sm">
          {/* 表头 */}
          <div className="grid grid-cols-[140px_100px_80px_100px_100px_1fr_130px] gap-3 px-5 py-3 bg-slate-50 border-b border-slate-200/60 text-xs font-semibold text-slate-500 uppercase tracking-wider">
            <div>时间</div>
            <div>房间号</div>
            <div>角色</div>
            <div>功能类型</div>
            <div>操作</div>
            <div>文件信息</div>
            <div>IP 地址</div>
          </div>

          {/* 数据行 */}
          <div className="max-h-[58vh] overflow-y-auto">
          {logs.map((log) => {
            const ft = featureLabels[log.feature_type] || {
              label: log.feature_type,
              icon: <Globe className="w-3.5 h-3.5" />,
              color: "bg-gray-100 text-gray-600",
            };
            const act = actionLabels[log.action] || {
              label: log.action,
              icon: <Link className="w-3 h-3" />,
              color: "text-gray-500 bg-gray-100",
            };
            return (
              <div
                key={log.id}
                className="grid grid-cols-[140px_100px_80px_100px_100px_1fr_130px] gap-3 px-5 py-3 border-b border-slate-100 last:border-0 hover:bg-slate-50/70 transition-colors text-sm"
              >
                {/* 时间 */}
                <div className="text-slate-600 tabular-nums">
                  {formatTime(log.created_at)}
                </div>

                {/* 房间号 */}
                <div className="font-mono text-slate-700 font-medium">
                  {log.room_code}
                </div>

                {/* 角色 */}
                <div>
                  <span
                    className={`inline-flex items-center px-2 py-0.5 text-xs rounded-full ${
                      log.role === "sender"
                        ? "bg-blue-50 text-blue-700"
                        : "bg-fuchsia-50 text-fuchsia-700"
                    }`}
                  >
                    {roleLabels[log.role] || log.role}
                  </span>
                </div>

                {/* 功能类型 */}
                <div>
                  <span
                    className={`inline-flex items-center gap-1 px-2 py-0.5 text-xs rounded-full ${ft.color}`}
                  >
                    {ft.icon}
                    {ft.label}
                  </span>
                </div>

                {/* 操作 */}
                <div>
                  <span
                    className={`inline-flex items-center gap-1 px-2 py-0.5 text-xs rounded-full ${act.color}`}
                  >
                    {act.icon}
                    {act.label}
                  </span>
                </div>

                {/* 文件信息 */}
                <div className="text-slate-500 truncate">
                  {log.file_name ? (
                    <div className="flex flex-col gap-0.5">
                      <span className="flex items-center gap-1">
                        <FileText className="w-3.5 h-3.5 flex-shrink-0 text-slate-400" />
                        <span className="truncate font-medium text-slate-700" title={log.file_name}>
                          {log.file_name}
                        </span>
                      </span>
                      <span className="flex items-center gap-2 text-xs text-slate-400 pl-5">
                        {typeof log.file_size === 'number' ? (
                          <span>{formatFileSize(log.file_size)}</span>
                        ) : null}
                        {log.file_type ? (
                          <span className="bg-slate-100 px-1.5 py-0.5 rounded text-[10px]">
                            {log.file_type}
                          </span>
                        ) : null}
                      </span>
                    </div>
                  ) : (
                    <span className="text-slate-300">-</span>
                  )}
                </div>

                {/* IP */}
                <div className="font-mono text-xs text-slate-500">
                  {log.client_ip}
                </div>
              </div>
            );
          })}
          </div>
        </div>
      ) : (
        <div className="rounded-2xl border border-dashed border-blue-200 bg-white p-12 text-center">
          <FileText className="w-10 h-10 text-gray-300 mx-auto mb-3" />
          <p className="text-sm text-gray-400">暂无运行日志</p>
          <p className="text-xs text-gray-300 mt-1">
            在功能管理中启用审计功能后，连接和文件传输记录将展示在这里
          </p>
        </div>
      )}

      {/* 分页 */}
      {total > pageSize && (
        <div className="flex items-center justify-between">
          <span className="text-xs text-slate-400">
            共 {total} 条记录，第 {page}/{totalPages} 页
          </span>
          <div className="flex items-center gap-1">
            <button
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={page <= 1}
              className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <span className="px-3 py-1 text-sm text-slate-600">
              {page}
            </span>
            <button
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              disabled={page >= totalPages}
              className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
