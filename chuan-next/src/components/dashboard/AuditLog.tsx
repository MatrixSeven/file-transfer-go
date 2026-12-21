"use client";
import { DashboardSkeleton } from "@/components/dashboard/DashboardSkeleton";
import { useCallback, useState, useEffect } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Trash2,
  ScrollText,
  ChevronDown,
  Database,
  Filter,
  Search,
} from "lucide-react";
import Link from "next/link";
import {
  dashboardApi,
  AuditLogsQuery,
  AuditLog as Event,
  AuditGroup,
} from "@/lib/dashboard-api";
import { DiagnosticDetails } from "./TransferDiagnostic";
import { bytes, Refresh, useLive } from "./DashboardData";
const features: Record<string, string> = {
  webrtc: "WebRTC",
  relay: "WS 中继",
  file_transfer: "文件传输",
  text_transfer: "图文聊天",
  desktop_share: "桌面共享",
};
const actions: Record<string, string> = {
  connect: "连接",
  p2p_success: "建连成功",
  p2p_failed: "建连失败",
  ws_fallback_success: "WS 接管",
  transfer_issue: "传输中断",
  transfer_resume: "传输恢复",
  file_send: "发送文件",
  file_receive: "接收文件",
  text_send: "发送文本",
  text_receive: "接收文本",
  desktop_share_start: "开始共享",
};
const roles: Record<string, string> = { sender: "发送方", receiver: "接收方" };
const pageSize = 20;

function Pager({
  page,
  total,
  go,
}: {
  page: number;
  total: number;
  go: (v: number) => void;
}) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  if (pages === 1 && page === 1) return null;
  return (
    <div className="ops-heading pt-4">
      <span className="ops-note">
        第 {page} / {pages} 页
      </span>
      <div className="flex gap-2">
        <button
          className="ops-button"
          disabled={page === 1}
          onClick={() => go(page - 1)}
        >
          <ChevronLeft size={14} />
          上一页
        </button>
        <button
          className="ops-button"
          disabled={page >= pages}
          onClick={() => go(page + 1)}
        >
          下一页
          <ChevronRight size={14} />
        </button>
      </div>
    </div>
  );
}
function EventRow({
  event: e,
  detail = false,
}: {
  event: Event;
  detail?: boolean;
}) {
  return (
    <div className="event-line">
      <time className="text-xs text-slate-500 tabular-nums">
        {detail
          ? e.created_at.slice(11, 19)
          : e.created_at.slice(0, 19).replace("T", " ")}
      </time>
      <div className="flex items-center gap-2">
        <i
          className={
            "size-2 shrink-0 rounded-full " +
            (e.action === "p2p_failed" || e.action === "transfer_issue"
              ? "bg-red-500"
              : e.action.includes("file")
                ? "bg-teal-500"
                : e.action === "connect"
                  ? "bg-slate-300"
                  : "bg-blue-500")
          }
        />
        <span className="font-medium">{actions[e.action] || e.action}</span>
      </div>
      <span className="text-slate-500">
        {!detail && e.room_code + " · "}
        {roles[e.role] || "—"} · {features[e.feature_type] || "其他"}
      </span>
      {e.diagnostic ? (
        <div className="col-span-2">
          <DiagnosticDetails data={e.diagnostic} />
          <span className="font-mono text-xs text-slate-500">
            #{e.diagnostic.transfer.slice(0, 8)} · {bytes(e.file_size || 0)}
          </span>
        </div>
      ) : (
        <>
          <span className="truncate">
            {e.file_name ? (
              <>
                {e.file_name}{" "}
                <small className="text-slate-500">{bytes(e.file_size || 0)}</small>
              </>
            ) : (
              ""
            )}
          </span>
          <span className="font-mono text-xs text-slate-500">{e.client_ip}</span>
        </>
      )}
    </div>
  );
}
function Timeline({ id }: { id: number }) {
  const [page, go] = useState(1);
  const load = useCallback(
    (signal: AbortSignal) => dashboardApi.getAuditLogs(page, pageSize, { group_id: String(id) }, signal),
    [id, page],
  );
  const { data, error } = useLive(load, 15000);
  if (!data && !error) return <DashboardSkeleton layout="timeline" />;
  return (
    <div className="bg-slate-50/80 border-t border-slate-100 px-4 py-3 rounded-xl">
      <div className="text-xs font-semibold text-slate-500 mb-1">
        {error ||
          (data && "当日完整时间线 · " + data.total + " 条事件")}
      </div>
      {data?.logs?.map((e) => (
        <EventRow event={e} key={e.id} detail />
      ))}
      <Pager page={page} go={go} total={data?.total || 0} />
    </div>
  );
}
function Session({ g }: { g: AuditGroup }) {
  const [expanded, toggle] = useState(false);
  return (
    <div className="border-t border-slate-100">
      <button
        aria-expanded={expanded}
        className="audit-room text-left w-full hover:bg-slate-50"
        onClick={() => toggle(!expanded)}
      >
        <div className="flex items-center gap-2">
          <ChevronDown
            size={15}
            className={
              expanded ? "text-orange-700" : "-rotate-90 text-slate-400"
            }
          />
          <span className="font-mono font-semibold">{g.room}</span>
        </div>
        <span className="tabular-nums text-slate-500 text-xs">{g.latest}</span>
        <div className="min-w-0 truncate">
          <span className="font-medium">
            {g.name || (g.diagnostics ? "文件传输诊断" : "") ||
              (g.shared ? "桌面共享" : g.messages ? "图文聊天" : "连接事件")}
          </span>
          {g.files > 0 && (
            <div className="text-xs text-slate-500 mt-1">
              {g.files} 个接收记录 · {bytes(g.bytes)}
            </div>
          )}
        </div>
        <span className="text-xs text-slate-600">{g.events} 条事件</span>
        <span className="flex flex-wrap gap-1.5">
          {g.failures > 0 && (
            <span className="rounded-md bg-rose-50 text-rose-700 text-xs px-2 py-1">
              建连失败 × {g.failures}
            </span>
          )}
          {g.relay && (
            <span className="rounded-md bg-blue-50 text-blue-700 text-xs px-2 py-1">
              WS 中继
            </span>
          )}
          {!!g.diagnostics && (
            <span className="rounded-md bg-amber-50 text-amber-800 text-xs px-2 py-1">诊断 × {g.diagnostics}</span>
          )}
          {!g.failures && !g.relay && !g.diagnostics && <span className="text-slate-400">—</span>}
        </span>
      </button>
      {expanded && <Timeline id={g.id} />}
    </div>
  );
}
const tabs = [
  ["", "全部"],
  ["files", "文件传输"],
  ["diagnostics", "传输诊断"],
  ["connections", "连接"],
  ["collaboration", "消息与共享"],
  ["failures", "建连失败"],
];
export default function AuditLog() {
  const [page, go] = useState(1);
  const [filters, filter] = useState<AuditLogsQuery>({});
  const [view, change] = useState<"rooms" | "events">("rooms");
  const [more, show] = useState(false);
  const [search, type] = useState("");
  const [clearing, busy] = useState(false);
  const [message, notify] = useState("");
  const load = useCallback(
    (signal: AbortSignal) => dashboardApi.getAuditLogs(page, pageSize, { ...filters, view }, signal),
    [page, filters, view],
  );
  const live = useLive(load, 15000);
  const d = live.data,
    s = d?.storage,
    total = d?.total || 0;
  const update = (patch: AuditLogsQuery) => {
    go(1);
    notify("");
    filter((prev) => ({ ...prev, ...patch }));
  };
  useEffect(() => {
    const timeout = setTimeout(() => {
      if (search !== (filters.keyword || "")) {
        go(1);
        filter((prev) => ({ ...prev, keyword: search }));
      }
    }, 320);
    return () => clearTimeout(timeout);
  }, [search, filters.keyword]);
  useEffect(() => {
    if (d && d.page === page && page > 1 && total <= (page - 1) * pageSize)
      go(1);
  }, [d, page, total]);
  async function clear() {
    if (
      !confirm(
        "清空所有日期和房间的审计日志？筛选以外的记录也会删除，无法恢复。每日汇总数据保留。",
      )
    )
      return;
    busy(true);
    notify("");
    try {
      const result = await dashboardApi.clearAuditLogs();
      if (!result.success) throw Error(result.message || "清空失败");
      if (page === 1) await live.refresh();
      else go(1);
      notify("已清空运行日志");
    } catch (e) {
      notify(e instanceof Error ? e.message : "清空失败");
    } finally {
      busy(false);
    }
  }
  if (!d && !live.error) return <DashboardSkeleton />;
  return (
    <div className="ops-stack">
      <div className="ops-heading">
        <span className="ops-note">
          北京时间 · 文件名、房间号和 IP 已打码 · 每 15 秒刷新
        </span>
        <Refresh {...live} />
      </div>
      {s && (
        <section className="ops-panel grid sm:grid-cols-2 xl:grid-cols-[1fr_1.45fr_1.3fr_auto] gap-5 items-center">
          <div>
            <p className="text-xs text-slate-500 mb-2">
              审计记录 · {s.enabled ? "记录中" : "已暂停"}
            </p>
            <strong className="text-2xl">{s.count.toLocaleString()}</strong> 条
          </div>
          <div>
            <p className="text-xs text-slate-500 mb-2 flex items-center gap-2">
              <Database size={14} />
              SQLite 主库
            </p>
            <strong>{bytes(s.size)}</strong>
            <span className="text-xs text-slate-500">
              　已用 {bytes(s.used)}
            </span>
            {s.limit > 0 && (
              <progress
                aria-label="SQLite 容量占比"
                className="ops-progress"
                value={s.size}
                max={s.limit}
              />
            )}
          </div>
          <div>
            <p className="text-xs text-slate-500 mb-2">保留条件</p>
            <strong className="text-sm">
              {s.days ? s.days + " 天" : "时间不限"} ·{" "}
              {s.limit ? bytes(s.limit) : "容量不限"}
            </strong>
          </div>
          <Link className="ops-button" href="/dashboard/policies/#retention">
            调整保留策略
          </Link>
          {s.limit > 0 && s.size > s.limit && (
            <p className="col-span-full text-sm text-orange-800">
              主库超过目标，将分批清理最早的日志。其他业务数据保留，实际容量可能高于目标。
            </p>
          )}
        </section>
      )}
      <section className="ops-panel">
        <div className="ops-heading">
          <div className="flex gap-1 flex-wrap">
            {tabs.map(([key, label]) => (
              <button
                key={key}
                aria-pressed={(filters.category || "") === key}
                className="audit-tab"
                onClick={() =>
                  update({ category: key, action: "", feature: "" })
                }
              >
                {label}
              </button>
            ))}
          </div>
          <div className="ops-segment">
            <button
              aria-pressed={view === "rooms"}
              onClick={() => {
                change("rooms");
                go(1);
              }}
            >
              按房间
            </button>
            <button
              aria-pressed={view === "events"}
              onClick={() => {
                change("events");
                go(1);
              }}
            >
              逐条查看
            </button>
          </div>
        </div>
        <div className="flex flex-wrap gap-2 mt-5">
          <label className="relative flex-1 min-w-44">
            <Search
              size={16}
              className="absolute left-3 top-3 text-slate-400"
            />
            <input
              aria-label="搜索日志"
              className="ops-input !pl-9"
              value={search}
              placeholder="文件名、房间号或 IP"
              onChange={(e) => type(e.target.value)}
            />
          </label>
          <button
            className="ops-button"
            aria-expanded={more}
            onClick={() => show(!more)}
          >
            <Filter size={14} />
            更多筛选
          </button>
          <button
            className="ops-button"
            onClick={() => {
              go(1);
              filter({});
              type("");
              notify("");
            }}
          >
            重置
          </button>
        </div>
        {more && (
          <div className="mt-4 grid sm:grid-cols-2 xl:grid-cols-3 gap-3 text-sm">
            <label>
              开始日期
              <input
                type="date"
                className="ops-input mt-1"
                max={filters.end_time?.slice(0, 10)}
                value={filters.start_time || ""}
                onChange={(e) => update({ start_time: e.target.value })}
              />
            </label>
            <label>
              结束日期
              <input
                type="date"
                className="ops-input mt-1"
                min={filters.start_time}
                value={filters.end_time?.slice(0, 10) || ""}
                onChange={(e) =>
                  update({
                    end_time: e.target.value
                      ? e.target.value + " 23:59:59"
                      : "",
                  })
                }
              />
            </label>
            <label>
              操作
              <select
                className="ops-input mt-1"
                value={filters.action || ""}
                onChange={(e) =>
                  update({ action: e.target.value, category: "" })
                }
              >
                <option value="">全部操作</option>
                {Object.entries(actions).map(([k, v]) => (
                  <option value={k} key={k}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
            <label>
              业务
              <select
                className="ops-input mt-1"
                value={filters.feature || ""}
                onChange={(e) => update({ feature: e.target.value })}
              >
                <option value="">全部业务</option>
                {Object.entries(features).map(([k, v]) => (
                  <option value={k} key={k}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
            <label>
              精确房间号
              <input
                className="ops-input mt-1"
                value={filters.room_code || ""}
                onChange={(e) =>
                  update({ room_code: e.target.value.toUpperCase() })
                }
              />
            </label>
            <label>
              客户端 IP
              <input
                className="ops-input mt-1"
                value={filters.client_ip || ""}
                onChange={(e) => update({ client_ip: e.target.value })}
              />
            </label>
          </div>
        )}
        <div className="ops-heading mt-6 mb-3">
          <h3>
            <ScrollText size={17} />
            {view === "rooms" ? "房间记录" : "事件明细"}
            <span className="text-sm font-normal text-slate-500">
              {total.toLocaleString()} {view === "rooms" ? "组" : "条"}
            </span>
          </h3>
          {!!s?.count && (
            <button
              className="ops-button !text-red-700"
              disabled={clearing}
              onClick={clear}
            >
              <Trash2 size={14} />
              清空全部
            </button>
          )}
        </div>
        {view === "rooms" ? (
          <>
            <div className="audit-room audit-head">
              <span>房间号</span>
              <span>最近事件</span>
              <span>内容摘要</span>
              <span>匹配事件</span>
              <span>连接提示</span>
            </div>
            {d?.groups?.map((g) => (
              <Session key={g.id} g={g} />
            ))}
          </>
        ) : (
          <>
            <div className="event-line audit-head">
              <span>时间</span>
              <span>操作</span>
              <span>房间 / 角色 / 业务</span>
              <span>文件信息</span>
              <span>来源 IP</span>
            </div>
            {d?.logs?.map((l) => (
              <EventRow key={l.id} event={l} />
            ))}
          </>
        )}
        {d && !total && (
          <p className="ops-note text-center py-12">
            暂无匹配记录，请检查筛选条件和审计开关。
          </p>
        )}
        <Pager go={go} page={page} total={total} />
        {message && (
          <p role="status" className="ops-note mt-3">
            {message}
          </p>
        )}
      </section>
    </div>
  );
}
