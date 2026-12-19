"use client";
import { useState } from "react";
import { Monitor, Unplug, ArrowRightLeft } from "lucide-react";
import { dashboardApi, RoomInfo, RoomTransfer } from "@/lib/dashboard-api";
import { bytes, Refresh, useLive } from "./DashboardData";

const kinds: Record<string, string> = {
  file_transfer: "文件 / 目录",
  desktop_share: "桌面共享",
  text_transfer: "图文聊天",
};
const roomStates = {
  pending: "等待首次连接",
  reconnecting: "等待发送方重连",
  transferring: "传输中",
  waiting: "等待接收",
  idle: "空闲",
  disconnected: "接收方已断开",
};
const routes: Record<string, string> = {
  "p2p-lan": "局域网直连",
  "p2p-direct": "P2P 直连",
  "p2p-likely-lan": "P2P · 疑似局域网直连",
  "p2p-possible-hairpin": "P2P · 疑似 NAT 回环",
  "p2p-turn": "TURN 中转",
  "relay-lan": "局域网 WS 中转",
  "relay-wan": "公网 WS 中转",
  relay: "WS 中转",
  webrtc: "WebRTC",
};
const states = {
  transferring: { label: "传输中", color: "text-orange-700" },
  reconnecting: { label: "重连中", color: "text-blue-700" },
  paused: { label: "进度未更新", color: "text-slate-600" },
  failed: { label: "传输失败", color: "text-red-700" },
  completed: { label: "已完成", color: "text-emerald-700" },
};

function TransferRow({ file }: { file: RoomTransfer }) {
  const status = file.status ?? (file.done ? "completed" : "transferring");
  const { label, color } = states[status];
  const percent = file.done ? 100 : Math.min(99, (100 * file.bytes) / (file.total || 1));
  const name = file.name || "文件 " + file.id.slice(0, 6);
  return (
    <div className="min-w-0 space-y-1.5">
      <div className="flex items-center gap-2">
        <span className="truncate font-medium" title={name}>{name}</span>
        {file.resumes > 0 && (
          <span className="shrink-0 rounded bg-slate-100 px-2 py-0.5 text-xs text-slate-600">
            续传 {file.resumes} 次
          </span>
        )}
        <span className={"ml-auto shrink-0 text-xs font-semibold " + color}>{label}</span>
      </div>
      <div className="flex items-center gap-3">
        <progress
          className="ops-progress min-w-0"
          data-status={status}
          aria-label={name + " " + label}
          value={percent}
          max={100}
        />
        <span className="shrink-0 whitespace-nowrap text-xs tabular-nums">{Math.floor(percent)}%</span>
      </div>
      <div className="flex flex-wrap justify-between gap-1 text-xs tabular-nums text-slate-600">
        <span>{bytes(file.bytes)} / {bytes(file.total)}</span>
        {status === "transferring" && file.speed > 0 && <strong>{bytes(file.speed)}/s</strong>}
        {status === "paused" && <span>超过 8 秒无进度上报</span>}
      </div>
    </div>
  );
}

function Endpoint({
  label,
  ip,
  online,
}: {
  label: string;
  ip: string;
  online: boolean;
}) {
  return (
    <div className="min-w-0">
      <span className="text-xs text-slate-500">{label}</span>
      <div className="flex gap-2 items-center mt-1">
        <i
          className={
            "size-2 rounded-full " +
            (online ? "bg-emerald-500" : "bg-slate-300")
          }
        />
        {online ? "在线" : "未连接"}
      </div>
      {online && (
        <div className="font-mono text-xs text-slate-500 break-all mt-1">
          {ip}
        </div>
      )}
    </div>
  );
}
const egressLabels = { same: "同一公网出口", different: "公网出口不同", unknown: "出口未知" };

function RouteDetails({ room }: { room: RoomInfo }) {
  const { ice, egress, route } = room;
  if (!route && !egress && !ice) return null;
  return (
    <div className="col-span-3 space-y-1.5 pt-3 border-t border-slate-200 text-xs text-slate-600">
      <div className="flex flex-wrap justify-between gap-x-3 gap-y-1">
        {route && <span className="font-medium text-slate-800">{routes[route] || route}</span>}
        {egress && <span>{egressLabels[egress]}</span>}
      </div>
      {ice && (
        <div className="flex flex-wrap justify-between gap-x-3 gap-y-1">
          <span className="font-mono" title="发送方与接收方选中的 ICE 候选类型（接收方视角）">
            ICE · {ice.remote} ↔ {ice.local} {ice.protocol?.toUpperCase()}
          </span>
          {ice.rttMs != null && <span className="tabular-nums">RTT {ice.rttMs} ms</span>}
        </div>
      )}
    </div>
  );
}

export default function RoomMonitor() {
  const live = useLive(dashboardApi.getActiveRooms, 2000);
  const [query, search] = useState("");
  const [filter, setFilter] = useState("");
  const [status, setStatus] = useState("");
  const [closing, setClosing] = useState("");
  const [message, notify] = useState("");
  const rooms = live.data?.rooms || [];
  const keyword = query.trim().toLowerCase();
  const matches = rooms.filter(
    (r) =>
      (!filter || r.kind === filter) &&
      (!status || r.status === status) &&
      (!keyword ||
        [
          r.code, r.sender_ip, r.receiver_ip, routes[r.route],
          r.egress && egressLabels[r.egress], r.ice?.remote, r.ice?.local, r.ice?.protocol,
        ].some((s) => s?.toLowerCase().includes(keyword)) ||
        r.transfers?.some((file) => file.name?.toLowerCase().includes(keyword))),
  );
  async function close(r: RoomInfo) {
    if (
      !confirm(
        "关闭 " + r.code + " 房间？双方当前传输和共享将中断，原取件码失效。",
      )
    )
      return;
    setClosing(r.id);
    try {
      const res = await dashboardApi.closeRoom(r.id);
      notify(res.success ? "房间已关闭" : res.message || "关闭失败");
      await live.refresh();
    } catch {
      notify("关闭失败，请刷新后重试");
    } finally {
      setClosing("");
    }
  }
  return (
    <div className="ops-stack">
      <div className="ops-heading">
        <p className="text-sm text-slate-500">
          {rooms.length} 个房间 · 文件名和 IP 已打码 · 每 2 秒更新
        </p>
        <Refresh {...live} />
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-[minmax(0,1fr)_auto_auto]">
        <input
          className="ops-input col-span-2 sm:col-span-1"
          placeholder="搜索房间号、文件名、IP 或传输方式"
          aria-label="搜索房间"
          value={query}
          onChange={(e) => search(e.target.value)}
        />
        <select
          className="ops-input !w-auto"
          aria-label="业务类型"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        >
          <option value="">全部类型</option>
          {Object.entries(kinds).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
        <select
          className="ops-input !w-auto"
          aria-label="房间状态"
          value={status}
          onChange={(e) => setStatus(e.target.value)}
        >
          <option value="">全部状态</option>
          {Object.entries(roomStates).map(([key, label]) => (
            <option key={key} value={key}>{label}</option>
          ))}
        </select>
      </div>
      {message && (
        <p role="status" className="text-sm">
          {message}
        </p>
      )}
      {live.data && !matches.length && (
        <div className="ops-panel text-center !py-20">
          <Monitor className="mx-auto text-slate-400 mb-3" size={32} />
          <h3 className="justify-center">
            {rooms.length ? "没有匹配的房间" : "当前没有房间"}
          </h3>
          <p className="ops-note mt-2">新建房间会自动显示在这里</p>
        </div>
      )}
      {matches.map((r) => (
        <section key={r.id} className="ops-panel">
          <div className="ops-heading">
            <div className="flex items-center gap-3 flex-wrap">
              <span className="font-mono font-bold tracking-wide">
                {r.code}
              </span>
              <span className="text-sm">{kinds[r.kind]}</span>
              <span className="ops-tag">{roomStates[r.status]}</span>
            </div>
            <button
              className="ops-button !text-red-700"
              disabled={!!closing}
              onClick={() => close(r)}
            >
              <Unplug size={14} />
              关闭房间
            </button>
          </div>
          <div className="grid sm:grid-cols-2 lg:grid-cols-[1fr_1.3fr] gap-5 my-5 text-sm">
            <div className="grid grid-cols-[1fr_auto_1fr] gap-3 items-center bg-slate-50 rounded-xl p-4">
              <Endpoint label="发送方" ip={r.sender_ip} online={r.has_sender} />
              <ArrowRightLeft size={16} className="text-slate-400" />
              <Endpoint
                label="接收方"
                ip={r.receiver_ip}
                online={r.has_receiver}
              />
              <RouteDetails room={r} />
            </div>
            <div className="my-auto min-w-0 max-h-64 overflow-auto space-y-4">
              {!r.transfers?.length && (
                <p className="ops-note">
                  {r.kind === "file_transfer"
                    ? "暂无活跃传输"
                    : "实时会话无需文件进度"}
                </p>
              )}
              {r.transfers?.map((file) => (
                <TransferRow key={file.id} file={file} />
              ))}
            </div>
          </div>
          <p className="ops-note">
            创建于 {new Date(r.created_at).toLocaleString("zh-CN")} ·{" "}
            最后活动 {new Date(r.last_activity).toLocaleString("zh-CN")}{" "}
            · 已完成 {r.completed} 个文件
            {r.expires_at && (
              <> · 若未连接，将于 {new Date(r.expires_at).toLocaleString("zh-CN")} 释放</>
            )}
          </p>
        </section>
      ))}
      <p className="ops-note">
        在线以信令心跳为准。首次连接限时 60 秒。只要发送方在线，接收方可随时重新加入。仅发送方断线时保留 2 分钟。
        双方均离线或主动关闭房间时立即释放。
      </p>
    </div>
  );
}
