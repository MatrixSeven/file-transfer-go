import { useEffect, useCallback } from 'react';
import { useToast } from '@/components/ui/toast-simple';
import { fetchAndCacheIceServers } from './useIceServersConfig';

export function useWebRTCConfigSync() {
  const { showToast } = useToast();

  // 页面加载时立即拉取后端 ICE 服务器配置
  useEffect(() => {
    fetchAndCacheIceServers();
  }, []);

  // 监听存储变化事件
  const handleStorageChange = useCallback((event: StorageEvent) => {
    if (event.key === 'webrtc-ice-servers-config') {
      showToast(
        '检测到WebRTC配置更改，请重新建立连接以应用新配置', 
        'info'
      );
    }
  }, [showToast]);

  useEffect(() => {
    window.addEventListener('storage', handleStorageChange);
    
    return () => {
      window.removeEventListener('storage', handleStorageChange);
    };
  }, [handleStorageChange]);

  return {};
}
