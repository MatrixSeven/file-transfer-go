import React from 'react';
import { cn } from '@/lib/utils';
import { useWebRTCStore } from '@/hooks/index';
import { presentRoute } from '@/hooks/connection/routePresentation';
import type { RouteSnapshot } from '@/hooks/connection/networkRoute';
import type { TransportMode } from '@/hooks/ui/webRTCStore';

interface ConnectionStatusProps {
  currentRoom?: { code: string; role: 'sender' | 'receiver' } | null;
  className?: string;
  compact?: boolean;
  inline?: boolean;
}

const getConnectionStatus = (
  connection: {
    isWebSocketConnected?: boolean;
    isPeerConnected?: boolean;
    isConnecting?: boolean;
    error?: string | null;
    transportMode: TransportMode;
    routeSnapshot: RouteSnapshot;
  },
  currentRoom: { code: string; role: 'sender' | 'receiver' } | null
) => {
  const isWebSocketConnected = connection?.isWebSocketConnected || false;
  const isPeerConnected = connection?.isPeerConnected || false;
  const isConnecting = connection?.isConnecting || false;
  const error = connection?.error || null;
  const transportMode = connection?.transportMode || 'p2p';

  if (error) {
    return {
      type: 'error' as const,
      message: '连接失败',
      detail: error,
    };
  }

  if (isConnecting) {
    return {
      type: 'connecting' as const,
      message: '正在连接',
      detail: transportMode === 'relay' ? '正在建立中继连接...' : '建立房间连接中...',
    };
  }

  if (!currentRoom) {
    return {
      type: 'disconnected' as const,
      message: '未连接',
      detail: '尚未创建房间',
    };
  }

  if (!isWebSocketConnected && !isConnecting) {
    return {
      type: 'connecting' as const,
      message: '连接中',
      detail: '正在建立WebSocket连接...',
    };
  }

  if (isWebSocketConnected && !isPeerConnected) {
    return {
      type: 'room-ready' as const,
      message: '房间已创建',
      detail: '等待对方加入并建立P2P连接...',
    };
  }

  if (isWebSocketConnected && isPeerConnected) {
    const route = presentRoute(connection.routeSnapshot, transportMode);
    return {
      type: route.statusType,
      message: route.label,
      detail: route.detail,
    };
  }

  return {
    type: 'unknown' as const,
    message: '状态未知',
    detail: '',
  };
};

const getStatusColor = (type: string) => {
  switch (type) {
    case 'connected':
      return 'text-green-600';
    case 'connected-relay':
      return 'text-blue-600';
    case 'connected-unknown':
      return 'text-slate-600';
    case 'connecting':
    case 'room-ready':
      return 'text-yellow-600';
    case 'error':
      return 'text-red-600';
    case 'disconnected':
    case 'unknown':
    default:
      return 'text-gray-500';
  }
};

const StatusIcon = ({ type, className = 'w-3 h-3' }: { type: string; className?: string }) => {
  const iconClass = cn('inline-block', className);

  switch (type) {
    case 'connected':
      return <div className={cn(iconClass, 'bg-green-500 rounded-full')} />;
    case 'connected-relay':
      return <div className={cn(iconClass, 'bg-blue-500 rounded-full')} />;
    case 'connected-unknown':
      return <div className={cn(iconClass, 'bg-slate-400 rounded-full')} />;
    case 'connecting':
    case 'room-ready':
      return <div className={cn(iconClass, 'bg-yellow-500 rounded-full animate-pulse')} />;
    case 'error':
      return <div className={cn(iconClass, 'bg-red-500 rounded-full')} />;
    case 'disconnected':
    case 'unknown':
    default:
      return <div className={cn(iconClass, 'bg-gray-400 rounded-full')} />;
  }
};

const getConnectionStatusText = (connection: {
  isWebSocketConnected?: boolean;
  isPeerConnected?: boolean;
  isConnecting?: boolean;
  error?: string | null;
  transportMode: TransportMode;
  routeSnapshot: RouteSnapshot;
}, currentRoom: { code: string; role: 'sender' | 'receiver' } | null) => {
  const isWebSocketConnected = connection?.isWebSocketConnected || false;
  const isPeerConnected = connection?.isPeerConnected || false;
  const isConnecting = connection?.isConnecting || false;
  const error = connection?.error || null;
  const transportMode = connection?.transportMode || 'p2p';

  const wsStatus = isWebSocketConnected ? 'WS已连接' : 'WS未连接';
  const modeLabel = transportMode === 'relay' ? '中继' : 'P2P';
  const rtcStatus = isPeerConnected
    ? `${modeLabel}已连接`
    : isWebSocketConnected
      ? `${modeLabel}等待连接`
      : `${modeLabel}未连接`;

  if (error) {
    return `${wsStatus} ${rtcStatus} - 连接失败`;
  }

  if (isConnecting) {
    return `${wsStatus} ${rtcStatus} - 连接中`;
  }

  if (currentRoom && isWebSocketConnected && isPeerConnected) {
    return `${wsStatus} ${rtcStatus} - ${presentRoute(connection.routeSnapshot, transportMode).label}`;
  }

  return `${wsStatus} ${rtcStatus}`;
};

export function ConnectionStatus(props: ConnectionStatusProps) {
  const { currentRoom, className, compact = false, inline = false } = props;
  const webrtcState = useWebRTCStore();

  const connection = {
    isWebSocketConnected: webrtcState.isWebSocketConnected,
    isPeerConnected: webrtcState.isPeerConnected,
    isConnecting: webrtcState.isConnecting,
    error: webrtcState.error,
    transportMode: webrtcState.transportMode,
    routeSnapshot: webrtcState.routeSnapshot,
  };

  if (inline) {
    return <span className={cn('text-sm text-slate-600', className)}>{getConnectionStatusText(connection, currentRoom ?? null)}</span>;
  }

  const status = getConnectionStatus(connection, currentRoom ?? null);
  const route = connection.isWebSocketConnected && connection.isPeerConnected && currentRoom
    ? presentRoute(connection.routeSnapshot, connection.transportMode)
    : null;
  const isRelay = route?.statusType === 'connected-relay' || (!route && webrtcState.transportMode === 'relay');

  if (compact) {
    return (
      <div className={cn('flex items-center', className)}>
        <div className="w-px h-12 bg-slate-200 mx-4"></div>
        <div className="flex items-center gap-3 text-sm">
          <div className="flex items-center gap-1.5">
            <StatusIcon
              type={connection.isWebSocketConnected ? 'connected' : 'disconnected'}
              className="w-2.5 h-2.5"
            />
            <span className="text-sm text-slate-600 font-medium">WS</span>
          </div>
          <span className="text-slate-300 font-medium">|</span>
          <div className="flex items-center gap-1.5">
            <StatusIcon
              type={connection.isPeerConnected && route ? route.statusType : 'disconnected'}
              className="w-2.5 h-2.5"
            />
            <span className="text-sm text-slate-600 font-medium">{route?.compactLabel ?? (isRelay ? '中继' : 'RTC')}</span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={cn(className)}>
      <div className="space-y-2">
        <div className={cn('hidden sm:block font-medium text-sm', getStatusColor(status.type))}>
          {status.message}
        </div>
        <div className="hidden sm:block text-xs text-muted-foreground">
          {status.detail}
        </div>
        <div className="flex items-center gap-2 sm:gap-4 text-xs">
          <div className="flex items-center gap-1 sm:gap-2">
            <span className="text-slate-500 font-medium text-[11px] sm:text-xs">WS</span>
            <StatusIcon
              type={connection.isWebSocketConnected ? 'connected' : 'disconnected'}
              className="w-2 h-2 sm:w-2.5 sm:h-2.5"
            />
            <span className={cn(
              'hidden sm:inline',
              connection.isWebSocketConnected ? 'text-green-600' : 'text-slate-500'
            )}>
              {connection.isWebSocketConnected ? '已连接' : '未连接'}
            </span>
          </div>

          <span className="text-slate-300">|</span>

          <div className="flex items-center gap-1 sm:gap-2">
            <span className="text-slate-500 font-medium text-[11px] sm:text-xs">{route?.compactLabel ?? (isRelay ? '中继' : 'RTC')}</span>
            <StatusIcon
              type={connection.isPeerConnected && route ? route.statusType : 'disconnected'}
              className="w-2 h-2 sm:w-2.5 sm:h-2.5"
            />
            <span className={cn(
              'hidden sm:inline',
              connection.isPeerConnected
                ? (route?.statusType === 'connected-relay'
                  ? 'text-blue-600'
                  : route?.statusType === 'connected'
                    ? 'text-green-600'
                    : 'text-slate-600')
                : 'text-slate-500'
            )}>
              {connection.isPeerConnected
                ? (route?.label ?? (isRelay ? '中继已连接' : '已连接'))
                : '未连接'}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
