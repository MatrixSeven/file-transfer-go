"use client";

import { SiteLogo, SiteTitle, gradientStyles, useAppearance } from './SiteAppearance';
import React from 'react';
import { Github, Globe } from 'lucide-react';

export default function Hero() {
  const { site } = useAppearance();
  const { accent } = gradientStyles(site.gradient);
  return (
    <div className="text-center mb-3 sm:mb-6 animate-fade-in-up">
      <h1 className={`text-2xl sm:text-3xl md:text-4xl font-bold mb-2 [&_.site-logo]:inline-block [&_.site-logo]:align-middle [&_.site-logo]:mr-3 ${accent ? '' : 'bg-gradient-to-r from-blue-600 via-purple-600 to-indigo-600 bg-clip-text text-transparent'}`}>
        <SiteLogo /><SiteTitle />
      </h1>
      <p className="text-sm sm:text-base text-slate-600 max-w-xl mx-auto leading-relaxed px-4 mb-1.5 sm:mb-3">
        <span className="text-xs sm:text-sm text-slate-500">基于WebRTC的端到端服务 - 无需注册，即传即用</span>
      </p>
      
      {/* GitHub开源链接和帮助 */}
      <div className="flex items-center justify-center gap-2 mb-2 sm:mb-4">
        <a
          href="https://github.com/MatrixSeven/file-transfer-go"
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 px-3 py-1.5 text-xs sm:text-sm text-slate-600 hover:text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-full transition-colors duration-200 border border-slate-200 hover:border-slate-300"
        >
          <Github className="w-3 h-3 sm:w-4 sm:h-4" />
          <span className="font-medium">开源地址</span>
        </a>

        <a
          href="/official"
          target="_blank" rel="noopener noreferrer"
          className="inline-flex items-center gap-1 px-3 py-1.5 text-xs sm:text-sm text-slate-600 hover:text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-full transition-colors duration-200 border border-slate-200 hover:border-slate-300"
        >
          <Globe className="w-3 h-3 sm:w-4 sm:h-4" />
          <span className="font-medium">官方教程</span>
        </a>
      </div>
      
      {/* 分割线 */}
      <div style={accent} className="w-full max-w-2xl h-0.5 bg-gradient-to-r from-blue-400 via-purple-400 to-indigo-400 mx-auto mt-2 mb-2 opacity-60"></div>
    </div>
  );
}
