"use client";

import { SiteLogo } from "@/components/SiteAppearance";
import React, { useState } from "react";
import { useRouter } from "next/navigation";
import { Lock, User, ArrowLeft, Send } from "lucide-react";
import Link from "next/link";
import { dashboardApi } from "@/lib/dashboard-api";

export default function LoginForm() {
  const router = useRouter();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setLoading(true);

    try {
      const result = await dashboardApi.login(username, password);
      if (result.success) {
        router.replace("/dashboard/overview/");
      } else {
        setError(result.message || "登录失败");
      }
    } catch {
      setError("网络错误，请检查服务是否正常");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-[#f6f7f9] px-4">
      <div className="w-full max-w-sm">
        {/* 返回首页 */}
        <div className="mb-6">
          <Link
            href="/"
            className="inline-flex items-center gap-1.5 text-sm text-gray-500 hover:text-gray-700 transition-colors"
          >
            <ArrowLeft className="w-4 h-4" />
            返回首页
          </Link>
        </div>

        {/* 登录卡片 */}
        <div className="bg-white rounded-2xl shadow-[0_16px_50px_-24px_rgba(120,53,15,0.18)] border border-slate-200 p-8">
          {/* 标题 */}
          <div className="mb-7 flex items-center justify-center gap-3">
            <SiteLogo><div className="w-10 h-10 rounded-xl bg-gradient-to-r from-[#e05d38] to-orange-500 flex items-center justify-center shadow-lg shadow-orange-500/25">
              <Send className="h-5 w-5 text-white" />
            </div></SiteLogo>
            <div>
              <h1 className="max-w-52 truncate text-xl font-bold text-slate-800">文件快传</h1>
              <p className="text-xs text-slate-500">管理员登录</p>
            </div>
          </div>

          {/* 错误提示 */}
          {error && (
            <div className="mb-4 flex items-center gap-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-600">
              <div className="w-1.5 h-1.5 bg-red-500 rounded-full flex-shrink-0" />
              {error}
            </div>
          )}

          {/* 表单 */}
          <form onSubmit={handleSubmit} className="space-y-5">
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1.5">
                用户名
              </label>
              <div className="relative">
                <User className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                <input
                  type="text"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="请输入用户名"
                  className="w-full rounded-xl border border-slate-200 bg-white py-2.5 pl-10 pr-4 text-sm text-slate-800 placeholder:text-slate-400 transition-all focus:border-[#e05d38] focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#e05d38]/30"
                  required
                  autoComplete="username"
                />
              </div>
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1.5">
                密码
              </label>
              <div className="relative">
                <Lock className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                <input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="请输入密码"
                  className="w-full rounded-xl border border-slate-200 bg-white py-2.5 pl-10 pr-4 text-sm text-slate-800 placeholder:text-slate-400 transition-all focus:border-[#e05d38] focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#e05d38]/30"
                  required
                  autoComplete="current-password"
                />
              </div>
            </div>

            <button
              type="submit"
              disabled={loading}
              className="w-full rounded-xl border border-[#d44b23] bg-[#d44b23] py-2.5 text-sm font-medium text-white shadow-sm transition-all hover:bg-[#bc401b] focus:outline-none focus:ring-2 focus:ring-[#e05d38]/20 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {loading ? (
                <span className="inline-flex items-center gap-2">
                  <svg
                    className="animate-spin w-4 h-4"
                    viewBox="0 0 24 24"
                    fill="none"
                  >
                    <circle
                      cx="12"
                      cy="12"
                      r="10"
                      stroke="currentColor"
                      strokeWidth="4"
                      className="opacity-25"
                    />
                    <path
                      d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
                      fill="currentColor"
                      className="opacity-75"
                    />
                  </svg>
                  登录中...
                </span>
              ) : (
                "密码登录"
              )}
            </button>
          </form>
        </div>

        {/* 底部信息 */}
        <p className="text-center text-xs text-slate-400 mt-6">
          文件快传 管理系统
        </p>
      </div>
    </div>
  );
}
