"use client";

import React, { useEffect, useState, useCallback } from "react";
import {
  Upload,
  MessageSquare,
  Monitor,
  Mic,
  RefreshCw,
  Wifi,
  Users,
  Save,
  Settings,
  Shield,
  Globe,
  Plus,
  Trash2,
  FileSearch,
} from "lucide-react";
import { dashboardApi, Feature } from "@/lib/dashboard-api";
import { useToast } from "@/components/ui/toast-simple";

// === 子标签类型 ===
type ConfigTab = "features" | "relay" | "ice" | "security" | "wechat" | "audit";

// === 图标/颜色映射 ===
const featureIcons: Record<string, React.ReactNode> = {
  file_transfer: <Upload className="w-5 h-5" />,
  text_transfer: <MessageSquare className="w-5 h-5" />,
  desktop_share: <Monitor className="w-5 h-5" />,
  voice_chat: <Mic className="w-5 h-5" />,
};

const featureColors: Record<string, { bg: string; text: string }> = {
  file_transfer: { bg: "bg-blue-50", text: "text-blue-600" },
  text_transfer: { bg: "bg-teal-50", text: "text-teal-600" },
  desktop_share: { bg: "bg-green-50", text: "text-green-600" },
  voice_chat: { bg: "bg-orange-50", text: "text-orange-600" },
};

// === Toggle 开关组件 ===
function Toggle({
  checked,
  onChange,
  disabled,
}: {
  checked: boolean;
  onChange: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      onClick={onChange}
      disabled={disabled}
      className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors flex-shrink-0 ${
        checked ? "bg-blue-600" : "bg-slate-300"
      } ${disabled ? "opacity-50 cursor-not-allowed" : "cursor-pointer"}`}
    >
      <span
        className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${
          checked ? "translate-x-6" : "translate-x-1"
        }`}
      />
    </button>
  );
}

// === 主组件 ===
export default function FeatureManagement({ demoMode = false }: { demoMode?: boolean }) {
  const { showToast } = useToast();
  const [tab, setTab] = useState<ConfigTab>("features");
  const [features, setFeatures] = useState<Feature[]>([]);
  const [config, setConfig] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [updating, setUpdating] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [configDirty, setConfigDirty] = useState(false);

  const fetchAll = useCallback(async () => {
    try {
      const [featRes, configRes] = await Promise.all([
        dashboardApi.getFeatures(),
        dashboardApi.getSiteConfig(),
      ]);
      if (featRes.success) setFeatures(featRes.features);
      if (configRes.success) {
        const m: Record<string, string> = {};
        configRes.configs.forEach((c: { key: string; value: string }) => (m[c.key] = c.value));
        setConfig(m);
      }
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchAll();
  }, [fetchAll]);

  const toggleFeature = async (key: string, currentEnabled: boolean) => {
    if (demoMode) { showToast("当前为演示环境，不允许修改配置", "info"); return; }
    setUpdating(key);
    try {
      const res = await dashboardApi.updateFeature(key, !currentEnabled);
      if (res.success) {
        setFeatures((prev) =>
          prev.map((f) =>
            f.key === key ? { ...f, enabled: !currentEnabled } : f
          )
        );
      } else {
        showToast(res.message || "修改失败", "error");
      }
    } catch (error) {
      if (error instanceof Error) {
        showToast(error.message, "error");
      } else {
        showToast("修改失败", "error");
      }
    } finally {
      setUpdating(null);
    }
  };

  const updateConfig = (key: string, value: string) => {
    setConfig((prev) => ({ ...prev, [key]: value }));
    setConfigDirty(true);
  };

  const toggleConfig = (key: string) => {
    const current = config[key];
    updateConfig(key, current === "true" ? "false" : "true");
  };

  const saveConfig = async () => {
    if (demoMode) { showToast("当前为演示环境，不允许修改配置", "info"); return; }
    setSaving(true);
    try {
      const res = await dashboardApi.updateSiteConfig(config);
      if (res.success) {
        setConfigDirty(false);
        showToast("配置保存成功", "success");
      } else {
        showToast(res.message || "保存失败", "error");
      }
    } catch (error) {
      if (error instanceof Error) {
        showToast(error.message, "error");
      } else {
        showToast("保存失败", "error");
      }
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="space-y-4">
        {[...Array(4)].map((_, i) => (
          <div
            key={i}
            className="bg-white rounded-xl border border-slate-200/60 p-5 animate-pulse"
          >
            <div className="flex items-center gap-4">
              <div className="w-12 h-12 bg-slate-200 rounded-xl" />
              <div className="flex-1">
                <div className="h-4 bg-slate-200 rounded w-24 mb-2" />
                <div className="h-3 bg-slate-200 rounded w-48" />
              </div>
            </div>
          </div>
        ))}
      </div>
    );
  }

  const tabs: { key: ConfigTab; label: string; icon: React.ReactNode }[] = [
    { key: "features", label: "功能开关", icon: <Settings className="w-4 h-4" /> },
    { key: "relay", label: "中继设置", icon: <Wifi className="w-4 h-4" /> },
    { key: "ice", label: "ICE 服务器", icon: <Globe className="w-4 h-4" /> },
    { key: "security", label: "安全设置", icon: <Shield className="w-4 h-4" /> },
    { key: "audit", label: "运行日志", icon: <FileSearch className="w-4 h-4" /> },
    { key: "wechat", label: "微信群配置", icon: <Users className="w-4 h-4" /> },
  ];

  return (
    <div className="space-y-4">
      {/* 子标签导航 */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-1 bg-slate-100/80 rounded-xl p-1 border border-slate-200/50">
          {tabs.map((t) => (
            <button
              key={t.key}
              onClick={() => setTab(t.key)}
              className={`inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg transition-all duration-200 ${
                tab === t.key
                  ? "bg-white text-slate-800 shadow-sm ring-1 ring-slate-200/50"
                  : "text-slate-500 hover:text-slate-700 hover:bg-white/50"
              }`}
            >
              <span className={tab === t.key ? "text-blue-600" : ""}>{t.icon}</span>
              {t.label}
            </button>
          ))}
        </div>
        <button
          onClick={fetchAll}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs text-slate-500 hover:text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 transition-colors"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          刷新
        </button>
      </div>

      {/* 功能开关 */}
      {tab === "features" && (
        <div className="space-y-3">
          <p className="text-sm text-slate-500">
            管理前端各功能模块的显示与启用状态
          </p>
          {features.map((feature) => {
            const colors = featureColors[feature.key] || {
              bg: "bg-slate-50",
              text: "text-slate-600",
            };
            const icon = featureIcons[feature.key] || (
              <Monitor className="w-5 h-5" />
            );
            return (
              <div
                key={feature.key}
                className="bg-white rounded-xl border border-slate-200/60 p-5 hover:shadow-md transition-shadow"
              >
                <div className="flex items-center gap-4">
                  <div
                    className={`w-12 h-12 rounded-xl ${colors.bg} flex items-center justify-center ${colors.text} flex-shrink-0`}
                  >
                    {icon}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <h3 className="text-sm font-semibold text-slate-800">
                        {feature.name}
                      </h3>
                      <span
                        className={`inline-flex items-center px-2 py-0.5 text-xs rounded-full ${
                          feature.enabled
                            ? "bg-green-50 text-green-600"
                            : "bg-slate-100 text-slate-500"
                        }`}
                      >
                        {feature.enabled ? "已启用" : "已禁用"}
                      </span>
                    </div>
                    <p className="text-xs text-slate-500 mt-0.5">
                      {feature.description}
                    </p>
                  </div>
                  <Toggle
                    checked={feature.enabled}
                    onChange={() => toggleFeature(feature.key, feature.enabled)}
                    disabled={updating === feature.key}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* 中继设置 */}
      {tab === "relay" && (
        <div className="space-y-4">
          <p className="text-sm text-slate-500">
            配置 WebSocket 中继服务，当 WebRTC P2P 连接失败时自动降级
          </p>

          {/* 中继服务总开关 */}
          <div className="bg-white rounded-xl border border-slate-200/60 p-5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-lg bg-blue-50 flex items-center justify-center text-blue-600">
                  <Wifi className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-sm font-semibold text-slate-800">
                    中继服务
                  </h3>
                  <p className="text-xs text-slate-500">
                    WebSocket 中继服务总开关
                  </p>
                </div>
              </div>
              <Toggle
                checked={config.relay_enabled === "true"}
                onChange={() => toggleConfig("relay_enabled")}
              />
            </div>
            {/* 总开关关闭时的行为说明 */}
            {config.relay_enabled !== "true" && (
              <div className="mt-3 ml-13 px-3 py-2 bg-red-50 border border-red-100 rounded-lg">
                <p className="text-xs text-red-600">
                  总开关关闭后，前端 P2P 连接失败时将<strong>完全无法</strong>通过 WS 中继传输数据，用户会收到弹窗提示需要检查网络或配置 STUN/TURN。
                </p>
              </div>
            )}
          </div>

          {/* 自动降级 */}
          <div className={`bg-white rounded-xl border border-slate-200/60 p-5 transition-opacity ${config.relay_enabled !== "true" ? "opacity-50 pointer-events-none" : ""}`}>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-lg bg-indigo-50 flex items-center justify-center text-indigo-600">
                  <RefreshCw className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-sm font-semibold text-slate-800">
                    自动 WS 降级
                  </h3>
                  <p className="text-xs text-slate-500">
                    文件/文本传输支持自动 WebSocket 降级
                  </p>
                </div>
              </div>
              <Toggle
                checked={config.relay_auto_fallback === "true"}
                onChange={() => toggleConfig("relay_auto_fallback")}
                disabled={config.relay_enabled !== "true"}
              />
            </div>
            {/* 自动降级关闭时的行为说明 */}
            {config.relay_enabled === "true" && config.relay_auto_fallback !== "true" && (
              <div className="mt-3 ml-13 px-3 py-2 bg-amber-50 border border-amber-100 rounded-lg">
                <p className="text-xs text-amber-700">
                  关闭自动降级后，P2P 失败时前端会弹窗提示用户「将通过 WS 中转数据」，需要用户手动确认后才降级。
                </p>
              </div>
            )}
            {config.relay_enabled === "true" && config.relay_auto_fallback === "true" && (
              <div className="mt-3 ml-13 px-3 py-2 bg-green-50 border border-green-100 rounded-lg">
                <p className="text-xs text-green-700">
                  开启自动降级后，P2P 失败时前端将<strong>自动</strong>切换到 WS 中继传输，用户无感知。
                </p>
              </div>
            )}
          </div>

          {/* 降级最大文件大小 */}
          <div className={`bg-white rounded-xl border border-slate-200/60 p-5 transition-opacity ${config.relay_enabled !== "true" ? "opacity-50 pointer-events-none" : ""}`}>
            <div className="flex items-center gap-3 mb-3">
              <div className="w-10 h-10 rounded-lg bg-amber-50 flex items-center justify-center text-amber-600">
                <Upload className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-sm font-semibold text-slate-800">
                  降级传输最大文件大小
                </h3>
                <p className="text-xs text-slate-500">
                  WS 降级时单文件大小上限，0 表示不限制
                </p>
              </div>
            </div>
            <div className="flex items-center gap-3 ml-13">
              <input
                type="number"
                min="0"
                value={config.relay_max_file_size || "0"}
                onChange={(e) =>
                  updateConfig("relay_max_file_size", e.target.value)
                }
                disabled={config.relay_enabled !== "true"}
                className="w-32 px-3 py-2 text-sm border border-slate-200 rounded-lg bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-400 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
              />
              <span className="text-sm text-slate-500">MB</span>
            </div>
          </div>

          {/* 当前生效状态总结 */}
          <div className="bg-slate-50 rounded-xl border border-slate-200/60 p-4">
            <h4 className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-2">当前行为预览</h4>
            {config.relay_enabled !== "true" ? (
              <p className="text-sm text-slate-700">
                🚫 P2P 失败时 → <strong className="text-red-600">完全阻止 WS 传输</strong>，提示用户检查网络或联系管理员
              </p>
            ) : config.relay_auto_fallback !== "true" ? (
              <p className="text-sm text-slate-700">
                ⚠️ P2P 失败时 → <strong className="text-amber-600">弹窗确认</strong> 后通过 WS 中继传输
              </p>
            ) : (
              <p className="text-sm text-slate-700">
                ✅ P2P 失败时 → <strong className="text-green-600">自动切换</strong> WS 中继传输（用户无感知）
              </p>
            )}
          </div>

          {/* 保存按钮 */}
          <SaveButton saving={saving} dirty={configDirty} onSave={saveConfig} />
        </div>
      )}

      {/* ICE 服务器管理 */}
      {tab === "ice" && (
        <IceServersPanel config={config} updateConfig={updateConfig} configDirty={configDirty} saving={saving} saveConfig={saveConfig} />
      )}

      {/* 安全设置 */}
      {tab === "security" && (
        <SecurityPanel config={config} updateConfig={updateConfig} toggleConfig={toggleConfig} configDirty={configDirty} saving={saving} saveConfig={saveConfig} />
      )}

      {/* 微信群配置 */}
      {tab === "wechat" && (
        <div className="space-y-4">
          <p className="text-sm text-slate-500">
            配置首页微信群 Tab 的显示内容
          </p>

          {/* 微信群开关 */}
          <div className="bg-white rounded-xl border border-slate-200/60 p-5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-lg bg-green-50 flex items-center justify-center text-green-600">
                  <Users className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-sm font-semibold text-slate-800">
                    显示微信群
                  </h3>
                  <p className="text-xs text-slate-500">
                    是否在首页显示微信群 Tab
                  </p>
                </div>
              </div>
              <Toggle
                checked={config.wechat_enabled === "true"}
                onChange={() => toggleConfig("wechat_enabled")}
              />
            </div>
          </div>

          {/* 标题 */}
          <ConfigInput
            label="标题"
            value={config.wechat_title || ""}
            onChange={(v) => updateConfig("wechat_title", v)}
            placeholder="加入微信交流群"
          />

          {/* 副标题 */}
          <ConfigInput
            label="副标题"
            value={config.wechat_subtitle || ""}
            onChange={(v) => updateConfig("wechat_subtitle", v)}
            placeholder="佬们有意见/建议/bug反馈..."
            multiline
          />

          {/* 二维码 URL */}
          <ConfigInput
            label="二维码图片 URL"
            value={config.wechat_qr_url || ""}
            onChange={(v) => updateConfig("wechat_qr_url", v)}
            placeholder="https://..."
          />

          {/* 二维码预览 */}
          {config.wechat_qr_url && (
            <div className="bg-white rounded-xl border border-slate-200/60 p-5">
              <h4 className="text-xs font-medium text-slate-500 mb-3">
                二维码预览
              </h4>
              <div className="flex justify-center">
                <img
                  src={config.wechat_qr_url}
                  alt="微信群二维码预览"
                  className="w-40 h-40 rounded-lg border border-slate-200 object-cover"
                  onError={(e) => {
                    (e.target as HTMLImageElement).style.display = "none";
                  }}
                />
              </div>
            </div>
          )}

          {/* 保存按钮 */}
          <SaveButton saving={saving} dirty={configDirty} onSave={saveConfig} />
        </div>
      )}

      {/* 运行日志 */}
      {tab === "audit" && (
        <div className="space-y-4">
          <p className="text-sm text-slate-500">
            启用后将记录每次连接的 IP 地址、时间、使用功能等元数据
          </p>

          {/* 审计开关 */}
          <div className="bg-white rounded-xl border border-slate-200/60 p-5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-lg bg-blue-50 flex items-center justify-center text-blue-600">
                  <FileSearch className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-sm font-semibold text-slate-800">
                    运行日志
                  </h3>
                  <p className="text-xs text-slate-500">
                    记录连接 IP、时间、功能类型、传输文件名和大小（不记录内容）
                  </p>
                </div>
              </div>
              <Toggle
                checked={config.audit_enabled === "true"}
                onChange={() => toggleConfig("audit_enabled")}
              />
            </div>
            {config.audit_enabled === "true" && (
              <div className="mt-3 ml-13 px-3 py-2 bg-blue-50 border border-blue-100 rounded-lg">
                <p className="text-xs text-blue-700">
                  运行日志已启用，每次 WebRTC/WS 中继连接将自动记录元数据。可在左侧「运行日志」页面查看。
                </p>
              </div>
            )}
          </div>

          {/* 保存按钮 */}
          <SaveButton saving={saving} dirty={configDirty} onSave={saveConfig} />
        </div>
      )}
    </div>
  );
}

// === 辅助组件 ===

function ConfigInput({
  label,
  value,
  onChange,
  placeholder,
  multiline,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  multiline?: boolean;
}) {
  return (
    <div className="bg-white rounded-xl border border-slate-200/60 p-5">
      <label className="block text-sm font-medium text-slate-700 mb-2">
        {label}
      </label>
      {multiline ? (
        <textarea
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          rows={3}
          className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-400 transition-all resize-none"
        />
      ) : (
        <input
          type="text"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-400 transition-all"
        />
      )}
    </div>
  );
}

function SaveButton({
  saving,
  dirty,
  onSave,
}: {
  saving: boolean;
  dirty: boolean;
  onSave: () => void;
}) {
  return (
    <div className="flex justify-end">
      <button
        onClick={onSave}
        disabled={saving || !dirty}
        className={`inline-flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg transition-all ${
          dirty
            ? "bg-blue-600 text-white hover:bg-blue-700 shadow-sm"
            : "bg-slate-100 text-slate-400 cursor-not-allowed"
        } ${saving ? "opacity-50 cursor-not-allowed" : ""}`}
      >
        <Save className="w-4 h-4" />
        {saving ? "保存中..." : "保存配置"}
      </button>
    </div>
  );
}

// === ICE 服务器管理面板 ===

interface IceServer {
  urls: string;
  type: string;
  username?: string;
  credential?: string;
}

function IceServersPanel({
  config,
  updateConfig,
  configDirty,
  saving,
  saveConfig,
}: {
  config: Record<string, string>;
  updateConfig: (key: string, value: string) => void;
  configDirty: boolean;
  saving: boolean;
  saveConfig: () => void;
}) {
  const [servers, setServers] = useState<IceServer[]>([]);
  const [newUrl, setNewUrl] = useState("");
  const [newType, setNewType] = useState<"stun" | "turn">("stun");
  const [newUsername, setNewUsername] = useState("");
  const [newCredential, setNewCredential] = useState("");

  // 解析现有配置
  useEffect(() => {
    try {
      const parsed = JSON.parse(config.ice_servers || "[]");
      setServers(Array.isArray(parsed) ? parsed : []);
    } catch {
      setServers([]);
    }
  }, [config.ice_servers]);

  // 同步到 config
  const syncServers = (newServers: IceServer[]) => {
    setServers(newServers);
    updateConfig("ice_servers", JSON.stringify(newServers));
  };

  const addServer = () => {
    if (!newUrl.trim()) return;
    const server: IceServer = { urls: newUrl.trim(), type: newType };
    if (newType === "turn") {
      if (newUsername.trim()) server.username = newUsername.trim();
      if (newCredential.trim()) server.credential = newCredential.trim();
    }
    syncServers([...servers, server]);
    setNewUrl("");
    setNewUsername("");
    setNewCredential("");
  };

  const removeServer = (index: number) => {
    syncServers(servers.filter((_, i) => i !== index));
  };

  return (
    <div className="space-y-4">
      <p className="text-sm text-slate-500">
        配置默认的 STUN/TURN 服务器列表，前端每次加载时会自动获取此配置。用户也可以在本地添加自定义服务器。
      </p>

      {/* 现有服务器列表 */}
      <div className="space-y-2">
        {servers.map((server, index) => (
          <div
            key={index}
            className="bg-white rounded-xl border border-slate-200/60 p-4 flex items-center justify-between"
          >
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2">
                <span
                  className={`inline-flex items-center px-2 py-0.5 text-xs rounded-full font-medium ${
                    server.type === "turn"
                      ? "bg-orange-50 text-orange-600"
                      : "bg-blue-50 text-blue-600"
                  }`}
                >
                  {server.type?.toUpperCase() || "STUN"}
                </span>
                <span className="text-sm font-mono text-slate-700 truncate">
                  {server.urls}
                </span>
              </div>
              {server.username && (
                <p className="text-xs text-slate-400 mt-1 ml-14">
                  用户: {server.username}
                </p>
              )}
            </div>
            <button
              onClick={() => removeServer(index)}
              className="ml-3 p-1.5 text-slate-400 hover:text-red-500 hover:bg-red-50 rounded-lg transition-colors flex-shrink-0"
            >
              <Trash2 className="w-4 h-4" />
            </button>
          </div>
        ))}
        {servers.length === 0 && (
          <div className="bg-slate-50 rounded-xl border border-slate-200/60 p-6 text-center">
            <Globe className="w-8 h-8 text-slate-300 mx-auto mb-2" />
            <p className="text-sm text-slate-400">暂无 ICE 服务器配置</p>
          </div>
        )}
      </div>

      {/* 添加新服务器 */}
      <div className="bg-white rounded-xl border border-slate-200/60 p-5 space-y-3">
        <h4 className="text-sm font-semibold text-slate-700 flex items-center gap-2">
          <Plus className="w-4 h-4" />
          添加服务器
        </h4>
        <div className="flex items-center gap-2">
          <select
            value={newType}
            onChange={(e) => setNewType(e.target.value as "stun" | "turn")}
            className="px-3 py-2 text-sm border border-slate-200 rounded-lg bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-400"
          >
            <option value="stun">STUN</option>
            <option value="turn">TURN</option>
          </select>
          <input
            type="text"
            value={newUrl}
            onChange={(e) => setNewUrl(e.target.value)}
            placeholder={newType === "stun" ? "stun:stun.example.com:3478" : "turn:turn.example.com:3478"}
            className="flex-1 px-3 py-2 text-sm border border-slate-200 rounded-lg bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-400 font-mono"
          />
        </div>
        {newType === "turn" && (
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={newUsername}
              onChange={(e) => setNewUsername(e.target.value)}
              placeholder="用户名"
              className="flex-1 px-3 py-2 text-sm border border-slate-200 rounded-lg bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-400"
            />
            <input
              type="password"
              value={newCredential}
              onChange={(e) => setNewCredential(e.target.value)}
              placeholder="密码"
              autoComplete="off"
              className="flex-1 px-3 py-2 text-sm border border-slate-200 rounded-lg bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-400"
            />
          </div>
        )}
        <button
          onClick={addServer}
          disabled={!newUrl.trim()}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-sm font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <Plus className="w-3.5 h-3.5" />
          添加
        </button>
      </div>

      {/* 说明 */}
      <div className="bg-slate-50 rounded-xl border border-slate-200/60 p-4">
        <h4 className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-2">
          说明
        </h4>
        <ul className="text-sm text-slate-600 space-y-1 list-disc list-inside">
          <li>STUN 服务器用于 NAT 穿透发现公网地址，通常免费</li>
          <li>TURN 服务器用于 P2P 直连失败时的数据中继，需要自行部署</li>
          <li>此配置为全局默认，用户可在本地额外添加自定义服务器</li>
        </ul>
      </div>

      {/* 保存按钮 */}
      <SaveButton saving={saving} dirty={configDirty} onSave={saveConfig} />
    </div>
  );
}

// === 安全设置面板 ===

function SecurityPanel({
  config,
  updateConfig,
  toggleConfig,
  configDirty,
  saving,
  saveConfig,
}: {
  config: Record<string, string>;
  updateConfig: (key: string, value: string) => void;
  toggleConfig: (key: string) => void;
  configDirty: boolean;
  saving: boolean;
  saveConfig: () => void;
}) {
  const enabled = config.security_password_enabled === "true";

  return (
    <div className="space-y-4">
      <p className="text-sm text-slate-500">
        管理房间创建的安全策略，启用后用户需要输入密码才能创建传输房间
      </p>

      <div className="bg-amber-50 border border-amber-200 rounded-xl p-4">
        <p className="text-sm text-amber-700">
          🔐 建议 NAS / 家庭网络等自用场景开启密码验证，避免公网暴露后被未授权创建房间或占用带宽。
        </p>
      </div>

      {/* 总开关 */}
      <div className="bg-white rounded-xl border border-slate-200/60 p-5">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-lg bg-red-50 flex items-center justify-center text-red-600">
              <Shield className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-slate-800">
                密码验证
              </h3>
              <p className="text-xs text-slate-500">
                创建房间时需要输入密码验证身份
              </p>
            </div>
          </div>
          <Toggle
            checked={enabled}
            onChange={() => toggleConfig("security_password_enabled")}
          />
        </div>
        {!enabled && (
          <div className="mt-3 ml-13 px-3 py-2 bg-green-50 border border-green-100 rounded-lg">
            <p className="text-xs text-green-700">
              当前未启用密码验证，任何人都可以自由创建传输房间。
            </p>
          </div>
        )}
      </div>

      {/* 全局密码 */}
      <div
        className={`bg-white rounded-xl border border-slate-200/60 p-5 transition-opacity ${
          !enabled ? "opacity-50 pointer-events-none" : ""
        }`}
      >
        <div className="flex items-center gap-3 mb-3">
          <div className="w-10 h-10 rounded-lg bg-amber-50 flex items-center justify-center text-amber-600">
            <Shield className="w-5 h-5" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-slate-800">全局密码</h3>
            <p className="text-xs text-slate-500">
              对所有类型的房间创建生效，各类型单独密码优先级更高
            </p>
          </div>
        </div>
        <input
          type="text"
          value={config.security_password_global || ""}
          onChange={(e) =>
            updateConfig("security_password_global", e.target.value)
          }
          placeholder="留空则不限制"
          disabled={!enabled}
          autoComplete="off"
          className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-400 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
        />
      </div>

      {/* 各类型单独密码 */}
      <div
        className={`space-y-3 transition-opacity ${
          !enabled ? "opacity-50 pointer-events-none" : ""
        }`}
      >
        <h4 className="text-xs font-semibold text-slate-500 uppercase tracking-wide">
          按类型单独设置（留空则使用全局密码）
        </h4>

        {[
          {
            key: "security_password_file_transfer",
            label: "文件传输",
            icon: <Upload className="w-4 h-4" />,
            color: "bg-blue-50 text-blue-600",
          },
          {
            key: "security_password_text_transfer",
            label: "文本传输",
            icon: <MessageSquare className="w-4 h-4" />,
            color: "bg-teal-50 text-teal-600",
          },
          {
            key: "security_password_desktop_share",
            label: "桌面共享",
            icon: <Monitor className="w-4 h-4" />,
            color: "bg-green-50 text-green-600",
          },
        ].map((item) => (
          <div
            key={item.key}
            className="bg-white rounded-xl border border-slate-200/60 p-4"
          >
            <div className="flex items-center gap-3 mb-2">
              <div
                className={`w-8 h-8 rounded-lg ${item.color} flex items-center justify-center flex-shrink-0`}
              >
                {item.icon}
              </div>
              <span className="text-sm font-medium text-slate-700">
                {item.label}
              </span>
            </div>
            <input
              type="text"
              value={config[item.key] || ""}
              onChange={(e) => updateConfig(item.key, e.target.value)}
              placeholder="留空则使用全局密码"
              disabled={!enabled}
              autoComplete="off"
              className="w-full px-3 py-2 text-sm border border-slate-200 rounded-lg bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-400 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
            />
          </div>
        ))}
      </div>

      {/* 当前生效状态总结 */}
      {enabled && (
        <div className="bg-slate-50 rounded-xl border border-slate-200/60 p-4">
          <h4 className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-2">
            当前策略预览
          </h4>
          <div className="space-y-1.5 text-sm text-slate-700">
            {["file_transfer", "text_transfer", "desktop_share"].map((type) => {
              const typeLabel =
                type === "file_transfer"
                  ? "文件传输"
                  : type === "text_transfer"
                  ? "文本传输"
                  : "桌面共享";
              const typePw = config[`security_password_${type}`];
              const globalPw = config.security_password_global;
              const hasPassword = typePw || globalPw;
              return (
                <p key={type}>
                  {hasPassword ? "🔒" : "🔓"} {typeLabel}：
                  {typePw ? (
                    <span className="text-amber-600 font-medium">
                      使用独立密码
                    </span>
                  ) : globalPw ? (
                    <span className="text-blue-600 font-medium">
                      使用全局密码
                    </span>
                  ) : (
                    <span className="text-green-600 font-medium">无需密码</span>
                  )}
                </p>
              );
            })}
          </div>
        </div>
      )}

      {/* 保存按钮 */}
      <SaveButton saving={saving} dirty={configDirty} onSave={saveConfig} />
    </div>
  );
}
