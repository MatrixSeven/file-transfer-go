import { ChevronDown } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useWebRTCStore } from '@/hooks/index';
import { connectionStatusView } from '@/hooks/connection/connectionStatusView';

interface ConnectionStatusProps {
  currentRoom?: { code: string; role: 'sender' | 'receiver' } | null;
  className?: string;
  compact?: boolean;
  inline?: boolean;
}

const colors = {
  connected: 'text-emerald-700',
  'connected-relay': 'text-blue-700',
  'connected-unknown': 'text-slate-600',
  idle: 'text-slate-500',
  waiting: 'text-amber-700',
  error: 'text-red-700',
};

export function ConnectionStatus({ currentRoom, className, compact, inline }: ConnectionStatusProps) {
  const state = useWebRTCStore();
  const { title, detail, tone } = connectionStatusView(state, currentRoom?.role);
  const route = state.routeSnapshot;
  const showICE = currentRoom && state.isPeerConnected && state.transportMode === 'p2p'
    && route.kind.startsWith('p2p-') && route.localCandidateType && route.remoteCandidateType;
  const label = (
    <span className={cn('inline-flex items-center gap-1.5 font-medium', colors[tone])}>
      <span className="size-2 rounded-full bg-current" aria-hidden />
      {title}
    </span>
  );
  if (inline || compact) {
    return <span className={cn('text-sm', className)} title={detail}>{label}</span>;
  }
  return (
    <div className={cn('min-w-0 max-w-[55%] text-right text-xs leading-5 text-slate-600', className)}>
      <div role="status">
        <div className="text-sm">{label}</div>
        {detail && <div className="break-words">{detail}</div>}
      </div>
      {showICE && (
        <details className="group">
          <summary className="inline-flex cursor-pointer items-center gap-1 hover:text-blue-700">
            {route.currentRttMs != null ? `RTT ${Number(route.currentRttMs.toFixed(1))} ms` : '连接详情'}
            <ChevronDown className="size-3 group-open:rotate-180" />
          </summary>
          <div>ICE · {route.candidateProtocol?.toUpperCase() ?? '协议未知'}</div>
          <div className="font-mono">本端 {route.localCandidateType} · 对端 {route.remoteCandidateType}</div>
          {state.serverNetworkHint.sameEgress && detail !== '同一公网出口' && <div>同一公网出口</div>}
        </details>
      )}
    </div>
  );
}
