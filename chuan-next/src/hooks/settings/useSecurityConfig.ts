"use client";

import { useState, useEffect, useCallback } from 'react';

export interface SecurityConfig {
  passwordEnabled: boolean;
  types: Record<string, boolean>;
  loaded: boolean;
}

const defaultConfig: SecurityConfig = {
  passwordEnabled: false,
  types: {},
  loaded: false,
};

/**
 * 获取安全配置（是否需要密码创建房间）
 */
export function useSecurityConfig() {
  const [config, setConfig] = useState<SecurityConfig>(defaultConfig);

  const fetchConfig = useCallback(async () => {
    try {
      const res = await fetch('/api/security-config');
      if (!res.ok) {
        setConfig({ ...defaultConfig, loaded: true });
        return;
      }
      const data = await res.json();
      if (data.success) {
        setConfig({
          passwordEnabled: data.password_enabled || false,
          types: data.types || {},
          loaded: true,
        });
      } else {
        setConfig({ ...defaultConfig, loaded: true });
      }
    } catch {
      setConfig({ ...defaultConfig, loaded: true });
    }
  }, []);

  useEffect(() => {
    fetchConfig();
  }, [fetchConfig]);

  return { securityConfig: config, refreshSecurityConfig: fetchConfig };
}

/**
 * 检查指定类型是否需要密码
 */
export function isPasswordRequired(config: SecurityConfig, type: string): boolean {
  if (!config.passwordEnabled) return false;
  return config.types[type] || false;
}

/**
 * 向后端创建房间（带密码验证）
 */
export async function createRoomWithPassword(password: string, type: string): Promise<{ success: boolean; code?: string; message?: string; password_required?: boolean }> {
  const response = await fetch('/api/create-room', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password, type }),
  });

  const data = await response.json();
  return data;
}
