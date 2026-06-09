"use client";

import React, { useEffect, useState, useCallback } from "react";
import { Clock, Users, Activity, Server } from "lucide-react";
import { dashboardApi } from "@/lib/dashboard-api";

interface Stats {
  uptime: string;
  uptime_seconds: number;
  rooms: { total: number; active: number };
  connection_quality: {
    p2p_success: number;
    p2p_failed: number;
    ws_fallback_success: number;
    p2p_success_rate: number;
  };
  ip_regions: Array<{ ip: string; count: number; region: string }>;
}

export default function Overview() {
  const [stats, setStats] = useState<Stats | null>(null);
  const [loading, setLoading] = useState(true);

  const fetchStats = useCallback(async () => {
    try {
      const res = await dashboardApi.getStats();
      if (res.success) {
        setStats(res);
      }
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchStats();
    const interval = setInterval(fetchStats, 10000);
    return () => clearInterval(interval);
  }, [fetchStats]);

  const formatUptime = (seconds: number): string => {
    const d = Math.floor(seconds / 86400);
    const h = Math.floor((seconds % 86400) / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    if (d > 0) return `${d}天 ${h}小时 ${m}分钟`;
    if (h > 0) return `${h}小时 ${m}分钟`;
    return `${m}分钟`;
  };

  if (loading) {
    return (
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {[...Array(4)].map((_, i) => (
          <div
            key={i}
            className="rounded-lg bg-gray-50 p-4 animate-pulse"
          >
            <div className="h-3 bg-gray-200 rounded w-20 mb-3" />
            <div className="h-7 bg-gray-200 rounded w-16" />
          </div>
        ))}
      </div>
    );
  }

  const cards = [
    {
      label: "服务运行时间",
      value: stats ? formatUptime(stats.uptime_seconds) : "-",
      icon: <Clock className="w-5 h-5" />,
      iconBg: "bg-blue-500",
    },
    {
      label: "总房间数",
      value: stats?.rooms.total ?? 0,
      icon: <Server className="w-5 h-5" />,
      iconBg: "bg-orange-500",
    },
    {
      label: "活跃房间",
      value: stats?.rooms.active ?? 0,
      icon: <Activity className="w-5 h-5" />,
      iconBg: "bg-violet-500",
    },
    {
      label: "在线连接",
      value: stats ? (stats.rooms.active * 2) : 0,
      subtext: "估算值",
      icon: <Users className="w-5 h-5" />,
      iconBg: "bg-emerald-500",
    },
    {
      label: "P2P 成功率",
      value: stats ? `${stats.connection_quality?.p2p_success_rate ?? 0}%` : "0%",
      subtext: `成功 ${stats?.connection_quality?.p2p_success ?? 0} / 失败 ${stats?.connection_quality?.p2p_failed ?? 0}`,
      icon: <Activity className="w-5 h-5" />,
      iconBg: "bg-orange-500",
    },
    {
      label: "WS 降级成功",
      value: stats?.connection_quality?.ws_fallback_success ?? 0,
      subtext: "P2P 失败后的可用性保障",
      icon: <Server className="w-5 h-5" />,
      iconBg: "bg-slate-500",
    },
  ];

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-bold text-gray-800">运行概览</h2>
        <p className="mt-1 text-sm text-gray-500">核心运行指标每 10 秒自动更新，用于快速判断系统健康状态。</p>
      </div>
      {/* 统计卡片 */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        {cards.map((card) => (
          <div
            key={card.label}
            className="rounded-2xl border border-gray-200 bg-white p-5 shadow-sm"
          >
            <div className="flex items-center gap-4">
              <div className={`w-11 h-11 rounded-xl ${card.iconBg} flex items-center justify-center text-white`}>
                {card.icon}
              </div>
              <div>
                <p className="text-sm text-gray-500">{card.label}</p>
                <p className="text-xl font-bold text-gray-800">{card.value}</p>
                {card.subtext && (
                  <p className="text-xs text-gray-400 mt-0.5">{card.subtext}</p>
                )}
              </div>
            </div>
          </div>
        ))}
      </div>

      {/* 系统信息 */}
      <div className="rounded-2xl border border-gray-200 bg-white p-5 shadow-sm">
        <h3 className="text-sm font-semibold text-gray-700 mb-4">
          系统信息
        </h3>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-0 text-sm">
          <div className="flex items-center justify-between py-2 border-b border-gray-200">
            <span className="text-gray-500 text-xs">服务状态</span>
            <span className="flex items-center gap-1.5">
              <span className="w-2 h-2 bg-green-500 rounded-full animate-pulse" />
              <span className="text-green-600 text-xs font-medium">运行中</span>
            </span>
          </div>
          <div className="flex items-center justify-between py-2 border-b border-gray-200">
            <span className="text-gray-500 text-xs">协议</span>
            <span className="text-gray-700 text-xs font-medium">WebRTC P2P</span>
          </div>
          <div className="flex items-center justify-between py-2 border-b border-gray-200">
            <span className="text-gray-500 text-xs">信令服务</span>
            <span className="text-gray-700 text-xs font-medium">WebSocket</span>
          </div>
          <div className="flex items-center justify-between py-2 border-b border-gray-200">
            <span className="text-gray-500 text-xs">数据存储</span>
            <span className="text-gray-700 text-xs font-medium">SQLite</span>
          </div>
        </div>
      </div>
    </div>
  );
}
