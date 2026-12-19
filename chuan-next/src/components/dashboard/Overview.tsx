"use client";
import { DashboardSkeleton } from "@/components/dashboard/DashboardSkeleton";
import { useCallback, useState } from "react";
import Link from "next/link";
import {
  Activity,
  Users,
  ArrowUpRight,
  Files,
  Globe,
  HardDriveDownload,
} from "lucide-react";
import { dashboardApi, Usage } from "@/lib/dashboard-api";
import { bytes, Refresh, useLive } from "./DashboardData";

const metrics = {
  views: "访问量",
  visitors: "访客数",
  files: "完成文件",
  file_bytes: "文件总量",
  rtc_bytes: "WebRTC 文件流量",
  ws_bytes: "WS 出站流量",
};
type Metric = keyof typeof metrics;
function value(n: number, k: Metric) {
  return k.endsWith("bytes") ? bytes(n) : n.toLocaleString("zh-CN");
}
function History({
  rows,
  days,
  onDays,
}: {
  rows: Usage[];
  days: number;
  onDays: (n: number) => void;
}) {
  const [metric, select] = useState<Metric>("views");
  const [focus, hover] = useState("");
  const active = rows.find((row) => row.day === focus) || rows[rows.length - 1];
  const top = Math.max(1, ...rows.map((row) => row[metric]));
  return (
    <section className="ops-panel min-w-0">
      <div className="ops-heading">
        <h3>历史趋势</h3>
        <div className="ops-segment">
          {[7, 30, 90].map((n) => (
            <button key={n} aria-pressed={days === n} onClick={() => onDays(n)}>
              {n} 天
            </button>
          ))}
        </div>
      </div>
      <div className="ops-heading mt-5">
        <select
          className="ops-input !w-auto"
          aria-label="趋势指标"
          value={metric}
          onChange={(e) => select(e.target.value as Metric)}
        >
          {Object.entries(metrics).map(([k, label]) => (
            <option key={k} value={k}>
              {label}
            </option>
          ))}
        </select>
        <div className="text-xs text-slate-500">
          {active.day}{" "}
          <strong className="ml-2 text-base text-slate-900">
            {value(active[metric], metric)}
          </strong>
        </div>
      </div>
      <div className="flex gap-3 mt-6 mb-6">
        <div className="flex flex-col justify-between text-[11px] text-slate-500 text-right -my-2">
          <span>{value(top, metric)}</span>
          <span>{top > 1 ? value(Math.round(top / 2), metric) : ""}</span>
          <span>0</span>
        </div>
        <div
          className="relative min-w-0 flex-1 h-44 flex items-end border-y border-slate-200"
          onMouseLeave={() => hover("")}
        >
          <div className="absolute inset-x-0 top-1/2 border-t border-dashed border-slate-200" />
          {rows.map((d, i) => (
            <button
              key={d.day}
              className="group relative flex-1 h-full flex items-end justify-center hover:bg-orange-50/60"
              onMouseEnter={() => hover(d.day)}
              onFocus={() => hover(d.day)}
              onClick={() => hover(d.day)}
              aria-label={
                d.day + " " + metrics[metric] + " " + value(d[metric], metric)
              }
            >
              <span
                className={
                  "w-[68%] max-w-10 rounded-t-sm " +
                  (d === active ? "bg-[#dd532b]" : "bg-[#f6ac87]")
                }
                style={{
                  height: Math.max(d[metric] ? 2 : 0, (174 * d[metric]) / top),
                }}
              />
              {(i === 0 ||
                i === rows.length - 1 ||
                i === Math.floor(rows.length / 2)) && (
                <span
                  className={
                    "absolute -bottom-6 text-[11px] text-slate-500 whitespace-nowrap " +
                    (i === 0
                      ? "left-0"
                      : i === rows.length - 1
                        ? "right-0"
                        : "")
                  }
                >
                  {d.day.slice(5)}
                </span>
              )}
            </button>
          ))}
          {rows.every((d) => !d[metric]) && (
            <span className="absolute inset-0 grid place-items-center text-slate-500 pointer-events-none text-sm">
              <span className="bg-white px-3">所选时段暂无记录</span>
            </span>
          )}
        </div>
      </div>
    </section>
  );
}
export default function Overview() {
  const [days, range] = useState(7);
  const load = useCallback((signal: AbortSignal) => dashboardApi.getStats(days, signal), [days]);
  const live = useLive(load, 5000);
  const stats = live.data;
  const u = stats?.usage;
  const day = u?.history.at(-1);
  const quality = stats?.connection_quality;
  const cards =
    stats && u && day
      ? [
          {
            Icon: Users,
            title: "在线浏览器",
            main: u.online,
            note: "前台可见 " + u.foreground + " · 后台驻留 " + u.background +
              (u.unknown ? " · 状态未知 " + u.unknown : ""),
          },
          {
            Icon: Globe,
            title: "今日访问",
            main: day.views,
            note: day.visitors + " 位独立访客",
          },
          {
            Icon: Files,
            title: "今日完成文件",
            main: day.files,
            note: "文件总量 " + bytes(day.file_bytes),
          },
          {
            Icon: HardDriveDownload,
            title: "今日 WS 出站",
            main: bytes(day.ws_bytes),
            note: "近 5 秒 " + bytes(u.bps) + "/s",
          },
        ]
      : [];
  if (!stats && !live.error) return <DashboardSkeleton layout="overview" />;
  return (
    <div className="ops-stack">
      <div className="ops-heading">
        <div className="text-sm text-slate-500">
          {day?.day} · 北京时间 · 每 5 秒更新
        </div>
        <Refresh {...live} />
      </div>
      {stats && u && day && (
        <>
          <div className="grid grid-cols-2 xl:grid-cols-4 gap-3 lg:gap-4">
            {cards.map(({ Icon, title, main, note }) => (
              <div className="ops-panel" key={title}>
                <div className="flex items-center gap-2 text-slate-500 text-sm">
                  <Icon className="text-[#d6502a]" size={17} />
                  {title}
                </div>
                <div className="text-[clamp(1.2rem,2.3vw,1.8rem)] tracking-tight font-semibold mt-3 mb-1">
                  {main}
                </div>
                <div className="text-xs text-slate-500">{note}</div>
              </div>
            ))}
          </div>
          <div className="grid items-stretch gap-4 xl:grid-cols-[minmax(0,1.9fr)_minmax(300px,1fr)]">
            <History rows={u.history} days={days} onDays={range} />
            <section className="ops-panel">
              <div className="ops-heading">
                <h3>
                  <Activity size={17} />
                  实时连接
                </h3>
                <Link className="ops-link" href="/dashboard/rooms/">
                  查看房间
                  <ArrowUpRight size={14} />
                </Link>
              </div>
              <dl className="ops-list">
                <div>
                  <dt>信令连接</dt>
                  <dd>{stats.rooms.online}</dd>
                </div>
                <div>
                  <dt>传输中 / 现存房间</dt>
                  <dd>
                    {stats.rooms.active} / {stats.rooms.total}
                  </dd>
                </div>
                <div>
                  <dt>WS 中继房间</dt>
                  <dd>
                    {u.relays} / {u.limit || "不限"}
                  </dd>
                </div>
                <div>
                  <dt>今日 WebRTC 文件流量</dt>
                  <dd>{bytes(day.rtc_bytes)}</dd>
                </div>
                <div>
                  <dt>WS 出站限速</dt>
                  <dd>{u.rate ? bytes(u.rate) + "/s" : "不限"}</dd>
                </div>
                <div>
                  <dt>今日 WS 用量</dt>
                  <dd>
                    {bytes(day.ws_bytes)} / {u.quota ? bytes(u.quota) : "不限"}
                  </dd>
                </div>
              </dl>
              {u.quota > 0 && (
                <progress
                  className="ops-progress"
                  value={day.ws_bytes}
                  max={u.quota}
                />
              )}
              <Link href="/dashboard/policies/" className="ops-link mt-4">
                调整流量策略 <ArrowUpRight size={14} />
              </Link>
            </section>
          </div>
          <section className="ops-panel">
            <div className="ops-heading">
              <h3>每日明细</h3>
              <span className="text-xs text-slate-500">
                最近 {u.history.length} 天 · 含今日
              </span>
            </div>
            <div className="overflow-auto max-h-72 mt-4">
              <table className="ops-table">
                <thead>
                  <tr>
                    <th>日期</th>
                    {Object.values(metrics).map((v) => (
                      <th key={v}>{v}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {[...u.history].reverse().map((d) => (
                    <tr key={d.day}>
                      <td>{d.day}</td>
                      {(Object.keys(metrics) as Metric[]).map((k) => (
                        <td key={k}>{value(d[k], k)}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="ops-note mt-4">
              在线按传输首页最近 65
              秒有心跳的浏览器去重，刷新计一次访问。完成次数以接收端确认的文件为准。WebRTC
              统计客户端上报的文件字节，包含 TURN。WS
              统计服务端实际转发的消息字节，两项不相加。无记录的日期按 0 显示。
            </p>
          </section>
          <div className="ops-panel flex flex-wrap gap-x-8 gap-y-2 text-sm text-slate-600">
            <span>
              服务已运行 {Math.floor(stats.uptime_seconds / 3600)} 小时{" "}
              {Math.floor(stats.uptime_seconds / 60) % 60} 分
            </span>
            <span>审计日志{stats.audit ? "已开启" : "已关闭"}</span>
            {quality && (
              <>
                <span>
                  历史 WebRTC 建连成功率{" "}
                  {quality.p2p_failed + quality.p2p_success
                    ? quality.p2p_success_rate + "%"
                    : "—"}
                  （按日志事件）
                </span>
                <span>历史 WS 接管 {quality.ws_fallback_success} 次</span>
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}
