import { useState, useEffect, useCallback } from 'react';

export interface IceServerConfig {
  id: string;
  urls: string;
  username?: string;
  credential?: string;
  type: 'stun' | 'turn';
  enabled: boolean;
  isDefault?: boolean; // 标记是否为默认服务器
  isRemote?: boolean; // 标记是否来自后端下发
}

// 硬编码的兜底默认配置（仅在后端不可用时使用）
const FALLBACK_ICE_SERVERS: IceServerConfig[] = [
  {
    id: 'google-stun-1',
    urls: 'stun:stun.l.google.com:19302',
    type: 'stun',
    enabled: true,
    isDefault: true,
  },
  {
    id: 'google-stun-2',
    urls: 'stun:stun1.l.google.com:19302',
    type: 'stun',
    enabled: true,
    isDefault: true,
  },
];

const STORAGE_KEY = 'webrtc-ice-servers-config-090901';
export const REMOTE_CACHE_KEY = 'webrtc-ice-servers-remote-cache';

/**
 * 从后端拉取 ICE 服务器配置并写入 localStorage 缓存
 * 可在任何地方调用（React 组件、普通函数），用于保证 ICE 配置最新
 */
export async function fetchAndCacheIceServers(): Promise<IceServerConfig[] | null> {
  try {
    const res = await fetch('/api/ice-servers');
    if (!res.ok) return null;
    const data = await res.json();
    if (!data.success || !Array.isArray(data.servers)) return null;

    const servers: IceServerConfig[] = data.servers.map((s: { urls: string; type?: string; username?: string; credential?: string }, i: number) => ({
      id: `remote-${i}-${s.urls.replace(/[^a-zA-Z0-9]/g, '')}`,
      urls: s.urls,
      username: s.username || undefined,
      credential: s.credential || undefined,
      type: (s.type as 'stun' | 'turn') || (s.urls.startsWith('turn') ? 'turn' : 'stun'),
      enabled: true,
      isDefault: true,
      isRemote: true,
    }));

    // 缓存到 localStorage
    try {
      localStorage.setItem(REMOTE_CACHE_KEY, JSON.stringify(servers));
    } catch { /* ignore */ }

    return servers;
  } catch {
    // 尝试使用缓存
    try {
      const cached = localStorage.getItem(REMOTE_CACHE_KEY);
      if (cached) return JSON.parse(cached);
    } catch { /* ignore */ }
    return null;
  }
}

export function useIceServersConfig() {
  const [iceServers, setIceServers] = useState<IceServerConfig[]>([]);
  const [remoteServers, setRemoteServers] = useState<IceServerConfig[]>([]);
  const [isLoading, setIsLoading] = useState(true);

  // 从后端加载远程配置
  const loadRemoteConfig = useCallback(async () => {
    const remote = await fetchAndCacheIceServers();
    if (remote && remote.length > 0) {
      setRemoteServers(remote);
      return remote;
    }
    return null;
  }, []);

  // 加载本地用户自定义配置
  const loadLocalConfig = useCallback((): IceServerConfig[] | null => {
    try {
      const savedConfig = localStorage.getItem(STORAGE_KEY);
      if (savedConfig) {
        const parsed = JSON.parse(savedConfig);
        // 只返回用户自定义的（非远程的）
        return parsed.filter((s: IceServerConfig) => !s.isRemote);
      }
    } catch (error) {
      console.error('加载ICE服务器配置失败:', error);
    }
    return null;
  }, []);

  // 合并远程 + 本地配置
  const mergeConfigs = useCallback((remote: IceServerConfig[], local: IceServerConfig[] | null): IceServerConfig[] => {
    const localServers = local || [];
    // 远程服务器在前，用户自定义在后
    return [...remote, ...localServers];
  }, []);

  // 加载配置
  const loadConfig = useCallback(async () => {
    setIsLoading(true);
    try {
      const remote = await loadRemoteConfig();
      const local = loadLocalConfig();
      const remoteList = remote || FALLBACK_ICE_SERVERS;
      setIceServers(mergeConfigs(remoteList, local));
    } finally {
      setIsLoading(false);
    }
  }, [loadRemoteConfig, loadLocalConfig, mergeConfigs]);

  // 保存本地配置（只保存用户自定义的）
  const saveConfig = useCallback((servers: IceServerConfig[]) => {
    try {
      // 将所有服务器保存到 state
      setIceServers(servers);
      // 只将用户自定义的保存到 localStorage
      const customServers = servers.filter(s => !s.isRemote);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(customServers));
    } catch (error) {
      console.error('保存ICE服务器配置失败:', error);
      throw new Error('保存配置失败');
    }
  }, []);

  // 添加服务器
  const addIceServer = useCallback((config: Omit<IceServerConfig, 'id'>) => {
    const newServer: IceServerConfig = {
      ...config,
      id: `custom-${Date.now()}`,
      isDefault: false, // 用户添加的服务器不标记为默认
    };
    const updatedServers = [...iceServers, newServer];
    saveConfig(updatedServers);
  }, [iceServers, saveConfig]);

  // 更新服务器
  const updateIceServer = useCallback((id: string, updates: Partial<IceServerConfig>) => {
    const updatedServers = iceServers.map(server => 
      server.id === id ? { ...server, ...updates } : server
    );
    saveConfig(updatedServers);
  }, [iceServers, saveConfig]);

  // 删除服务器
  const removeIceServer = useCallback((id: string) => {
    // 确保至少保留一个服务器
    if (iceServers.length <= 1) {
      throw new Error('至少需要保留一个ICE服务器');
    }
    
    const updatedServers = iceServers.filter(server => server.id !== id);
    saveConfig(updatedServers);
  }, [iceServers, saveConfig]);

  // 恢复默认配置（清除用户自定义，保留远程下发）
  const resetToDefault = useCallback(() => {
    const remote = remoteServers.length > 0 ? remoteServers : FALLBACK_ICE_SERVERS;
    localStorage.removeItem(STORAGE_KEY);
    setIceServers(remote);
  }, [remoteServers]);

  // 获取WebRTC格式的配置
  const getWebRTCConfig = useCallback((): RTCIceServer[] => {
    return iceServers
      .filter(server => server.enabled)
      .map(server => {
        const rtcServer: RTCIceServer = {
          urls: server.urls,
        };
        
        if (server.username) {
          rtcServer.username = server.username;
        }
        
        if (server.credential) {
          rtcServer.credential = server.credential;
        }
        
        return rtcServer;
      });
  }, [iceServers]);

  // 验证服务器配置
  const validateServer = useCallback((config: Omit<IceServerConfig, 'id'>) => {
    const errors: string[] = [];

    if (!config.urls.trim()) {
      errors.push('服务器地址不能为空');
    } else {
      // 基本URL格式验证
      const urlPattern = /^(stun|turn|turns):.+/i;
      if (!urlPattern.test(config.urls)) {
        errors.push('服务器地址格式不正确（应以 stun: 或 turn: 开头）');
      }
    }

    if (config.type === 'turn') {
      if (!config.username?.trim()) {
        errors.push('TURN服务器需要用户名');
      }
      if (!config.credential?.trim()) {
        errors.push('TURN服务器需要密码');
      }
    }

    return errors;
  }, []);

  // 初始化加载
  useEffect(() => {
    loadConfig();
  }, [loadConfig]);

  return {
    iceServers,
    remoteServers,
    isLoading,
    addIceServer,
    updateIceServer,
    removeIceServer,
    resetToDefault,
    getWebRTCConfig,
    validateServer,
    saveConfig,
    loadConfig,
  };
}

// 独立的函数，用于在非React组件中获取ICE服务器配置
export function getIceServersConfig(): RTCIceServer[] {
  if (typeof window === 'undefined') {
    return [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
    ];
  }

  const toRTCServers = (servers: IceServerConfig[]): RTCIceServer[] =>
    servers.filter(s => s.enabled).map(s => {
      const rtc: RTCIceServer = { urls: s.urls };
      if (s.username) rtc.username = s.username;
      if (s.credential) rtc.credential = s.credential;
      return rtc;
    });

  // 先尝试加载远程缓存
  let remoteList: IceServerConfig[] = [];
  try {
    const remoteCached = localStorage.getItem(REMOTE_CACHE_KEY);
    if (remoteCached) {
      remoteList = JSON.parse(remoteCached);
    }
  } catch { /* ignore */ }

  // 加载用户自定义配置
  let customList: IceServerConfig[] = [];
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) {
      customList = JSON.parse(saved).filter((s: IceServerConfig) => !s.isRemote);
    }
  } catch { /* ignore */ }

  // 合并：远程 + 用户自定义
  const allServers = [...remoteList, ...customList];

  if (allServers.length > 0) {
    return toRTCServers(allServers);
  }

  // 全部失败时的兜底
  return FALLBACK_ICE_SERVERS.filter(s => s.enabled).map(s => ({ urls: s.urls }));
}
