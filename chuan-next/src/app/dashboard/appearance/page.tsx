"use client";
import { DashboardSkeleton } from "@/components/dashboard/DashboardSkeleton";
import { useState } from "react";
import Image from "next/image";
import {
  ImageIcon,
  Palette,
  Save,
  Upload,
  RotateCcw,
  PanelBottom,
} from "lucide-react";
import {
  defaults,
  gradientStyles,
  useAppearance,
} from "@/components/SiteAppearance";
import { dashboardApi, type Appearance } from "@/lib/dashboard-api";

const original = "#155dfc,#9810fa,#4f39f6";
const presets = [
  { name: "默认蓝紫", colors: "" },
  { name: "青绿", colors: "#0369a1,#0f766e,#15803d" },
  { name: "落日", colors: "#c2410c,#dc2626,#be185d" },
  { name: "海蓝", colors: "#1e40af,#0369a1,#0e7490" },
  { name: "莓果", colors: "#7e22ce,#a21caf,#be123c" },
];

function GradientEditor({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  const stops = (value || original).split(",");
  const { accent, surface } = gradientStyles(value);
  function changeStop(index: number, color: string) {
    const next = [...stops];
    next[index] = color;
    const gradient = next.join(",");
    onChange(gradient.toLowerCase() === original ? "" : gradient);
  }

  return (
    <section className="ops-panel space-y-4 text-sm lg:col-span-2">
      <div className="ops-heading">
        <h3>
          <Palette size={18} />
          渐变配色
        </h3>
        <button type="button" className="ops-link" onClick={() => onChange("")}>
          恢复默认配色
        </button>
      </div>
      <div className="grid gap-5 xl:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)] xl:gap-8">
        <div className="space-y-5 min-w-0">
          <div
            className="flex flex-wrap gap-2"
            role="group"
            aria-label="渐变预设"
          >
            {presets.map(({ name, colors }) => (
              <button
                key={name}
                type="button"
                aria-pressed={value.toLowerCase() === colors}
                className="ops-button aria-pressed:!border-orange-600 aria-pressed:!bg-orange-50 aria-pressed:!text-orange-800"
                onClick={() => onChange(colors)}
              >
                <span
                  className="h-3.5 w-7 rounded"
                  style={gradientStyles(colors || original).accent}
                />
                {name}
              </button>
            ))}
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            {["起始色", "中间色", "结束色"].map((label, i) => (
              <div
                key={label}
                className="min-w-0 flex items-center gap-3 sm:block"
              >
                <label
                  htmlFor={"stop-" + i}
                  className="shrink-0 font-medium text-slate-700"
                >
                  {label}
                </label>
                <div className="flex flex-1 items-center gap-2 rounded-lg border border-slate-300 bg-white px-2 sm:mt-2">
                  <input
                    type="color"
                    className="h-10 w-9 shrink-0 cursor-pointer bg-transparent"
                    aria-label={label + "选择器"}
                    value={
                      /^#[0-9a-f]{6}$/i.test(stops[i])
                        ? stops[i]
                        : original.split(",")[i]
                    }
                    onChange={(e) => changeStop(i, e.target.value)}
                  />
                  <input
                    id={"stop-" + i}
                    type="text"
                    spellCheck={false}
                    required
                    maxLength={7}
                    pattern="#[a-fA-F0-9]{6}"
                    placeholder="#000000"
                    className="h-9 min-w-0 w-full rounded font-mono uppercase text-slate-800"
                    value={stops[i]}
                    onChange={(e) =>
                      changeStop(i, e.target.value.replaceAll(",", ""))
                    }
                  />
                </div>
              </div>
            ))}
          </div>
          {value && !accent && (
            <p role="alert" className="text-red-700">
              请输入完整的六位色值，例如 #2563EB。
            </p>
          )}
        </div>
        <div
          className="flex flex-col justify-center rounded-xl border border-slate-200 bg-gradient-to-br from-slate-50 to-blue-50 p-5 text-center"
          style={surface}
        >
          <div className="text-xs text-slate-600">首页预览</div>
          <div
            className={`mt-3 text-3xl font-bold text-transparent bg-clip-text ${accent ? "self-center" : "bg-gradient-to-r from-blue-600 via-purple-600 to-indigo-600"}`}
            style={accent}
          >
            文件快传
          </div>
          <div
            className="mt-4 h-0.5 w-full bg-gradient-to-r from-blue-400 via-purple-400 to-indigo-400 opacity-60"
            style={accent}
          />
        </div>
      </div>
      <p className="ops-note">
        渐变用于首页标题、分隔线和浅色背景。
      </p>
    </section>
  );
}

export default function AppearancePage() {
  const { site, apply, loaded, error } = useAppearance();
  const [draft, edit] = useState<Appearance | null>(null);
  const [message, notify] = useState("");
  const [saving, busy] = useState(false);
  const [failedLogo, setFailedLogo] = useState("");
  const current = draft || site;
  const logo = current.logo.trim();
  const previewable =
    /^(https?:\/\/|\/(?!\/)|data:image\/(png|jpeg|webp);base64,)/i.test(logo);
  const changed = JSON.stringify(current) !== JSON.stringify(site);
  function set(patch: Partial<Appearance>) {
    edit((old) => ({ ...(old || site), ...patch }));
    notify("");
  }
  function upload(file?: File) {
    if (!file) return;
    if (
      !["image/png", "image/jpeg", "image/webp"].includes(file.type) ||
      file.size > 524288
    ) {
      notify("请使用不超过 512 KiB 的 PNG、JPEG 或 WebP 图片");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => set({ logo: String(reader.result) });
    reader.onerror = () => notify("图片读取失败");
    reader.readAsDataURL(file);
  }
  async function save() {
    busy(true);
    try {
      const r = await dashboardApi.saveAppearance(current);
      if (!r.success) throw Error(r.message || "保存失败");
      apply(r.appearance);
      edit(null);
      notify("外观已保存，刷新前台页面即可查看");
    } catch (e) {
      notify(e instanceof Error ? e.message : "保存失败");
    } finally {
      busy(false);
    }
  }
  if (!loaded)
    return error ? <p role="alert">外观读取失败，请刷新后重试</p> : <DashboardSkeleton layout="settings" />;
  return (
    <form
      className="ops-stack"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <div className="ops-heading">
        <p className="ops-note">
          保存后刷新首页即可查看效果。独立官网和帮助页可在部署时开启外观同步。
        </p>
        <button
          type="button"
          className="ops-button"
          disabled={saving}
          onClick={() => set(defaults)}
        >
          <RotateCcw size={14} />
          恢复默认
        </button>
      </div>
      <fieldset className="grid min-w-0 gap-5 lg:grid-cols-2" disabled={saving}>
        <section className="ops-panel space-y-4 text-sm">
          <div className="ops-heading">
            <h3>
              <ImageIcon size={18} />
              站点 Logo
            </h3>
            {current.logo && (
              <button
                type="button"
                className="ops-link"
                onClick={() => set({ logo: "" })}
              >
                移除 Logo
              </button>
            )}
          </div>
          <div className="flex gap-3 items-center">
            <div className="flex size-14 shrink-0 items-center justify-center rounded-xl border border-slate-200 bg-slate-50 text-slate-400">
              {previewable && logo !== failedLogo ? (
                <Image
                  unoptimized
                  src={logo}
                  alt="Logo 预览"
                  width={44}
                  height={44}
                  referrerPolicy="no-referrer"
                  className="size-11 object-contain"
                  onError={() => setFailedLogo(logo)}
                />
              ) : (
                <ImageIcon size={24} />
              )}
            </div>
            <input
              className="ops-input"
              aria-label="Logo 地址"
              value={current.logo.startsWith("data:") ? "" : current.logo}
              placeholder={
                current.logo.startsWith("data:")
                  ? "已选本地图片，输入链接可替换"
                  : "https:// 或站内路径"
              }
              onChange={(e) => {
                setFailedLogo("");
                set({ logo: e.target.value });
              }}
            />
            <label className="ops-button cursor-pointer">
              <Upload size={14} />
              上传
              <input
                type="file"
                aria-label="上传 Logo"
                className="sr-only"
                accept="image/png,image/jpeg,image/webp"
                onChange={(e) => {
                  upload(e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
            </label>
          </div>
          {logo && logo === failedLogo && (
            <p className="text-xs text-red-600">
              无法加载 Logo，请检查图片地址。
            </p>
          )}
          <p className="ops-note">
            PNG、JPEG、WebP，最大 512
            KiB。建议使用正方形图片，浏览器图标会同步更新。
          </p>
        </section>
        <section className="ops-panel space-y-3 text-sm">
          <div className="ops-heading">
            <h3>
              <PanelBottom size={18} />
              页脚
            </h3>
            <label className="flex gap-2">
              <input
                type="checkbox"
                className="accent-orange-600"
                checked={current.footer}
                onChange={(e) => set({ footer: e.target.checked })}
              />
              显示页脚
            </label>
          </div>
          {current.footer && (
            <textarea
              rows={3}
              className="ops-input"
              aria-label="页脚内容"
              maxLength={200}
              placeholder="留空保留默认链接，填写文字可替换整个页脚"
              value={current.footer_text}
              onChange={(e) => set({ footer_text: e.target.value })}
            />
          )}
        </section>
        <GradientEditor
          value={current.gradient}
          onChange={(gradient) => set({ gradient })}
        />
      </fieldset>
      <div className="ops-heading sticky bottom-0 rounded-xl border border-slate-200 bg-white p-3 shadow-sm">
        <span className="text-sm text-slate-600" role="status">
          {message || (changed ? "有未保存的修改" : "当前为已保存的外观")}
        </span>
        <div className="flex gap-2">
          <button
            type="button"
            className="ops-button"
            disabled={!changed || saving}
            onClick={() => {
              edit(null);
              notify("");
            }}
          >
            撤销
          </button>
          <button
            className="ops-button ops-primary"
            disabled={!changed || saving}
          >
            <Save size={15} />
            保存外观
          </button>
        </div>
      </div>
    </form>
  );
}
