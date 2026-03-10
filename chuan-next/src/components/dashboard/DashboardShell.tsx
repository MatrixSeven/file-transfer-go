"use client";

import React, { useState, useEffect, useCallback } from "react";
import { useRouter } from "next/navigation";
import {
  LayoutDashboard,
  ToggleLeft,
  Monitor,
  LogOut,
  ChevronLeft,
  ChevronRight,
  Menu,
} from "lucide-react";
import {
  isAuthenticated,
  getUsername,
  dashboardApi,
} from "@/lib/dashboard-api";
import Overview from "./Overview";
import FeatureManagement from "./FeatureManagement";
import RoomMonitor from "./RoomMonitor";

type NavItem = "overview" | "features" | "rooms";

const navItems: { key: NavItem; label: string; icon: React.ReactNode }[] = [
  {
    key: "overview",
    label: "系统概览",
    icon: <LayoutDashboard className="w-5 h-5" />,
  },
  {
    key: "features",
    label: "功能管理",
    icon: <ToggleLeft className="w-5 h-5" />,
  },
  {
    key: "rooms",
    label: "房间监控",
    icon: <Monitor className="w-5 h-5" />,
  },
];

export default function DashboardShell() {
  const router = useRouter();
  const [activeNav, setActiveNav] = useState<NavItem>("overview");
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [username, setUsername] = useState("");
  const [authChecked, setAuthChecked] = useState(false);

  useEffect(() => {
    if (!isAuthenticated()) {
      router.replace("/dashboard/login");
      return;
    }
    setUsername(getUsername());
    // 验证 token 有效性
    dashboardApi.getMe().then((res) => {
      if (res.success) {
        setUsername(res.username);
        setAuthChecked(true);
      } else {
        router.replace("/dashboard/login");
      }
    }).catch(() => {
      router.replace("/dashboard/login");
    });
  }, [router]);

  const handleLogout = useCallback(async () => {
    await dashboardApi.logout();
    router.replace("/dashboard/login");
  }, [router]);

  if (!authChecked) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="animate-pulse text-slate-400">验证登录状态...</div>
      </div>
    );
  }

  const renderContent = () => {
    switch (activeNav) {
      case "overview":
        return <Overview />;
      case "features":
        return <FeatureManagement />;
      case "rooms":
        return <RoomMonitor />;
    }
  };

  return (
    <div className="min-h-screen flex">
      {/* 移动端遮罩 */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 bg-black/30 z-30 lg:hidden"
          onClick={() => setMobileMenuOpen(false)}
        />
      )}

      {/* 侧边栏 */}
      <aside
        className={`
          fixed lg:relative z-40 h-screen flex flex-col
          bg-gradient-to-b from-slate-800 to-slate-900 text-white
          transition-all duration-300 ease-in-out
          ${sidebarCollapsed ? "w-16" : "w-60"}
          ${mobileMenuOpen ? "translate-x-0" : "-translate-x-full lg:translate-x-0"}
        `}
      >
        {/* Logo */}
        <div className="flex items-center gap-3 px-4 h-16 border-b border-white/10 flex-shrink-0">
          <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-purple-500 to-indigo-600 flex items-center justify-center flex-shrink-0">
            <span className="text-sm font-bold">传</span>
          </div>
          {!sidebarCollapsed && (
            <span className="font-semibold text-sm whitespace-nowrap">
              文件快传 管理
            </span>
          )}
        </div>

        {/* 导航 */}
        <nav className="flex-1 p-2 space-y-1 mt-2">
          {navItems.map((item) => (
            <button
              key={item.key}
              onClick={() => {
                setActiveNav(item.key);
                setMobileMenuOpen(false);
              }}
              className={`
                w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm transition-all
                ${
                  activeNav === item.key
                    ? "bg-white/15 text-white font-medium"
                    : "text-slate-300 hover:bg-white/8 hover:text-white"
                }
              `}
              title={sidebarCollapsed ? item.label : undefined}
            >
              {item.icon}
              {!sidebarCollapsed && <span>{item.label}</span>}
            </button>
          ))}
        </nav>

        {/* 底部：用户信息和折叠按钮 */}
        <div className="border-t border-white/10 p-2 space-y-1">
          {/* 用户 */}
          <div
            className={`flex items-center gap-3 px-3 py-2 text-sm text-slate-300 ${
              sidebarCollapsed ? "justify-center" : ""
            }`}
          >
            <div className="w-7 h-7 rounded-full bg-purple-500/30 flex items-center justify-center flex-shrink-0">
              <span className="text-xs font-medium text-purple-200">
                {username.charAt(0).toUpperCase()}
              </span>
            </div>
            {!sidebarCollapsed && (
              <span className="truncate">{username}</span>
            )}
          </div>

          {/* 退出登录 */}
          <button
            onClick={handleLogout}
            className="w-full flex items-center gap-3 px-3 py-2 rounded-lg text-sm text-slate-400 hover:text-red-300 hover:bg-white/5 transition-all"
            title="退出登录"
          >
            <LogOut className="w-5 h-5" />
            {!sidebarCollapsed && <span>退出登录</span>}
          </button>

          {/* 折叠按钮（桌面端） */}
          <button
            onClick={() => setSidebarCollapsed(!sidebarCollapsed)}
            className="hidden lg:flex w-full items-center justify-center py-2 rounded-lg text-slate-500 hover:text-slate-300 hover:bg-white/5 transition-all"
          >
            {sidebarCollapsed ? (
              <ChevronRight className="w-4 h-4" />
            ) : (
              <ChevronLeft className="w-4 h-4" />
            )}
          </button>
        </div>
      </aside>

      {/* 主内容区 */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* 顶栏 */}
        <header className="h-16 flex items-center justify-between px-4 lg:px-6 border-b border-slate-200/60 bg-white/60 backdrop-blur-sm flex-shrink-0">
          {/* 移动端菜单按钮 */}
          <button
            onClick={() => setMobileMenuOpen(true)}
            className="lg:hidden p-2 rounded-lg text-slate-500 hover:bg-slate-100"
          >
            <Menu className="w-5 h-5" />
          </button>

          <div className="flex items-center gap-2">
            <h2 className="text-lg font-semibold text-slate-800">
              {navItems.find((n) => n.key === activeNav)?.label}
            </h2>
          </div>

          <div className="text-xs text-slate-400">
            文件快传 管理系统
          </div>
        </header>

        {/* 内容 */}
        <main className="flex-1 p-4 lg:p-6 overflow-auto">
          {renderContent()}
        </main>
      </div>
    </div>
  );
}
