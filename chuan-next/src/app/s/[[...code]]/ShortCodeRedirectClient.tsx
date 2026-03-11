"use client";

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { decodeShortCode } from '@/lib/short-code';

export default function ShortCodeRedirectClient() {
  const router = useRouter();

  useEffect(() => {
    // 从 pathname 提取短码（兼容 SSG SPA fallback 和 Next.js 路由两种模式）
    const match = window.location.pathname.match(/^\/s\/([A-Za-z0-9]+)\/?$/);
    if (!match) {
      router.replace('/');
      return;
    }

    const shortCode = match[1];
    const decoded = decodeShortCode(shortCode);
    if (decoded) {
      const query = new URLSearchParams({
        type: decoded.type,
        mode: decoded.mode,
        code: decoded.code,
      });
      router.replace(`/?${query.toString()}`);
    } else {
      router.replace('/');
    }
  }, [router]);

  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-slate-50 to-blue-50">
      <div className="text-center">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-500 mx-auto mb-4"></div>
        <p className="text-slate-600">正在跳转...</p>
      </div>
    </div>
  );
}
