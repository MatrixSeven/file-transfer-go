"use client";

import React, { useState, useEffect, useCallback } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  LayoutDashboard,
  ToggleLeft,
  Monitor,
  LogOut,
  ChevronLeft,
  ChevronRight,
  Menu,
  KeyRound,
  ShieldCheck,
  X,
} from "lucide-react";
import {
  isAuthenticated,
  getUsername,
  dashboardApi,
} from "@/lib/dashboard-api";
import { useToast } from "@/components/ui/toast-simple";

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

export default function DashboardShell({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const { showToast } = useToast();
  const isLoginPage = pathname?.startsWith("/dashboard/login") ?? false;
  const [mounted, setMounted] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
    const pathToNav = useCallback((path: string): NavItem => {
      const normalized = path.replace(/\/+$/, "");
      if (normalized.endsWith('/features')) return 'features';
      if (normalized.endsWith('/rooms')) return 'rooms';
      return 'overview';
    }, []);

    const activeNav = pathToNav(pathname || '/dashboard/overview');

  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [username, setUsername] = useState(() => getUsername());
  const [authChecked, setAuthChecked] = useState(() => {
    if (isLoginPage) return true;
    return isAuthenticated();
  });
  const [demoMode, setDemoMode] = useState(false);
  const [passwordDialogOpen, setPasswordDialogOpen] = useState(false);
  const [passwordSubmitting, setPasswordSubmitting] = useState(false);
  const [passwordForm, setPasswordForm] = useState({
    currentPassword: "",
    newPassword: "",
    confirmPassword: "",
  });
  const [passwordError, setPasswordError] = useState("");

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    if (!mounted) {
      return;
    }

    if (isLoginPage) {
      setAuthChecked(true);
      return;
    }

    if (!isAuthenticated()) {
      setAuthChecked(false);
      router.replace("/dashboard/login");
      return;
    }

    // 有 token 时先渲染，后台再校验，避免 SSG 跳转时闪“验证登录状态”。
    setAuthChecked(true);
    setUsername(getUsername());

    // 验证 token 有效性 + 获取演示模式状态
    Promise.all([
      dashboardApi.getMe(),
      dashboardApi.getDemoMode().catch(() => ({ demo_mode: false })),
    ]).then(([meRes, demoRes]) => {
      if (meRes.success) {
        setUsername(meRes.username);
        setDemoMode(demoRes.demo_mode);
      } else {
        setAuthChecked(false);
        router.replace("/dashboard/login");
      }
    }).catch(() => {
      setAuthChecked(false);
      router.replace("/dashboard/login");
    });
  }, [isLoginPage, mounted, router]);

  useEffect(() => {
    if (!mounted || isLoginPage) return;
    router.prefetch("/dashboard/overview/");
    router.prefetch("/dashboard/features/");
    router.prefetch("/dashboard/rooms/");
  }, [isLoginPage, mounted, router]);

  const handleLogout = useCallback(async () => {
    await dashboardApi.logout();
    router.replace("/dashboard/login");
  }, [router]);

  const resetPasswordDialog = useCallback(() => {
    setPasswordDialogOpen(false);
    setPasswordSubmitting(false);
    setPasswordError("");
    setPasswordForm({
      currentPassword: "",
      newPassword: "",
      confirmPassword: "",
    });
  }, []);

  const handleChangePassword = useCallback(async (e: React.FormEvent) => {
    e.preventDefault();
    setPasswordError("");

    if (!passwordForm.currentPassword || !passwordForm.newPassword || !passwordForm.confirmPassword) {
      setPasswordError("请填写完整密码信息");
      return;
    }

    if (passwordForm.newPassword.length < 6) {
      setPasswordError("新密码至少需要 6 位");
      return;
    }

    if (passwordForm.newPassword !== passwordForm.confirmPassword) {
      setPasswordError("两次输入的新密码不一致");
      return;
    }

    if (passwordForm.currentPassword === passwordForm.newPassword) {
      setPasswordError("新密码不能与当前密码相同");
      return;
    }

    setPasswordSubmitting(true);
    try {
      const res = await dashboardApi.changePassword(
        passwordForm.currentPassword,
        passwordForm.newPassword
      );

      if (!res.success) {
        setPasswordError(res.message || "修改密码失败");
        return;
      }

      showToast(res.message || "密码修改成功，请重新登录", "success");
      resetPasswordDialog();
      await dashboardApi.logout();
      router.replace("/dashboard/login");
    } catch (error) {
      if (error instanceof Error) {
        setPasswordError(error.message || "修改密码失败");
      } else {
        setPasswordError("修改密码失败");
      }
    } finally {
      setPasswordSubmitting(false);
    }
  }, [passwordForm, resetPasswordDialog, router, showToast]);

  if (!mounted) {
    return null;
  }

  if (isLoginPage) {
    return <>{children}</>;
  }

  if (!authChecked) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="animate-pulse text-slate-400">验证登录状态...</div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 overflow-hidden bg-transparent text-slate-800">
      {/* 移动端遮罩 */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 bg-slate-950/35 z-30 lg:hidden"
          onClick={() => setMobileMenuOpen(false)}
        />
      )}

      {/* 侧边栏 */}
      <aside
        className={`
          fixed lg:relative z-40 h-screen lg:h-full flex flex-col
          bg-gradient-to-b from-slate-800 to-slate-900 text-white
          transition-all duration-300 ease-in-out
          ${sidebarCollapsed ? "w-16" : "w-60"}
          ${mobileMenuOpen ? "translate-x-0" : "-translate-x-full lg:translate-x-0"}
        `}
      >
        {/* Logo */}
        <div className="flex items-center gap-3 px-4 h-16 border-b border-white/20 flex-shrink-0">
          <div className="w-8 h-8 rounded-lg bg-white/20 backdrop-blur-sm flex items-center justify-center flex-shrink-0">
            <span className="text-sm font-bold">传</span>
          </div>
          {!sidebarCollapsed && (
            <span className="font-semibold text-sm whitespace-nowrap">文件快传 管理</span>
          )}
        </div>

        {/* 导航 */}
        <nav className="flex-1 p-2 space-y-1 mt-2">
          {navItems.map((item) => (
            <Link
              key={item.key}
              href={`/dashboard/${item.key}/`}
              prefetch
              scroll={false}
              onClick={() => {
                setMobileMenuOpen(false);
              }}
              className={`
                w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm transition-all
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
            </Link>
          ))}
        </nav>

        {/* 底部：用户信息和折叠按钮 */}
        <div className="border-t border-white/20 p-2 space-y-1">
          {/* 用户 */}
          <div
            className={`flex items-center gap-3 px-3 py-2 text-sm text-slate-300 ${
              sidebarCollapsed ? "justify-center" : ""
            }`}
          >
            <div className="w-7 h-7 rounded-full bg-white/25 flex items-center justify-center flex-shrink-0">
              <span className="text-xs font-medium text-white">
                {username.charAt(0).toUpperCase()}
              </span>
            </div>
            {!sidebarCollapsed && (
              <span className="truncate">{username}</span>
            )}
          </div>

          <button
            onClick={() => setPasswordDialogOpen(true)}
            className="w-full flex items-center gap-3 px-3 py-2 rounded-xl text-sm text-slate-300 hover:text-blue-100 hover:bg-white/5 transition-all"
            title="修改密码"
          >
            <KeyRound className="w-5 h-5" />
            {!sidebarCollapsed && <span>修改密码</span>}
          </button>

          {/* 退出登录 */}
          <button
            onClick={handleLogout}
            className="w-full flex items-center gap-3 px-3 py-2 rounded-xl text-sm text-slate-400 hover:text-red-300 hover:bg-white/5 transition-all"
            title="退出登录"
          >
            <LogOut className="w-5 h-5" />
            {!sidebarCollapsed && <span>退出登录</span>}
          </button>

          {/* 折叠按钮（桌面端） */}
          <button
            onClick={() => setSidebarCollapsed(!sidebarCollapsed)}
            className="hidden lg:flex w-full items-center justify-center py-2 rounded-xl text-slate-500 hover:text-slate-300 hover:bg-white/5 transition-all"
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
      <div className="flex-1 flex min-w-0 min-h-0 flex-col overflow-hidden">
        {/* 顶栏 */}
        <header className="h-16 flex items-center justify-between px-4 lg:px-6 border-b border-white/70 bg-white/80 backdrop-blur-sm flex-shrink-0">
          {/* 移动端菜单按钮 */}
          <button
            onClick={() => setMobileMenuOpen(true)}
            className="lg:hidden p-2 rounded-xl text-slate-500 hover:bg-slate-100"
          >
            <Menu className="w-5 h-5" />
          </button>

          <div className="flex items-center gap-3">
            <h2 className="text-lg font-semibold text-slate-800">
              {navItems.find((n) => n.key === activeNav)?.label}
            </h2>
            <span className="hidden md:inline-flex items-center rounded-full border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] font-medium text-slate-700">
              运维面板
            </span>
          </div>

          <div className="text-xs text-slate-500 font-medium">
            CHUAN ADMIN
          </div>
        </header>

        {/* 演示模式横幅 */}
        {demoMode && (
          <div className="px-4 lg:px-6 py-2 bg-amber-50 border-b border-amber-200 text-center">
            <span className="text-sm text-amber-700">
              当前为演示环境，所有配置均为只读模式
            </span>
          </div>
        )}

        {/* 内容 */}
        <main className="flex-1 min-h-0 overflow-x-hidden overflow-y-auto p-4 lg:p-6">
          <div className="min-h-full mx-auto w-full max-w-[1200px]">
            {children}
          </div>
        </main>
      </div>

      {passwordDialogOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/35 backdrop-blur-sm px-4">
          <div className="w-full max-w-md overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
            <div className="flex items-start justify-between gap-4 border-b border-slate-100 px-6 py-5">
              <div className="flex items-center gap-3">
                <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-blue-50 text-blue-600">
                  <ShieldCheck className="h-5 w-5" />
                </div>
                <div>
                  <h3 className="text-base font-semibold text-slate-900">修改后台密码</h3>
                  <p className="mt-1 text-sm text-slate-500">修改后将自动退出当前登录状态，请使用新密码重新登录。</p>
                </div>
              </div>
              <button
                onClick={resetPasswordDialog}
                className="rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-600"
                aria-label="关闭修改密码弹窗"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={handleChangePassword} className="space-y-4 px-6 py-5">
              <div>
                <label className="mb-1.5 block text-sm font-medium text-slate-700">当前密码</label>
                <input
                  type="password"
                  autoComplete="current-password"
                  value={passwordForm.currentPassword}
                  onChange={(e) => setPasswordForm((prev) => ({ ...prev, currentPassword: e.target.value }))}
                  className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm text-slate-800 outline-none transition-all focus:border-blue-400 focus:bg-white focus:ring-2 focus:ring-blue-500/15"
                  placeholder="请输入当前密码"
                />
              </div>

              <div>
                <label className="mb-1.5 block text-sm font-medium text-slate-700">新密码</label>
                <input
                  type="password"
                  autoComplete="new-password"
                  value={passwordForm.newPassword}
                  onChange={(e) => setPasswordForm((prev) => ({ ...prev, newPassword: e.target.value }))}
                  className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm text-slate-800 outline-none transition-all focus:border-blue-400 focus:bg-white focus:ring-2 focus:ring-blue-500/15"
                  placeholder="请输入新密码（至少 6 位）"
                />
              </div>

              <div>
                <label className="mb-1.5 block text-sm font-medium text-slate-700">确认新密码</label>
                <input
                  type="password"
                  autoComplete="new-password"
                  value={passwordForm.confirmPassword}
                  onChange={(e) => setPasswordForm((prev) => ({ ...prev, confirmPassword: e.target.value }))}
                  className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm text-slate-800 outline-none transition-all focus:border-blue-400 focus:bg-white focus:ring-2 focus:ring-blue-500/15"
                  placeholder="请再次输入新密码"
                />
              </div>

              {passwordError && (
                <div className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-600">
                  {passwordError}
                </div>
              )}

              {demoMode && (
                <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-700">
                  当前为演示环境，修改密码操作将被拦截。
                </div>
              )}

              <div className="flex justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={resetPasswordDialog}
                  className="rounded-xl border border-slate-200 px-4 py-2 text-sm font-medium text-slate-600 transition-colors hover:bg-slate-50"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={passwordSubmitting || demoMode}
                  className="rounded-xl bg-blue-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {passwordSubmitting ? "提交中..." : "确认修改"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
