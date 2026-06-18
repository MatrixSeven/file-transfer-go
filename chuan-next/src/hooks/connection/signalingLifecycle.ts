export const PROTOCOL_MISMATCH_REFRESH_MESSAGE =
  '双方页面协议版本不一致，请刷新双方页面后重试';

export interface SignalingLifecycleState {
  readonly protocolMismatch: boolean;
  readonly error: string | null;
}

export type SignalingLifecycleEvent =
  | { type: 'server-error'; code?: string; message?: string }
  | { type: 'socket-error' }
  | { type: 'socket-close'; code: number; reason?: string };

export function initialSignalingLifecycleState(): SignalingLifecycleState {
  return { protocolMismatch: false, error: null };
}

export function transitionSignalingLifecycle(
  state: SignalingLifecycleState,
  event: SignalingLifecycleEvent,
): SignalingLifecycleState {
  if (state.protocolMismatch) {
    return state;
  }

  switch (event.type) {
    case 'server-error':
      if (event.code === 'protocol-version-mismatch') {
        return {
          protocolMismatch: true,
          error: PROTOCOL_MISMATCH_REFRESH_MESSAGE,
        };
      }
      return {
        protocolMismatch: false,
        error: event.message || '信令服务器错误',
      };
    case 'socket-error':
      return {
        protocolMismatch: false,
        error: 'WebSocket连接失败',
      };
    case 'socket-close':
      return {
        protocolMismatch: false,
        error: `WebSocket异常关闭 (${event.code}): ${event.reason || '连接意外断开'}`,
      };
  }
}
