import { SiteLogo, SiteFooter, SiteTitle } from "@/components/SiteAppearance";
import Link from "next/link";
import { ArrowRight, ArrowUpRight, BookOpen, Check, Download, Files, Github, Laptop, MessageSquare, Monitor, ShieldCheck, Upload } from "lucide-react";

export const metadata = {
  title: "文件快传｜简单、开源的跨设备传输工具",
  description: "在浏览器之间传文件、同步目录、互发消息和共享桌面。支持断点恢复与完整性校验，也可以部署在自己的服务器上。",
};

const capabilities = [
  { icon: Files, title: "文件与目录", detail: "从一张照片到整个文件夹，保留目录结构。支持动态分片、完整性校验和断点恢复。", note: "文件传输 / 目录同步" },
  { icon: MessageSquare, title: "文字与图片", detail: "复制一段文字、分享一张截图。在电脑与手机之间互传，不必添加好友或新建群聊。", note: "双向消息 / 跨设备复制" },
  { icon: Monitor, title: "桌面与语音", detail: "通过 WebRTC 分享屏幕画面与声音，用于临时演示、协助排障和远程沟通。", note: "屏幕共享 / 实时语音" },
];
const steps = [
  { title: "选择要传的内容", detail: "打开应用，选择文件、目录、消息或桌面共享。" },
  { title: "分享取件码", detail: "把生成的 6 位取件码、链接或二维码发给对方。" },
  { title: "连接后开始传输", detail: "优先尝试 P2P，首次建连失败可按设置使用 WS。传输中不自动换路。" },
];
const reliability = [
  ["校验完成，才算传完", "逐片哈希、链式校验与完成确认保持一致，文件完整落盘后再显示完成。"],
  ["断线后，从确认的断点恢复", "恢复位置以接收端已安全保存的检查点为准，不把尚未落盘的数据当作完成。"],
  ["大文件直接写入目标位置", "浏览器支持文件系统 API 时使用流式写入，IndexedDB 只保存少量恢复信息。"],
  ["传输内容不落服务器磁盘", "P2P 直接连接浏览器；WS 中继仅实时转发。部署数据目录保存配置、账号及运行记录。"],
];
const faqs = [
  ["P2P 中断后会切换到 WS 吗？", "不会。P2P 一旦建立，当前房间保持使用 P2P；中断后暂停，通过重连和断点恢复继续。只有首次 P2P 建连失败时，才允许选择 WS。"],
  ["大文件会占满浏览器存储吗？", "支持文件系统写入的浏览器会直接把内容写入你选择的目标文件。没有该能力时只能使用受大小限制的内存接收；大文件建议在 HTTPS 下使用 Chrome 或 Edge。"],
  ["可以部署到局域网吗？", "可以。服务器与设备处于同一内网时，可以在本地网络内建立连接。桌面共享、剪贴板及文件系统能力仍受浏览器安全上下文限制，建议配置 HTTPS。"],
  ["需要注册账号吗？", "日常传输无需注册。管理员可以在后台设置创建房间的访问密码；后台管理账号与传输房间彼此独立。"],
];

function Brand() {
  return <Link href="/official" className="inline-flex items-center gap-3">
    <SiteLogo><span className="flex h-9 w-9 items-center justify-center rounded-lg bg-teal-800 text-white"><ArrowUpRight className="h-5 w-5" /></span></SiteLogo>
    <span className="max-w-[35vw] truncate text-base font-semibold tracking-tight text-slate-900"><SiteTitle /></span>
  </Link>;
}

export default function OfficialPage() {
  return (
    <main className="min-h-screen bg-[#f8faf9] text-slate-900 selection:bg-teal-100">
      <header className="sticky top-0 z-50 border-b border-slate-200 bg-white">
        <div className="mx-auto flex h-[72px] max-w-6xl items-center justify-between gap-5 px-5 sm:px-8">
          <Brand />
          <nav className="hidden items-center gap-7 text-sm text-slate-600 md:flex" aria-label="官网导航">
            <a href="#capabilities" className="hover:text-teal-800">功能</a>
            <a href="#workflow" className="hover:text-teal-800">如何使用</a>
            <a href="#deploy" className="hover:text-teal-800">自行部署</a>
            <Link href="/official/help" className="hover:text-teal-800">帮助文档</Link>
          </nav>
          <Link href="/" className="inline-flex h-9 items-center gap-2 rounded-lg bg-teal-800 px-4 text-sm font-medium text-white transition-colors hover:bg-teal-900">
            打开应用<ArrowUpRight className="h-4 w-4" />
          </Link>
        </div>
      </header>

      <section className="border-b border-slate-200">
        <div className="mx-auto grid max-w-6xl items-center gap-12 px-5 py-14 sm:px-8 sm:py-20 lg:grid-cols-[1.05fr_1fr] lg:gap-16 lg:py-24">
          <div>
            <p className="flex items-center gap-2 text-xs font-medium tracking-wide text-teal-800"><span className="h-1.5 w-1.5 rounded-full bg-teal-700" />开源 / 无需注册 / 可自行部署</p>
            <h1 className="mt-6 text-4xl font-semibold leading-[1.3] tracking-tight sm:text-5xl lg:text-[54px]">文件传过去，<br />事情就简单了。</h1>
            <p className="mt-6 max-w-lg text-base leading-8 text-slate-600">电脑、手机，同事的另一台设备。<br className="hidden sm:block" />打开浏览器，分享取件码，让文件直接到达对方。</p>
            <div className="mt-8 flex flex-wrap items-center gap-4">
              <Link href="/" className="inline-flex h-12 items-center gap-3 rounded-lg bg-teal-800 px-6 text-sm font-medium text-white hover:bg-teal-900">开始传输<ArrowRight className="h-4 w-4" /></Link>
              <a href="https://github.com/MatrixSeven/file-transfer-go" target="_blank" rel="noreferrer" className="inline-flex h-12 items-center gap-2 rounded-lg border border-slate-300 bg-white px-5 text-sm font-medium text-slate-700 hover:border-slate-400"><Github className="h-4 w-4" />查看源码</a>
            </div>
            <div className="mt-8 flex flex-wrap gap-5 text-xs text-slate-600">
              {["无需安装客户端", "支持断点恢复", "文件完整性校验"].map(item => <span key={item} className="flex items-center gap-1.5"><Check className="h-3.5 w-3.5 text-teal-700" />{item}</span>)}
            </div>
          </div>

          <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-[0_12px_40px_rgba(20,50,35,0.06)]">
            <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4">
              <span className="flex items-center gap-2 text-sm font-medium"><Files className="h-4 w-4 text-teal-700" />文件传输</span>
              <span className="text-xs text-slate-500">操作示意</span>
            </div>
            <div className="p-5 sm:p-7">
              <div className="flex items-center gap-5 border-b border-slate-100 pb-4 text-xs">
                <span className="font-medium text-teal-800">发送文件</span><span className="text-slate-500">同步目录</span><span className="text-slate-500">接收文件</span>
              </div>
              <Link href="/" className="mt-5 flex flex-col items-center rounded-xl border border-dashed border-slate-300 bg-[#f6f9f7] px-5 py-10 text-center transition-colors hover:border-teal-600 hover:bg-teal-50">
                <span className="mb-4 flex h-12 w-12 items-center justify-center rounded-xl border border-slate-200 bg-white text-teal-700"><Upload className="h-6 w-6" strokeWidth={1.5} /></span>
                <span className="text-base font-medium text-slate-800">把文件放进来</span>
                <span className="mt-2 text-xs text-slate-500">打开应用后，拖入文件或点击选择</span>
                <span className="mt-5 inline-flex items-center gap-1.5 text-xs font-medium text-teal-800">打开传输工作台<ArrowRight className="h-3.5 w-3.5" /></span>
              </Link>
              <div className="mt-5 flex items-start gap-2.5 text-xs leading-6 text-slate-500"><ShieldCheck className="mt-1 h-4 w-4 shrink-0 text-teal-700" />选好文件后分享取件码，对方连接后开始传输。</div>
            </div>
            <div className="flex items-center justify-between border-t border-slate-100 bg-slate-50 px-6 py-3 text-[11px] text-slate-500"><span>浏览器之间的临时连接</span><span>WebRTC / WebSocket</span></div>
          </div>
        </div>
      </section>

      <section id="capabilities" className="scroll-mt-24 bg-white">
        <div className="mx-auto max-w-6xl px-5 py-16 sm:px-8 sm:py-20">
          <p className="text-xs font-medium text-teal-800">不止文件</p>
          <h2 className="mt-3 text-2xl font-semibold tracking-tight sm:text-3xl">日常传递，一个入口。</h2>
          <div className="mt-10 grid gap-8 md:grid-cols-3 md:gap-10">
            {capabilities.map(({ icon: Icon, title, detail, note }) => <article key={title} className="border-t border-slate-200 pt-6">
              <Icon className="h-6 w-6 text-teal-800" strokeWidth={1.5} />
              <h3 className="mt-5 text-lg font-semibold">{title}</h3>
              <p className="mt-3 text-sm leading-7 text-slate-600">{detail}</p>
              <p className="mt-5 text-xs text-slate-500">{note}</p>
            </article>)}
          </div>
        </div>
      </section>

      <section id="workflow" className="scroll-mt-24 border-y border-slate-200">
        <div className="mx-auto max-w-6xl px-5 py-16 sm:px-8 sm:py-20">
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div><p className="text-xs font-medium text-teal-800">如何使用</p><h2 className="mt-3 text-2xl font-semibold tracking-tight sm:text-3xl">三步，把内容交给对方。</h2></div>
            <Link href="/official/help" className="inline-flex items-center gap-2 text-sm text-teal-800">查看详细教程<ArrowRight className="h-4 w-4" /></Link>
          </div>
          <ol className="mt-10 grid gap-8 md:grid-cols-3">
            {steps.map((step, index) => <li key={step.title} className="flex gap-4">
              <span className="pt-1 font-mono text-sm text-teal-700">0{index + 1}</span>
              <div><h3 className="font-semibold">{step.title}</h3><p className="mt-3 text-sm leading-7 text-slate-600">{step.detail}</p></div>
            </li>)}
          </ol>
        </div>
      </section>

      <section id="engineering" className="scroll-mt-24 bg-white">
        <div className="mx-auto grid max-w-6xl gap-10 px-5 py-16 sm:px-8 sm:py-20 lg:grid-cols-[0.8fr_1.2fr] lg:gap-20">
          <div><p className="text-xs font-medium text-teal-800">传得快，也要传得完整</p><h2 className="mt-3 text-2xl font-semibold leading-snug tracking-tight sm:text-3xl">进度条之外，<br />还有可靠的确认。</h2><p className="mt-5 text-sm leading-7 text-slate-600">传输策略有清楚的边界。不会因为路径提示变化，在传到一半时自动换通道。</p></div>
          <div className="grid gap-7 sm:grid-cols-2">
            {reliability.map(([title, detail]) => <article key={title} className="border-t border-slate-200 pt-4"><h3 className="text-sm font-semibold">{title}</h3><p className="mt-3 text-sm leading-7 text-slate-600">{detail}</p></article>)}
          </div>
        </div>
      </section>

      <section id="deploy" className="scroll-mt-24 border-y border-slate-200">
        <div className="mx-auto max-w-6xl px-5 py-16 sm:px-8 sm:py-20">
          <p className="text-xs font-medium text-teal-800">自己部署，自己掌控</p>
          <h2 className="mt-3 text-2xl font-semibold tracking-tight sm:text-3xl">放在你信任的服务器上。</h2>
          <p className="mt-4 max-w-2xl text-sm leading-7 text-slate-600">公网、家庭或公司局域网均可部署。前端已嵌入 Go 二进制，也可通过 Docker Compose 构建运行。</p>
          <div className="mt-8 grid gap-5 md:grid-cols-2">
            <article className="rounded-xl border border-slate-200 bg-white p-6">
              <div className="flex items-center gap-3"><Laptop className="h-5 w-5 text-teal-700" /><h3 className="font-semibold">Docker Compose</h3></div>
              <p className="mt-3 text-sm leading-6 text-slate-600">在项目目录构建当前版本，数据使用独立持久卷。</p>
              <pre className="mt-5 overflow-x-auto rounded-lg border border-slate-200 bg-slate-50 p-4 text-xs leading-6 text-slate-700"><code>docker compose up -d --build</code></pre>
            </article>
            <article className="rounded-xl border border-slate-200 bg-white p-6">
              <div className="flex items-center gap-3"><Download className="h-5 w-5 text-teal-700" /><h3 className="font-semibold">单文件运行</h3></div>
              <p className="mt-3 text-sm leading-6 text-slate-600">下载对应平台的发布文件，无需单独部署前端。</p>
              <a href="https://github.com/MatrixSeven/file-transfer-go/releases" target="_blank" rel="noreferrer" className="mt-5 inline-flex items-center gap-2 text-sm font-medium text-teal-800">查看发布版本<ArrowUpRight className="h-4 w-4" /></a>
            </article>
          </div>
          <p className="mt-6 text-xs leading-6 text-slate-600">升级前请保留原数据目录。新安装不使用默认弱密码，具体配置见<Link href="/official/help" className="ml-1 text-teal-800 underline underline-offset-4">部署文档</Link>。</p>
        </div>
      </section>

      <section className="bg-white">
        <div className="mx-auto grid max-w-6xl gap-8 px-5 py-16 sm:px-8 sm:py-20 lg:grid-cols-[0.8fr_1.2fr] lg:gap-20">
          <div><p className="text-xs font-medium text-teal-800">常见问题</p><h2 className="mt-3 text-2xl font-semibold tracking-tight sm:text-3xl">开始之前，了解这些。</h2></div>
          <div>{faqs.map(([question, answer]) => <details key={question} className="group border-b border-slate-200 py-5 first:border-t">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-4 text-sm font-medium [&::-webkit-details-marker]:hidden">{question}<span className="text-lg font-normal text-teal-700 group-open:hidden" aria-hidden="true">+</span><span className="hidden text-lg font-normal text-teal-700 group-open:block" aria-hidden="true">−</span></summary>
            <p className="mt-4 pr-5 text-sm leading-7 text-slate-600">{answer}</p>
          </details>)}</div>
        </div>
      </section>

      <SiteFooter><footer className="border-t border-slate-200">
        <div className="mx-auto flex max-w-6xl flex-col gap-6 px-5 py-8 sm:flex-row sm:items-center sm:justify-between sm:px-8">
          <Brand />
          <div className="flex flex-wrap items-center gap-6 text-xs text-slate-600">
            <Link href="/official/help" className="inline-flex items-center gap-1.5 hover:text-teal-800"><BookOpen className="h-3.5 w-3.5" />使用帮助</Link>
            <a href="https://github.com/MatrixSeven/file-transfer-go" target="_blank" rel="noreferrer" className="hover:text-teal-800">GitHub</a>
            <a href="https://github.com/MatrixSeven/file-transfer-go/issues" target="_blank" rel="noreferrer" className="hover:text-teal-800">反馈问题</a>
            <a href="https://qm.qq.com/q/Rh9mWRdPwe" target="_blank" rel="noreferrer" className="hover:text-teal-800">QQ 交流群</a>
          </div>
        </div>
      </footer></SiteFooter>
    </main>
  );
}
