'use client';

import { type ReactNode, useEffect } from 'react';
import { createIdempotentCleanup } from './connectionOwnership';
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

  useEffect(() => createIdempotentCleanup(dispose), [dispose]);

  return (
    <WebRTCConnectionContext.Provider value={owner.connection}>
      {children}
    </WebRTCConnectionContext.Provider>
  );
}
