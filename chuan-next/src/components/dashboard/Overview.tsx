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
            className="bg-white rounded-xl border border-slate-200/60 p-5 animate-pulse"
          >
            <div className="h-4 bg-slate-200 rounded w-20 mb-3" />
            <div className="h-8 bg-slate-200 rounded w-16" />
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
      color: "from-blue-500 to-cyan-500",
      bgColor: "bg-blue-50",
      textColor: "text-blue-600",
    },
    {
      label: "总房间数",
      value: stats?.rooms.total ?? 0,
      icon: <Server className="w-5 h-5" />,
      color: "from-blue-500 to-cyan-500",
      bgColor: "bg-blue-50",
      textColor: "text-blue-600",
    },
    {
      label: "活跃房间",
      value: stats?.rooms.active ?? 0,
      icon: <Activity className="w-5 h-5" />,
      color: "from-green-500 to-emerald-500",
      bgColor: "bg-green-50",
      textColor: "text-green-600",
    },
    {
      label: "在线连接",
      value: stats ? (stats.rooms.active * 2) : 0,
      subtext: "估算值",
      icon: <Users className="w-5 h-5" />,
      color: "from-orange-500 to-amber-500",
      bgColor: "bg-orange-50",
      textColor: "text-orange-600",
    },
    {
      label: "P2P 成功率",
      value: stats ? `${stats.connection_quality?.p2p_success_rate ?? 0}%` : "0%",
      subtext: `成功 ${stats?.connection_quality?.p2p_success ?? 0} / 失败 ${stats?.connection_quality?.p2p_failed ?? 0}`,
      icon: <Activity className="w-5 h-5" />,
      color: "from-indigo-500 to-blue-500",
      bgColor: "bg-indigo-50",
      textColor: "text-indigo-600",
    },
    {
      label: "WS 降级成功",
      value: stats?.connection_quality?.ws_fallback_success ?? 0,
      subtext: "P2P 失败后的可用性保障",
      icon: <Server className="w-5 h-5" />,
      color: "from-amber-500 to-orange-500",
      bgColor: "bg-amber-50",
      textColor: "text-amber-600",
    },
  ];

  return (
    <div className="space-y-6">
      {/* 统计卡片 */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        {cards.map((card) => (
          <div
            key={card.label}
            className="bg-white rounded-xl border border-slate-200/60 p-5 hover:shadow-md transition-shadow"
          >
            <div className="flex items-center justify-between mb-3">
              <span className="text-sm text-slate-500">{card.label}</span>
              <div
                className={`w-9 h-9 rounded-lg ${card.bgColor} flex items-center justify-center ${card.textColor}`}
              >
                {card.icon}
              </div>
            </div>
            <div className="text-2xl font-bold text-slate-800">
              {card.value}
            </div>
            {card.subtext && (
              <div className="text-xs text-slate-400 mt-1">{card.subtext}</div>
            )}
          </div>
        ))}
      </div>

      <div className="bg-white rounded-xl border border-slate-200/60 p-6">
        <h3 className="text-sm font-semibold text-slate-700 mb-4">
          连接来源 IP 与地域
        </h3>
        {stats?.ip_regions?.length ? (
          <div className="space-y-2">
            {stats.ip_regions.map((row) => (
              <div key={row.ip} className="flex items-center justify-between py-2 border-b border-slate-100 text-sm">
                <div className="flex flex-col">
                  <span className="font-mono text-slate-700">{row.ip}</span>
                  <span className="text-xs text-slate-500">{row.region || '未知'}</span>
                </div>
                <span className="text-slate-600">{row.count} 次</span>
              </div>
            ))}
          </div>
        ) : (
          <div className="text-sm text-slate-400">暂无连接来源数据</div>
        )}
      </div>

      {/* 系统信息 */}
      <div className="bg-white rounded-xl border border-slate-200/60 p-6">
        <h3 className="text-sm font-semibold text-slate-700 mb-4">
          系统信息
        </h3>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-sm">
          <div className="flex items-center justify-between py-2 border-b border-slate-100">
            <span className="text-slate-500">服务状态</span>
            <span className="flex items-center gap-1.5">
              <span className="w-2 h-2 bg-green-500 rounded-full animate-pulse" />
              <span className="text-green-600 font-medium">运行中</span>
            </span>
          </div>
          <div className="flex items-center justify-between py-2 border-b border-slate-100">
            <span className="text-slate-500">协议</span>
            <span className="text-slate-700 font-medium">WebRTC P2P</span>
          </div>
          <div className="flex items-center justify-between py-2 border-b border-slate-100">
            <span className="text-slate-500">信令服务</span>
            <span className="text-slate-700 font-medium">WebSocket</span>
          </div>
          <div className="flex items-center justify-between py-2 border-b border-slate-100">
            <span className="text-slate-500">数据存储</span>
            <span className="text-slate-700 font-medium">SQLite</span>
          </div>
        </div>
      </div>
    </div>
  );
}
