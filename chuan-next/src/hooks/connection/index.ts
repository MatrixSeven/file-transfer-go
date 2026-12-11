// 连接相关的 hooks
export { useRoomConnection } from './useRoomConnection';
export { useSharedWebRTCManager } from './useSharedWebRTCManager';
export { useRelayFallbackPolicy } from './useRelayFallbackPolicy';
export { WebRTCConnectionProvider } from './WebRTCConnectionProvider';
export { useWebRTCSupport } from './useWebRTCSupport';
export type { RelayFallbackInterceptor, WebRTCConnectionCore } from './connectionCoreTypes';

// 类型导出
export type { WebRTCConnection, WebRTCMessage, MessageHandler, DataHandler, TrackHandler, Unsubscribe } from './types';
