"use client";
import { useState } from "react";
import { Monitor, Unplug, ArrowRightLeft } from "lucide-react";
import { dashboardApi, RoomInfo } from "@/lib/dashboard-api";
import { bytes, Refresh, useLive } from "./DashboardData";

const kinds: Record<string, string> = {
  file_transfer: "文件 / 目录",
  desktop_share: "桌面共享",
  text_transfer: "图文聊天",
};
const routes: Record<string, string> = {
  "p2p-lan": "局域网直连",
  "p2p-direct": "P2P 直连",
  "p2p-turn": "TURN 中继",
  "relay-lan": "局域网 WS",
  "relay-wan": "公网 WS",
  relay: "WS 中继",
  webrtc: "WebRTC",
};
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
export default function RoomMonitor() {
  const live = useLive(dashboardApi.getActiveRooms, 2000);
  const [query, search] = useState("");
  const [filter, setFilter] = useState("");
  const [closing, setClosing] = useState("");
  const [message, notify] = useState("");
  const rooms = live.data?.rooms || [];
  const matches = rooms.filter(
    (r) =>
      (!filter || r.kind === filter) &&
      [r.code, r.sender_ip, r.receiver_ip, routes[r.route] || ""].some((s) =>
        s.toLowerCase().includes(query.trim().toLowerCase()),
      ),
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
          {rooms.length} 个房间 · 每 2 秒更新
        </p>
        <Refresh {...live} />
      </div>
      <div className="flex gap-3 flex-wrap">
        <input
          className="ops-input flex-1 min-w-44"
          placeholder="搜索脱敏房间号、IP 或传输方式"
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
              <span className="ops-tag">{routes[r.route] || "等待建连"}</span>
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
            </div>
            <div className="my-auto max-h-56 overflow-auto space-y-3">
              {!r.transfers?.length && (
                <p className="ops-note">
                  {r.kind === "file_transfer"
                    ? "暂未收到文件进度"
                    : "实时会话无需文件进度"}
                </p>
              )}
              {r.transfers?.map((t) => (
                <div key={t.id}>
                  <div className="ops-heading">
                    <span>
                      {bytes(t.bytes)} / {bytes(t.total)}
                    </span>
                    <strong>
                      {t.done
                        ? "已完成"
                        : Date.now() - Date.parse(t.updated) > 8000
                          ? "等待更新"
                          : bytes(t.speed) + "/s"}
                    </strong>
                  </div>
                  <div className="flex items-center gap-3">
                    <progress
                      className="ops-progress min-w-0"
                      max={t.total || 1}
                      value={t.done ? t.total || 1 : t.bytes}
                    />
                    <span className="text-xs whitespace-nowrap shrink-0">
                      {t.done
                        ? 100
                        : Math.min(
                            99,
                            Math.floor((100 * t.bytes) / (t.total || 1)),
                          )}
                      %
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>
          <p className="ops-note">
            创建于 {new Date(r.created_at).toLocaleString("zh-CN")} ·{" "}
            {r.has_sender
              ? "发送方在线期间保留"
              : "到期时间 " +
                new Date(r.expires_at).toLocaleString("zh-CN")}{" "}
            · 已完成 {r.completed} 个文件
          </p>
        </section>
      ))}
      <p className="ops-note">
        连接状态来自信令服务。传输方式、进度和速度由接收端上报。关闭房间将终止服务端会话，并通知双方浏览器断开
        WebRTC。
      </p>
    </div>
  );
}
