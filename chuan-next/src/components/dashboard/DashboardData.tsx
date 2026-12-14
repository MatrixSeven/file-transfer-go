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
  load: () => Promise<T>,
  period: number,
) {
  const [data, set] = useState<T>();
  const [error, fail] = useState("");
  const [time, stamp] = useState("");
  const version = useRef(0);
  const refresh = useCallback(async () => {
    const id = ++version.current;
    try {
      const result = await load();
      if (!result.success) throw Error(result.message || "数据暂不可用");
      if (id === version.current) {
        set(result);
        stamp(new Date().toLocaleTimeString("zh-CN", { hour12: false }));
        fail("");
      }
    } catch {
      if (id === version.current)
        fail("刷新失败，请检查连接。当前保留上次结果。");
    }
  }, [load]);
  const invalidate = useCallback(() => {
    version.current++;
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
        <span>{time ? "更新于 " + time : "正在读取"}</span>
      )}
      <button className="ops-button" onClick={refresh}>
        <RefreshCw size={14} />
        刷新
      </button>
    </div>
  );
}
