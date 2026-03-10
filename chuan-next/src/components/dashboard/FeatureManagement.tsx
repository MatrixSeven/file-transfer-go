"use client";

import React, { useEffect, useState, useCallback } from "react";
import {
  Upload,
  MessageSquare,
  Monitor,
  Mic,
  RefreshCw,
} from "lucide-react";
import { dashboardApi, Feature } from "@/lib/dashboard-api";

const featureIcons: Record<string, React.ReactNode> = {
  file_transfer: <Upload className="w-5 h-5" />,
  text_transfer: <MessageSquare className="w-5 h-5" />,
  desktop_share: <Monitor className="w-5 h-5" />,
  voice_chat: <Mic className="w-5 h-5" />,
};

const featureColors: Record<string, { bg: string; text: string; ring: string }> = {
  file_transfer: {
    bg: "bg-blue-50",
    text: "text-blue-600",
    ring: "ring-blue-200",
  },
  text_transfer: {
    bg: "bg-purple-50",
    text: "text-purple-600",
    ring: "ring-purple-200",
  },
  desktop_share: {
    bg: "bg-green-50",
    text: "text-green-600",
    ring: "ring-green-200",
  },
  voice_chat: {
    bg: "bg-orange-50",
    text: "text-orange-600",
    ring: "ring-orange-200",
  },
};

export default function FeatureManagement() {
  const [features, setFeatures] = useState<Feature[]>([]);
  const [loading, setLoading] = useState(true);
  const [updating, setUpdating] = useState<string | null>(null);

  const fetchFeatures = useCallback(async () => {
    try {
      const res = await dashboardApi.getFeatures();
      if (res.success) {
        setFeatures(res.features);
      }
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchFeatures();
  }, [fetchFeatures]);

  const toggleFeature = async (key: string, currentEnabled: boolean) => {
    setUpdating(key);
    try {
      const res = await dashboardApi.updateFeature(key, !currentEnabled);
      if (res.success) {
        setFeatures((prev) =>
          prev.map((f) =>
            f.key === key ? { ...f, enabled: !currentEnabled } : f
          )
        );
      }
    } catch {
      // ignore
    } finally {
      setUpdating(null);
    }
  };

  if (loading) {
    return (
      <div className="space-y-4">
        {[...Array(4)].map((_, i) => (
          <div
            key={i}
            className="bg-white rounded-xl border border-slate-200/60 p-5 animate-pulse"
          >
            <div className="flex items-center gap-4">
              <div className="w-12 h-12 bg-slate-200 rounded-xl" />
              <div className="flex-1">
                <div className="h-4 bg-slate-200 rounded w-24 mb-2" />
                <div className="h-3 bg-slate-200 rounded w-48" />
              </div>
              <div className="w-12 h-6 bg-slate-200 rounded-full" />
            </div>
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* 头部描述 */}
      <div className="flex items-center justify-between">
        <p className="text-sm text-slate-500">
          管理前端各功能模块的启用状态
        </p>
        <button
          onClick={fetchFeatures}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs text-slate-500 hover:text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 transition-colors"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          刷新
        </button>
      </div>

      {/* 功能列表 */}
      {features.map((feature) => {
        const colors = featureColors[feature.key] || {
          bg: "bg-slate-50",
          text: "text-slate-600",
          ring: "ring-slate-200",
        };
        const icon = featureIcons[feature.key] || (
          <Monitor className="w-5 h-5" />
        );

        return (
          <div
            key={feature.key}
            className="bg-white rounded-xl border border-slate-200/60 p-5 hover:shadow-md transition-shadow"
          >
            <div className="flex items-center gap-4">
              {/* 图标 */}
              <div
                className={`w-12 h-12 rounded-xl ${colors.bg} flex items-center justify-center ${colors.text} flex-shrink-0`}
              >
                {icon}
              </div>

              {/* 信息 */}
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-semibold text-slate-800">
                    {feature.name}
                  </h3>
                  <span
                    className={`inline-flex items-center px-2 py-0.5 text-xs rounded-full ${
                      feature.enabled
                        ? "bg-green-50 text-green-600"
                        : "bg-slate-100 text-slate-500"
                    }`}
                  >
                    {feature.enabled ? "已启用" : "已禁用"}
                  </span>
                </div>
                <p className="text-xs text-slate-500 mt-0.5">
                  {feature.description}
                </p>
              </div>

              {/* 开关 */}
              <button
                onClick={() => toggleFeature(feature.key, feature.enabled)}
                disabled={updating === feature.key}
                className={`
                  relative inline-flex h-6 w-11 items-center rounded-full transition-colors flex-shrink-0
                  ${feature.enabled ? "bg-purple-600" : "bg-slate-300"}
                  ${updating === feature.key ? "opacity-50 cursor-not-allowed" : "cursor-pointer"}
                `}
              >
                <span
                  className={`
                    inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform
                    ${feature.enabled ? "translate-x-6" : "translate-x-1"}
                  `}
                />
              </button>
            </div>
          </div>
        );
      })}

      {features.length === 0 && (
        <div className="text-center py-12 text-slate-400 text-sm">
          暂无功能配置
        </div>
      )}
    </div>
  );
}
