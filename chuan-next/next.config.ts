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
      {
        source: '/api/ice-servers',
        destination: 'http://localhost:8080/api/ice-servers',
      },
      {
        source: '/api/security-config',
        destination: 'http://localhost:8080/api/security-config',
      },
      {
        source: '/api/audit/report',
        destination: 'http://localhost:8080/api/audit/report',
      },
    ];
  },
};

export default nextConfig;
