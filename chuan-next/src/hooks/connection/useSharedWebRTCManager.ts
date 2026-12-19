'use client';

import { createContext, useCallback, useEffect, useContext, useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useWebRTCStore, type WebRTCStateManager } from '../ui/webRTCStore';
import { useWebRTCDataChannelManager } from './useWebRTCDataChannelManager';
import { useWebRTCTrackManager } from './useWebRTCTrackManager';
import { useWebRTCConnectionCore } from './useWebRTCConnectionCore';
import type { WebRTCConnection, TrackHandler, Unsubscribe } from './types';

export type { WebRTCConnection };

type WebRTCConnectionController = Omit<WebRTCConnection, keyof ReturnType<WebRTCStateManager['getState']>>;

interface OwnedWebRTCConnection {
  readonly controller: WebRTCConnectionController;
  dispose(): void;
}

/** @internal Only WebRTCConnectionProvider may provide this context. */
export const WebRTCConnectionContext = createContext<WebRTCConnectionController | null>(null);

/**
 * Creates the one page-owned connection graph. This hook is intentionally not
 * re-exported from the public connection barrel; consumers must use context.
 */
export function useCreateWebRTCConnection(): OwnedWebRTCConnection {
  // The owner must re-render at transport lifecycle boundaries so the route
  // observer effect can start/stop even though consumers subscribe elsewhere.
  const routeLifecycleState = useWebRTCStore(useShallow(current => ({
    isPeerConnected: current.isPeerConnected,
    transportMode: current.transportMode,
    transferActive: current.transferActive,
  })));
  const stateManager: WebRTCStateManager = useMemo(() => ({
    getState: () => {
      const state = useWebRTCStore.getState();
      return {
        connectionPhase: state.connectionPhase,
        isConnected: state.isConnected,
        isConnecting: state.isConnecting,
        isWebSocketConnected: state.isWebSocketConnected,
        isPeerConnected: state.isPeerConnected,
        error: state.error,
        canRetry: state.canRetry,
        closedRoomCode: state.closedRoomCode,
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
    routeLifecycleState,
  );

  const reportProgress = useCallback((progress?: Parameters<NonNullable<WebRTCConnection['reportProgress']>>[0]) => {
    const state = stateManager.getState();
    const socket = connectionCore.getWebSocket();
    const role = state.currentRoom?.role;
    if (!role || socket?.readyState !== WebSocket.OPEN || (progress && role !== 'receiver')) return;
    // A connected but idle channel or stale transfer flag must not keep a room alive.
    const active = !progress && (dataChannelManager.takeRoomActivity() ||
      connectionCore.getPeerConnection()?.getSenders().some(({ track }) => track?.readyState === 'live'));
    if (role === 'sender' && !active) return;
    const { kind, localCandidateType, remoteCandidateType, candidateProtocol, currentRttMs, privatePair, transportEpoch } = state.routeSnapshot;
    const ice = state.transportMode === 'p2p' && transportEpoch === dataChannelManager.transportEpoch
      && localCandidateType && remoteCandidateType ? {
        local: localCandidateType, remote: remoteCandidateType, protocol: candidateProtocol, privatePair,
        rttMs: currentRttMs === undefined ? undefined : Math.round(currentRttMs * 10) / 10,
      } : undefined;
    const route = state.transportMode === 'relay'
      ? (kind.startsWith('relay-') ? kind : 'relay')
      : (kind.startsWith('p2p-') ? kind : 'webrtc');
    try {
      socket.send(JSON.stringify({ type: 'transfer-monitor', payload: { route, active, ...progress, ice } }));
    } catch { /* Monitoring must never interrupt delivery. */ }
  }, [connectionCore, dataChannelManager, stateManager]);

  useEffect(() => {
    if (!routeLifecycleState.isPeerConnected) return;
    reportProgress();
    const timer = window.setInterval(() => reportProgress(), 5000);
    return () => clearInterval(timer);
  }, [reportProgress, routeLifecycleState.isPeerConnected, routeLifecycleState.transportMode]);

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

  const controller = useMemo<WebRTCConnectionController>(() => ({
    get transportEpoch() {
      return connectionCore.transportEpoch;
    },
    reportProgress,
    connect: connectionCore.connect,
    disconnect,
    retry: connectionCore.retry,
    isConnectedToRoom: stateManager.isConnectedToRoom,
    setTransferActivity: dataChannelManager.setTransferActivity,
    noteResumeProgress: dataChannelManager.noteResumeProgress,
    setRelayFallbackAllowed: dataChannelManager.setRelayFallbackAllowed,

    sendMessage: dataChannelManager.sendMessage,
    sendData: dataChannelManager.sendData,
    registerMessageHandler: dataChannelManager.registerMessageHandler,
    registerDataHandler: dataChannelManager.registerDataHandler,
    getChannelState: dataChannelManager.getChannelState,
    getMaxMessageSize: dataChannelManager.getMaxMessageSize,
    getBufferedAmount: dataChannelManager.getBufferedAmount,
    captureBufferedSend: dataChannelManager.captureBufferedSend,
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
    reportProgress,
    stateManager,
    trackManager,
  ]);

  return useMemo(() => ({ controller, dispose }), [controller, dispose]);
}

/**
 * Returns the page-owned WebRTC manager. A missing provider is a programming
 * error because silently creating a fallback would split transport ownership.
 */
export function useSharedWebRTCManager(): WebRTCConnection {
  const controller = useContext(WebRTCConnectionContext);
  const state = useWebRTCStore(useShallow(current => ({
    isConnected: current.isConnected,
    isConnecting: current.isConnecting,
    isWebSocketConnected: current.isWebSocketConnected,
    isPeerConnected: current.isPeerConnected,
    error: current.error,
    canRetry: current.canRetry,
    closedRoomCode: current.closedRoomCode,
    transportMode: current.transportMode,
    transferActive: current.transferActive,
    currentRoom: current.currentRoom,
    routeSnapshot: current.routeSnapshot,
    serverNetworkHint: current.serverNetworkHint,
    routeRecommendation: current.routeRecommendation,
  })));

  if (!controller) {
    throw new Error(
      'useSharedWebRTCManager must be used within WebRTCConnectionProvider. '
      + 'Wrap the page at its client boundary instead of creating a local connection manager.',
    );
  }

  return useMemo<WebRTCConnection>(() => ({
    ...controller,
    ...state,
    get transportEpoch() {
      return controller.transportEpoch;
    },
  }), [controller, state]);
}
