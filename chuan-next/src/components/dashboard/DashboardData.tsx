"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";

export function bytes(n: number) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  const i = Math.min(
    units.length - 1,
    Math.max(0, Math.floor(Math.log2(Math.max(1, n)) / 10)),
  );
  return (
    (n / 1024 ** i).toLocaleString("zh-CN", {
      maximumFractionDigits: i ? 2 : 0,
    }) +
    " " +
    units[i]
  );
}
export function useLive<T extends { success: boolean; message?: string }>(
  load: (signal: AbortSignal) => Promise<T>,
  period: number,
) {
  const [data, set] = useState<T>();
  const [error, fail] = useState("");
  const [time, stamp] = useState("");
  const active = useRef<AbortController | null>(null);
  const refresh = useCallback(async () => {
    if (active.current) return;
    const request = new AbortController();
    active.current = request;
    try {
      const result = await load(request.signal);
      if (!result.success) throw Error(result.message || "数据暂不可用");
      if (!request.signal.aborted) {
        set(result);
        stamp(new Date().toLocaleTimeString("zh-CN", { hour12: false }));
        fail("");
      }
    } catch {
      if (!request.signal.aborted) fail("读取失败，请检查连接并重试。");
    } finally {
      if (active.current === request) active.current = null;
    }
  }, [load]);
  const invalidate = useCallback(() => {
    active.current?.abort();
    active.current = null;
  }, []);
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => {
      if (!document.hidden) void refresh();
    }, period);
    return () => {
      invalidate();
      clearInterval(timer);
    };
  }, [period, refresh, invalidate]);
  return { data, error, time, refresh };
}
export function Refresh({
  time,
  refresh,
  error,
}: {
  time: string;
  refresh: () => void;
  error: string;
}) {
  return (
    <div className="flex items-center gap-3 text-xs text-slate-500">
      {error ? (
        <span role="alert" className="text-red-700">
          {error}
        </span>
      ) : (
        time ? <span>更新于 {time}</span> : <span aria-hidden className="h-3 w-20 rounded bg-slate-200 motion-safe:animate-pulse" />
      )}
      <button className="ops-button" onClick={refresh}>
        <RefreshCw size={14} />
        刷新
      </button>
    </div>
  );
}
