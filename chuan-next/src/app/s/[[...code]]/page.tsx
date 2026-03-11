import ShortCodeRedirectClient from './ShortCodeRedirectClient';

// 静态导出要求：动态路由必须提供 generateStaticParams。
// 对 optional catch-all 来说，返回空段即可生成 /s/ 入口页面，
// 其余 /s/{shortCode} 由 Go 侧 SPA fallback 回退到该页面再由前端解析跳转。
export function generateStaticParams() {
  return [{ code: [] }];
}

/**
 * 短链接路由页面
 * 
 * 解码 /s/{shortCode} 中的短码，重定向到带完整参数的首页。
 * 使用 optional catch-all route [[...code]] 兼容 SSG 导出和开发模式：
 * - SSG 导出时生成 /s/index.html，Go SPA 服务器将 /s/xxx 路径回退到此页面
 * - 开发模式下 Next.js 路由直接匹配 /s/xxx
 */
export default function ShortCodeRedirect() {
  return <ShortCodeRedirectClient />;
}
