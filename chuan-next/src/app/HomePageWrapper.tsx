"use client";

import { Suspense, useEffect, useState } from 'react';
import HomePage from './HomePage';
import { decodeShortCode } from '@/lib/short-code';
import { WebRTCConnectionProvider } from '@/hooks/connection';

/**
 * 短链接重定向（生产模式后备）
 * Go SPA handler 会将 /s/xxx 回退到根 index.html，由此 hook 在首页捕获并重定向
 * 开发模式由 /s/[[...code]]/page.tsx 直接处理
 */
function useShortCodeRedirect() {
  const [isRedirecting, setIsRedirecting] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const match = window.location.pathname.match(/^\/s\/([A-Za-z0-9]+)\/?$/);
    if (!match) return;

    const decoded = decodeShortCode(match[1]);
    if (!decoded) return;

    setIsRedirecting(true);
    const params = new URLSearchParams({
      type: decoded.type,
      mode: decoded.mode,
      code: decoded.code,
    });
    window.location.replace(`${window.location.origin}/?${params.toString()}`);
  }, []);

  return isRedirecting;
}

function HomePageWrapper() {
  const isRedirecting = useShortCodeRedirect();

  if (isRedirecting) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-slate-50 to-blue-50">
        <div className="text-center">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-500 mx-auto mb-4"></div>
          <p className="text-slate-600">正在跳转...</p>
        </div>
      </div>
    );
  }

  return (
    <WebRTCConnectionProvider>
      <Suspense fallback={<div className="min-h-screen flex items-center justify-center">加载中...</div>}>
        <HomePage />
      </Suspense>
    </WebRTCConnectionProvider>
  );
}

export default HomePageWrapper;
