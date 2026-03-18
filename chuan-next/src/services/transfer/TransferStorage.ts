/**
 * 断点续传持久化存储
 * 使用 IndexedDB 存储传输状态和 FileSystemFileHandle
 */

import { getOrCreateClientId } from '@/lib/client-id';

const DB_NAME = 'chuan-transfer-db';
const DB_VERSION = 1;
const STORE_NAME = 'transfers';

// 扩展 FileSystemFileHandle 类型以包含权限方法
declare global {
  interface FileSystemFileHandle {
    queryPermission?(options?: { mode?: 'read' | 'readwrite' }): Promise<PermissionState>;
    requestPermission?(options?: { mode?: 'read' | 'readwrite' }): Promise<PermissionState>;
  }
}

export interface PersistedTransfer {
  id: string;                      // 传输记录ID
  clientId: string;                // 客户端ID
  fileId: string;                  // 文件ID
  fileName: string;
  fileSize: number;
  fileType: string;
  totalChunks: number;
  receivedChunks: number;          // 已接收的块数
  roomCode: string;
  fileHandle: FileSystemFileHandle; // FSA 文件句柄
  createdAt: number;
  updatedAt: number;
}

class TransferStorageImpl {
  private db: IDBDatabase | null = null;
  private initPromise: Promise<IDBDatabase> | null = null;

  private async getDB(): Promise<IDBDatabase> {
    if (this.db) return this.db;

    if (this.initPromise) return this.initPromise;

    this.initPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onerror = () => {
        console.error('[TransferStorage] 打开数据库失败:', request.error);
        reject(request.error);
      };

      request.onsuccess = () => {
        this.db = request.result;
        resolve(this.db);
      };

      request.onupgradeneeded = (event) => {
        const db = (event.target as IDBOpenDBRequest).result;

        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
          store.createIndex('clientId', 'clientId', { unique: false });
          store.createIndex('roomCode', 'roomCode', { unique: false });
          store.createIndex('clientId_roomCode', ['clientId', 'roomCode'], { unique: false });
        }
      };
    });

    return this.initPromise;
  }

  /**
   * 保存/更新传输记录
   */
  async saveTransfer(transfer: Omit<PersistedTransfer, 'clientId' | 'createdAt' | 'updatedAt'>): Promise<void> {
    const db = await this.getDB();
    const now = Date.now();

    // 检查是否已存在，保留 createdAt
    const existing = await this.getTransfer(transfer.id);
    const createdAt = existing ? existing.createdAt : now;

    const record: PersistedTransfer = {
      ...transfer,
      clientId: getOrCreateClientId(),
      createdAt,
      updatedAt: now,
    };

    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const request = store.put(record);

      request.onerror = () => {
        console.error('[TransferStorage] 保存传输记录失败:', request.error);
        reject(request.error);
      };

      tx.oncomplete = () => resolve();
    });
  }

  /**
   * 更新传输进度
   */
  async updateProgress(id: string, receivedChunks: number): Promise<void> {
    const db = await this.getDB();

    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const getRequest = store.get(id);

      getRequest.onsuccess = () => {
        const record = getRequest.result;
        if (!record) {
          resolve();
          return;
        }

        // 只允许单调递增，避免并发异步写入导致的进度回退
        record.receivedChunks = Math.max(record.receivedChunks || 0, receivedChunks);
        record.updatedAt = Date.now();

        store.put(record);
      };

      getRequest.onerror = () => {
        console.error('[TransferStorage] 获取记录失败:', getRequest.error);
        reject(getRequest.error);
      };

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  /**
   * 获取单个传输记录
   */
  async getTransfer(id: string): Promise<PersistedTransfer | null> {
    const db = await this.getDB();

    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const request = store.get(id);

      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => {
        console.error('[TransferStorage] 获取传输记录失败:', request.error);
        reject(request.error);
      };
    });
  }

  /**
   * 获取指定房间的未完成传输
   */
  async getPendingTransfers(roomCode: string): Promise<PersistedTransfer[]> {
    const db = await this.getDB();
    const clientId = getOrCreateClientId();

    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const index = store.index('clientId_roomCode');
      const request = index.getAll([clientId, roomCode]);

      request.onsuccess = () => {
        const records = request.result || [];
        // 过滤出未完成的（receivedChunks < totalChunks）
        const pending = records.filter(r => r.receivedChunks < r.totalChunks);
        resolve(pending);
      };
      request.onerror = () => {
        console.error('[TransferStorage] 获取待恢复传输失败:', request.error);
        reject(request.error);
      };
    });
  }

  /**
   * 获取所有未完成的传输
   */
  async getAllPendingTransfers(): Promise<PersistedTransfer[]> {
    const db = await this.getDB();
    const clientId = getOrCreateClientId();

    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const index = store.index('clientId');
      const request = index.getAll(clientId);

      request.onsuccess = () => {
        const records = request.result || [];
        const pending = records.filter(r => r.receivedChunks < r.totalChunks);
        resolve(pending);
      };
      request.onerror = () => {
        console.error('[TransferStorage] 获取所有待恢复传输失败:', request.error);
        reject(request.error);
      };
    });
  }

  /**
   * 标记传输完成（删除记录）
   */
  async completeTransfer(id: string): Promise<void> {
    const db = await this.getDB();

    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const request = store.delete(id);

      request.onerror = () => {
        console.error('[TransferStorage] 删除传输记录失败:', request.error);
        reject(request.error);
      };

      tx.oncomplete = () => resolve();
    });
  }

  /**
   * 清理过期的传输记录（超过 24 小时未更新）
   */
  async cleanupExpired(): Promise<void> {
    const db = await this.getDB();
    const expireTime = Date.now() - 24 * 60 * 60 * 1000;

    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const request = store.openCursor();

      request.onsuccess = () => {
        const cursor = request.result;
        if (cursor) {
          const record = cursor.value as PersistedTransfer;
          if (record.updatedAt < expireTime) {
            cursor.delete();
          }
          cursor.continue();
        }
      };

      request.onerror = () => {
        console.error('[TransferStorage] 清理过期记录失败:', request.error);
        reject(request.error);
      };

      tx.oncomplete = () => resolve();
    });
  }

  /**
   * 按当前可用文件列表清理房间内无效传输记录
   * 适用于重新进入房间后，删除已经无法恢复的历史缓存
   */
  async cleanupRoomStaleTransfers(roomCode: string, validFileIds: string[], minAgeMs: number = 30 * 60 * 1000): Promise<number> {
    const db = await this.getDB();
    const clientId = getOrCreateClientId();
    const validSet = new Set(validFileIds.filter(Boolean));
    const now = Date.now();

    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const index = store.index('clientId_roomCode');
      const request = index.getAll([clientId, roomCode]);
      let removed = 0;

      request.onsuccess = () => {
        const records = request.result || [];
        records.forEach((record: PersistedTransfer) => {
          const age = now - (record.updatedAt || 0);
          if (!validSet.has(record.fileId) && age >= minAgeMs) {
            store.delete(record.id);
            removed++;
          }
        });
      };

      request.onerror = () => {
        console.error('[TransferStorage] 清理房间无效记录失败:', request.error);
        reject(request.error);
      };

      tx.oncomplete = () => resolve(removed);
      tx.onerror = () => reject(tx.error);
    });
  }

  /**
   * 验证文件句柄权限
   */
  async verifyFileHandlePermission(handle: FileSystemFileHandle): Promise<boolean> {
    try {
      // 使用可选链，因为权限方法可能不存在
      if (!handle.queryPermission || !handle.requestPermission) {
        // 权限 API 不存在，假设有权限
        return true;
      }

      const permission = await handle.queryPermission({ mode: 'readwrite' });
      if (permission === 'granted') return true;

      const requestPermission = await handle.requestPermission({ mode: 'readwrite' });
      return requestPermission === 'granted';
    } catch {
      return false;
    }
  }
}

export const transferStorage = new TransferStorageImpl();
