import type { Metadata } from "next";
import "./globals.css";
import SiteAppearance from "@/components/SiteAppearance";
import { ToastProvider } from "@/components/ui/toast-simple";
import { ClarityInit } from "@/components/ClarityInit";

export const metadata: Metadata = {
  title: "文件快传 | WebRTC 端到端传输工具",
  description: "基于 WebRTC 的传输工具，支持文件、文本消息、桌面共享与首次建连时的 WS 中继兜底。",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="zh-CN">
      <head>
        <script defer src="https://track.icats.club/script.js" data-website-id="df2f9e7d-5671-4906-b358-b985ba3a5f60"></script>
      </head>
      <body className="antialiased font-sans">
        <ClarityInit />
        <ToastProvider>
          <SiteAppearance>{children}</SiteAppearance>
        </ToastProvider>
      </body>
    </html>
  );
}
