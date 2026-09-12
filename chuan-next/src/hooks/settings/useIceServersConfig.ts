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
const LEGACY_REMOTE_CACHE_KEY = 'webrtc-ice-servers-remote-cache';

export function clearLegacyRemoteIceCache(): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.removeItem(LEGACY_REMOTE_CACHE_KEY);
  } catch { /* ignore */ }
}

export function useIceServersConfig() {
  const [iceServers, setIceServers] = useState<IceServerConfig[]>([]);
  const [isLoading, setIsLoading] = useState(true);

  // 加载本地用户自定义配置
  const loadLocalConfig = useCallback((): IceServerConfig[] | null => {
    clearLegacyRemoteIceCache();
    try {
      const savedConfig = localStorage.getItem(STORAGE_KEY);
      if (savedConfig) {
        const parsed = JSON.parse(savedConfig);
        if (!Array.isArray(parsed)) return null;
        const customServers = parsed.filter((server: IceServerConfig) => !server.isRemote);
        if (customServers.length !== parsed.length) {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(customServers));
        }
        return customServers;
      }
    } catch (error) {
      console.error('加载ICE服务器配置失败:', error);
    }
    return null;
  }, []);

  // 加载配置
  const loadConfig = useCallback(async () => {
    setIsLoading(true);
    try {
      const local = loadLocalConfig();
      setIceServers([...FALLBACK_ICE_SERVERS, ...(local || [])]);
    } finally {
      setIsLoading(false);
    }
  }, [loadLocalConfig]);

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

  // 恢复默认配置（远程下发仅存在于活动会话内存中）
  const resetToDefault = useCallback(() => {
    localStorage.removeItem(STORAGE_KEY);
    clearLegacyRemoteIceCache();
    setIceServers(FALLBACK_ICE_SERVERS);
  }, []);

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
export function getIceServersConfig(sessionServers: readonly RTCIceServer[] | null = null): RTCIceServer[] {
  if (typeof window === 'undefined') {
    return sessionServers && sessionServers.length > 0 ? [...sessionServers] : [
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

  clearLegacyRemoteIceCache();

  // 加载用户自定义配置
  let customList: IceServerConfig[] = [];
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) {
      const parsed = JSON.parse(saved);
      if (Array.isArray(parsed)) {
        customList = parsed.filter((server: IceServerConfig) => !server.isRemote);
        if (customList.length !== parsed.length) {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(customList));
        }
      }
    }
  } catch { /* ignore */ }

  const sessionList = sessionServers && sessionServers.length > 0
    ? [...sessionServers]
    : FALLBACK_ICE_SERVERS.filter(server => server.enabled).map(server => ({ urls: server.urls }));
  const allServers = [...sessionList, ...toRTCServers(customList)];

  if (allServers.length > 0) {
    return allServers;
  }

  // 全部失败时的兜底
  return FALLBACK_ICE_SERVERS.filter(s => s.enabled).map(s => ({ urls: s.urls }));
}
