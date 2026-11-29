"use client";

import type { LucideIcon } from "lucide-react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  BookOpen,
  ChevronDown,
  ChevronRight,
  Code2,
  Container,
  Copy,
  Download,
  ExternalLink,
  Github,
  HelpCircle,
  Home,
  Menu,
  Monitor,
  Send,
  Server,
  Settings,
  Shield,
  Smartphone,
  Users,
  Wifi,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";

import type { HelpSection } from "@/lib/help-content";

const iconMap: Record<string, LucideIcon> = {
  AlertTriangle,
  Code: Code2,
  Container,
  Copy,
  Download,
  HelpCircle,
  Monitor,
  Server,
  Settings,
  Shield,
  Smartphone,
  Users,
  Wifi,
};

interface HelpNavigationProps {
  sections: HelpSection[];
  activeSection: string;
  onSelect(sectionId: string): void;
  compact?: boolean;
}

function HelpNavigation({
  sections,
  activeSection,
  onSelect,
  compact = false,
}: HelpNavigationProps) {
  return (
    <nav className={compact ? "grid gap-1 sm:grid-cols-2" : "space-y-1"} aria-label="帮助文档目录">
      {sections.map((section) => {
        const SectionIcon = iconMap[section.icon] || HelpCircle;
        const sectionActive = activeSection === section.slug
          || Boolean(section.children?.some((child) => child.id === activeSection));
        return (
          <div key={section.slug} className={compact ? "min-w-0" : undefined}>
            <button
              type="button"
              onClick={() => onSelect(section.slug)}
              className={`group flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm transition-colors ${
                sectionActive
                  ? "bg-indigo-50 font-semibold text-indigo-700 ring-1 ring-indigo-100"
                  : "text-slate-600 hover:bg-slate-50 hover:text-slate-950"
              }`}
            >
              <SectionIcon className={`h-4 w-4 shrink-0 ${sectionActive ? "text-indigo-600" : "text-slate-400 group-hover:text-slate-600"}`} />
              <span className="truncate">{section.title}</span>
              <ChevronRight className={`ml-auto h-3.5 w-3.5 shrink-0 transition-transform ${sectionActive ? "translate-x-0.5 text-indigo-500" : "text-slate-300"}`} />
            </button>

            {!compact && section.children && section.children.length > 0 && (
              <div className="ml-4 border-l border-slate-200 py-1 pl-4">
                {section.children.map((child) => {
                  const ChildIcon = iconMap[child.icon] || ChevronRight;
                  const childActive = activeSection === child.id;
                  return (
                    <button
                      key={child.id}
                      type="button"
                      onClick={() => onSelect(child.id)}
                      className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition-colors ${
                        childActive
                          ? "bg-slate-100 font-medium text-indigo-700"
                          : "text-slate-500 hover:bg-slate-50 hover:text-slate-800"
                      }`}
                    >
                      <ChildIcon className="h-3.5 w-3.5 shrink-0" />
                      <span>{child.title}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}
    </nav>
  );
}

export default function HelpPageClient({ sections }: { sections: HelpSection[] }) {
  const [activeSection, setActiveSection] = useState(sections[0]?.slug || "");

  const trackableIds = useMemo(() => sections.flatMap((section) => [
    section.slug,
    ...(section.children?.map((child) => child.id) || []),
  ]), [sections]);

  const scrollToSection = useCallback((sectionId: string) => {
    const element = document.getElementById(sectionId);
    if (!element) return;
    element.scrollIntoView({ behavior: "smooth", block: "start" });
    setActiveSection(sectionId);
    window.history.pushState(null, "", `#${sectionId}`);
  }, []);

  useEffect(() => {
    const hash = decodeURIComponent(window.location.hash.slice(1));
    if (!hash) return;
    const frame = requestAnimationFrame(() => {
      const element = document.getElementById(hash);
      if (!element) return;
      element.scrollIntoView({ block: "start" });
      setActiveSection(hash);
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  useEffect(() => {
    let frame = 0;
    const updateActiveSection = () => {
      frame = 0;
      let current = trackableIds[0] || "";
      for (const id of trackableIds) {
        const target = document.getElementById(id);
        if (!target) continue;
        if (target.getBoundingClientRect().top <= 180) current = id;
        else break;
      }
      setActiveSection((previous) => previous === current ? previous : current);
    };
    const scheduleUpdate = () => {
      if (frame) return;
      frame = requestAnimationFrame(updateActiveSection);
    };

    updateActiveSection();
    window.addEventListener("scroll", scheduleUpdate, { passive: true });
    window.addEventListener("resize", scheduleUpdate);
    return () => {
      window.removeEventListener("scroll", scheduleUpdate);
      window.removeEventListener("resize", scheduleUpdate);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [trackableIds]);

  return (
    <main className="min-h-screen bg-slate-50 text-slate-950 selection:bg-indigo-200 selection:text-indigo-950">
      <header className="sticky top-0 z-50 border-b border-slate-200/80 bg-white/90 backdrop-blur-xl">
        <div className="mx-auto flex h-16 max-w-7xl items-center justify-between px-5 sm:px-8">
          <Link href="/official" className="flex items-center gap-3" aria-label="返回文件快传官网">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-blue-500 via-indigo-500 to-violet-600 text-white shadow-lg shadow-indigo-200">
              <Send className="h-4 w-4" />
            </span>
            <span>
              <span className="block text-sm font-semibold">文件快传</span>
              <span className="hidden text-[10px] uppercase tracking-[0.18em] text-slate-400 sm:block">Help Center</span>
            </span>
          </Link>

          <div className="flex items-center gap-2">
            <Link
              href="/official"
              className="hidden h-9 items-center gap-2 rounded-lg px-3 text-sm text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-950 sm:flex"
            >
              <ArrowLeft className="h-4 w-4" />
              返回官网
            </Link>
            <Link
              href="/"
              className="inline-flex h-9 items-center gap-2 rounded-lg bg-slate-950 px-4 text-xs font-semibold text-white transition-colors hover:bg-slate-800 sm:text-sm"
            >
              打开应用
              <ArrowRight className="h-4 w-4" />
            </Link>
          </div>
        </div>
      </header>

      <section className="relative overflow-hidden border-b border-slate-200 bg-white">
        <div className="pointer-events-none absolute inset-0">
          <div className="absolute left-1/2 top-[-11rem] h-[26rem] w-[40rem] -translate-x-1/2 rounded-full bg-indigo-100/80 blur-3xl" />
          <div className="absolute inset-0 bg-[linear-gradient(rgba(15,23,42,0.025)_1px,transparent_1px),linear-gradient(90deg,rgba(15,23,42,0.025)_1px,transparent_1px)] bg-[size:42px_42px] [mask-image:linear-gradient(to_bottom,black,transparent)]" />
        </div>
        <div className="relative mx-auto max-w-7xl px-5 py-14 sm:px-8 sm:py-20">
          <div className="max-w-3xl">
            <div className="inline-flex items-center gap-2 rounded-full border border-indigo-100 bg-indigo-50/80 px-3 py-1.5 text-xs font-semibold text-indigo-700">
              <BookOpen className="h-3.5 w-3.5" />
              使用帮助与部署文档
            </div>
            <h1 className="mt-6 text-4xl font-semibold tracking-[-0.045em] text-slate-950 sm:text-5xl lg:text-6xl">
              从第一次传输，到正式部署。
            </h1>
            <p className="mt-5 max-w-2xl text-base leading-8 text-slate-600 sm:text-lg">
              在这里了解文件快传的使用方式、端口配置、安全建议、数据链路和常见问题。
            </p>
            <div className="mt-8 flex flex-wrap gap-2 text-xs text-slate-500">
              {["Docker 部署", "HTTPS 配置", "WebRTC 网络", "安全建议"].map((item) => (
                <span key={item} className="rounded-full border border-slate-200 bg-white px-3 py-1.5 shadow-sm">{item}</span>
              ))}
            </div>
          </div>
        </div>
      </section>

      <div className="mx-auto max-w-7xl px-5 py-8 sm:px-8 sm:py-12">
        <details className="group mb-7 rounded-2xl border border-slate-200 bg-white shadow-sm lg:hidden">
          <summary className="flex cursor-pointer list-none items-center gap-3 px-4 py-4 text-sm font-semibold text-slate-900 [&::-webkit-details-marker]:hidden">
            <Menu className="h-4 w-4 text-indigo-600" />
            文档目录
            <ChevronDown className="ml-auto h-4 w-4 text-slate-400 transition-transform group-open:rotate-180" />
          </summary>
          <div className="border-t border-slate-100 p-3">
            <HelpNavigation
              sections={sections}
              activeSection={activeSection}
              onSelect={scrollToSection}
              compact
            />
          </div>
        </details>

        <div className="grid items-start gap-10 lg:grid-cols-[17rem_minmax(0,1fr)] lg:gap-14">
          <aside className="sticky top-24 hidden max-h-[calc(100vh-7rem)] overflow-y-auto rounded-2xl border border-slate-200 bg-white p-4 shadow-sm lg:block">
            <div className="mb-3 flex items-center gap-2 px-3 py-2">
              <BookOpen className="h-4 w-4 text-indigo-600" />
              <h2 className="text-sm font-semibold text-slate-950">文档目录</h2>
            </div>
            <HelpNavigation
              sections={sections}
              activeSection={activeSection}
              onSelect={scrollToSection}
            />
            <div className="mt-5 border-t border-slate-100 px-3 pt-5">
              <a
                href="https://github.com/MatrixSeven/file-transfer-go/issues"
                target="_blank"
                rel="noreferrer"
                className="flex items-center gap-2 text-xs text-slate-500 transition-colors hover:text-indigo-600"
              >
                <Github className="h-3.5 w-3.5" />
                文档有问题？提交反馈
                <ExternalLink className="ml-auto h-3 w-3" />
              </a>
            </div>
          </aside>

          <article className="min-w-0">
            {sections.map((section, index) => {
              const SectionIcon = iconMap[section.icon] || HelpCircle;
              return (
                <section
                  key={section.slug}
                  id={section.slug}
                  className="scroll-mt-24 pb-12 last:pb-0 sm:pb-16"
                >
                  <div className="mb-5 flex items-center gap-4">
                    <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-gradient-to-br from-indigo-50 to-blue-50 text-indigo-600 ring-1 ring-indigo-100">
                      <SectionIcon className="h-5 w-5" />
                    </span>
                    <div>
                      <div className="text-[10px] font-semibold uppercase tracking-[0.2em] text-slate-400">
                        Guide {String(index + 1).padStart(2, "0")}
                      </div>
                      <h2 className="mt-1 text-2xl font-semibold tracking-tight text-slate-950 sm:text-3xl">{section.title}</h2>
                    </div>
                  </div>

                  <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
                    <div className="h-1 bg-gradient-to-r from-blue-500 via-indigo-500 to-violet-500" />
                    <div
                      className="help-md-content prose prose-slate max-w-none px-5 py-6 sm:px-8 sm:py-8
                        prose-headings:scroll-mt-24 prose-headings:font-semibold prose-headings:tracking-tight prose-headings:text-slate-950
                        prose-h2:mt-9 prose-h2:border-b prose-h2:border-slate-100 prose-h2:pb-3 prose-h2:text-xl
                        prose-h3:mt-7 prose-h3:text-lg prose-h4:text-base
                        prose-p:leading-8 prose-p:text-slate-600
                        prose-a:font-medium prose-a:text-indigo-600 prose-a:no-underline hover:prose-a:text-indigo-500 hover:prose-a:underline
                        prose-strong:font-semibold prose-strong:text-slate-900
                        prose-code:rounded-md prose-code:bg-indigo-50 prose-code:px-1.5 prose-code:py-0.5 prose-code:text-[13px] prose-code:font-medium prose-code:text-indigo-700 prose-code:before:content-none prose-code:after:content-none
                        prose-pre:overflow-x-auto prose-pre:rounded-xl prose-pre:border prose-pre:border-slate-800 prose-pre:bg-slate-950 prose-pre:shadow-inner
                        prose-pre:code:bg-transparent prose-pre:p-0 prose-pre:text-[13px] prose-pre:font-normal prose-pre:text-slate-200
                        prose-blockquote:rounded-r-xl prose-blockquote:border-l-4 prose-blockquote:border-indigo-400 prose-blockquote:bg-indigo-50/70 prose-blockquote:px-5 prose-blockquote:py-3 prose-blockquote:not-italic prose-blockquote:text-slate-600
                        prose-ul:text-slate-600 prose-ol:text-slate-600 prose-li:my-1.5 prose-li:leading-7 prose-li:marker:text-indigo-500
                        prose-table:overflow-hidden prose-table:rounded-xl prose-table:text-sm
                        prose-th:bg-slate-50 prose-th:font-semibold prose-th:text-slate-900
                        prose-td:text-slate-600
                        prose-img:mx-auto prose-img:w-48 prose-img:rounded-2xl prose-img:border prose-img:border-slate-200 prose-img:bg-slate-50 prose-img:p-3 prose-img:shadow-sm
                        prose-hr:border-slate-200"
                      dangerouslySetInnerHTML={{ __html: section.contentHtml }}
                    />
                  </div>
                </section>
              );
            })}

            <div className="rounded-2xl bg-slate-950 p-6 text-white sm:p-8">
              <div className="flex flex-col gap-6 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <div className="text-xs font-semibold uppercase tracking-[0.2em] text-cyan-300">Ready to transfer</div>
                  <h2 className="mt-3 text-2xl font-semibold">已经了解清楚？现在就试一次。</h2>
                  <p className="mt-2 text-sm leading-6 text-slate-400">无需账号，创建房间后分享 6 位取件码即可。</p>
                </div>
                <Link
                  href="/"
                  className="inline-flex h-11 shrink-0 items-center justify-center gap-2 rounded-xl bg-white px-5 text-sm font-semibold text-slate-950 transition-colors hover:bg-indigo-50"
                >
                  打开文件快传
                  <ArrowRight className="h-4 w-4" />
                </Link>
              </div>
            </div>
          </article>
        </div>
      </div>

      <footer className="border-t border-slate-200 bg-white px-5 py-7 sm:px-8">
        <div className="mx-auto flex max-w-7xl flex-col gap-4 text-xs text-slate-500 sm:flex-row sm:items-center sm:justify-between">
          <span>文件快传 · 使用帮助</span>
          <div className="flex items-center gap-5">
            <Link href="/official" className="inline-flex items-center gap-1.5 hover:text-slate-950">
              <Home className="h-3.5 w-3.5" />
              官网
            </Link>
            <a href="https://github.com/MatrixSeven/file-transfer-go" target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 hover:text-slate-950">
              <Github className="h-3.5 w-3.5" />
              GitHub
            </a>
          </div>
        </div>
      </footer>
    </main>
  );
}
