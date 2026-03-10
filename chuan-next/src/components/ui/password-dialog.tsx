"use client";

import React, { useState, useCallback, useEffect, useRef } from "react";
import { Lock, X } from "lucide-react";

interface PasswordDialogProps {
  open: boolean;
  type: string;
  onConfirm: (password: string) => void;
  onCancel: () => void;
  loading?: boolean;
  error?: string;
}

const typeLabels: Record<string, string> = {
  file_transfer: "文件传输",
  text_transfer: "文本传输",
  desktop_share: "桌面共享",
};

export default function PasswordDialog({
  open,
  type,
  onConfirm,
  onCancel,
  loading,
  error,
}: PasswordDialogProps) {
  const [password, setPassword] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setPassword("");
      setTimeout(() => inputRef.current?.focus(), 100);
    }
  }, [open]);

  const handleSubmit = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      if (password.trim()) {
        onConfirm(password.trim());
      }
    },
    [password, onConfirm]
  );

  if (!open) return null;

  const label = typeLabels[type] || type;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm mx-4 overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between px-5 pt-5 pb-2">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-lg bg-amber-50 flex items-center justify-center text-amber-600">
              <Lock className="w-4.5 h-4.5" />
            </div>
            <h3 className="text-base font-semibold text-slate-800">身份验证</h3>
          </div>
          <button
            onClick={onCancel}
            className="text-slate-400 hover:text-slate-600 transition-colors p-1"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <form onSubmit={handleSubmit} className="px-5 pb-5">
          <p className="text-sm text-slate-500 mb-4">
            出于安全考虑，管理员已设置发起<span className="font-medium text-slate-700">{label}</span>需要输入密码验证身份。
          </p>

          <input
            ref={inputRef}
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="请输入密码"
            autoComplete="off"
            className="w-full px-3.5 py-2.5 text-sm border border-slate-200 rounded-lg bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-purple-500/20 focus:border-purple-400 transition-all"
          />

          {error && (
            <p className="mt-2 text-xs text-red-500">{error}</p>
          )}

          <div className="flex items-center gap-2.5 mt-4">
            <button
              type="button"
              onClick={onCancel}
              className="flex-1 px-3.5 py-2 text-sm font-medium text-slate-600 bg-slate-100 rounded-lg hover:bg-slate-200 transition-colors"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={loading || !password.trim()}
              className="flex-1 px-3.5 py-2 text-sm font-medium text-white bg-purple-600 rounded-lg hover:bg-purple-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {loading ? "验证中..." : "确认"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
