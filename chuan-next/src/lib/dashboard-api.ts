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

export interface RoomInfo {
  code: string;
  has_sender: boolean;
  has_receiver: boolean;
  created_at: string;
  expires_at: string;
}

interface ApiResponse {
  success: boolean;
  message?: string;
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

interface StatsResponse extends ApiResponse {
  uptime: string;
  uptime_seconds: number;
  rooms: { total: number; active: number };
}

interface RoomsResponse extends ApiResponse {
  rooms: RoomInfo[];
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

  getStats: () => apiRequest<StatsResponse>('/api/dashboard/stats'),

  getActiveRooms: () => apiRequest<RoomsResponse>('/api/dashboard/rooms'),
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
