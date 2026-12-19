"use client";
import { DashboardSkeleton } from "@/components/dashboard/DashboardSkeleton";
import { useEffect, useState } from "react";
import { Gauge, ShieldCheck, ScrollText, Save } from "lucide-react";
import { dashboardApi } from "@/lib/dashboard-api";
import { bytes, useLive } from "@/components/dashboard/DashboardData";

type Settings = Record<string, string>;
const numeric = [
  "relay_kib_s",
  "relay_daily_mib",
  "relay_rooms",
  "ip_rpm",
  "create_rpm",
  "login_rpm",
  "audit_days",
  "audit_max_mib",
];
const keys = [...numeric, "audit_enabled", "ip_allow", "ip_deny"];
const load = (signal: AbortSignal) => dashboardApi.getStats(7, signal);
export default function Policies() {
  const [values, set] = useState<Settings>({});
  const [initial, remember] = useState<Settings>({});
  const [status, notify] = useState("");
  const [saving, busy] = useState(false);
  const [demo, readOnly] = useState(false);
  const { data, error } = useLive(load, 5000);
  const u = data?.usage;
  useEffect(() => {
    Promise.all([dashboardApi.getSiteConfig(), dashboardApi.getDemoMode()])
      .then(([r, d]) => {
        if (!r.success) throw Error();
        const v = Object.fromEntries(
          r.configs
            .filter((c) => keys.includes(c.key))
            .map((c) => [c.key, c.value]),
        );
        readOnly(d.demo_mode);
        remember(v);
        set(v);
      })
      .catch(() => notify("加载失败，请刷新重试"));
  }, []);
  function update(k: string, v: string) {
    set((prev) => ({ ...prev, [k]: v }));
    notify("");
  }
  const changed = keys.filter((k) => initial[k] !== values[k]);
  async function save() {
    const tightening = ["audit_days", "audit_max_mib"].some(
      (k) =>
        Number(values[k]) > 0 &&
        (!Number(initial[k]) || Number(values[k]) < Number(initial[k])),
    );
    if (
      tightening &&
      !confirm(
        "新的保留条件将自动删除超期或超出容量目标的最早审计记录。删除后无法恢复，确认保存？",
      )
    )
      return;
    busy(true);
    try {
      const r = await dashboardApi.updateSiteConfig(
        Object.fromEntries(changed.map((k) => [k, values[k]])),
      );
      if (!r.success) throw Error(r.message || "保存失败");
      remember(values);
      notify("策略已保存");
    } catch (e) {
      notify(e instanceof Error ? e.message : "保存失败");
    } finally {
      busy(false);
    }
  }
  function number(k: string, label: string, unit: string) {
    return (
      <label className="grid gap-2 text-sm">
        {label}
        <div className="relative">
          <input
            type="number"
            min={0}
            required
            step={1}
            max={k === "audit_days" ? 3650 : 2147483647}
            className="ops-input !pr-16"
            value={values[k] ?? ""}
            onChange={(e) => update(k, e.target.value)}
          />
          <span className="absolute right-3 top-2.5 text-xs text-slate-500">
            {unit}
          </span>
        </div>
      </label>
    );
  }
  if (!Object.keys(initial).length) return status ? <p role="alert">{status}</p> : <DashboardSkeleton layout="settings" />;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      className="ops-stack"
    >
      <fieldset disabled={saving || demo} className="ops-stack min-w-0">
        <section className="ops-panel space-y-5">
          <h3>
            <Gauge size={18} />
            WS 流量管控
          </h3>
          <div className="ops-note">
            全站 WS 消息双向合计，按转发出口计量。设置 0
            表示不限。下调并发只限制新房间，限速和配额对后续转发生效。
          </div>
          {error && <p role="alert">{error}</p>}
          {u && (
            <div className="grid sm:grid-cols-3 gap-3 rounded-xl bg-slate-50 p-4 text-sm">
              <span>
                当前带宽　<strong>{bytes(u.bps)}/s</strong>
              </span>
              <span>
                今日已用　
                <strong>{bytes(u.history.at(-1)?.ws_bytes || 0)}</strong>
              </span>
              <span>
                并发房间　<strong>{u.relays}</strong>
              </span>
            </div>
          )}
          <div className="grid sm:grid-cols-3 gap-4">
            {number("relay_kib_s", "总带宽上限", "KiB/s")}
            {number("relay_daily_mib", "每日出站配额", "MiB")}
            {number("relay_rooms", "并发中继房间上限", "间")}
          </div>
          <p className="ops-note">
            每天北京时间 00:00
            重置配额。剩余配额不足时，中继会拒绝转发并断开。过低的限速可能导致传输超时。
          </p>
        </section>
        <section className="ops-panel space-y-5">
          <h3>
            <ShieldCheck size={18} />
            IP 访问与频率
          </h3>
          <p className="ops-note">
            名单适用于前台和公共接口，不影响后台管理。每行一个 IPv4、IPv6 或
            CIDR。拒绝名单优先，允许名单留空时不限制来源。已有连接可在传输监控中关闭。
          </p>
          <div className="grid sm:grid-cols-2 gap-4">
            {[
              ["ip_allow", "允许名单"],
              ["ip_deny", "拒绝名单"],
            ].map(([k, title]) => (
              <label className="text-sm grid gap-2" key={k}>
                {title}
                <textarea
                  rows={3}
                  value={values[k] || ""}
                  className="ops-input font-mono"
                  placeholder="例如 192.168.10.0/24"
                  onChange={(e) => update(k, e.target.value)}
                />
              </label>
            ))}
          </div>
          <div className="grid sm:grid-cols-3 gap-4">
            {number("ip_rpm", "公共 API / IP", "次/分")}
            {number("create_rpm", "创建房间 / IP", "次/分")}
            {number("login_rpm", "后台登录 / IP", "次/分")}
          </div>
          <p className="ops-note">
            每自然分钟重置，0 表示不限。公共 API 包括心跳、创建房间和 WebSocket
            握手。使用反向代理时请配置 TRUSTED_PROXY_CIDRS，否则按代理地址计数。
          </p>
        </section>
        <section id="retention" className="ops-panel space-y-4">
          <h3>
            <ScrollText size={18} />
            日志策略
          </h3>
          <div className="grid sm:grid-cols-3 gap-4 items-center">
            <label className="inline-flex items-center gap-3 text-sm">
              <input
                type="checkbox"
                className="size-4 accent-[#dd532b]"
                checked={values.audit_enabled === "true"}
                onChange={(e) =>
                  update("audit_enabled", String(e.target.checked))
                }
              />
              记录审计日志
            </label>
            {number("audit_days", "保留周期", "天")}
            {number("audit_max_mib", "SQLite 容量目标", "MiB")}
          </div>
          <p className="ops-note">
            日志列表对文件名、房间号和 IP 打码，文件名最多显示 4 个字和扩展名。原始元数据保留在数据库中。时间和容量条件独立生效，填 0
            关闭对应限制。每分钟先清理超期记录，再按时间从旧到新清理，直到
            SQLite
            主库达到容量目标。账号、配置和每日统计不会被清理，可能使主库超出目标。
          </p>
        </section>
      </fieldset>
      <div className="ops-heading sticky bottom-0 rounded-xl border border-slate-200 bg-white p-3 shadow-sm">
        <p className="text-sm text-slate-600" role="status">
          {status ||
            (changed.length ? changed.length + " 项修改未保存" : "配置已同步")}
        </p>
        <div className="flex gap-2">
          <button
            className="ops-button"
            disabled={!changed.length || saving}
            type="button"
            onClick={() => {
              set(initial);
              notify("");
            }}
          >
            撤销
          </button>
          <button
            className="ops-button ops-primary"
            disabled={saving || !changed.length || demo}
          >
            <Save size={15} />
            {saving ? "保存中" : "保存策略"}
          </button>
        </div>
      </div>
    </form>
  );
}
