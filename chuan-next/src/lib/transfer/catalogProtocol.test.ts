import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  MAX_CATALOG_ENTRIES,
  dispatchCatalogMessage,
  normalizeFileCatalog,
  sendValidatedCatalog,
  surfaceCatalogSendResult,
} from './catalogProtocol.ts';

function regularFile(id: string, name: string) {
  return {
    id,
    name,
    size: 1,
    type: 'text/plain',
    status: 'ready' as const,
    progress: 0,
    lastModified: 7,
  };
}

describe('ordinary file catalog validation', () => {
  it('accepts bounded unique leaf files and resets peer-controlled status', () => {
    assert.deepEqual(normalizeFileCatalog([
      { ...regularFile('file_one', 'a.txt'), status: 'completed', progress: 100 },
    ]), [regularFile('file_one', 'a.txt')]);
  });

  it('rejects invalid shape, duplicate IDs, unsafe leaf names, and invalid metadata', () => {
    const invalid: unknown[] = [
      {},
      [regularFile('same', 'a.txt'), regularFile('same', 'b.txt')],
      [regularFile('file_one', '../a.txt')],
      [regularFile('file_one', 'a/b.txt')],
      [{ ...regularFile('file_one', 'a.txt'), size: -1 }],
      [{ ...regularFile('file_one', 'a.txt'), type: 'bad\0type' }],
      [{ ...regularFile('file_one', 'a.txt'), lastModified: Number.NaN }],
    ];

    invalid.forEach(value => assert.throws(() => normalizeFileCatalog(value)));
  });

  it('rejects an entry count above the explicit catalog bound', () => {
    const files = Array.from(
      { length: MAX_CATALOG_ENTRIES + 1 },
      (_, index) => regularFile(`file_${index}`, `${index}.txt`),
    );
    assert.throws(() => normalizeFileCatalog(files), /entry count/i);
  });
});

describe('catalog dispatcher integration', () => {
  it('validates file-list and folder-list before invoking production callbacks', () => {
    const seen: string[] = [];
    assert.equal(dispatchCatalogMessage(
      { type: 'file-list', payload: [regularFile('file_one', 'a.txt')] },
      {
        onFileList: files => { seen.push(`file:${files[0].name}`); },
        onFolderList: payload => { seen.push(`folder:${payload.files[0].name}`); },
      },
    ), true);
    assert.equal(dispatchCatalogMessage(
      {
        type: 'folder-list',
        payload: { folders: [], files: [{ ...regularFile('folder_one', 'root/a.txt') }] },
      },
      {
        onFileList: files => { seen.push(`file:${files[0].name}`); },
        onFolderList: payload => { seen.push(`folder:${payload.files[0].name}`); },
      },
    ), true);
    assert.deepEqual(seen, ['file:a.txt', 'folder:root/a.txt']);
  });

  it('never invokes a callback for an invalid peer catalog', () => {
    let callbacks = 0;
    assert.throws(() => dispatchCatalogMessage(
      { type: 'file-list', payload: [regularFile('file_one', '../escape')] },
      {
        onFileList: () => { callbacks += 1; },
        onFolderList: () => { callbacks += 1; },
      },
    ));
    assert.equal(callbacks, 0);
  });
});

describe('bounded outbound catalogs', () => {
  it('rejects an oversized catalog without calling the transport', () => {
    let sends = 0;
    const oversized = Array.from(
      { length: 1_000 },
      (_, index) => regularFile(`file_${index}`, `${'x'.repeat(96)}${index}`),
    );

    const result = sendValidatedCatalog('file-list', oversized, () => {
      sends += 1;
      return true;
    });

    assert.equal(result.ok, false);
    assert.match(result.error || '', /serialized size/i);
    assert.equal(sends, 0);
  });

  it('surfaces a transport false result to the caller', () => {
    const result = sendValidatedCatalog(
      'file-list',
      [regularFile('file_one', 'a.txt')],
      () => false,
    );

    assert.deepEqual(result, { ok: false, error: '文件列表发送失败，请检查连接后重试' });
  });

  it('surfaces a failed result through the UI notifier and leaves success quiet', () => {
    const messages: string[] = [];

    assert.equal(surfaceCatalogSendResult(
      { ok: false, error: '目录过大' },
      message => { messages.push(message); },
    ), false);
    assert.equal(surfaceCatalogSendResult(
      { ok: true },
      message => { messages.push(message); },
    ), true);
    assert.deepEqual(messages, ['目录过大']);
  });
});
