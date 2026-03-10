import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: false, // 关闭 React 严格模式
  async rewrites() {
    return [
      {
        source: '/api/dashboard/:path*',
        destination: 'http://localhost:8080/api/dashboard/:path*',
      },
      {
        source: '/api/features',
        destination: 'http://localhost:8080/api/features',
      },
    ];
  },
};

export default nextConfig;
