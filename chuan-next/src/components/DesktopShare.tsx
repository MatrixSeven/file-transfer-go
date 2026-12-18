"use client";

import React, { useState, useCallback } from 'react';
import { useURLHandler } from '@/hooks/ui';
import { Button } from '@/components/ui/button';
import { Share, Monitor, AlertTriangle, ExternalLink } from 'lucide-react';
import WebRTCDesktopReceiver from '@/components/webrtc/WebRTCDesktopReceiver';
import WebRTCDesktopSender from '@/components/webrtc/WebRTCDesktopSender';
import { useScreenShareSupport } from '@/hooks/desktop-share/useScreenShareSupport';


interface DesktopShareProps {
  // 保留向后兼容性的props（已废弃，但保留接口）
  onJoinSharing?: (code: string) => Promise<void>;
}

export default function DesktopShare({
  onJoinSharing
}: DesktopShareProps) {
  const [mode, setMode] = useState<'share' | 'view'>('share');
  const { isSupported, reason } = useScreenShareSupport();

  // 使用统一的URL处理器，带模式转换
  const { updateMode, getCurrentRoomCode } = useURLHandler({
    featureType: 'desktop',
    onModeChange: setMode,
    onAutoJoinRoom: onJoinSharing,
    modeConverter: {
      fromURL: (urlMode) => urlMode === 'send' ? 'share' : 'view',
      toURL: (componentMode) => componentMode === 'share' ? 'send' : 'receive'
    }
  });

  // 获取初始房间代码（用于接收者模式）
  const getInitialCode = useCallback(() => {
    const code = getCurrentRoomCode();
    console.log('[DesktopShare] getInitialCode 返回:', code);
    return code;
  }, [getCurrentRoomCode]);

  // 连接状态变化处理 - 为了兼容现有的子组件接口，保留它
  const handleConnectionChange = useCallback((connection: { isConnected: boolean; isWebSocketConnected: boolean }) => {
    console.log('桌面共享连接状态变化:', connection);
  }, []);

  // 获取提示信息
  const getWarningInfo = () => {
    switch (reason) {
      case 'mobile':
        return {
          title: '移动端不支持屏幕分享',
          message: '移动端浏览器不支持获取桌面视频流，请使用桌面设备进行屏幕共享。'
        };
      case 'api-not-supported':
        return {
          title: '浏览器不支持屏幕分享',
          message: '当前浏览器不支持 getDisplayMedia API，请使用支持屏幕分享的现代浏览器（如 Chrome、Firefox、Edge 等）。'
        };
      case 'insecure-context':
        return {
          title: '需要安全上下文',
          message: '屏幕分享功能需要在安全上下文中使用（HTTPS协议或localhost），当前环境不支持。'
        };
      case 'unknown-error':
        return {
          title: '未知错误',
          message: '检测屏幕分享支持时发生未知错误，请尝试刷新页面或使用其他浏览器。'
        };
      default:
        return null;
    }
  };

  const warningInfo = getWarningInfo();

  return (
    <div className="space-y-4 sm:space-y-6">
      {/* 环境不支持提示 */}
      {!isSupported && warningInfo && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl p-4">
          <div className="flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 text-amber-600 flex-shrink-0 mt-0.5" />
            <div className="flex-1">
              <h3 className="font-semibold text-amber-900 mb-1">{warningInfo.title}</h3>
              <p className="text-amber-800 text-sm mb-3">{warningInfo.message}</p>
              <a
                href="/official/help#desktop-fail"
                target="_blank" rel="noopener noreferrer"
                className="inline-flex items-center gap-2 text-sm text-amber-700 hover:text-amber-900 underline"
              >
                <ExternalLink className="w-4 h-4" />
                查看详细解决方案
              </a>
            </div>
          </div>
        </div>
      )}

      {/* 模式选择器 */}
      <div className="flex justify-center mb-4 sm:mb-6">
        <div className="bg-white/80 backdrop-blur-sm rounded-xl p-1 shadow-lg">
          <Button
            variant={mode === 'share' ? 'default' : 'ghost'}
            onClick={() => updateMode('share')}
            className="px-4 sm:px-6 py-2 rounded-lg text-sm"
            disabled={!isSupported && mode === 'share'}
          >
            <Share className="w-4 h-4 mr-1.5 sm:mr-2" />
            共享桌面
          </Button>
          <Button
            variant={mode === 'view' ? 'default' : 'ghost'}
            onClick={() => updateMode('view')}
            className="px-4 sm:px-6 py-2 rounded-lg text-sm"
          >
            <Monitor className="w-4 h-4 mr-1.5 sm:mr-2" />
            观看桌面
          </Button>
        </div>
      </div>

      {/* 根据模式渲染对应的组件 */}
      <div>
        {mode === 'share' ? (
          <WebRTCDesktopSender onConnectionChange={handleConnectionChange} />
        ) : (
          <WebRTCDesktopReceiver
            initialCode={getInitialCode()}
            onConnectionChange={handleConnectionChange}
          />
        )}
      </div>
    </div>
  );
}
