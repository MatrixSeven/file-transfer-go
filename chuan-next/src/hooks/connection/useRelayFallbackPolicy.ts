import { useCallback, useEffect, useRef, useState } from 'react';
import type { WebRTCConnection } from './types';
import { isFeatureEnabled } from '../useSiteFeatures.ts';

export type RelayFallbackDecision = 'allow' | 'confirm' | 'blocked';
export type RelayDialogType = Exclude<RelayFallbackDecision, 'allow'>;

export function getRelayFallbackDecision(
  features: Record<string, boolean>,
  config: Record<string, string>,
): RelayFallbackDecision {
  if (!isFeatureEnabled(features, 'relay_enabled', config)) return 'blocked';
  return config.relay_auto_fallback === 'false' ? 'confirm' : 'allow';
}

interface UseRelayFallbackPolicyOptions {
  connection: Pick<
    WebRTCConnection,
    'isPeerConnected' | 'transportMode' | 'setRelayFallbackInterceptor' | 'setP2PFailedNotify'
  >;
  features: Record<string, boolean>;
  config: Record<string, string>;
  onCancelled(): void;
}

/** Owns relay consent, peer notifications, and the pending decision promise. */
export function useRelayFallbackPolicy({
  connection,
  features,
  config,
  onCancelled,
}: UseRelayFallbackPolicyOptions) {
  const [dialog, setDialog] = useState<{ type: RelayDialogType; open: boolean }>({
    type: 'confirm',
    open: false,
  });
  const resolverRef = useRef<((allowed: boolean) => void) | null>(null);
  const featuresRef = useRef(features);
  const configRef = useRef(config);
  const setRelayFallbackInterceptor = connection.setRelayFallbackInterceptor;
  const setP2PFailedNotify = connection.setP2PFailedNotify;

  useEffect(() => { featuresRef.current = features; }, [features]);
  useEffect(() => { configRef.current = config; }, [config]);

  const settle = useCallback((allowed: boolean) => {
    const resolve = resolverRef.current;
    resolverRef.current = null;
    setDialog(current => ({ ...current, open: false }));
    resolve?.(allowed);
  }, []);

  const requestDecision = useCallback((type: RelayDialogType): Promise<boolean> => {
    resolverRef.current?.(false);
    return new Promise<boolean>(resolve => {
      resolverRef.current = resolve;
      setDialog({ type, open: true });
    });
  }, []);

  useEffect(() => {
    setRelayFallbackInterceptor(async () => {
      const decision = getRelayFallbackDecision(featuresRef.current, configRef.current);
      return decision === 'allow' ? true : requestDecision(decision);
    });
    return () => {
      setRelayFallbackInterceptor(null);
      resolverRef.current?.(false);
      resolverRef.current = null;
    };
  }, [requestDecision, setRelayFallbackInterceptor]);

  useEffect(() => {
    setP2PFailedNotify(reason => {
      if (reason === 'p2p-failed') {
        setDialog(current => current.open ? current : { type: 'blocked', open: true });
        return;
      }
      const decision = getRelayFallbackDecision(featuresRef.current, configRef.current);
      if (decision !== 'allow') {
        setDialog(current => current.open ? current : { type: decision, open: true });
      }
    });
    return () => setP2PFailedNotify(null);
  }, [setP2PFailedNotify]);

  useEffect(() => {
    if (dialog.open && connection.isPeerConnected && connection.transportMode === 'relay') {
      settle(true);
    }
  }, [connection.isPeerConnected, connection.transportMode, dialog.open, settle]);

  const confirm = useCallback(() => settle(true), [settle]);
  const cancel = useCallback(() => {
    settle(false);
    onCancelled();
  }, [onCancelled, settle]);

  return { dialog, confirm, cancel };
}
