import type { LucideIcon } from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import {
  ArrowRight,
  CheckCircle2,
  ChevronRight,
  CircleDot,
  Code2,
  Container,
  DatabaseZap,
  FileCheck2,
  Files,
  Gauge,
  Github,
  HeartHandshake,
  HelpCircle,
  KeyRound,
  Laptop2,
  LockKeyhole,
  MessageCircle,
  MessageSquareText,
  MonitorUp,
  Network,
  PackageOpen,
  RadioTower,
  RefreshCcw,
  Route,
  Send,
  ServerCog,
  ShieldCheck,
  Sparkles,
  UploadCloud,
  Wifi,
  Zap,
} from "lucide-react";

import { Button } from "@/components/ui/button";

export const metadata = {
  title: "文件快传｜开源、可自部署的实时传输工具",
  description: "文件快传基于 WebRTC 与 WebSocket，支持大文件、目录、双向消息、桌面共享、断点续传和局域网链路优化。",
};

interface Capability {
  icon: LucideIcon;
  eyebrow: string;
  title: string;
  description: string;
  accent: string;
}

const capabilities: Capability[] = [
  {
    icon: Files,
    eyebrow: "文件与目录",
    title: "大文件也能稳稳送达",
    description: "动态分片、流式写入、断点续传与完整性校验协同工作，传输中断后不必从头开始。",
    accent: "from-blue-500 to-cyan-400",
  },
  {
    icon: MessageSquareText,
    eyebrow: "双向消息",
    title: "文字和图片即时互传",
    description: "创建一个临时房间，双方即可发送文字与图片，适合跨设备复制和临时协作。",
    accent: "from-violet-500 to-fuchsia-400",
  },
  {
    icon: MonitorUp,
    eyebrow: "桌面共享",
    title: "共享屏幕，也共享声音",
    description: "同一套连接承载桌面画面与语音能力，适合演示、协助排障和轻量远程支持。",
    accent: "from-emerald-500 to-teal-400",
  },
  {
    icon: Route,
    eyebrow: "自适应链路",
    title: "更快的路，比 P2P 更重要",
    description: "优先尝试直连；识别到同网服务时可使用局域网中继，公网受限时再平滑降级。",
    accent: "from-amber-500 to-orange-400",
  },
];

const transferSteps = [
  {
    number: "01",
    icon: UploadCloud,
    title: "创建房间",
    description: "选择文件、消息或桌面共享，系统生成 6 位取件码。",
  },
  {
    number: "02",
    icon: KeyRound,
    title: "分享取件码",
    description: "发送短链接、二维码或取件码，对方无需注册账号。",
  },
  {
    number: "03",
    icon: Network,
    title: "自动选择链路",
    description: "系统在可用链路中选择更合适的通道，连接变化时自动处理降级。",
  },
  {
    number: "04",
    icon: FileCheck2,
    title: "校验并完成",
    description: "逐片校验、链式校验和最终确认共同保证收到的是完整文件。",
  },
];

const engineeringPoints = [
  {
    icon: LockKeyhole,
    title: "传输内容不落服务器磁盘",
    description: "P2P 模式数据直接在浏览器之间流动；中继模式仅做实时转发。",
  },
  {
    icon: DatabaseZap,
    title: "大文件不塞进 IndexedDB",
    description: "浏览器支持时直接流式写入目标文件，仅保存恢复所需的少量检查点信息。",
  },
  {
    icon: Gauge,
    title: "按链路动态协商分片",
    description: "不再固定使用小分片，根据浏览器和传输通道能力协商合适的数据块。",
  },
  {
    icon: RefreshCcw,
    title: "连接切换仍保持边界清晰",
    description: "每次传输都有独立代次和资源所有权，避免旧回调污染新连接。",
  },
];

const deployOptions = [
  {
    icon: Container,
    title: "Docker Compose",
    description: "适合正式部署，升级、迁移和回滚都更简单。",
    command: "docker compose up -d",
  },
  {
    icon: PackageOpen,
    title: "单文件运行",
    description: "前端静态资源已嵌入 Go 二进制，复制到服务器即可启动。",
    command: "./file-transfer-server",
  },
  {
    icon: Code2,
    title: "本地开发",
    description: "前后端可分别启动，适合继续定制业务和品牌页面。",
    command: "make dev",
  },
];

const faqs = [
  {
    question: "为什么不强制一直使用 P2P？",
    answer: "因为最快、最稳定才是目标。直连质量差、实际绕公网或无法建立时，局域网中继或 WebSocket 中继可能是更好的路径。",
  },
  {
    question: "传 100 GB 文件会占满浏览器存储吗？",
    answer: "不会。支持文件系统写入的浏览器会把内容直接流式写入你选择的文件，仅在本地保存少量断点恢复元数据。",
  },
  {
    question: "中断后能从哪里继续？",
    answer: "恢复位置由已安全落盘的检查点决定。逐片哈希和最终文件校验仍会保留，检查点只影响断线后需要重传多少。",
  },
  {
    question: "适合部署在公司局域网吗？",
    answer: "适合。同网部署可以减少公网绕行，并能将文件、消息和桌面共享统一成一个内部工具入口。",
  },
];

const navItems = [
  { href: "#capabilities", label: "产品能力" },
  { href: "#workflow", label: "使用方式" },
  { href: "#engineering", label: "可靠性" },
  { href: "#deploy", label: "部署" },
];

function BrandMark() {
  return (
    <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-blue-500 via-indigo-500 to-violet-600 text-white shadow-lg shadow-indigo-950/25">
      <Send className="h-4 w-4" />
    </span>
  );
}

function SectionHeading({
  eyebrow,
  title,
  description,
  centered = false,
}: {
  eyebrow: string;
  title: string;
  description: string;
  centered?: boolean;
}) {
  return (
    <div className={centered ? "mx-auto max-w-3xl text-center" : "max-w-3xl"}>
      <div className="text-xs font-semibold uppercase tracking-[0.22em] text-indigo-600">{eyebrow}</div>
      <h2 className="mt-4 text-3xl font-semibold tracking-[-0.035em] text-slate-950 sm:text-4xl lg:text-5xl">
        {title}
      </h2>
      <p className="mt-5 text-base leading-7 text-slate-600 sm:text-lg">{description}</p>
    </div>
  );
}

function ProductWindow({
  src,
  alt,
  priority = false,
}: {
  src: string;
  alt: string;
  priority?: boolean;
}) {
  return (
    <div className="overflow-hidden rounded-2xl border border-white/10 bg-slate-900 shadow-2xl shadow-black/35 ring-1 ring-white/5">
      <div className="flex h-10 items-center justify-between border-b border-white/10 px-4">
        <div className="flex gap-1.5">
          <span className="h-2.5 w-2.5 rounded-full bg-rose-400/80" />
          <span className="h-2.5 w-2.5 rounded-full bg-amber-300/80" />
          <span className="h-2.5 w-2.5 rounded-full bg-emerald-400/80" />
        </div>
        <div className="rounded-full border border-white/10 bg-white/5 px-3 py-1 text-[10px] tracking-[0.16em] text-slate-400">
          FILE TRANSFER
        </div>
        <CircleDot className="h-3.5 w-3.5 text-emerald-400" />
      </div>
      <Image
        src={src}
        alt={alt}
        width={1920}
        height={964}
        priority={priority}
        className="h-auto w-full bg-slate-100"
      />
    </div>
  );
}

export default function OfficialPage() {
  return (
    <main className="min-h-screen bg-white text-slate-950 selection:bg-indigo-200 selection:text-indigo-950">
      <header className="sticky top-0 z-50 border-b border-white/10 bg-slate-950/90 text-white backdrop-blur-xl">
        <div className="mx-auto flex h-16 max-w-7xl items-center justify-between px-5 sm:px-8">
          <Link href="/official" className="flex items-center gap-3" aria-label="文件快传官网首页">
            <BrandMark />
            <span>
              <span className="block text-sm font-semibold tracking-wide">文件快传</span>
              <span className="hidden text-[10px] uppercase tracking-[0.18em] text-slate-400 sm:block">File Transfer</span>
            </span>
          </Link>

          <nav className="hidden items-center gap-7 text-sm text-slate-300 lg:flex" aria-label="官网导航">
            {navItems.map((item) => (
              <a key={item.href} href={item.href} className="transition-colors hover:text-white">
                {item.label}
              </a>
            ))}
          </nav>

          <div className="flex items-center gap-2">
            <Button asChild variant="ghost" className="hidden h-9 text-slate-300 hover:bg-white/10 hover:text-white sm:inline-flex">
              <Link href="/official/help">
                <HelpCircle className="mr-2 h-4 w-4" />
                帮助
              </Link>
            </Button>
            <Button asChild className="h-9 rounded-lg bg-white px-4 text-xs font-semibold text-slate-950 hover:bg-indigo-50 sm:text-sm">
              <Link href="/">
                打开应用
                <ArrowRight className="ml-1.5 h-4 w-4" />
              </Link>
            </Button>
          </div>
        </div>
      </header>

      <section className="relative overflow-hidden bg-slate-950 text-white">
        <div className="pointer-events-none absolute inset-0">
          <div className="absolute -left-32 top-10 h-[28rem] w-[28rem] rounded-full bg-blue-600/25 blur-[110px]" />
          <div className="absolute right-[-10rem] top-[-6rem] h-[34rem] w-[34rem] rounded-full bg-violet-600/25 blur-[120px]" />
          <div className="absolute bottom-[-14rem] left-1/2 h-[28rem] w-[36rem] -translate-x-1/2 rounded-full bg-cyan-500/15 blur-[120px]" />
          <div className="absolute inset-0 bg-[linear-gradient(rgba(255,255,255,0.025)_1px,transparent_1px),linear-gradient(90deg,rgba(255,255,255,0.025)_1px,transparent_1px)] bg-[size:48px_48px] [mask-image:linear-gradient(to_bottom,black,transparent_88%)]" />
        </div>

        <div className="relative mx-auto grid max-w-7xl gap-14 px-5 pb-20 pt-16 sm:px-8 sm:pt-24 lg:grid-cols-[0.82fr_1.18fr] lg:items-center lg:gap-16 lg:pb-28 lg:pt-28">
          <div>
            <div className="inline-flex items-center gap-2 rounded-full border border-indigo-300/20 bg-indigo-400/10 px-3 py-1.5 text-xs font-medium text-indigo-100">
              <Sparkles className="h-3.5 w-3.5 text-cyan-300" />
              开源 · 可自部署 · 无需注册
            </div>
            <h1 className="mt-7 text-5xl font-semibold leading-[0.98] tracking-[-0.055em] text-white sm:text-6xl lg:text-7xl">
              把文件，
              <span className="bg-gradient-to-r from-cyan-300 via-blue-300 to-violet-300 bg-clip-text text-transparent">
                直接送到对方手里。
              </span>
            </h1>
            <p className="mt-7 max-w-xl text-base leading-8 text-slate-300 sm:text-lg">
              文件、目录、文字、图片和桌面画面，都通过同一个临时房间完成。系统优先选择更快的可用链路，连接受限时自动平滑降级。
            </p>

            <div className="mt-9 flex flex-wrap gap-3">
              <Button asChild className="h-12 rounded-xl bg-gradient-to-r from-blue-500 to-violet-500 px-6 text-sm font-semibold text-white shadow-xl shadow-indigo-950/40 hover:from-blue-400 hover:to-violet-400">
                <Link href="/">
                  立即开始传输
                  <ArrowRight className="ml-2 h-4 w-4" />
                </Link>
              </Button>
              <Button asChild variant="outline" className="h-12 rounded-xl border-white/15 bg-white/5 px-6 text-sm text-white hover:bg-white/10 hover:text-white">
                <a href="https://github.com/MatrixSeven/file-transfer-go" target="_blank" rel="noreferrer">
                  <Github className="mr-2 h-4 w-4" />
                  查看源码
                </a>
              </Button>
            </div>

            <div className="mt-10 flex flex-wrap gap-x-6 gap-y-3 text-sm text-slate-400">
              {[
                "逐片完整性校验",
                "动态分片协商",
                "断点恢复",
              ].map((item) => (
                <span key={item} className="inline-flex items-center gap-2">
                  <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                  {item}
                </span>
              ))}
            </div>
          </div>

          <div className="relative lg:pl-5">
            <div className="absolute -inset-5 rounded-[2rem] bg-gradient-to-br from-blue-500/20 via-transparent to-violet-500/20 blur-2xl" />
            <div className="relative rotate-[0.4deg] transition-transform duration-500 hover:rotate-0">
              <ProductWindow
                src="/official/screenshot-home.png"
                alt="文件快传的文件发送界面"
                priority
              />
            </div>
            <div className="absolute -bottom-7 left-2 rounded-2xl border border-white/10 bg-slate-900/95 p-3.5 shadow-2xl backdrop-blur sm:left-[-1rem] sm:p-4">
              <div className="flex items-center gap-3">
                <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-emerald-400/10 text-emerald-300">
                  <Wifi className="h-5 w-5" />
                </span>
                <div>
                  <div className="flex items-center gap-2 text-sm font-semibold text-white">
                    局域网链路
                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 shadow-[0_0_10px_#34d399]" />
                  </div>
                  <div className="mt-0.5 text-xs text-slate-400">优先选择更快的本地路径</div>
                </div>
              </div>
            </div>
            <div className="absolute -right-2 top-6 hidden rounded-2xl border border-white/10 bg-slate-900/95 p-4 shadow-2xl backdrop-blur sm:block lg:-right-5">
              <div className="text-[10px] uppercase tracking-[0.16em] text-slate-500">Transfer mode</div>
              <div className="mt-2 flex items-center gap-2 text-sm font-semibold text-white">
                <Zap className="h-4 w-4 text-amber-300" />
                P2P 优先
              </div>
            </div>
          </div>
        </div>

        <div className="relative border-t border-white/10 bg-white/[0.025]">
          <div className="mx-auto grid max-w-7xl grid-cols-2 divide-x divide-y divide-white/10 px-5 sm:px-8 md:grid-cols-4 md:divide-y-0">
            {[
              ["无需账号", "打开即用"],
              ["多种模式", "文件 · 消息 · 桌面"],
              ["智能链路", "P2P · LAN · Relay"],
              ["自主部署", "数据边界自己掌控"],
            ].map(([title, description]) => (
              <div key={title} className="px-4 py-6 first:pl-0 md:px-7">
                <div className="text-base font-semibold text-white">{title}</div>
                <div className="mt-1 text-xs leading-5 text-slate-400">{description}</div>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section id="capabilities" className="scroll-mt-20 bg-slate-50 py-20 sm:py-28">
        <div className="mx-auto max-w-7xl px-5 sm:px-8">
          <SectionHeading
            eyebrow="One room, more possibilities"
            title="不只传文件，而是一次完整的临时协作。"
            description="所有能力都复用同一套连接和房间机制。用户只需要决定要做什么，不需要理解 P2P、NAT 或中继。"
          />

          <div className="mt-12 grid gap-5 md:grid-cols-2">
            {capabilities.map((capability) => {
              const Icon = capability.icon;
              return (
                <article
                  key={capability.title}
                  className="group relative overflow-hidden rounded-3xl border border-slate-200/80 bg-white p-6 shadow-sm transition-all duration-300 hover:-translate-y-1 hover:border-indigo-200 hover:shadow-xl hover:shadow-indigo-100/60 sm:p-8"
                >
                  <div className={`absolute inset-x-0 top-0 h-1 bg-gradient-to-r ${capability.accent}`} />
                  <div className="flex items-start justify-between gap-6">
                    <span className={`flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br ${capability.accent} text-white shadow-lg`}>
                      <Icon className="h-5 w-5" />
                    </span>
                    <ChevronRight className="h-5 w-5 text-slate-300 transition-transform group-hover:translate-x-1 group-hover:text-indigo-500" />
                  </div>
                  <div className="mt-7 text-xs font-semibold uppercase tracking-[0.18em] text-slate-400">{capability.eyebrow}</div>
                  <h3 className="mt-2 text-2xl font-semibold tracking-tight text-slate-950">{capability.title}</h3>
                  <p className="mt-3 max-w-xl text-sm leading-7 text-slate-600">{capability.description}</p>
                </article>
              );
            })}
          </div>
        </div>
      </section>

      <section className="overflow-hidden border-y border-slate-200 bg-white py-20 sm:py-28">
        <div className="mx-auto grid max-w-7xl items-center gap-14 px-5 sm:px-8 lg:grid-cols-[1.02fr_0.98fr] lg:gap-20">
          <div className="relative order-2 lg:order-1">
            <div className="absolute -inset-10 rounded-full bg-gradient-to-br from-violet-100 via-blue-50 to-cyan-100 blur-3xl" />
            <div className="relative">
              <ProductWindow src="/official/screenshot-message.png" alt="文件快传的双向消息界面" />
            </div>
          </div>

          <div className="order-1 lg:order-2">
            <div className="inline-flex items-center gap-2 rounded-full bg-violet-50 px-3 py-1.5 text-xs font-semibold text-violet-700 ring-1 ring-violet-100">
              <HeartHandshake className="h-3.5 w-3.5" />
              双向协作
            </div>
            <h2 className="mt-6 text-3xl font-semibold tracking-[-0.035em] text-slate-950 sm:text-4xl lg:text-5xl">
              临时沟通，不必再建一个群。
            </h2>
            <p className="mt-5 text-base leading-8 text-slate-600 sm:text-lg">
              在电脑和手机之间复制一段文字、把截图发给同事、临时共享桌面，都可以使用同一个取件码完成。
            </p>
            <div className="mt-8 space-y-4">
              {[
                [MessageSquareText, "双方都能发送文字和图片"],
                [Laptop2, "文件、聊天和桌面模式快速切换"],
                [ShieldCheck, "聊天内容不作为服务端历史记录"],
              ].map(([Icon, copy]) => {
                const ItemIcon = Icon as LucideIcon;
                return (
                  <div key={copy as string} className="flex items-center gap-3 text-sm font-medium text-slate-700">
                    <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-slate-100 text-indigo-600">
                      <ItemIcon className="h-4 w-4" />
                    </span>
                    {copy as string}
                  </div>
                );
              })}
            </div>
            <Button asChild variant="outline" className="mt-9 h-11 rounded-xl border-slate-300 px-5 text-slate-800 hover:bg-slate-50">
              <Link href="/?type=message&mode=send">
                试试双向消息
                <ArrowRight className="ml-2 h-4 w-4" />
              </Link>
            </Button>
          </div>
        </div>
      </section>

      <section id="workflow" className="scroll-mt-20 bg-slate-950 py-20 text-white sm:py-28">
        <div className="mx-auto max-w-7xl px-5 sm:px-8">
          <div className="mx-auto max-w-3xl text-center">
            <div className="text-xs font-semibold uppercase tracking-[0.22em] text-cyan-300">How it works</div>
            <h2 className="mt-4 text-3xl font-semibold tracking-[-0.035em] sm:text-4xl lg:text-5xl">
              四步完成一次可靠传输。
            </h2>
            <p className="mt-5 text-base leading-7 text-slate-400 sm:text-lg">
              复杂的连接协商、链路判断和恢复流程留在系统内部，操作层只保留必要步骤。
            </p>
          </div>

          <div className="relative mt-14 grid gap-4 md:grid-cols-2 lg:grid-cols-4">
            <div className="absolute left-[12.5%] right-[12.5%] top-9 hidden h-px bg-gradient-to-r from-blue-500/10 via-indigo-400/60 to-violet-500/10 lg:block" />
            {transferSteps.map((step) => {
              const Icon = step.icon;
              return (
                <article key={step.number} className="relative rounded-2xl border border-white/10 bg-white/[0.045] p-5 backdrop-blur sm:p-6">
                  <div className="relative z-10 flex items-center justify-between">
                    <span className="flex h-11 w-11 items-center justify-center rounded-2xl border border-white/10 bg-slate-900 text-cyan-300 shadow-xl">
                      <Icon className="h-5 w-5" />
                    </span>
                    <span className="font-mono text-xs text-slate-600">{step.number}</span>
                  </div>
                  <h3 className="mt-6 text-lg font-semibold">{step.title}</h3>
                  <p className="mt-2 text-sm leading-6 text-slate-400">{step.description}</p>
                </article>
              );
            })}
          </div>
        </div>
      </section>

      <section id="engineering" className="scroll-mt-20 bg-white py-20 sm:py-28">
        <div className="mx-auto max-w-7xl px-5 sm:px-8">
          <div className="grid gap-12 lg:grid-cols-[0.78fr_1.22fr] lg:gap-20">
            <div>
              <div className="sticky top-28">
                <SectionHeading
                  eyebrow="Built for real transfers"
                  title="看不见的地方，也认真做完整。"
                  description="可靠传输不是加一个进度条。它还包括资源释放、断点身份、连接代次、写入确认和失败后的可恢复边界。"
                />
                <div className="mt-8 flex flex-wrap gap-2">
                  {["分片哈希", "链式完整性", "最终确认", "流式落盘"].map((item) => (
                    <span key={item} className="rounded-full border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-600">
                      {item}
                    </span>
                  ))}
                </div>
              </div>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              {engineeringPoints.map((point, index) => {
                const Icon = point.icon;
                return (
                  <article key={point.title} className={`rounded-3xl border border-slate-200 bg-slate-50/70 p-6 sm:p-7 ${index % 2 === 1 ? "sm:translate-y-8" : ""}`}>
                    <span className="flex h-11 w-11 items-center justify-center rounded-2xl bg-white text-indigo-600 shadow-sm ring-1 ring-slate-200">
                      <Icon className="h-5 w-5" />
                    </span>
                    <h3 className="mt-6 text-lg font-semibold text-slate-950">{point.title}</h3>
                    <p className="mt-3 text-sm leading-7 text-slate-600">{point.description}</p>
                  </article>
                );
              })}
            </div>
          </div>
        </div>
      </section>

      <section id="deploy" className="scroll-mt-20 border-y border-slate-200 bg-slate-50 py-20 sm:py-28">
        <div className="mx-auto max-w-7xl px-5 sm:px-8">
          <SectionHeading
            eyebrow="Deploy your way"
            title="部署在你信任的网络里。"
            description="可以放在公网，也可以部署在公司、家庭或实验室局域网。前端静态资源与 Go 服务能够一体交付。"
            centered
          />

          <div className="mt-12 grid gap-5 lg:grid-cols-3">
            {deployOptions.map((option, index) => {
              const Icon = option.icon;
              return (
                <article key={option.title} className="rounded-3xl border border-slate-200 bg-white p-6 shadow-sm sm:p-7">
                  <div className="flex items-center justify-between">
                    <span className="flex h-11 w-11 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600">
                      <Icon className="h-5 w-5" />
                    </span>
                    {index === 0 && (
                      <span className="rounded-full bg-emerald-50 px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-emerald-700">
                        推荐
                      </span>
                    )}
                  </div>
                  <h3 className="mt-6 text-xl font-semibold text-slate-950">{option.title}</h3>
                  <p className="mt-2 min-h-12 text-sm leading-6 text-slate-600">{option.description}</p>
                  <div className="mt-6 overflow-x-auto rounded-xl bg-slate-950 px-4 py-3 font-mono text-xs text-cyan-200">
                    {option.command}
                  </div>
                </article>
              );
            })}
          </div>

          <div className="mt-8 flex flex-col items-start justify-between gap-5 rounded-3xl border border-indigo-100 bg-gradient-to-r from-indigo-50 via-blue-50 to-cyan-50 p-6 sm:flex-row sm:items-center sm:p-8">
            <div className="flex items-start gap-4">
              <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-white text-indigo-600 shadow-sm">
                <ServerCog className="h-5 w-5" />
              </span>
              <div>
                <h3 className="font-semibold text-slate-950">需要完整部署参数？</h3>
                <p className="mt-1 text-sm leading-6 text-slate-600">帮助中心包含 Docker、二进制、反向代理、HTTPS 和中继配置。</p>
              </div>
            </div>
            <Button asChild className="shrink-0 rounded-xl bg-slate-950 text-white hover:bg-slate-800">
              <Link href="/official/help">
                查看部署文档
                <ArrowRight className="ml-2 h-4 w-4" />
              </Link>
            </Button>
          </div>
        </div>
      </section>

      <section className="bg-white py-20 sm:py-28">
        <div className="mx-auto max-w-7xl px-5 sm:px-8">
          <SectionHeading
            eyebrow="Questions, answered"
            title="你可能还想知道。"
            description="关于链路选择、大文件存储和断点恢复，这里给出直接答案。"
          />
          <div className="mt-12 grid gap-x-10 gap-y-8 md:grid-cols-2">
            {faqs.map((faq, index) => (
              <article key={faq.question} className="border-t border-slate-200 pt-6">
                <div className="flex gap-4">
                  <span className="font-mono text-xs text-indigo-500">0{index + 1}</span>
                  <div>
                    <h3 className="font-semibold text-slate-950">{faq.question}</h3>
                    <p className="mt-3 text-sm leading-7 text-slate-600">{faq.answer}</p>
                  </div>
                </div>
              </article>
            ))}
          </div>
        </div>
      </section>

      <section className="px-5 pb-5 sm:px-8 sm:pb-8">
        <div className="relative mx-auto max-w-7xl overflow-hidden rounded-[2rem] bg-slate-950 px-6 py-12 text-white sm:px-10 sm:py-14 lg:px-14">
          <div className="absolute right-[-6rem] top-[-8rem] h-72 w-72 rounded-full bg-violet-500/25 blur-3xl" />
          <div className="absolute bottom-[-8rem] left-[28%] h-64 w-64 rounded-full bg-blue-500/20 blur-3xl" />
          <div className="relative flex flex-col gap-8 lg:flex-row lg:items-end lg:justify-between">
            <div className="max-w-3xl">
              <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.2em] text-cyan-300">
                <RadioTower className="h-4 w-4" />
                Ready when you are
              </div>
              <h2 className="mt-4 text-3xl font-semibold tracking-[-0.04em] sm:text-4xl lg:text-5xl">
                创建房间，让文件现在就出发。
              </h2>
              <p className="mt-4 text-sm leading-7 text-slate-400 sm:text-base">无需注册，无需安装客户端。打开浏览器即可开始。</p>
            </div>
            <div className="flex flex-wrap gap-3">
              <Button asChild className="h-12 rounded-xl bg-white px-6 font-semibold text-slate-950 hover:bg-indigo-50">
                <Link href="/">
                  打开文件快传
                  <ArrowRight className="ml-2 h-4 w-4" />
                </Link>
              </Button>
              <Button asChild variant="outline" className="h-12 rounded-xl border-white/15 bg-white/5 px-5 text-white hover:bg-white/10 hover:text-white">
                <a href="https://qm.qq.com/q/Rh9mWRdPwe" target="_blank" rel="noreferrer">
                  <MessageCircle className="mr-2 h-4 w-4" />
                  QQ 交流群
                </a>
              </Button>
            </div>
          </div>
        </div>
      </section>

      <footer className="bg-white px-5 py-8 sm:px-8">
        <div className="mx-auto flex max-w-7xl flex-col gap-5 border-t border-slate-200 pt-8 text-sm text-slate-500 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-3">
            <BrandMark />
            <div>
              <div className="font-semibold text-slate-900">文件快传</div>
              <div className="mt-0.5 text-xs">基于 WebRTC 的实时传输工具</div>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
            <Link href="/official/help" className="transition-colors hover:text-slate-950">使用帮助</Link>
            <a href="https://github.com/MatrixSeven/file-transfer-go" target="_blank" rel="noreferrer" className="transition-colors hover:text-slate-950">GitHub</a>
            <a href="https://github.com/MatrixSeven/file-transfer-go/issues" target="_blank" rel="noreferrer" className="transition-colors hover:text-slate-950">反馈问题</a>
          </div>
        </div>
      </footer>
    </main>
  );
}
