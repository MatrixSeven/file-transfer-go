/**
 * 客户端身份管理
 * 用于断点续传时识别同一客户端
 */

import { randomUUID } from './transfer/browserCrypto';

const CLIENT_ID_KEY = 'chuan-client-id';

export function getOrCreateClientId(): string {
  if (typeof window === 'undefined') return '';

  let clientId = localStorage.getItem(CLIENT_ID_KEY);
  if (!clientId) {
    clientId = `${Date.now().toString(36)}-${randomUUID()}`;
    localStorage.setItem(CLIENT_ID_KEY, clientId);
  }
  return clientId;
}

export function getClientId(): string | null {
  if (typeof window === 'undefined') return null;
  return localStorage.getItem(CLIENT_ID_KEY);
}
