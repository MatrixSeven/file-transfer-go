'use client';

import { type ReactNode, useEffect, useMemo } from 'react';
import { createDeferredOwnershipLease } from './connectionOwnership';
import {
  WebRTCConnectionContext,
  useCreateWebRTCConnection,
} from './useSharedWebRTCManager';

interface WebRTCConnectionProviderProps {
  readonly children: ReactNode;
}

export function WebRTCConnectionProvider({ children }: WebRTCConnectionProviderProps) {
  const owner = useCreateWebRTCConnection();
  const dispose = owner.dispose;
  const ownership = useMemo(() => createDeferredOwnershipLease(dispose), [dispose]);

  useEffect(() => ownership.acquire(), [ownership]);

  return (
    <WebRTCConnectionContext.Provider value={owner.controller}>
      {children}
    </WebRTCConnectionContext.Provider>
  );
}
