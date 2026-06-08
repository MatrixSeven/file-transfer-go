"use client";

import React, { useState, useEffect } from 'react';
import {
  Book,
  Server,
  Download,
  Code,
  Container,
  ChevronRight,
  AlertTriangle,
  Monitor,
  Settings,
  Shield,
  Wifi,
  Users,
  HelpCircle,
  Copy,
  Smartphone,
  ArrowLeft,
} from 'lucide-react';
import Link from 'next/link';
import type { HelpSection } from '@/lib/help-content';

const iconMap: Record<string, React.ReactNode> = {
  Server: <Server className="w-5 h-5 text-blue-600" />,
  Container: <Container className="w-4 h-4 text-blue-500" />,
  Download: <Download className="w-4 h-4 text-green-500" />,
  Code: <Code className="w-4 h-4 text-purple-500" />,
  Monitor: <Monitor className="w-5 h-5 text-blue-600" />,
  Settings: <Settings className="w-5 h-5 text-blue-600" />,
  Shield: <Shield className="w-5 h-5 text-blue-600" />,
  Wifi: <Wifi className="w-5 h-5 text-blue-600" />,
  Users: <Users className="w-5 h-5 text-blue-600" />,
  HelpCircle: <HelpCircle className="w-5 h-5 text-blue-600" />,
  Copy: <Copy className="w-4 h-4 text-blue-500" />,
  Smartphone: <Smartphone className="w-4 h-4 text-blue-500" />,
  AlertTriangle: <AlertTriangle className="w-4 h-4 text-yellow-500" />,
};

const sectionIconMap: Record<string, React.ReactNode> = {
  Server: <Server className="w-6 h-6 text-blue-600" />,
  Monitor: <Monitor className="w-6 h-6 text-blue-600" />,
  Settings: <Settings className="w-6 h-6 text-blue-600" />,
  Shield: <Shield className="w-6 h-6 text-blue-600" />,
  Wifi: <Wifi className="w-6 h-6 text-blue-600" />,
  Users: <Users className="w-6 h-6 text-blue-600" />,
  HelpCircle: <HelpCircle className="w-6 h-6 text-blue-600" />,
};

export default function HelpPageClient({ sections }: { sections: HelpSection[] }) {
  const [activeSection, setActiveSection] = useState(sections[0]?.slug || '');
  const [sidebarLeft, setSidebarLeft] = useState(0);

  useEffect(() => {
    const container = document.querySelector('.help-md-content');
    if (!container) return;
    container.querySelectorAll('img').forEach((img) => {
      const wrapper = document.createElement('div');
      wrapper.className = 'flex flex-col items-center my-6';
      const card = document.createElement('div');
      card.className = 'bg-gray-50 rounded-xl border border-gray-200 p-4 text-center';
      img.className = 'w-40 h-40 rounded-lg mx-auto';
      img.parentNode?.insertBefore(wrapper, img);
      wrapper.appendChild(card);
      card.appendChild(img);
      const label = document.createElement('p');
      label.className = 'text-sm text-gray-500 mt-2';
      label.textContent = img.alt || '';
      card.appendChild(label);
    });
  }, [sections]);

  const scrollToSection = (sectionId: string) => {
    const element = document.getElementById(sectionId);
    if (element) {
      element.scrollIntoView({ behavior: 'smooth' });
      setActiveSection(sectionId);
      window.history.pushState(null, '', `#${sectionId}`);
    }
  };

  useEffect(() => {
    const hash = window.location.hash.replace('#', '');
    if (hash) {
      setTimeout(() => {
        const element = document.getElementById(hash);
        if (element) {
          element.scrollIntoView({ behavior: 'smooth' });
          setActiveSection(hash);
        }
      }, 100);
    }
  }, []);

  useEffect(() => {
    const handleScroll = () => {
      const scrollPosition = window.scrollY + 100;

      // Collect all trackable elements: children first (more specific), then parents
      const targets: { id: string; top: number; bottom: number }[] = [];
      for (const section of sections) {
        if (section.children) {
          for (const child of section.children) {
            const el = document.getElementById(child.id);
            if (el) targets.push({ id: child.id, top: el.offsetTop, bottom: el.offsetTop + el.offsetHeight });
          }
        }
        const el = document.getElementById(section.slug);
        if (el) targets.push({ id: section.slug, top: el.offsetTop, bottom: el.offsetTop + el.offsetHeight });
      }

      for (const t of targets) {
        if (scrollPosition >= t.top && scrollPosition < t.bottom) {
          setActiveSection(t.id);
          if (window.location.hash !== `#${t.id}`) {
            window.history.replaceState(null, '', `#${t.id}`);
          }
          break;
        }
      }
    };
    window.addEventListener('scroll', handleScroll);
    return () => window.removeEventListener('scroll', handleScroll);
  }, [sections]);

  useEffect(() => {
    const update = () => {
      const container = document.querySelector('.help-content-container');
      if (container) {
        const rect = container.getBoundingClientRect();
        setSidebarLeft(rect.left + 24);
      }
    };
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);

  return (
    <div className="help-content-container w-[95%] lg:w-[70%] max-w-none mx-auto p-4 lg:p-6">
      <div className="text-center mb-8 lg:mb-12">
        <div className="flex items-center justify-center gap-3 mb-4">
          <div className="p-3 bg-blue-100 rounded-xl">
            <Book className="w-8 h-8 text-blue-600" />
          </div>
          <h1 className="text-2xl lg:text-3xl font-bold text-gray-900">使用帮助</h1>
        </div>
        <p className="text-base lg:text-lg text-gray-600 max-w-2xl mx-auto">
          详细的部署指南和使用说明，帮助您快速上手文件传输工具
        </p>
      </div>

      <div className="relative">
        {/* 返回官网 - 桌面 */}
        <div className="hidden lg:block">
          <div
            className="fixed bg-white rounded-xl shadow-lg border border-gray-200 p-4 z-20"
            style={{ left: `${sidebarLeft}px`, top: '2rem', width: '256px' }}
          >
            <Link
              href="/official"
              className="flex items-center gap-3 px-3 py-2 rounded-lg text-left transition-colors hover:bg-blue-50 text-blue-600 hover:text-blue-700"
            >
              <ArrowLeft className="w-5 h-5" />
              <span className="text-sm font-medium">返回官网</span>
            </Link>
          </div>
        </div>

        {/* 返回官网 - 移动端 */}
        <div className="lg:hidden">
          <div className="fixed left-4 top-4 z-20">
            <Link
              href="/official"
              className="flex items-center gap-2 px-3 py-2 bg-white rounded-lg shadow-lg border border-gray-200 text-blue-600 hover:text-blue-700 hover:bg-blue-50 transition-colors"
            >
              <ArrowLeft className="w-4 h-4" />
              <span className="text-xs font-medium">返回官网</span>
            </Link>
          </div>
        </div>

        {/* 侧边栏目录 - 桌面 */}
        <div className="hidden lg:block">
          <div
            className="fixed w-64 bg-white rounded-xl shadow-lg border border-gray-200 p-6 max-h-[calc(100vh-10rem)] overflow-y-auto z-10"
            style={{ left: `${sidebarLeft}px`, top: '7rem' }}
          >
            <h3 className="text-lg font-semibold text-gray-900 mb-4">目录</h3>
            <nav className="space-y-2">
              {sections.map((section) => (
                <div key={section.slug}>
                  <button
                    onClick={() => scrollToSection(section.slug)}
                    className={`w-full flex items-center gap-3 px-3 py-2 rounded-lg text-left transition-colors ${
                      activeSection === section.slug
                        ? 'bg-blue-50 text-blue-700 border border-blue-200'
                        : 'hover:bg-gray-50 text-gray-700'
                    }`}
                  >
                    {iconMap[section.icon]}
                    <span className="text-sm font-medium">{section.title}</span>
                    <ChevronRight className="w-4 h-4 ml-auto" />
                  </button>
                  {section.children && (
                    <div className="ml-8 mt-1 space-y-1">
                      {section.children.map((child) => (
                        <button
                          key={child.id}
                          onClick={() => scrollToSection(child.id)}
                          className={`w-full flex items-center gap-2 px-3 py-1.5 rounded-md text-left transition-colors ${
                            activeSection === child.id
                              ? 'bg-blue-100 text-blue-600 border border-blue-200'
                              : 'hover:bg-gray-50 text-gray-600'
                          }`}
                        >
                          {iconMap[child.icon]}
                          <span className="text-xs text-gray-700">{child.title}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </nav>
          </div>
        </div>

        {/* 移动端目录 */}
        <div className="lg:hidden mb-6 mt-16">
          <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-4 sticky top-4 max-h-[calc(100vh-2rem)] overflow-y-auto">
            <h3 className="text-base font-semibold text-gray-900 mb-3">目录</h3>
            <nav className="space-y-1">
              {sections.map((section) => (
                <div key={section.slug}>
                  <button
                    onClick={() => scrollToSection(section.slug)}
                    className={`w-full flex items-center gap-2 px-3 py-2 rounded-lg text-left transition-colors ${
                      activeSection === section.slug
                        ? 'bg-blue-50 text-blue-700 border border-blue-200'
                        : 'hover:bg-gray-50 text-gray-700'
                    }`}
                  >
                    {iconMap[section.icon]}
                    <span className="text-xs font-medium">{section.title}</span>
                    <ChevronRight className="w-3 h-3 ml-auto" />
                  </button>
                  {section.children && (
                    <div className="ml-6 mt-1 space-y-1">
                      {section.children.map((child) => (
                        <button
                          key={child.id}
                          onClick={() => scrollToSection(child.id)}
                          className={`w-full flex items-center gap-2 px-3 py-1.5 rounded-md text-left transition-colors ${
                            activeSection === child.id
                              ? 'bg-blue-100 text-blue-600 border border-blue-200'
                              : 'hover:bg-gray-50 text-gray-600'
                          }`}
                        >
                          {iconMap[child.icon]}
                          <span className="text-xs text-gray-700">{child.title}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </nav>
          </div>
        </div>

        {/* 内容区 */}
        <div className="lg:ml-72 lg:mr-4">
          {sections.map((section) => (
            <section
              key={section.slug}
              id={section.slug}
              className="mb-6 scroll-mt-16 lg:scroll-mt-20"
            >
              <div className="flex items-center gap-3 mb-4 lg:mb-6">
                <div className="p-2 lg:p-3 bg-blue-100 rounded-lg">
                  {sectionIconMap[section.icon]}
                </div>
                <h2 className="text-xl lg:text-2xl font-bold text-gray-900">{section.title}</h2>
              </div>
              <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-4 lg:p-6">
                <div
                  className="help-md-content prose prose-slate prose-sm max-w-none
                    prose-headings:text-gray-900 prose-headings:font-semibold
                    prose-h2:text-xl prose-h2:mt-6 prose-h2:mb-4 prose-h2:scroll-mt-20
                    prose-h3:text-lg prose-h3:mt-4 prose-h3:mb-3
                    prose-h4:text-base prose-h4:font-semibold prose-h4:mt-3 prose-h4:mb-2
                    prose-p:text-gray-700 prose-p:leading-7
                    prose-a:text-blue-600 prose-a:hover:underline
                    prose-strong:text-gray-900
                    prose-code:bg-blue-50 prose-code:text-blue-700 prose-code:px-1.5 prose-code:py-0.5 prose-code:rounded-md prose-code:text-[13px] prose-code:font-mono prose-code:before:content-none prose-code:after:content-none
                    prose-pre:bg-[#f6f8fa] prose-pre:border prose-pre:border-gray-200 prose-pre:rounded-lg prose-pre:p-4
                    prose-pre:code:text-gray-800 prose-pre:code:bg-transparent prose-pre:code:p-0 prose-pre:code:font-mono prose-pre:code:text-[13px]
                    prose-blockquote:border-l-4 prose-blockquote:border-blue-400 prose-blockquote:bg-blue-50 prose-blockquote:rounded-r-lg prose-blockquote:py-3 prose-blockquote:px-4 prose-blockquote:not-italic prose-blockquote:text-gray-700
                    prose-blockquote:strong:text-blue-900 prose-blockquote:strong:font-semibold
                    prose-ul:text-gray-700 prose-ol:text-gray-700
                    prose-li:leading-7
                    prose-table:text-sm
                    prose-th:bg-gray-50 prose-th:font-semibold prose-th:text-gray-900
                    prose-td:text-gray-700
                    prose-img:mx-auto prose-img:rounded-lg
                    prose-hr:border-gray-200"
                  dangerouslySetInnerHTML={{ __html: section.contentHtml }}
                />
              </div>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
