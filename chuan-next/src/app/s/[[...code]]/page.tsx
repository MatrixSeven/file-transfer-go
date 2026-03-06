"use client";

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { decodeShortCode } from '@/lib/short-code';

/**
 * 短链接路由页面
 * 
 * 解码 /s/{shortCode} 中的短码，重定向到带完整参数的首页。
 * 使用 optional catch-all route [[...code]] 兼容 SSG 导出和开发模式：
 * - SSG 导出时生成 /s/index.html，Go SPA 服务器将 /s/xxx 路径回退到此页面
 * - 开发模式下 Next.js 路由直接匹配 /s/xxx
 */
export default function ShortCodeRedirect() {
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
