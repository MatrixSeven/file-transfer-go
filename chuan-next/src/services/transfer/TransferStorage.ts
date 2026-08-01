/**
 * 断点续传持久化存储
 * 使用 IndexedDB 存储传输状态和 FileSystemFileHandle
 */

import { getOrCreateClientId } from '@/lib/client-id';
import {
  type ResumeCheckpointV2,
} from '@/lib/transfer/resumeCheckpoint';
import { waitForTransaction } from '@/lib/transfer/idbTransaction';
import {
  isSafeResumeGeneration,
  normalizeDurableResumeState,
  transitionDurableResumeState,
} from '@/lib/transfer/resumeState';

const DB_NAME = 'chuan-transfer-db';
const DB_VERSION = 3;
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
  generation: string | null;
  completionGeneration: string | null;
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
    const { state } = normalizeDurableResumeState(record, fileSize);
    return {
      ...record,
      ...state.checkpoint,
      generation: state.generation,
      completionGeneration: state.completionGeneration,
    } as unknown as PersistedTransfer;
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
  async saveTransfer(transfer: Omit<PersistedTransfer, 'clientId' | 'createdAt' | 'updatedAt' | 'completionGeneration'> & {
    completionGeneration?: string | null;
  }): Promise<void> {
    const db = await this.getDB();
    const now = Date.now();

    const completionGeneration = transfer.awaitingCompletion
      ? transfer.completionGeneration ?? transfer.generation
      : null;
    const candidate = { ...transfer, completionGeneration } as unknown as Record<string, unknown>;
    const durable = normalizeDurableResumeState(candidate, transfer.fileSize);
    if (!durable.compatible) throw new Error('invalid durable transfer record');

    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const request = store.get(transfer.id);

      request.onsuccess = () => {
        const existing = request.result as Record<string, unknown> | undefined;
        const record: PersistedTransfer = {
          ...transfer,
          ...durable.state.checkpoint,
          generation: durable.state.generation,
          completionGeneration: durable.state.completionGeneration,
          clientId: getOrCreateClientId(),
          createdAt: typeof existing?.createdAt === 'number' ? existing.createdAt : now,
          updatedAt: now,
        };
        store.put(record);
      };
      request.onerror = () => tx.abort();

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('save transfer transaction aborted'));
    });
  }

  /**
   * 更新传输进度
   */
  async updateCheckpoint(
    id: string,
    checkpoint: ResumeCheckpointV2,
    allowReset: boolean = false,
    completionGeneration?: string,
    transition?: { expectedGeneration: string | null },
  ): Promise<void> {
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
        if (!isSafeResumeGeneration(completionGeneration)) {
          tx.abort();
          reject(new Error('transfer checkpoint requires a safe generation'));
          return;
        }
        let next;
        try {
          next = transitionDurableResumeState({
            checkpoint: {
              protocolVersion: record.protocolVersion,
              chunkSize: record.chunkSize,
              totalChunks: record.totalChunks,
              committedChunks: record.committedChunks,
              committedBytes: record.committedBytes,
              integrityHash: record.integrityHash,
              awaitingCompletion: record.awaitingCompletion,
            },
            generation: record.generation,
            completionGeneration: record.completionGeneration,
          }, checkpoint, record.fileSize, {
            generation: completionGeneration,
            allowReset,
            ...(transition ? { expectedGeneration: transition.expectedGeneration } : {}),
          });
        } catch (error) {
          tx.abort();
          reject(error);
          return;
        }

        Object.assign(record, next.checkpoint);
        record.generation = next.generation;
        record.completionGeneration = next.completionGeneration;
        record.updatedAt = Date.now();

        store.put(record);
      };

      getRequest.onerror = () => {
        console.error('[TransferStorage] 获取记录失败:', getRequest.error);
        reject(getRequest.error);
      };

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('checkpoint transaction aborted'));
    });
  }

  /**
   * 获取单个传输记录
   */
  async getTransfer(id: string): Promise<PersistedTransfer | null> {
    const db = await this.getDB();
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const request = store.get(id);
    let record: PersistedTransfer | null = null;
    let resetFileId: string | null = null;
    const settled = waitForTransaction(tx, () => record);
    request.onsuccess = () => {
      const raw = request.result as Record<string, unknown> | undefined;
      if (!raw) return;
      const normalized = this.normalizeRecord(raw);
      record = normalized;
      if (!normalizeDurableResumeState(raw, normalized.fileSize).compatible) {
        store.put(normalized);
        resetFileId = normalized.fileId;
      }
    };
    request.onerror = () => tx.abort();
    const committed = await settled;
    if (resetFileId) {
      console.warn('[TransferStorage] 不兼容的旧断点已在事务提交后重置:', resetFileId);
    }
    return committed;
  }

  /**
   * 获取指定房间的未完成传输
   */
  async getPendingTransfers(roomCode: string): Promise<PersistedTransfer[]> {
    const db = await this.getDB();
    const clientId = getOrCreateClientId();

    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const index = store.index('clientId_roomCode');
    const request = index.getAll([clientId, roomCode]);
    let records: PersistedTransfer[] = [];
    const resetFileIds: string[] = [];
    const settled = waitForTransaction(tx, () => records);
    request.onsuccess = () => {
      records = (request.result || []).map((raw: Record<string, unknown>) => {
        const normalized = this.normalizeRecord(raw);
        if (!normalizeDurableResumeState(raw, normalized.fileSize).compatible) {
          store.put(normalized);
          resetFileIds.push(normalized.fileId);
        }
        return normalized;
      });
    };
    request.onerror = () => {
      console.error('[TransferStorage] 获取待恢复传输失败:', request.error);
      tx.abort();
    };
    const committed = await settled;
    resetFileIds.forEach(fileId => {
      console.warn('[TransferStorage] 不兼容的旧断点已在事务提交后重置:', fileId);
    });
    return committed;
  }

  /**
   * 获取所有未完成的传输
   */
  async getAllPendingTransfers(): Promise<PersistedTransfer[]> {
    const db = await this.getDB();
    const clientId = getOrCreateClientId();

    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const index = store.index('clientId');
    const request = index.getAll(clientId);
    let records: PersistedTransfer[] = [];
    const resetFileIds: string[] = [];
    const settled = waitForTransaction(tx, () => records);
    request.onsuccess = () => {
      records = (request.result || []).map((raw: Record<string, unknown>) => {
        const normalized = this.normalizeRecord(raw);
        if (!normalizeDurableResumeState(raw, normalized.fileSize).compatible) {
          store.put(normalized);
          resetFileIds.push(normalized.fileId);
        }
        return normalized;
      });
    };
    request.onerror = () => {
      console.error('[TransferStorage] 获取所有待恢复传输失败:', request.error);
      tx.abort();
    };
    const committed = await settled;
    resetFileIds.forEach(fileId => {
      console.warn('[TransferStorage] 不兼容的旧断点已在事务提交后重置:', fileId);
    });
    return committed;
  }

  /**
   * 标记传输完成（删除记录）
   */
  async completeTransfer(id: string, expectedGeneration?: string): Promise<void> {
    const db = await this.getDB();

    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const request = expectedGeneration === undefined ? store.delete(id) : store.get(id);

      if (expectedGeneration !== undefined) {
        request.onsuccess = () => {
          const raw = request.result as Record<string, unknown> | undefined;
          if (!raw) return;
          const record = this.normalizeRecord(raw);
          if (
            !record.awaitingCompletion
            || record.generation !== expectedGeneration
            || record.completionGeneration !== expectedGeneration
          ) {
            tx.abort();
            reject(new Error('completion generation does not match durable checkpoint'));
            return;
          }
          store.delete(id);
        };
      }

      request.onerror = () => {
        console.error('[TransferStorage] 删除传输记录失败:', request.error);
        reject(request.error);
      };

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('complete transfer transaction aborted'));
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
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('cleanup transaction aborted'));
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
      tx.onabort = () => reject(tx.error ?? new Error('stale cleanup transaction aborted'));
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
