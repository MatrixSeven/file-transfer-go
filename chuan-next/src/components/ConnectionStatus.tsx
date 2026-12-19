import { ChevronDown, CircleAlert, Clock3, Link2, LoaderCircle, Radio, Unplug, Waypoints } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useWebRTCStore } from '@/hooks/index';
import { connectionStatusView } from '@/hooks/connection/connectionStatusView';

interface ConnectionStatusProps {
  currentRoom?: { code: string; role: 'sender' | 'receiver' } | null;
  className?: string;
  compact?: boolean;
  inline?: boolean;
}

const tones = {
  connected: 'border-emerald-200 bg-emerald-50 text-emerald-800',
  'connected-relay': 'border-blue-200 bg-blue-50 text-blue-800',
  'connected-unknown': 'border-indigo-200 bg-indigo-50 text-indigo-800',
  idle: 'border-slate-200 bg-slate-50 text-slate-600',
  waiting: 'border-amber-200 bg-amber-50 text-amber-900',
  error: 'border-red-200 bg-red-50 text-red-800',
};

export function ConnectionStatus({ currentRoom, className, compact, inline }: ConnectionStatusProps) {
  const state = useWebRTCStore();
  const { title, detail, tone } = connectionStatusView(state, currentRoom?.role);
  const route = state.routeSnapshot;
  const showICE = currentRoom && state.isPeerConnected && state.transportMode === 'p2p'
    && route.kind.startsWith('p2p-') && route.localCandidateType && route.remoteCandidateType;
  const relay = tone === 'connected-unknown' && state.transportMode === 'relay';
  const busy = tone === 'waiting' && !state.isPeerConnected && state.connectionPhase !== 'waiting-peer';
  const Icon = {
    connected: Link2,
    'connected-relay': Waypoints,
    'connected-unknown': relay ? Waypoints : Radio,
    idle: Unplug,
    waiting: busy ? LoaderCircle : state.isPeerConnected ? CircleAlert : Clock3,
    error: CircleAlert,
  }[tone];
  const badge = (
    <span role="status" aria-atomic="true" title={detail || undefined}
      className={cn('inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-1 text-[13px] font-medium leading-5',
        tones[relay ? 'connected-relay' : tone])}>
      <Icon size={14} aria-hidden className={cn('shrink-0', busy && 'motion-safe:animate-spin')} />
      {title}
    </span>
  );
  if (inline || compact) return <span className={cn('inline-flex', className)}>{badge}</span>;

  return (
    <div className={cn('flex min-w-0 max-w-full flex-col items-end gap-1 text-right text-xs leading-4 text-slate-600', className)}>
      {badge}
      {detail && <p className="max-w-64 [overflow-wrap:anywhere]">{detail}</p>}
      {showICE && (
        <details className="group max-w-full">
          <summary className="inline-flex cursor-pointer items-center gap-1 rounded px-1 py-0.5 tabular-nums hover:text-blue-700 focus-visible:outline-blue-600">
            {route.currentRttMs != null ? `RTT ${Number(route.currentRttMs.toFixed(1))} ms` : '连接详情'}
            <ChevronDown aria-hidden className="size-3 group-open:rotate-180" />
          </summary>
          <div className="mt-1 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-left leading-5">
            <div>ICE · {route.candidateProtocol?.toUpperCase() ?? '协议未知'}</div>
            <div>本端 {route.localCandidateType} · 对端 {route.remoteCandidateType}</div>
            {state.serverNetworkHint.sameEgress && detail !== '同一公网出口' && <div>同一公网出口</div>}
          </div>
        </details>
      )}
    </div>
  );
}
