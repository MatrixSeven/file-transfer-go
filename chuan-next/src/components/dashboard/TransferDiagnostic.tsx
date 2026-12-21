import type { TransferDiagnostic } from "@/lib/dashboard-api";
import { bytes } from "./DashboardData";

export const routes: Record<string, string> = {
  "p2p-lan": "局域网直连",
  "p2p-direct": "P2P 直连",
  "p2p-likely-lan": "P2P · 疑似局域网直连",
  "p2p-possible-hairpin": "P2P · 疑似 NAT 回环",
  "p2p-turn": "TURN 中转",
  "relay-lan": "局域网 WS 中转",
  "relay-wan": "公网 WS 中转",
  relay: "WS 中转",
  webrtc: "WebRTC",
};
export const issues: Record<string, string> = {
  "send-timeout": "发送队列超时",
  "ack-timeout": "等待接收方确认超时",
  "signal-disconnected": "信令连接中断",
  integrity: "文件完整性校验失败",
  "retry-limit": "同一断点多次重试，已暂停自动续传",
  "sender-abort": "发送异常（未报告具体原因）",
  "queue-full": "发送队列已满",
  "frame-send": "分片发送失败",
  "file-read": "源文件读取失败",
  "channel-closed": "发送通道不可用",
  "receive-write": "接收端写入失败",
  "checkpoint-save": "保存还原点失败",
  "checkpoint-reopen": "重新打开写入器失败",
  "resume-rejected": "发送方拒绝续传",
  "receive-failed": "接收处理失败",
  "recovery-failed": "自动续传失败",
};

const recoveries = {
  live: "原写入流继续",
  disk: "从磁盘还原点恢复",
  receipt: "仅确认已保存文件",
  unknown: "恢复方式未知",
};

export function DiagnosticDetails({ data }: { data: TransferDiagnostic }) {
  const detail = [];
  if (data.waitMs) detail.push(`等待 ${(data.waitMs / 1000).toFixed(1)} 秒`);
  if (data.checkpointMs) detail.push(`上次保存及重开 ${data.checkpointMs} ms`);
  if (data.durableBytes != null) detail.push(`已保存 ${bytes(data.durableBytes)}`);
  if (data.route && routes[data.route]) detail.push(routes[data.route]);
  if (data.rttMs != null) detail.push(`RTT ${data.rttMs} ms`);
  const rollback = data.start != null ? data.offset - data.start : undefined;
  return (
    <span className="flex flex-col gap-0.5 text-xs leading-5">
      <span className="flex flex-wrap gap-x-2">
        {data.issue && <span className="text-amber-800">{issues[data.issue] || "未分类异常"}</span>}
        {data.resumeKind && <span className="font-medium text-slate-800">{recoveries[data.resumeKind]}</span>}
        <span>{data.start == null ? "中断于 " + bytes(data.offset) : "起点 " + bytes(data.start)}</span>
        {rollback != null && rollback > 0 && (
          <span className="text-amber-800">回退 {bytes(rollback)}</span>
        )}
        {rollback === 0 && data.issue && data.resumeKind !== "receipt" && (
          <span className="text-emerald-700">未回退</span>
        )}
      </span>
      {detail.length > 0 && <span className="text-slate-600">{detail.join(" · ")}</span>}
    </span>
  );
}
