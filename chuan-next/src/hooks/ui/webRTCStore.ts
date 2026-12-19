import type { ConnectionPhase } from '../connection/connectionCoreTypes';
import { create } from 'zustand';
import { INITIAL_CONNECTION_ROUTE_STATE } from '../connection/connectionRouteState';
import type { RouteSnapshot, ServerNetworkHint } from '../connection/networkRoute';
import type { RouteRecommendation } from '../connection/routePolicy';

// 传输模式
export type TransportMode = 'p2p' | 'relay';

export interface WebRTCState {
  connectionPhase: ConnectionPhase;
  isConnected: boolean;
  isConnecting: boolean;
  isWebSocketConnected: boolean;
  isPeerConnected: boolean;
  error: string | null;
  canRetry: boolean;
  closedRoomCode: string | null;
  currentRoom: { code: string; role: 'sender' | 'receiver' } | null;
  // 传输模式：p2p 直连 | relay 服务器中继
  transportMode: TransportMode;
  transferActive: boolean;
  routeSnapshot: RouteSnapshot;
  serverNetworkHint: ServerNetworkHint;
  routeRecommendation: RouteRecommendation | null;
}

/**
 * WebRTC 状态管理器接口
 * 供 ConnectionCore / DataChannelManager / TrackManager 作为参数使用
 */
export interface WebRTCStateManager {
  getState: () => WebRTCState;
  updateState: (updates: Partial<WebRTCState>) => void;
  setCurrentRoom: (room: { code: string; role: 'sender' | 'receiver' } | null) => void;
  resetToInitial: () => void;
  isConnectedToRoom: (roomCode: string, role: 'sender' | 'receiver') => boolean;
}

interface WebRTCStore extends WebRTCState {
  updateState: (updates: Partial<WebRTCState>) => void;
  setCurrentRoom: (room: { code: string; role: 'sender' | 'receiver' } | null) => void;
  reset: () => void;
  resetToInitial: () => void;
}

const initialState: WebRTCState = Object.freeze({
  connectionPhase: 'idle',
  isConnected: false,
  isConnecting: false,
  isWebSocketConnected: false,
  isPeerConnected: false,
  error: null,
  canRetry: false,
  closedRoomCode: null,
  currentRoom: null,
  transportMode: 'p2p',
  transferActive: false,
  ...INITIAL_CONNECTION_ROUTE_STATE,
});

export const useWebRTCStore = create<WebRTCStore>((set) => ({
  ...initialState,
  
  updateState: (updates) => set((state) => ({
    ...state,
    ...updates,
  })),
  
  setCurrentRoom: (room) => set((state) => ({
    ...state,
    currentRoom: room,
    closedRoomCode: null,
  })),
  
  reset: () => set(initialState),
  
  resetToInitial: () => set(initialState),
}));
