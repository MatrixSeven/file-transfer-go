'use client';

import { createContext, useCallback, useContext, useMemo } from 'react';
import { useWebRTCStore, type WebRTCStateManager } from '../ui/webRTCStore';
import { useWebRTCDataChannelManager } from './useWebRTCDataChannelManager';
import { useWebRTCTrackManager } from './useWebRTCTrackManager';
import { useWebRTCConnectionCore } from './useWebRTCConnectionCore';
import type { WebRTCConnection, TrackHandler, Unsubscribe } from './types';

export type { WebRTCConnection };

interface OwnedWebRTCConnection {
  readonly connection: WebRTCConnection;
  dispose(): void;
}

/** @internal Only WebRTCConnectionProvider may provide this context. */
export const WebRTCConnectionContext = createContext<WebRTCConnection | null>(null);

/**
 * Creates the one page-owned connection graph. This hook is intentionally not
 * re-exported from the public connection barrel; consumers must use context.
 */
export function useCreateWebRTCConnection(): OwnedWebRTCConnection {
  const store = useWebRTCStore();
  const stateManager: WebRTCStateManager = useMemo(() => ({
    getState: () => {
      const state = useWebRTCStore.getState();
      return {
        isConnected: state.isConnected,
        isConnecting: state.isConnecting,
        isWebSocketConnected: state.isWebSocketConnected,
        isPeerConnected: state.isPeerConnected,
        error: state.error,
        canRetry: state.canRetry,
        currentRoom: state.currentRoom,
        transportMode: state.transportMode,
        transferActive: state.transferActive,
        routeSnapshot: state.routeSnapshot,
        serverNetworkHint: state.serverNetworkHint,
        routeRecommendation: state.routeRecommendation,
      };
    },
    updateState: updates => useWebRTCStore.getState().updateState(updates),
    setCurrentRoom: room => useWebRTCStore.getState().setCurrentRoom(room),
    resetToInitial: () => useWebRTCStore.getState().resetToInitial(),
    isConnectedToRoom: (roomCode: string, role: 'sender' | 'receiver') => {
      const state = useWebRTCStore.getState();
      return state.currentRoom?.code === roomCode
        && state.currentRoom?.role === role
        && state.isConnected;
    },
  }), []);

  const dataChannelManager = useWebRTCDataChannelManager(stateManager);
  const trackManager = useWebRTCTrackManager(stateManager);
  const connectionCore = useWebRTCConnectionCore(
    stateManager,
    dataChannelManager,
    trackManager,
  );

  const createOfferNow = useCallback(async () => {
    const pc = connectionCore.getPeerConnection();
    const ws = connectionCore.getWebSocket();
    if (!pc || !ws) {
      console.error('[SharedWebRTC] PeerConnection 或 WebSocket 不可用');
      return false;
    }
    try {
      return await trackManager.createOfferNow(pc, ws);
    } catch (error) {
      console.error('[SharedWebRTC] 创建 Offer 失败:', error);
      return false;
    }
  }, [connectionCore, trackManager]);

  const registerTrackHandler = useCallback((key: string, handler: TrackHandler): Unsubscribe => (
    trackManager.registerTrackHandler(key, handler)
  ), [trackManager]);

  const disconnect = useCallback(() => {
    connectionCore.disconnect(true);
  }, [connectionCore]);

  const dispose = useCallback(() => {
    connectionCore.setRelayFallbackInterceptor(null);
    connectionCore.setP2PFailedNotify(null);
    connectionCore.disconnect(true);
    dataChannelManager.dispose();
    trackManager.dispose();
  }, [connectionCore, dataChannelManager, trackManager]);

  const connection = useMemo<WebRTCConnection>(() => ({
    get transportEpoch() {
      return connectionCore.transportEpoch;
    },
    isConnected: store.isConnected,
    isConnecting: store.isConnecting,
    isWebSocketConnected: store.isWebSocketConnected,
    isPeerConnected: store.isPeerConnected,
    error: store.error,
    canRetry: store.canRetry,
    transportMode: store.transportMode,
    transferActive: store.transferActive,
    currentRoom: store.currentRoom,
    routeSnapshot: store.routeSnapshot,
    serverNetworkHint: store.serverNetworkHint,
    routeRecommendation: store.routeRecommendation,

    connect: connectionCore.connect,
    disconnect,
    retry: connectionCore.retry,
    isConnectedToRoom: stateManager.isConnectedToRoom,
    setTransferActivity: dataChannelManager.setTransferActivity,

    sendMessage: dataChannelManager.sendMessage,
    sendData: dataChannelManager.sendData,
    registerMessageHandler: dataChannelManager.registerMessageHandler,
    registerDataHandler: dataChannelManager.registerDataHandler,
    getChannelState: dataChannelManager.getChannelState,
    getMaxMessageSize: dataChannelManager.getMaxMessageSize,
    getBufferedAmount: dataChannelManager.getBufferedAmount,
    waitForBufferDrain: dataChannelManager.waitForBufferDrain,

    addTrack: trackManager.addTrack,
    removeTrack: trackManager.removeTrack,
    registerTrackHandler,
    getPeerConnection: connectionCore.getPeerConnection,
    createOfferNow,
    setRelayFallbackInterceptor: connectionCore.setRelayFallbackInterceptor,
    setP2PFailedNotify: connectionCore.setP2PFailedNotify,
  }), [
    connectionCore,
    createOfferNow,
    dataChannelManager,
    disconnect,
    registerTrackHandler,
    stateManager,
    store.canRetry,
    store.currentRoom,
    store.error,
    store.isConnected,
    store.isConnecting,
    store.isPeerConnected,
    store.isWebSocketConnected,
    store.routeRecommendation,
    store.routeSnapshot,
    store.serverNetworkHint,
    store.transferActive,
    store.transportMode,
    trackManager,
  ]);

  return useMemo(() => ({ connection, dispose }), [connection, dispose]);
}

/**
 * Returns the page-owned WebRTC manager. A missing provider is a programming
 * error because silently creating a fallback would split transport ownership.
 */
export function useSharedWebRTCManager(): WebRTCConnection {
  const connection = useContext(WebRTCConnectionContext);
  if (!connection) {
    throw new Error(
      'useSharedWebRTCManager must be used within WebRTCConnectionProvider. '
      + 'Wrap the page at its client boundary instead of creating a local connection manager.',
    );
  }
  return connection;
}
