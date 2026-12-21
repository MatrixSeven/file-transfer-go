import type { WebRTCState } from '../ui/webRTCStore';
import { presentRoute } from './routePresentation.ts';

type StatusState = Pick<WebRTCState, 'connectionPhase' | 'isConnecting' | 'isPeerConnected'
  | 'isWebSocketConnected' | 'transportMode' | 'serverNetworkHint' | 'routeSnapshot' | 'error' | 'canRetry'>;

export function connectionStatusView(state: StatusState, role?: 'sender' | 'receiver') {
  const { connectionPhase: phase, error, isWebSocketConnected: signaling, routeSnapshot: route } = state;
  const pending = (title: string, detail: string) => ({ title, detail, tone: 'waiting' as const });
  if (state.isPeerConnected && role) {
    const mode = presentRoute(route, state.transportMode);
    const direct = route.kind === 'p2p-direct' || route.kind === 'p2p-lan';
    const isRTC = state.transportMode === 'p2p';
    const same = state.serverNetworkHint.sameEgress;
    const mapped = [route.localCandidateType, route.remoteCandidateType].some(c => c === 'srflx' || c === 'prflx');
    let detail = '';
    if (isRTC && direct) {
      if (route.kind === 'p2p-lan' && (route.privatePair || same)) detail = '疑似局域网直连';
      else if (same && mapped) detail = '疑似 NAT 回环';
      else if (same) detail = '同一公网出口';
    }
    return {
      title: !signaling ? '数据通道可用' : mode.label,
      detail: !signaling ? '信令已断开，当前传输仍可继续' : detail,
      tone: !signaling ? 'waiting' as const : mode.statusType,
    };
  }
  if (error && (state.canRetry || (!signaling && phase === 'idle'))) return { title: '连接中断', detail: error, tone: 'error' as const };
  if (phase === 'recovering') return pending('正在重连', '请保持页面打开');
  if (phase === 'relay-connecting') return pending('正在连接 WS 中转', '等待中转通道就绪');
  if (phase === 'relay-waiting-peer') return pending('等待对方加入中转', '请保持页面打开');
  if (phase === 'signaling' || state.isConnecting) return pending('正在加入房间', '等待服务端确认');
  if (!role) return { title: '未连接', detail: '', tone: 'idle' as const };
  if (!signaling) return { title: '已断开', detail: error ?? '', tone: 'idle' as const };
  if (phase === 'negotiating') return pending('正在协商连接', '交换连接信息');
  if (phase === 'ice-checking') return pending('正在检测网络', '检查可用路径');
  if (phase === 'opening-data') return pending('正在建立数据通道', '');
  if (phase === 'p2p-ready' || phase === 'relay-ready') return pending('数据通道中断', '等待恢复');
  return pending(role === 'sender' ? '等待接收方' : '等待发送方', error ?? '');
}
