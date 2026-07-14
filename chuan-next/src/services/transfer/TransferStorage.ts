/**
 * 断点续传持久化存储
 * 使用 IndexedDB 存储传输状态和 FileSystemFileHandle
 */

import { getOrCreateClientId } from '@/lib/client-id';
import {
  createEmptyCheckpoint,
  normalizePersistedCheckpoint,
  type ResumeCheckpointV2,
} from '@/lib/transfer/resumeCheckpoint';

const DB_NAME = 'chuan-transfer-db';
const DB_VERSION = 2;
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
  protocolVersion: ResumeCheckpointV2['protocolVersion'];
  chunkSize: ResumeCheckpointV2['chunkSize'];
  totalChunks: number;
  committedChunks: number;
  committedBytes: number;
  integrityHash: string;
  awaitingCompletion: boolean;
  roomCode: string;
  fileHandle: FileSystemFileHandle; // FSA 文件句柄
  createdAt: number;
  updatedAt: number;
}

class TransferStorageImpl {
  private db: IDBDatabase | null = null;
  private initPromise: Promise<IDBDatabase> | null = null;

  private normalizeRecord(record: Record<string, unknown>): PersistedTransfer {
    const fileSize = typeof record.fileSize === 'number' ? record.fileSize : 0;
    const { checkpoint } = normalizePersistedCheckpoint(record, fileSize);
    return { ...record, ...checkpoint } as unknown as PersistedTransfer;
  }

  private async getRawTransfer(id: string): Promise<Record<string, unknown> | null> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const request = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).get(id);
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error);
    });
  }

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
    const existing = await this.getRawTransfer(transfer.id);
    const createdAt = typeof existing?.createdAt === 'number' ? existing.createdAt : now;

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
  async updateCheckpoint(id: string, checkpoint: ResumeCheckpointV2, allowReset: boolean = false): Promise<void> {
    const db = await this.getDB();

    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const getRequest = store.get(id);

      getRequest.onsuccess = () => {
        const rawRecord = getRequest.result as Record<string, unknown> | undefined;
        const record = rawRecord ? this.normalizeRecord(rawRecord) : null;
        if (!record) {
          return;
        }
        const validated = normalizePersistedCheckpoint(checkpoint as unknown as Record<string, unknown>, record.fileSize);
        if (!validated.compatible) {
          tx.abort();
          reject(new Error('invalid transfer checkpoint'));
          return;
        }
        if (checkpoint.committedChunks < record.committedChunks && !allowReset) return;
        if (
          !allowReset
          &&
          checkpoint.committedChunks === record.committedChunks
          && record.committedChunks > 0
          && (checkpoint.committedBytes !== record.committedBytes || checkpoint.integrityHash !== record.integrityHash)
        ) {
          tx.abort();
          reject(new Error('checkpoint conflicts with the committed prefix'));
          return;
        }

        Object.assign(record, checkpoint);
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
    const raw = await this.getRawTransfer(id);
    if (!raw) return null;
    const normalized = this.normalizeRecord(raw);
    const { compatible } = normalizePersistedCheckpoint(raw, normalized.fileSize);
    if (!compatible) {
      await this.saveTransfer({
        id: normalized.id,
        fileId: normalized.fileId,
        fileName: normalized.fileName,
        fileSize: normalized.fileSize,
        fileType: normalized.fileType,
        ...createEmptyCheckpoint(normalized.fileSize),
        roomCode: normalized.roomCode,
        fileHandle: normalized.fileHandle,
      });
    }
    return normalized;
  }

  /**
   * 获取指定房间的未完成传输
   */
  async getPendingTransfers(roomCode: string): Promise<PersistedTransfer[]> {
    const db = await this.getDB();
    const clientId = getOrCreateClientId();

    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const index = store.index('clientId_roomCode');
      const request = index.getAll([clientId, roomCode]);

      request.onsuccess = () => {
        const records = (request.result || []).map((raw: Record<string, unknown>) => {
          const normalized = this.normalizeRecord(raw);
          if (!normalizePersistedCheckpoint(raw, normalized.fileSize).compatible) store.put(normalized);
          return normalized;
        });
        // 记录只会在完成 ACK 成功发送后删除；零字节文件也必须保留并恢复完成握手。
        resolve(records);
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
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const index = store.index('clientId');
      const request = index.getAll(clientId);

      request.onsuccess = () => {
        const records = (request.result || []).map((raw: Record<string, unknown>) => {
          const normalized = this.normalizeRecord(raw);
          if (!normalizePersistedCheckpoint(raw, normalized.fileSize).compatible) store.put(normalized);
          return normalized;
        });
        resolve(records);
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
