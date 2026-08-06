/**
 * FSA 流式文件写入封装
 * 支持创建新文件和追加写入（断点续传）
 */

import { disposeWriter } from '../../lib/transfer/writerOwnership.ts';

export interface StreamWriterResult {
  success: boolean;
  error?: string;
}

// 扩展 FileSystemFileHandle 类型以包含权限方法
declare global {
  interface FileSystemFileHandle {
    queryPermission?(options?: { mode?: 'read' | 'readwrite' }): Promise<PermissionState>;
    requestPermission?(options?: { mode?: 'read' | 'readwrite' }): Promise<PermissionState>;
  }
}

export class StreamFileWriter {
  private writable: FileSystemWritableFileStream | null = null;
  private handle: FileSystemFileHandle | null = null;
  private bytesWritten: number = 0;

  /**
   * 创建新文件
   */
  async createNew(suggestedName: string): Promise<FileSystemFileHandle | null> {
    if (typeof window === 'undefined' || !window.showSaveFilePicker) {
      console.error('[StreamFileWriter] File System Access API 不可用');
      return null;
    }

    try {
      this.handle = await window.showSaveFilePicker({
        suggestedName,
        types: [
          {
            description: 'File',
            accept: { '*/*': ['.' + suggestedName.split('.').pop() || 'bin'] },
          },
        ],
      });

      this.writable = await this.handle.createWritable();
      this.bytesWritten = 0;

      return this.handle;
    } catch (error) {
      await this.abort(error);
      if (error instanceof DOMException && error.name === 'AbortError') {
        console.log('[StreamFileWriter] 用户取消文件选择');
        return null;
      }
      console.error('[StreamFileWriter] 创建文件失败:', error);
      return null;
    }
  }

  /**
   * 从现有句柄恢复（断点续传）
   * 使用 keepExistingData + seek 实现追加写入
   */
  async resume(
    handle: FileSystemFileHandle,
    receivedBytes: number
  ): Promise<boolean> {
    try {
      this.handle = handle;

      // 验证权限
      if (handle.queryPermission && handle.requestPermission) {
        const permission = await handle.queryPermission({ mode: 'readwrite' });
        if (permission !== 'granted') {
          const requested = await handle.requestPermission({ mode: 'readwrite' });
          if (requested !== 'granted') {
            console.error('[StreamFileWriter] 无文件写入权限');
            this.handle = null;
            return false;
          }
        }
      }

      // 创建追加写入流
      this.writable = await handle.createWritable({ keepExistingData: true });
      // 对齐到已确认字节并裁剪尾部，避免脏尾数据影响续传完整性
      await this.writable.truncate(receivedBytes);
      await this.writable.seek(receivedBytes);
      this.bytesWritten = receivedBytes;

      console.log(`[StreamFileWriter] 恢复写入，从 ${receivedBytes} 字节开始`);
      return true;
    } catch (error) {
      await this.abort(error);
      console.error('[StreamFileWriter] 恢复写入失败:', error);
      return false;
    }
  }

  /**
   * 写入数据块
   */
  async writeChunk(data: ArrayBuffer): Promise<StreamWriterResult> {
    if (!this.writable) {
      return { success: false, error: '写入流未初始化' };
    }

    try {
      await this.writable.write(data);
      this.bytesWritten += data.byteLength;
      return { success: true };
    } catch (error) {
      console.error('[StreamFileWriter] 写入失败:', error);
      return { success: false, error: String(error) };
    }
  }

  /**
   * 关闭写入流
   */
  async close(): Promise<StreamWriterResult> {
    if (!this.writable) {
      return { success: true };
    }

    try {
      await this.writable.close();
      this.writable = null;
      this.handle = null;
      return { success: true };
    } catch (error) {
      console.error('[StreamFileWriter] 关闭失败:', error);
      return { success: false, error: String(error) };
    }
  }

  async abort(reason?: unknown): Promise<StreamWriterResult> {
    const writable = this.writable;
    if (!writable) {
      this.handle = null;
      return { success: true };
    }
    try {
      await disposeWriter(writable, reason);
      if (this.writable === writable) {
        this.writable = null;
        this.handle = null;
      }
      return { success: true };
    } catch (error) {
      console.error('[StreamFileWriter] 中止失败:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * 获取已写入字节数
   */
  getBytesWritten(): number {
    return this.bytesWritten;
  }

  /**
   * 获取文件句柄
   */
  getFileHandle(): FileSystemFileHandle | null {
    return this.handle;
  }

  /**
   * 获取底层 writable 流（用于注册到 useFileTransferBusiness）
   */
  getWritable(): FileSystemWritableFileStream | null {
    return this.writable;
  }
}
