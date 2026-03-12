"use client";

import React, { useEffect, useState, useCallback } from "react";
import { Users, RefreshCw, Radio } from "lucide-react";
import { dashboardApi, RoomInfo } from "@/lib/dashboard-api";

export default function RoomMonitor() {
  const [rooms, setRooms] = useState<RoomInfo[]>([]);
  const [loading, setLoading] = useState(true);

  const fetchRooms = useCallback(async () => {
    try {
      const res = await dashboardApi.getActiveRooms();
      if (res.success) {
        setRooms(res.rooms || []);
      }
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchRooms();
    const interval = setInterval(fetchRooms, 5000);
    return () => clearInterval(interval);
  }, [fetchRooms]);

  const formatTime = (dateStr: string): string => {
    try {
      const d = new Date(dateStr);
      return d.toLocaleTimeString("zh-CN", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
    } catch {
      return "-";
    }
  };

  if (loading) {
    return (
      <div className="space-y-4">
        {[...Array(3)].map((_, i) => (
          <div
            key={i}
            className="rounded-lg bg-gray-50 p-4 animate-pulse"
          >
            <div className="h-3 bg-gray-200 rounded w-32 mb-2" />
            <div className="h-3 bg-gray-200 rounded w-48" />
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
        <h3 className="text-sm font-semibold text-slate-800">房间监控</h3>
        <p className="mt-0.5 text-xs text-slate-500">观察实时连接状态与房间生命周期，辅助快速排查链路问题。</p>
      </div>
      {/* 头部 */}
      <div className="flex items-center justify-between">
        <p className="text-sm text-slate-500">
          实时监控当前活跃的传输房间
            <span className="ml-2 inline-flex items-center gap-1 text-xs text-blue-600">
              <span className="w-1.5 h-1.5 bg-blue-500 rounded-full" />
            自动刷新
          </span>
        </p>
        <button
          onClick={fetchRooms}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-blue-700 hover:text-blue-800 bg-blue-50 border border-blue-200 rounded-xl hover:bg-blue-100 transition-colors"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          刷新
        </button>
      </div>

      {/* 房间列表 */}
      {rooms.length > 0 ? (
        <div className="rounded-2xl border border-slate-200/80 bg-white overflow-hidden shadow-sm">
          {/* 表头 */}
          <div className="grid grid-cols-4 gap-4 px-5 py-3 bg-slate-50 border-b border-slate-200/70 text-xs font-semibold text-slate-500 uppercase tracking-wider">
            <div>房间号</div>
            <div>连接状态</div>
            <div>创建时间</div>
            <div>过期时间</div>
          </div>

          {/* 数据行 */}
          {rooms.map((room) => (
            <div
              key={`${room.code}-${room.created_at}`}
              className="grid grid-cols-4 gap-4 px-5 py-3.5 border-b border-slate-100 last:border-0 hover:bg-slate-50/70 transition-colors"
            >
              {/* 房间号 */}
              <div className="flex items-center gap-2">
                <Radio className="w-4 h-4 text-blue-500" />
                <span className="font-mono text-sm font-semibold text-slate-900">
                  {room.code}
                </span>
              </div>

              {/* 连接状态 */}
              <div className="flex items-center gap-3">
                <div className="flex items-center gap-1.5">
                  <span
                    className={`w-2 h-2 rounded-full ${
                      room.has_sender ? "bg-blue-500" : "bg-slate-300"
                    }`}
                  />
                  <span className="text-xs text-slate-700">发送方</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <span
                    className={`w-2 h-2 rounded-full ${
                      room.has_receiver ? "bg-fuchsia-500" : "bg-slate-300"
                    }`}
                  />
                  <span className="text-xs text-slate-700">接收方</span>
                </div>
              </div>

              {/* 创建时间 */}
              <div className="text-sm text-slate-500">
                {formatTime(room.created_at)}
              </div>

              {/* 过期时间 */}
              <div className="text-sm text-slate-500">
                {formatTime(room.expires_at)}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="rounded-2xl border border-slate-200/80 bg-white p-12 text-center shadow-sm">
          <Users className="w-10 h-10 text-gray-300 mx-auto mb-3" />
          <p className="text-sm text-gray-400">当前没有活跃的房间</p>
          <p className="text-xs text-gray-300 mt-1">
            当用户创建房间时，这里会显示实时状态
          </p>
        </div>
      )}

      {/* 统计 */}
      {rooms.length > 0 && (
        <div className="text-xs text-slate-400 text-right">
          共 {rooms.length} 个房间，其中{" "}
          {rooms.filter((r) => r.has_sender || r.has_receiver).length} 个活跃
        </div>
      )}
    </div>
  );
}
