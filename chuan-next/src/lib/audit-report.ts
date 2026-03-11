/**
 * 审计上报工具 — 前端在文件/文本传输完成后，向后端上报元数据
 * 该接口为公共接口，无需认证
 */

import { getDirectBackendUrl } from './config';

interface AuditReportPayload {
  room_code: string;
  role: string;
  feature_type: string;
  file_name?: string;
  file_size?: number;
  file_type?: string;
  action: string;
}

export function reportAudit(payload: AuditReportPayload): void {
  try {
    const url = getDirectBackendUrl('/api/audit/report');
    fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).catch(() => {
      // 静默失败 — 审计上报不应影响正常业务
    });
  } catch {
    // ignore
  }
}
