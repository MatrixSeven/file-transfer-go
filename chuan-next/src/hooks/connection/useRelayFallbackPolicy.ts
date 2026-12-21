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
  if (!features.relay_enabled && !config.relay_enabled && !config.relay_auto_fallback) return 'confirm';
  return config.relay_auto_fallback === 'false' ? 'confirm' : 'allow';
}

interface UseRelayFallbackPolicyOptions {
  connection: Pick<
    WebRTCConnection,
    'isPeerConnected' | 'setRelayFallbackInterceptor' | 'setP2PFailedNotify'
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
    setDialog(current => current.open ? { ...current, open: false } : current);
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
      if (decision === 'allow') return true;
      if (decision === 'confirm') return requestDecision(decision);
      setDialog({ type: 'blocked', open: true });
      return false;
    });
    return () => {
      setRelayFallbackInterceptor(null);
      resolverRef.current?.(false);
      resolverRef.current = null;
    };
  }, [requestDecision, setRelayFallbackInterceptor]);

  useEffect(() => {
    setP2PFailedNotify(reason => {
      settle(false);
      if (reason === 'dismiss') return;
      setDialog({ type: 'blocked', open: true });
    });
    return () => setP2PFailedNotify(null);
  }, [setP2PFailedNotify, settle]);

  useEffect(() => {
    if (dialog.open && connection.isPeerConnected) settle(false);
  }, [connection.isPeerConnected, dialog.open, settle]);

  const confirm = useCallback(() => {
    settle(isFeatureEnabled(features, 'relay_enabled', config));
  }, [config, features, settle]);
  const cancel = useCallback(() => {
    settle(false);
    if (!connection.isPeerConnected) onCancelled();
  }, [connection.isPeerConnected, onCancelled, settle]);

  return { dialog, confirm, cancel };
}
