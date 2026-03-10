"use client";

import { useState, useEffect, useCallback } from "react";

export interface SiteFeatures {
  features: Record<string, boolean>;
  config: Record<string, string>;
  loaded: boolean;
}

const defaultState: SiteFeatures = {
  features: {},
  config: {},
  loaded: false,
};

/**
 * 获取公共功能开关和站点配置
 * 从 /api/features 接口获取（无需认证）
 */
export function useSiteFeatures(): SiteFeatures {
  const [state, setState] = useState<SiteFeatures>(defaultState);

  const fetchFeatures = useCallback(async () => {
    try {
      const res = await fetch("/api/features");
      if (!res.ok) return;
      const data = await res.json();
      if (data.success) {
        setState({
          features: data.features || {},
          config: data.config || {},
          loaded: true,
        });
      }
    } catch {
      // 接口不可用时全部默认开启
      setState({
        features: {},
        config: {},
        loaded: true,
      });
    }
  }, []);

  useEffect(() => {
    fetchFeatures();
  }, [fetchFeatures]);

  return state;
}

/**
 * 判断功能是否启用
 * 先查 features（功能开关表），再查 config（站点配置表）
 * 如果都不存在，默认返回 true（全部开放）
 */
export function isFeatureEnabled(
  features: Record<string, boolean>,
  key: string,
  config?: Record<string, string>
): boolean {
  if (key in features) return features[key];
  if (config && key in config) return config[key] === "true";
  return true; // 默认开启
}
