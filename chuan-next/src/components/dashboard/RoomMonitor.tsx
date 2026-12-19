"use client";
import { DashboardSkeleton } from "@/components/dashboard/DashboardSkeleton";
import { useState } from "react";
import { Monitor, Unplug, ChevronRight, Search } from "lucide-react";
import { dashboardApi, RoomInfo, RoomTransfer } from "@/lib/dashboard-api";
import styles from "./RoomMonitor.module.css";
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
const issues: Record<string, string> = {
  "send-timeout": "发送队列超时",
  "ack-timeout": "等待接收方确认超时",
  "signal-disconnected": "信令连接中断",
  integrity: "文件完整性校验失败",
  "retry-limit": "同一断点多次重试，已暂停自动续传",
  "sender-abort": "发送方中止传输",
  "receive-failed": "接收处理失败",
  "recovery-failed": "自动续传失败",
};
const states = {
  transferring: { label: "传输中", color: "text-orange-700" },
  reconnecting: { label: "重连中", color: "text-blue-700" },
  paused: { label: "进度未更新", color: "text-slate-600" },
  failed: { label: "传输失败", color: "text-red-700" },
  completed: { label: "已完成", color: "text-emerald-700" },
};

function progressPercent(file: RoomTransfer) {
  return file.done ? 100 : Math.min(99, Math.floor((100 * file.bytes) / (file.total || 1)));
}

function FileProgress({
  file,
  additional = 0,
  detailed = false,
}: {
  file: RoomTransfer;
  additional?: number;
  detailed?: boolean;
}) {
  const status = file.status ?? (file.done ? "completed" : "transferring");
  const { label, color } = states[status];
  const percent = progressPercent(file);
  const name = file.name || "文件 " + file.id.slice(0, 6);
  const speed = status === "transferring" && file.speed > 0 ? bytes(file.speed) + "/s" : "";
  return (
    <span className={styles.transfer}>
      <span className="flex items-center gap-1.5">
        <span className="truncate" title={name}>
          {name}
        </span>
        {additional > 0 && <span className="shrink-0 text-slate-500">+{additional}</span>}
        {detailed && file.resumes > 0 && (
          <span className="shrink-0 text-slate-500">续传 {file.resumes} 次</span>
        )}
        <span className={"ml-auto shrink-0 font-medium " + color}>{speed || label}</span>
      </span>
      <span className="flex flex-wrap items-center gap-x-2 text-slate-600">
        {detailed && (
          <span>
            {bytes(file.bytes)} / {bytes(file.total)}
          </span>
        )}
        <progress
          className="ops-progress min-w-12 flex-1 !h-1.5"
          data-status={status}
          value={percent}
          max={100}
          aria-label={name + " " + label}
        />
        <span className="shrink-0">{percent}%</span>
      </span>
      {detailed && file.lastIssue && issues[file.lastIssue] && (
        <span className="text-amber-800">最近异常 · {issues[file.lastIssue]}</span>
      )}
      {detailed && status === "paused" && <span>超过 8 秒无进度上报</span>}
    </span>
  );
}

const egressLabels = { same: "同一公网出口", different: "公网出口不同", unknown: "出口未知" };
const activityTime = new Intl.DateTimeFormat("zh-CN", { timeStyle: "medium", hour12: false });

function Endpoint({ label, ip, online }: { label: string; ip: string; online: boolean }) {
  const text = online ? ip || "在线" : "未连接";
  return (
    <span className="flex items-center gap-1.5" title={label + "方 " + text}>
      <span className={"size-1.5 shrink-0 rounded-full " + (online ? "bg-emerald-500" : "bg-slate-300")} />
      <span className="text-slate-500">{label}</span>
      <span className="truncate font-mono">{text}</span>
    </span>
  );
}

function TransferSummary({ room }: { room: RoomInfo }) {
  const files = room.transfers;
  if (!files?.length) {
    return (
      <span className={styles.quiet}>
        {room.kind !== "file_transfer"
          ? "实时会话"
          : room.completed
            ? `已完成 ${room.completed} 个文件`
            : "暂无传输"}
      </span>
    );
  }
  // A recently completed file can remain visible while the next one is transferring.
  const file = files.find((f) => f.status === "transferring") ?? files.find((f) => !f.done) ?? files[0];
  return <FileProgress file={file} additional={files.length - 1} />;
}

function RoomDetails({ room }: { room: RoomInfo }) {
  const { ice, egress, transfers } = room;
  return (
    <div className={styles.details}>
      <div className="space-y-1.5 text-xs leading-5 text-slate-600">
        <p>
          发送方　{room.has_sender ? room.sender_ip || "在线" : "未连接"}　 接收方　
          {room.has_receiver ? room.receiver_ip || "在线" : "未连接"}
        </p>
        <p>
          {routes[room.route] || room.route || "线路待确认"}　{egress && egressLabels[egress]}
        </p>
        {ice && (
          <p>
            ICE　{ice.remote} ↔ {ice.local} {ice.protocol?.toUpperCase()}
            {ice.rttMs != null && <span>　RTT {ice.rttMs} ms</span>}
          </p>
        )}
        <p>
          创建于 {new Date(room.created_at).toLocaleString("zh-CN")}　最后活动{" "}
          {new Date(room.last_activity).toLocaleString("zh-CN")}
        </p>
        {room.expires_at && <p>若未连接，将于 {new Date(room.expires_at).toLocaleString("zh-CN")} 释放</p>}
      </div>
      {room.kind === "file_transfer" && (
        <div className="min-w-0 space-y-2 text-xs">
          <p className="text-xs text-slate-600">已完成 {room.completed} 个文件</p>
          {!!transfers?.length && (
            <div className="grid max-h-64 gap-2 overflow-auto pr-1">
              {transfers.map((file) => (
                <FileProgress key={file.id} file={file} detailed />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function RoomRow({ room, closing, onClose }: { room: RoomInfo; closing: boolean; onClose?: () => void }) {
  const [open, setOpen] = useState(false);
  const route = routes[room.route] || room.route;
  const rtt = room.ice?.rttMs;
  return (
    <li>
      <div className={styles.row}>
        <button className={styles.summary} aria-expanded={open} onClick={() => setOpen(!open)}>
          <span className={styles.identity}>
            <ChevronRight size={15} className={open ? "rotate-90 text-orange-700" : "text-slate-400"} />
            <span className="font-mono text-sm font-bold tracking-wide">{room.code}</span>
            <span className="text-slate-500">{kinds[room.kind] || room.kind}</span>
          </span>
          <span className={styles.status} data-state={room.status}>
            {roomStates[room.status]}
          </span>
          <span className={styles.endpoints}>
            <Endpoint label="发" ip={room.sender_ip} online={room.has_sender} />
            <Endpoint label="收" ip={room.receiver_ip} online={room.has_receiver} />
          </span>
          <span className={styles.path} data-empty={!route && !room.egress}>
            <span className="truncate" title={route}>
              {route || "—"}
            </span>
            <span className="truncate text-slate-500">
              {rtt != null ? "RTT " + rtt + " ms" : room.egress && egressLabels[room.egress]}
            </span>
          </span>
          <TransferSummary room={room} />
          <span className={styles.time}>{activityTime.format(new Date(room.last_activity))}</span>
        </button>
        {onClose && (
          <button
            className={styles.close}
            disabled={closing}
            onClick={onClose}
            title="关闭房间"
            aria-label={"关闭房间 " + room.code}
          >
            <Unplug size={15} />
            <span>关闭</span>
          </button>
        )}
      </div>
      {open && <RoomDetails room={room} />}
    </li>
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
  const canClose = live.data?.can_close === true;
  const keyword = query.trim().toLowerCase();
  const matches = rooms.filter(
    (r) =>
      (!filter || r.kind === filter) &&
      (!status || r.status === status) &&
      (!keyword ||
        [
          r.code,
          r.sender_ip,
          r.receiver_ip,
          routes[r.route],
          r.egress && egressLabels[r.egress],
          r.ice?.remote,
          r.ice?.local,
          r.ice?.protocol,
        ].some((s) => s?.toLowerCase().includes(keyword)) ||
        r.transfers?.some((file) => file.name?.toLowerCase().includes(keyword))),
  );
  async function close(r: RoomInfo) {
    if (!confirm("关闭 " + r.code + " 房间？双方当前传输和共享将中断，原取件码失效。")) return;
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
  if (!live.data && !live.error) return <DashboardSkeleton />;
  return (
    <div className={styles.monitor}>
      <div className={styles.toolbar}>
        <label className="relative min-w-0">
          <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
          <input
            type="search"
            className="ops-input !pl-9"
            placeholder="搜索房间、文件、IP 或线路"
            aria-label="搜索房间"
            value={query}
            onChange={(e) => search(e.target.value)}
          />
        </label>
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
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </select>
        <Refresh {...live} />
      </div>
      <div className={styles.stats}>
        <span>
          房间{" "}
          <b>
            {matches.length}
            {matches.length !== rooms.length && " / " + rooms.length}
          </b>
        </span>
        <span>
          传输中{" "}
          <b className="text-orange-700">{matches.filter((r) => r.status === "transferring").length}</b>
        </span>
        <span>
          双方在线 <b>{matches.filter((r) => r.has_sender && r.has_receiver).length}</b>
        </span>
        <span className="ml-auto">每 2 秒更新</span>
      </div>
      {live.data && !canClose && (
        <p className="mb-2 text-xs text-slate-600">当前仅可查看传输状态，无法从后台关闭房间。</p>
      )}
      {message && (
        <p role="status" className="text-sm">
          {message}
        </p>
      )}
      {live.data && !matches.length && (
        <div className="ops-panel text-center !py-20">
          <Monitor className="mx-auto text-slate-400 mb-3" size={32} />
          <h3 className="justify-center">{rooms.length ? "没有匹配的房间" : "当前没有房间"}</h3>
          <p className="ops-note mt-2">新建房间会自动显示在这里</p>
        </div>
      )}
      {!!matches.length && (
        <div className={styles.list} data-read-only={!canClose}>
          <div className={styles.heading} aria-hidden="true">
            <div className={styles.columns}>
              <span className="pl-5">房间 / 类型</span>
              <span>状态</span>
              <span>发送方 / 接收方</span>
              <span>传输线路</span>
              <span>文件进度</span>
              <span className={styles.time}>最后活动</span>
            </div>
            {canClose && <span className="text-center">操作</span>}
          </div>
          <ul>
            {matches.map((r) => (
              <RoomRow key={r.id} room={r} closing={!!closing} onClose={canClose ? () => close(r) : undefined} />
            ))}
          </ul>
        </div>
      )}
      <details className="ops-note mt-3">
        <summary className="w-fit cursor-pointer">监控说明</summary>
        房间号、文件名和 IP 已打码。展开房间可查看线路、时间及所有文件进度。 在线以信令心跳为准。首次连接限时
        60 秒。只要发送方在线，接收方可随时重新加入。仅发送方断线时保留 2 分钟。
        双方均离线或主动关闭房间时立即释放。
      </details>
    </div>
  );
}
