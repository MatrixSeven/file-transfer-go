"use client";

/* eslint-disable @next/next/no-img-element -- The QR source is configured at runtime and may be an external URL. */

import React from 'react';
import { Users } from 'lucide-react';

interface WeChatGroupProps {
    title?: string;
    subtitle?: string;
    qrUrl?: string;
}

export default function WeChatGroup({ title, subtitle, qrUrl }: WeChatGroupProps) {
    const displayTitle = title || '加入微信交流群';
    const displaySubtitle = subtitle || '佬们有意见/建议/bug反馈或者奇思妙想想来交流，可以扫码加入';
    const displayQrUrl = qrUrl || 'https://cdn-img.luxika.cc//i/2025/09/04/68b8f0d135edc.png';

    return (
        <div className="bg-white/80 backdrop-blur-sm rounded-xl shadow-lg p-6 sm:p-8 animate-fade-in-up">
            <div className="text-center">
                {/* 标题 */}
                <div className="mb-6">
                    <div className="w-12 h-12 bg-gradient-to-br from-green-500 to-emerald-500 rounded-xl flex items-center justify-center mx-auto mb-4">
                        <Users className="w-6 h-6 text-white" />
                    </div>
                    <h2 className="text-2xl font-bold text-slate-800 mb-2">{displayTitle}</h2>
                    <p className="text-slate-600 text-lg">
                        {displaySubtitle}
                    </p>
                </div>

                {/* 二维码区域 */}
                <div className="flex justify-center mb-6">
                    <div className="bg-white rounded-2xl p-6 shadow-lg border border-slate-200">
                        {/* 微信群二维码 - 请将此区域替换为实际的二维码图片 */}
                        <div className="relative">
                            <img
                                src={displayQrUrl}
                                alt="QQ群二维码"
                                className="w-64 h-64 rounded-xl"
                            />
                        </div>
                    </div>
                </div>

                {/* 说明文字 */}
                <div className="bg-green-50 rounded-xl p-6 border border-green-200">
                    <div className="text-sm text-green-700 space-y-2">
                        <p className="text-base font-semibold text-green-800 mb-3">🎉 欢迎加入我们的交流群！</p>

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-left">
                            <div className="flex items-center space-x-2">
                                <span>💬</span>
                                <span>分享使用心得和建议</span>
                            </div>
                            <div className="flex items-center space-x-2">
                                <span>🐛</span>
                                <span>反馈问题和bug</span>
                            </div>
                            <div className="flex items-center space-x-2">
                                <span>💡</span>
                                <span>提出新功能想法</span>
                            </div>
                            <div className="flex items-center space-x-2">
                                <span>🤝</span>
                                <span>与其他用户交流技术</span>
                            </div>
                        </div>
                    </div>
                </div>

                {/* 额外信息 */}
                <div className="mt-4 text-xs text-slate-500">
                    <p>群内禁止广告和无关内容，专注技术交流</p>
                </div>
            </div>
        </div>
    );
}
