/**
 * Dashboard API 客户端
 */

const getApiBaseUrl = (): string => {
  // 开发和生产均使用相对路径
  // 开发模式由 next.config.ts rewrites 代理到 Go 后端
  // 生产模式由 Go 服务器同源提供
  return '';
};

const getToken = (): string | null => {
  if (typeof window !== 'undefined') {
    return localStorage.getItem('dashboard_token');
  }
  return null;
};

const setToken = (token: string): void => {
  localStorage.setItem('dashboard_token', token);
};

const clearAuth = (): void => {
  localStorage.removeItem('dashboard_token');
  localStorage.removeItem('dashboard_username');
};

async function apiRequest<T>(path: string, options?: RequestInit): Promise<T> {
  const baseUrl = getApiBaseUrl();
  const token = getToken();

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };

  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      ...headers,
      ...(options?.headers as Record<string, string>),
    },
  });

  if (response.status === 401) {
    clearAuth();
    if (typeof window !== 'undefined' && !window.location.pathname.includes('/login')) {
      window.location.href = '/dashboard/login';
    }
    throw new Error('Unauthorized');
  }

  return response.json();
}

// === 类型定义 ===

export interface Feature {
  key: string;
  name: string;
  description: string;
  enabled: boolean;
  sort_order: number;
}

export interface TransferDiagnostic {
  transfer: string;
  issue?: string;
  resumeKind?: 'live' | 'disk' | 'receipt' | 'unknown';
  offset: number;
  start?: number;
  durableBytes?: number;
  waitMs?: number;
  checkpointMs?: number;
  route?: string;
  rttMs?: number;
}

export interface RoomTransfer {
  saving?: { durableBytes: number; elapsedMs: number; waitMs: number };
  diagnostic?: TransferDiagnostic;
  id: string;
  name?: string;
  status: "transferring" | "paused" | "reconnecting" | "failed" | "completed";
  resumes: number;
  lastIssue?: string;
  bytes: number;
  total: number;
  speed: number;
  done: boolean;
  updated: string;
}

export interface RoomInfo {
  id: string;
  kind: string;
  route: string;
  egress?: 'same' | 'different' | 'unknown';
  ice?: { local: string; remote: string; protocol?: 'udp' | 'tcp'; rttMs?: number };
  sender_ip: string;
  receiver_ip: string;
  completed: number;
  transfers: RoomTransfer[] | null;
  code: string;
  has_sender: boolean;
  has_receiver: boolean;
  created_at: string;
  expires_at: string | null;
  last_activity: string;
  status: 'pending' | 'reconnecting' | 'transferring' | 'waiting' | 'idle' | 'disconnected';
}

interface ApiResponse {
  success: boolean;
  message?: string;
}

interface DemoModeResponse {
  demo_mode: boolean;
}

interface LoginResponse extends ApiResponse {
  token?: string;
  username?: string;
}

interface UserResponse extends ApiResponse {
  username: string;
}

interface FeaturesResponse extends ApiResponse {
  features: Feature[];
}

interface SiteConfigItem {
  key: string;
  value: string;
  description: string;
}

interface SiteConfigResponse extends ApiResponse {
  configs: SiteConfigItem[];
}

export interface Usage {
  day: string; views: number; visitors: number; files: number;
  file_bytes: number; rtc_bytes: number; ws_bytes: number;
}

export interface StatsResponse extends ApiResponse {
  audit: boolean;
  usage: {online: number; foreground: number; background: number; unknown: number; history: Usage[]; bps: number; rate: number; quota: number; relays: number; limit: number};
  uptime: string;
  uptime_seconds: number;
  rooms: { total: number; active: number; online: number };
  connection_quality: {
    p2p_success: number;
    p2p_failed: number;
    ws_fallback_success: number;
    p2p_success_rate: number;
  };
  ip_regions: Array<{
    ip: string;
    count: number;
    region: string;
  }>;
}

interface RoomsResponse extends ApiResponse {
  can_close: boolean;
  rooms: RoomInfo[];
}

export interface Appearance {
  logo: string;
  footer: boolean;
  footer_text: string;
  gradient: string;
}

export interface AuditGroup {
 id:number;room:string;day:string;latest:string;events:number;files:number;bytes:number;
 messages:number;failures:number;diagnostics?:number;relay:boolean;shared:boolean;name:string;
}
export interface AuditLog {
  diagnostic?: TransferDiagnostic;
  id: number;
  room_code: string;
  client_ip: string;
  role: string;
  feature_type: string;
  file_name?: string;
  file_size?: number;
  file_type?: string;
  action: string;
  created_at: string;
}

interface AuditLogsResponse extends ApiResponse {
  logs?: AuditLog[];
  groups?: AuditGroup[];
  storage: {size:number;used:number;limit:number;days:number;enabled:boolean;count:number};
  total: number;
  page: number;
  page_size: number;
}

export interface AuditLogsQuery {
  view?: "rooms" | "events";
  category?: string;
  group_id?:string;
  room_code?: string;
  action?: string;
  feature?: string;
  client_ip?: string;
  keyword?: string;
  start_time?: string;
  end_time?: string;
}

// === API 方法 ===

export const dashboardApi = {
  login: async (username: string, password: string): Promise<LoginResponse> => {
    const data = await apiRequest<LoginResponse>('/api/dashboard/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    });
    if (data.success && data.token) {
      setToken(data.token);
      localStorage.setItem('dashboard_username', data.username || username);
    }
    return data;
  },

  logout: async (): Promise<void> => {
    try {
      await apiRequest<ApiResponse>('/api/dashboard/logout', { method: 'POST' });
    } finally {
      clearAuth();
    }
  },

  getMe: () => apiRequest<UserResponse>('/api/dashboard/me'),

  changePassword: (currentPassword: string, newPassword: string) =>
    apiRequest<ApiResponse>('/api/dashboard/change-password', {
      method: 'POST',
      body: JSON.stringify({
        current_password: currentPassword,
        new_password: newPassword,
      }),
    }),

  saveAppearance: (appearance:Appearance) => apiRequest<ApiResponse & {appearance:Appearance}>('/api/dashboard/appearance',{method:'PUT',body:JSON.stringify(appearance)}),

  getFeatures: () => apiRequest<FeaturesResponse>('/api/dashboard/features'),

  updateFeature: (key: string, enabled: boolean) =>
    apiRequest<ApiResponse>(`/api/dashboard/features/${encodeURIComponent(key)}`, {
      method: 'PUT',
      body: JSON.stringify({ enabled }),
    }),

  getSiteConfig: () => apiRequest<SiteConfigResponse>('/api/dashboard/config'),

  updateSiteConfig: (configs: Record<string, string>) =>
    apiRequest<ApiResponse>('/api/dashboard/config', {
      method: 'PUT',
      body: JSON.stringify({ configs }),
    }),

  getStats: (days = 7, signal?: AbortSignal) => apiRequest<StatsResponse>(`/api/dashboard/stats?days=${days}`, { signal }),

  closeRoom: (id: string) => apiRequest<ApiResponse>(`/api/dashboard/rooms/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  getActiveRooms: (signal?: AbortSignal) => apiRequest<RoomsResponse>('/api/dashboard/rooms', { signal }),

  getAuditLogs: (page = 1, pageSize = 20, query: AuditLogsQuery = {}, signal?: AbortSignal) => {
    const params = new URLSearchParams({
      page: String(page),
      page_size: String(pageSize),
    });
    Object.entries(query).forEach(([key, value]) => {
      if (value && String(value).trim()) {
        params.set(key, String(value).trim());
      }
    });
    return apiRequest<AuditLogsResponse>(`/api/dashboard/audit-logs?${params.toString()}`, { signal });
  },

  clearAuditLogs: () =>
    apiRequest<ApiResponse>('/api/dashboard/audit-logs', { method: 'DELETE' }),

  getDemoMode: () =>
    apiRequest<DemoModeResponse>('/api/demo-mode'),
};

// === 工具方法 ===

export const isAuthenticated = (): boolean => {
  return !!getToken();
};

export const getUsername = (): string => {
  if (typeof window !== 'undefined') {
    return localStorage.getItem('dashboard_username') || '';
  }
  return '';
};
