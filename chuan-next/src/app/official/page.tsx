import Image from "next/image";
import Link from "next/link";
import {
  ArrowRight,
  BookOpen,
  Boxes,
  Cable,
  CheckCircle2,
  Github,
  HardDriveDownload,
  HelpCircle,
  Layers3,
  Link2,
  Monitor,
  MessageSquareText,
  MessageCircle,
  QrCode,
  Server,
  ShieldCheck,
  Sparkles,
  TimerReset,
  Waypoints,
} from "lucide-react";

import { Button } from "@/components/ui/button";

export const metadata = {
  title: "文件快传 - 官方站点",
  description: "基于 WebRTC 的端到端传输工具，支持文件、文本消息、桌面共享与中继降级。",
};

const features = [
  {
    icon: HardDriveDownload,
    title: "文件传输",
    description: "多文件收发、断点续传、失败恢复都已经落在实际产品流里，不是演示页功能。",
  },
  {
    icon: MessageSquareText,
    title: "消息与图片",
    description: "分享文字、图片和临时内容时，不需要切换到别的服务或临时建群。",
  },
  {
    icon: Monitor,
    title: "桌面共享",
    description: "同一套连接基础设施可承载桌面查看与共享，适合远程协作和临时支持。",
  },
  {
    icon: ShieldCheck,
    title: "直连优先",
    description: "优先走 WebRTC 直连，受网络限制时再自动切到中继，减少用户决策成本。",
  },
];

const steps = [
  {
    index: "01",
    title: "选择模式",
    description: "发送方进入文件、消息或桌面标签；接收方只需要打开对应入口。",
  },
  {
    index: "02",
    title: "生成取件码",
    description: "系统创建房间并生成 6 位取件码，也支持通过链接直接进入目标场景。",
  },
  {
    index: "03",
    title: "建立连接并传输",
    description: "双方连接后优先尝试 P2P，建立成功即开始传输；网络受限时自动降级到中继。",
  },
];

const routeExamples = [
  "/?type=file&mode=send",
  "/?type=text&mode=receive",
  "/?type=desktop&mode=send",
];

const sections = [
  { id: "overview", label: "概览" },
  { id: "features", label: "能力" },
  { id: "guide", label: "教程" },
  { id: "routes", label: "入口" },
  { id: "deploy", label: "部署" },
];

const tutorialFlows = [
  {
    icon: QrCode,
    title: "发送方",
    steps: [
      "选择传输模式并创建房间",
      "复制或分享 6 位取件码",
      "等待对方加入后开始发送",
    ],
  },
  {
    icon: Cable,
    title: "接收方",
    steps: [
      "输入取件码或直接打开分享链接",
      "等待连接建立，优先尝试 P2P",
      "接收文件、消息或桌面画面",
    ],
  },
  {
    icon: TimerReset,
    title: "异常网络",
    steps: [
      "信令先完成房间与协商同步",
      "P2P 建连失败时自动尝试中继",
      "不中断业务流程，尽量保留继续传输能力",
    ],
  },
];

const deployCards = [
  {
    title: "Docker",
    copy: "最适合正式部署。依赖最少，升级和回滚都直接。",
    command: "docker-compose up -d",
  },
  {
    title: "单文件二进制",
    copy: "适合内网机器、家庭服务器或轻量机器直接跑。",
    command: "./dist/file-transfer-server-linux-amd64",
  },
  {
    title: "开发模式",
    copy: "前后端分开起服务，便于改前端页面和连接逻辑。",
    command: "make dev  # backend\ncd chuan-next && npm run dev",
  },
];

const faqs = [
  {
    title: "为什么有时候不是 P2P，而是中继？",
    answer: "工具默认优先尝试 WebRTC 直连，但 NAT、企业网络或浏览器限制会阻止直连，这时会自动切到服务器中继。",
  },
  {
    title: "服务器会存文件吗？",
    answer: "设计目标是不存储传输内容。正常情况下数据走 P2P；需要中继时也只做实时转发，不作为文件存储服务。",
  },
  {
    title: "可以做内网自部署吗？",
    answer: "可以。这个项目本身就很适合内网或团队内自部署，路由直达能力也方便做成内部工具入口。",
  },
];

export default function OfficialPage() {
  return (
    <main className="min-h-screen bg-[#f3efe6] text-slate-900">
      <div className="border-b border-black/10 bg-[#f3efe6]/90 backdrop-blur">
        <div className="mx-auto flex max-w-7xl items-center justify-between px-5 py-4 sm:px-8">
          <Link href="/official" className="text-sm font-semibold tracking-[0.14em] text-slate-900">
            FILE TRANSFER
          </Link>
          <div className="hidden items-center gap-5 text-sm text-slate-600 lg:flex">
            {sections.map((section) => (
              <a key={section.id} href={`#${section.id}`} className="transition-colors hover:text-slate-900">
                {section.label}
              </a>
            ))}
          </div>
          <div className="flex items-center gap-2 sm:gap-3">
            <Button asChild variant="ghost" className="h-9 px-3 text-xs text-slate-700 hover:bg-black/5 hover:text-slate-900">
              <Link href="/official/help">
                <HelpCircle className="mr-1.5 h-3.5 w-3.5" />
                帮助
              </Link>
            </Button>
            <Button asChild variant="ghost" className="h-9 px-3 text-xs text-slate-700 hover:bg-black/5 hover:text-slate-900">
              <a href="https://github.com/MatrixSeven/file-transfer-go" target="_blank" rel="noreferrer">
                <Github className="mr-1.5 h-3.5 w-3.5" />
                开源地址
              </a>
            </Button>
            <Button asChild variant="ghost" className="h-9 px-3 text-xs text-slate-700 hover:bg-black/5 hover:text-slate-900">
              <a href="https://qm.qq.com/q/Rh9mWRdPwe" target="_blank" rel="noreferrer">
                <MessageCircle className="mr-1.5 h-3.5 w-3.5" />
                QQ 交流群
              </a>
            </Button>
            <Button asChild className="h-9 rounded-md bg-[#0f766e] px-4 text-xs text-white hover:bg-[#115e59]">
              <Link href="/">
                打开应用
              </Link>
            </Button>
          </div>
        </div>
      </div>

      <section id="overview" className="border-b border-black/10 bg-[#f3efe6]">
        <div className="mx-auto grid max-w-7xl gap-10 px-5 py-10 sm:px-8 lg:grid-cols-[0.95fr_1.15fr] lg:items-end lg:gap-14 lg:py-14">
          <div className="max-w-xl">
            <div className="mb-5 inline-flex items-center gap-2 rounded-full border border-black/10 bg-white/60 px-3 py-1 text-[11px] font-medium uppercase tracking-[0.18em] text-slate-600">
              <Sparkles className="h-3.5 w-3.5 text-[#0f766e]" />
              Official Site
            </div>
            <h1 className="max-w-[11ch] text-5xl font-semibold leading-[0.92] text-slate-900 sm:text-6xl lg:text-7xl">
              文件快传
            </h1>
            <p className="mt-5 max-w-lg text-base leading-7 text-slate-700 sm:text-lg">
              一个真正可部署的 WebRTC 传输工具。它不是只做扫码演示的页面，而是把文件、消息、桌面共享和中继降级放进了同一套连接体系里。
            </p>
            <div className="mt-7 flex flex-wrap items-center gap-3">
              <Button asChild className="h-11 rounded-md bg-[#0f766e] px-5 text-sm text-white hover:bg-[#115e59]">
                <Link href="/">
                  立即使用
                  <ArrowRight className="ml-2 h-4 w-4" />
                </Link>
              </Button>
              <Button asChild variant="outline" className="h-11 rounded-md border-black/15 bg-transparent px-5 text-sm text-slate-800 hover:bg-black/5">
                <Link href="/official/help">
                  使用帮助
                </Link>
              </Button>
              <Button asChild variant="outline" className="h-11 rounded-md border-black/15 bg-transparent px-5 text-sm text-slate-800 hover:bg-black/5">
                <a href="https://github.com/MatrixSeven/file-transfer-go" target="_blank" rel="noreferrer">
                  查看源码
                </a>
              </Button>
            </div>
            <div className="mt-10 grid grid-cols-2 gap-3 text-sm text-slate-700 sm:grid-cols-4">
              <div className="rounded-md border border-black/10 bg-white/55 p-3">
                <div className="font-semibold text-slate-900">P2P</div>
                <div className="mt-1 text-xs leading-5 text-slate-600">直连优先</div>
              </div>
              <div className="rounded-md border border-black/10 bg-white/55 p-3">
                <div className="font-semibold text-slate-900">WS Relay</div>
                <div className="mt-1 text-xs leading-5 text-slate-600">失败自动降级</div>
              </div>
              <div className="rounded-md border border-black/10 bg-white/55 p-3">
                <div className="font-semibold text-slate-900">Go + Next</div>
                <div className="mt-1 text-xs leading-5 text-slate-600">前后端一体化部署</div>
              </div>
              <div className="rounded-md border border-black/10 bg-white/55 p-3">
                <div className="font-semibold text-slate-900">Multi-Mode</div>
                <div className="mt-1 text-xs leading-5 text-slate-600">文件 / 消息 / 桌面</div>
              </div>
            </div>
          </div>

          <div className="overflow-hidden rounded-lg border border-black/10 bg-[#d9e6e3]">
            <div className="flex items-center justify-between border-b border-black/10 px-4 py-3 text-xs font-medium uppercase tracking-[0.16em] text-slate-600">
              <span>真实产品界面</span>
              <span>Next.js + WebRTC</span>
            </div>
            <div className="p-3 sm:p-4">
              <Image
                src="/official/screenshot-home.png"
                alt="文件快传实际界面"
                width={1920}
                height={964}
                priority
                className="h-auto w-full rounded-md border border-black/10 shadow-[0_24px_60px_rgba(15,23,42,0.14)]"
              />
            </div>
          </div>
        </div>
      </section>

      <section id="features" className="border-b border-black/10 bg-[#fbf8f1]">
        <div className="mx-auto max-w-7xl px-5 py-16 sm:px-8">
          <div>
            <div className="text-xs font-semibold uppercase tracking-[0.18em] text-[#0f766e]">产品能力</div>
            <h2 className="mt-3 text-3xl font-semibold leading-tight text-slate-900 sm:text-4xl">
              不是一个单功能传输页，而是一套完整的临时协作工具。
            </h2>
          </div>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4 mt-10">
            {features.map((feature) => {
              const Icon = feature.icon;
              return (
                <div key={feature.title} className="rounded-md border border-black/10 bg-white/80 p-5">
                  <div className="flex h-10 w-10 items-center justify-center rounded-md bg-[#dcebe8] text-[#0f766e]">
                    <Icon className="h-5 w-5" />
                  </div>
                  <h3 className="mt-4 text-lg font-semibold text-slate-900">{feature.title}</h3>
                  <p className="mt-2 text-sm leading-6 text-slate-600">{feature.description}</p>
                </div>
              );
            })}
          </div>
        </div>
      </section>

      <section id="guide" className="border-b border-black/10 bg-[#fbf8f1]">
        <div className="mx-auto max-w-7xl px-5 py-16 sm:px-8">
          <div className="mt-12 grid gap-4 lg:grid-cols-3">
            {tutorialFlows.map((flow) => {
              const Icon = flow.icon;
              return (
                <div key={flow.title} className="rounded-md border border-black/10 bg-white/80 p-5">
                  <div className="flex items-center gap-3">
                    <div className="flex h-10 w-10 items-center justify-center rounded-md bg-[#dcebe8] text-[#0f766e]">
                      <Icon className="h-5 w-5" />
                    </div>
                    <h3 className="text-lg font-semibold text-slate-900">{flow.title}</h3>
                  </div>
                  <div className="mt-4 space-y-3">
                    {flow.steps.map((item) => (
                      <div key={item} className="flex items-start gap-3 text-sm leading-6 text-slate-600">
                        <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[#0f766e]" />
                        <span>{item}</span>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </section>

      <section id="routes" className="border-b border-black/10 bg-[#f3efe6]">
        <div className="mx-auto max-w-7xl px-5 py-16 sm:px-8">
          <div className="grid gap-10 lg:grid-cols-[1fr_0.95fr]">
            <div className="rounded-lg border border-black/10 bg-[#122620] p-6 text-[#e7f2ef] sm:p-8">
              <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.18em] text-[#86c7bb]">
                <BookOpen className="h-4 w-4" />
                快速部署
              </div>
              <h2 className="mt-4 text-3xl font-semibold text-white">一条命令能跑，一套服务能落地。</h2>
              <div className="mt-6 rounded-md border border-white/10 bg-black/20 p-4 font-mono text-sm leading-7 text-[#d8eee9]">
                <div>git clone https://github.com/MatrixSeven/file-transfer-go.git</div>
                <div>cd file-transfer-go</div>
                <div>docker-compose up -d</div>
              </div>
              <p className="mt-4 text-sm leading-6 text-[#b8d8d1]">
                默认启动后访问 `http://localhost:8080`。前端基于 Next.js，后端使用 Go 提供信令与中继支持。
              </p>
            </div>

            <div className="rounded-lg border border-black/10 bg-white/80 p-6 sm:p-8">
              <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.18em] text-[#0f766e]">
                <Link2 className="h-4 w-4" />
                直达入口
              </div>
              <h2 className="mt-4 text-3xl font-semibold text-slate-900">支持按路由直达具体模式。</h2>
              <p className="mt-3 text-sm leading-6 text-slate-600">
                适合放进内部文档、IM 模板或部署后的二次导航，减少用户在首页里再做一次模式选择。
              </p>
              <div className="mt-6 space-y-3">
                {routeExamples.map((example) => (
                  <div key={example} className="rounded-md border border-black/10 bg-[#f7f4ed] px-4 py-3 font-mono text-sm text-slate-800">
                    {example}
                  </div>
                ))}
              </div>
              <div className="mt-6 flex flex-wrap gap-3 text-xs text-slate-600">
                <span className="inline-flex items-center gap-1 rounded-full border border-black/10 bg-[#f7f4ed] px-3 py-1.5">
                  <Layers3 className="h-3.5 w-3.5" />
                  多模式统一入口
                </span>
                <span className="inline-flex items-center gap-1 rounded-full border border-black/10 bg-[#f7f4ed] px-3 py-1.5">
                  <Server className="h-3.5 w-3.5" />
                  单文件 / Docker 部署
                </span>
                <span className="inline-flex items-center gap-1 rounded-full border border-black/10 bg-[#f7f4ed] px-3 py-1.5">
                  <Boxes className="h-3.5 w-3.5" />
                  文件 / 消息 / 桌面复用同一套连接
                </span>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section id="deploy" className="border-b border-black/10 bg-[#fbf8f1]">
        <div className="mx-auto max-w-7xl px-5 py-16 sm:px-8">
          <div className="grid gap-10 lg:grid-cols-[0.85fr_1.15fr]">
            <div>
              <div className="text-xs font-semibold uppercase tracking-[0.18em] text-[#0f766e]">部署方式</div>
              <h2 className="mt-3 text-3xl font-semibold leading-tight text-slate-900 sm:text-4xl">
                不同规模都能接得住。
              </h2>
              <p className="mt-4 max-w-md text-sm leading-6 text-slate-600">
                这个项目既可以当作个人工具跑在单机，也可以做成团队内部的正式服务。对外官网应该把这三种入口说明清楚。
              </p>
            </div>

            <div className="grid gap-4">
              {deployCards.map((card) => (
                <article key={card.title} className="rounded-md border border-black/10 bg-white/85 p-5">
                  <div className="flex items-center justify-between gap-4">
                    <h3 className="text-lg font-semibold text-slate-900">{card.title}</h3>
                    <Waypoints className="h-4 w-4 text-[#0f766e]" />
                  </div>
                  <p className="mt-2 text-sm leading-6 text-slate-600">{card.copy}</p>
                  <div className="mt-4 rounded-md border border-black/10 bg-[#f7f4ed] px-4 py-3 font-mono text-sm text-slate-800 whitespace-pre-line">
                    {card.command}
                  </div>
                </article>
              ))}
            </div>
          </div>

          <div className="mt-12 grid gap-4 lg:grid-cols-3">
            {faqs.map((faq) => (
              <div key={faq.title} className="rounded-md border border-black/10 bg-white/80 p-5">
                <h3 className="text-base font-semibold text-slate-900">{faq.title}</h3>
                <p className="mt-2 text-sm leading-6 text-slate-600">{faq.answer}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="bg-[#122620] text-[#e7f2ef]">
        <div className="mx-auto max-w-7xl px-5 py-14 sm:px-8">
          <div className="flex flex-col gap-6 sm:flex-row sm:items-end sm:justify-between">
            <div>
              <div className="text-xs font-semibold uppercase tracking-[0.18em] text-[#86c7bb]">开始使用</div>
              <h2 className="mt-3 text-3xl font-semibold text-white sm:text-4xl">官网说明已经足够，接下来该回到工具本身。</h2>
            </div>
            <div className="flex flex-wrap gap-3">
              <Button asChild className="h-11 rounded-md bg-[#f1b35b] px-5 text-sm text-slate-950 hover:bg-[#e4a243]">
                <Link href="/">
                  打开文件快传
                  <ArrowRight className="ml-2 h-4 w-4" />
                </Link>
              </Button>
              <Button asChild variant="outline" className="h-11 rounded-md border-white/15 bg-transparent px-5 text-sm text-white hover:bg-white/8 hover:text-white">
                <Link href="/official/help">
                  使用文档
                </Link>
              </Button>
              <Button asChild variant="outline" className="h-11 rounded-md border-white/15 bg-transparent px-5 text-sm text-white hover:bg-white/8 hover:text-white">
                <a href="https://qm.qq.com/q/Rh9mWRdPwe" target="_blank" rel="noreferrer">
                  <MessageCircle className="mr-1.5 h-4 w-4" />
                  QQ 交流群
                </a>
              </Button>
              <Button asChild variant="outline" className="h-11 rounded-md border-white/15 bg-transparent px-5 text-sm text-white hover:bg-white/8 hover:text-white">
                <a href="https://github.com/MatrixSeven/file-transfer-go" target="_blank" rel="noreferrer">
                  GitHub
                </a>
              </Button>
            </div>
          </div>
        </div>
      </section>
    </main>
  );
}
