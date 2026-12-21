import type { Metadata } from "next";
import "./globals.css";
import SiteAppearance from "@/components/SiteAppearance";
import { ToastProvider } from "@/components/ui/toast-simple";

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
      <body className="antialiased font-sans">
        <ToastProvider>
          <SiteAppearance>{children}</SiteAppearance>
        </ToastProvider>
      </body>
    </html>
  );
}
