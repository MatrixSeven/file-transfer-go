import { useCallback, useMemo, useRef } from 'react';
import { WebRTCStateManager } from '../ui/webRTCStore';
import type { TrackHandler, Unsubscribe } from './types';
import { createIdentitySafeRegistry } from './subscriptionRegistry';

/**
 * WebRTC 媒体轨道管理器接口
 */
export interface WebRTCTrackManager {
  // 添加媒体轨道到 PeerConnection
  addTrack: (track: MediaStreamTrack, stream: MediaStream) => RTCRtpSender | null;
  
  // 移除媒体轨道
  removeTrack: (sender: RTCRtpSender) => void;
  
  /**
   * 注册轨道事件处理器（多监听器模式）
   * - 多个消费者可同时注册（桌面共享处理 video，语音通话处理 audio）
   * - 返回清理函数，组件卸载时务必调用
   */
  registerTrackHandler: (key: string, handler: TrackHandler) => Unsubscribe;
  
  // 创建并发送 SDP Offer（用于初始连接）
  createOffer: (pc: RTCPeerConnection, ws: WebSocket, trickleOnly?: boolean) => Promise<void>;
  
  // 立即创建 Offer（用于媒体轨道变更后的重新协商）
  createOfferNow: (pc: RTCPeerConnection, ws: WebSocket) => Promise<boolean>;
  
  // ── 内部方法，仅供 ConnectionCore 调用 ──
  setPeerConnection: (pc: RTCPeerConnection | null) => void;
  setWebSocket: (ws: WebSocket | null) => void;
  /** 释放页面级管理器拥有的引用和处理器 */
  dispose: () => void;
}

/**
 * WebRTC 媒体轨道管理 Hook
 * 
 * 职责：
 * 1. 管理 RTCRtpSender（添加 / 移除轨道）
 * 2. 复合分发 ontrack 事件给多个消费者
 * 3. 创建 SDP Offer 并通过信令 WebSocket 发送
 */
export function useWebRTCTrackManager(
  stateManager: WebRTCStateManager
): WebRTCTrackManager {
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  // 多监听器：key → handler（如 'desktop-share' → handler, 'voice-chat' → handler）
  const trackHandlers = useRef(createIdentitySafeRegistry<string, TrackHandler>());

  // ── 复合分发：将 ontrack 事件广播给所有已注册的处理器 ──
  const dispatchTrackEvent = useCallback((event: RTCTrackEvent) => {
    const handlers = [...trackHandlers.current.values()];
    const handlerCount = handlers.length;
    if (handlerCount === 0) {
      console.warn('[TrackManager] 收到轨道事件但无处理器注册:', event.track.kind, event.track.id);
      return;
    }
    console.log(`[TrackManager] 📡 分发轨道事件 (${event.track.kind}) 给 ${handlerCount} 个处理器`);
    handlers.forEach((handler) => {
      try {
        handler(event);
      } catch (error) {
        console.error('[TrackManager] 轨道处理器执行出错:', error);
      }
    });
  }, []);

  // ── SDP Offer 创建 ──
  const createOffer = useCallback(async (pc: RTCPeerConnection, ws: WebSocket, trickleOnly = false) => {
    try {
      if (pcRef.current !== pc || wsRef.current !== ws) return;
      console.log('[TrackManager] 🎬 开始创建 Offer，当前轨道数:', pc.getSenders().length);
      
      const offer = await pc.createOffer({
        offerToReceiveAudio: true,
        offerToReceiveVideo: true,
      });
      await pc.setLocalDescription(offer);
      if (pcRef.current !== pc || wsRef.current !== ws) return;
      console.log('[TrackManager] ✅ 本地描述设置完成，ICE 收集中:', pc.iceGatheringState);

      if (ws.readyState === WebSocket.OPEN && pc.localDescription) {
        // localDescription can already contain gathered candidates and bypass the host-first window.
        ws.send(JSON.stringify({ type: 'offer', payload: trickleOnly ? offer : pc.localDescription }));
        console.log('[TrackManager] 📤 发送 Offer (trickle ICE)');
      }
    } catch (error) {
      if (pcRef.current !== pc || wsRef.current !== ws) return;
      console.error('[TrackManager] ❌ 创建 Offer 失败:', error);
      stateManager.updateState({ error: '创建连接失败', isConnecting: false, canRetry: true });
    }
  }, [stateManager]);

  // ── 轨道操作 ──

  const addTrack = useCallback((track: MediaStreamTrack, stream: MediaStream) => {
    const pc = pcRef.current;
    if (!pc) {
      console.error('[TrackManager] PeerConnection 不可用');
      return null;
    }
    try {
      return pc.addTrack(track, stream);
    } catch (error) {
      console.error('[TrackManager] 添加轨道失败:', error);
      return null;
    }
  }, []);

  const removeTrack = useCallback((sender: RTCRtpSender) => {
    const pc = pcRef.current;
    if (!pc) {
      console.error('[TrackManager] PeerConnection 不可用');
      return;
    }
    try {
      pc.removeTrack(sender);
    } catch (error) {
      console.error('[TrackManager] 移除轨道失败:', error);
    }
  }, []);

  // ── 多监听器注册 ──

  const registerTrackHandler = useCallback((key: string, handler: TrackHandler): Unsubscribe => {
    console.log('[TrackManager] 注册轨道处理器:', key);
    const unsubscribe = trackHandlers.current.register(key, handler);
    return () => {
      console.log('[TrackManager] 取消注册轨道处理器:', key);
      unsubscribe();
    };
  }, []);

  // ── 重新协商 ──

  const createOfferNow = useCallback(async (pc: RTCPeerConnection, ws: WebSocket) => {
    if (!pc || !ws) {
      console.error('[TrackManager] PeerConnection 或 WebSocket 不可用');
      return false;
    }
    try {
      await createOffer(pc, ws);
      return true;
    } catch (error) {
      console.error('[TrackManager] 创建 Offer 失败:', error);
      return false;
    }
  }, [createOffer]);

  // ── 内部引用设置（仅供 ConnectionCore 调用）──

  const setPeerConnection = useCallback((pc: RTCPeerConnection | null) => {
    pcRef.current = pc;
    // 新 PeerConnection 创建时，挂载复合轨道分发器
    if (pc) {
      pc.ontrack = dispatchTrackEvent;
    }
  }, [dispatchTrackEvent]);

  const setWebSocket = useCallback((ws: WebSocket | null) => {
    wsRef.current = ws;
  }, []);

  const dispose = useCallback(() => {
    const pc = pcRef.current;
    if (pc) {
      pc.ontrack = null;
    }
    pcRef.current = null;
    wsRef.current = null;
    trackHandlers.current.clear();
  }, []);

  return useMemo(() => ({
    addTrack,
    removeTrack,
    registerTrackHandler,
    createOffer,
    createOfferNow,
    setPeerConnection,
    setWebSocket,
    dispose,
  }), [
    addTrack,
    createOffer,
    createOfferNow,
    dispose,
    registerTrackHandler,
    removeTrack,
    setPeerConnection,
    setWebSocket,
  ]);
}
