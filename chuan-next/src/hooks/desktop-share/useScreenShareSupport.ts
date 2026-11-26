import { useEffect, useState } from 'react';

export type ScreenShareUnsupportedReason =
  | 'api-not-supported'
  | 'mobile'
  | 'insecure-context'
  | 'unknown-error';

export interface ScreenShareSupport {
  isSupported: boolean;
  reason: ScreenShareUnsupportedReason | '';
}

interface ScreenShareEnvironment {
  hasDisplayMedia: boolean;
  isMobile: boolean;
  isSecureContext: boolean;
  isLocalhost: boolean;
}

export function evaluateScreenShareSupport(
  environment: ScreenShareEnvironment,
): ScreenShareSupport {
  if (environment.hasDisplayMedia) {
    return { isSupported: true, reason: '' };
  }
  if (environment.isMobile) {
    return { isSupported: false, reason: 'mobile' };
  }
  if (!environment.isSecureContext && !environment.isLocalhost) {
    return { isSupported: false, reason: 'insecure-context' };
  }
  return { isSupported: false, reason: 'api-not-supported' };
}

export function useScreenShareSupport(): ScreenShareSupport {
  const [support, setSupport] = useState<ScreenShareSupport>({
    isSupported: true,
    reason: '',
  });

  useEffect(() => {
    try {
      const hostname = window.location.hostname;
      setSupport(evaluateScreenShareSupport({
        hasDisplayMedia: Boolean(navigator.mediaDevices?.getDisplayMedia),
        isMobile: /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(
          navigator.userAgent,
        ),
        isSecureContext: window.isSecureContext,
        isLocalhost: hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]',
      }));
    } catch (error) {
      console.error('Error checking screen share support:', error);
      setSupport({ isSupported: false, reason: 'unknown-error' });
    }
  }, []);

  return support;
}
