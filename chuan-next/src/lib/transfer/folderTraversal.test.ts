import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  buildFolderSyncPayload,
  collectDroppedFolderFiles,
  directoryInputSelections,
  normalizeFolderSyncPayload,
  normalizeRelativePath,
  selectFolderFiles,
} from './folderTraversal.ts';
import { MAX_CATALOG_ENTRIES } from './catalogLimits.ts';

function fakeFile(name: string, size = 1): File {
  return { name, size, type: 'application/octet-stream', lastModified: 7 } as File;
}

describe('relative folder paths', () => {
  it('keeps a safe normalized relative path', () => {
    assert.equal(normalizeRelativePath('root/nested/file.txt'), 'root/nested/file.txt');
    assert.equal(normalizeRelativePath('文件夹/文件.txt'), '文件夹/文件.txt');
  });

  it('rejects paths that could escape or alias the selected root', () => {
    const invalid = [
      '',
      '.',
      '..',
      './file.txt',
      'root/../file.txt',
      'root/./file.txt',
      'root//file.txt',
      'root/',
      '/root/file.txt',
      'C:/root/file.txt',
      'root\\file.txt',
      'root/fi\0le.txt',
    ];

    invalid.forEach(path => {
      assert.throws(() => normalizeRelativePath(path), /relative folder path/i, path);
    });
  });

  it('rejects a segment longer than 255 UTF-8 bytes', () => {
    assert.throws(
      () => normalizeRelativePath(`${'界'.repeat(86)}/file.txt`),
      /255 UTF-8 bytes/i,
    );
  });
});

describe('folder input payloads', () => {
  it('requires directory input files to carry an explicit relative path', () => {
    const explicit = Object.assign(fakeFile('same.txt'), { webkitRelativePath: 'root/same.txt' });
    const missing = fakeFile('fallback.txt');

    assert.deepEqual(directoryInputSelections([explicit]), [
      { file: explicit, relativePath: 'root/same.txt' },
    ]);
    assert.throws(() => directoryInputSelections([missing]), /explicit relative path/i);
  });

  it('builds ID-keyed payloads without using same-name files as identity', () => {
    const first = fakeFile('same.txt', 3);
    const second = fakeFile('same.txt', 5);
    const ids = ['folder_first', 'folder_second'];
    let index = 0;

    const built = buildFolderSyncPayload([
      { file: first, relativePath: 'one/same.txt' },
      { file: second, relativePath: 'two/same.txt' },
    ], () => ids[index++]);

    assert.deepEqual(built.payload.files.map(file => ({ id: file.id, name: file.name })), [
      { id: 'folder_first', name: 'one/same.txt' },
      { id: 'folder_second', name: 'two/same.txt' },
    ]);
    assert.equal(built.fileMap.get('folder_first'), first);
    assert.equal(built.fileMap.get('folder_second'), second);
  });

  it('rejects an outbound catalog above the explicit entry bound', () => {
    const entries = Array.from({ length: MAX_CATALOG_ENTRIES + 1 }, (_, index) => ({
      file: fakeFile(`file-${index}.txt`),
      relativePath: `root/file-${index}.txt`,
    }));

    assert.throws(() => buildFolderSyncPayload(entries), /entry count exceeds/i);
  });

  it('preflights a FileList-like length before iterating or materializing it', () => {
    let iterations = 0;
    const files = {
      length: 3,
      *[Symbol.iterator]() {
        iterations += 1;
        yield Object.assign(fakeFile('one.txt'), { webkitRelativePath: 'root/one.txt' });
      },
    };

    assert.throws(
      () => directoryInputSelections(files, { maxEntries: 2 }),
      /entry count/i,
    );
    assert.equal(iterations, 0);
  });

  it('budgets an iterable without length before reading an over-limit file path', () => {
    let nextCalls = 0;
    let yielded = 0;
    let thirdPathReads = 0;
    const third = fakeFile('three.txt') as File & { webkitRelativePath?: string };
    Object.defineProperty(third, 'webkitRelativePath', {
      get() {
        thirdPathReads += 1;
        return 'root/three.txt';
      },
    });
    const source = [
      Object.assign(fakeFile('one.txt'), { webkitRelativePath: 'root/one.txt' }),
      Object.assign(fakeFile('two.txt'), { webkitRelativePath: 'root/two.txt' }),
      third,
      Object.assign(fakeFile('four.txt'), { webkitRelativePath: 'root/four.txt' }),
    ];
    const files: IterableIterator<File> = {
      next() {
        nextCalls += 1;
        if (yielded >= source.length) return { done: true, value: undefined };
        const value = source[yielded];
        yielded += 1;
        return { done: false, value };
      },
      [Symbol.iterator]() {
        return this;
      },
    };

    assert.throws(
      () => directoryInputSelections(files, { maxEntries: 2 }),
      /entry count/i,
    );
    assert.equal('length' in files, false);
    assert.equal(nextCalls, 3);
    assert.equal(yielded, 3);
    assert.equal(thirdPathReads, 0);
  });

  it('stops directory input materialization as soon as aggregate bytes exceed the budget', () => {
    let yielded = 0;
    const files = {
      *[Symbol.iterator]() {
        yielded += 1;
        yield Object.assign(fakeFile('one.bin', 2), { webkitRelativePath: 'root/one.bin' });
        yielded += 1;
        yield Object.assign(fakeFile('two.bin', 2), { webkitRelativePath: 'root/two.bin' });
        yielded += 1;
        yield Object.assign(fakeFile('three.bin', 1), { webkitRelativePath: 'root/three.bin' });
      },
    };

    assert.throws(
      () => directoryInputSelections(files, { maxAggregateFileBytes: 3 }),
      /aggregate file size/i,
    );
    assert.equal(yielded, 2);
  });
});

describe('recursive drag and drop traversal', () => {
  it('recurses through modern File System handles with explicit relative paths', async () => {
    const rootFile = fakeFile('root.txt');
    const nestedFile = fakeFile('nested.txt');
    const fileHandle = (name: string, file: File) => ({
      kind: 'file' as const,
      name,
      getFile: async () => file,
    });
    const directoryHandle = (name: string, children: unknown[]) => ({
      kind: 'directory' as const,
      name,
      async *values() {
        for (const child of children) yield child;
      },
    });
    const root = directoryHandle('root', [
      fileHandle('root.txt', rootFile),
      directoryHandle('nested', [fileHandle('nested.txt', nestedFile)]),
    ]);
    const item = { getAsFileSystemHandle: async () => root };

    const files = await collectDroppedFolderFiles([item]);

    assert.deepEqual(files, [
      { file: nestedFile, relativePath: 'root/nested/nested.txt' },
      { file: rootFile, relativePath: 'root/root.txt' },
    ]);
  });

  it('loops WebKit readEntries until an empty batch', async () => {
    const first = fakeFile('first.txt');
    const second = fakeFile('second.txt');
    const fileEntry = (name: string, file: File) => ({
      isFile: true,
      isDirectory: false,
      name,
      file(success: (value: File) => void) { success(file); },
    });
    let reads = 0;
    const root = {
      isFile: false,
      isDirectory: true,
      name: 'root',
      createReader() {
        const batches = [
          [fileEntry('first.txt', first)],
          [fileEntry('second.txt', second)],
          [],
        ];
        return {
          readEntries(success: (entries: unknown[]) => void) {
            success(batches[reads++] ?? []);
          },
        };
      },
    };
    const item = { webkitGetAsEntry: () => root };

    const files = await collectDroppedFolderFiles([item]);

    assert.equal(reads, 3);
    assert.deepEqual(files, [
      { file: first, relativePath: 'root/first.txt' },
      { file: second, relativePath: 'root/second.txt' },
    ]);
  });

  it('captures every top-level accessor before the first asynchronous handle resolves', async () => {
    const firstFile = fakeFile('first.txt');
    const secondFile = fakeFile('second.txt');
    let accessorsValid = true;
    const fileHandle = (name: string, file: File) => ({
      kind: 'file' as const,
      name,
      getFile: async () => file,
    });
    const firstItem = {
      getAsFileSystemHandle: () => new Promise(resolve => {
        queueMicrotask(() => {
          accessorsValid = false;
          resolve(fileHandle('first.txt', firstFile));
        });
      }),
    };
    const secondItem = {
      getAsFileSystemHandle: async () => {
        if (!accessorsValid) throw new Error('drop accessor expired');
        return fileHandle('second.txt', secondFile);
      },
    };

    const files = await collectDroppedFolderFiles([firstItem, secondItem]);

    assert.deepEqual(files, [
      { file: firstFile, relativePath: 'first.txt' },
      { file: secondFile, relativePath: 'second.txt' },
    ]);
  });

  it('captures the WebKit fallback before a modern handle resolves to null', async () => {
    const fallbackFile = fakeFile('fallback.txt');
    let accessorValid = true;
    const item = {
      getAsFileSystemHandle: () => new Promise<null>(resolve => {
        queueMicrotask(() => {
          accessorValid = false;
          resolve(null);
        });
      }),
      webkitGetAsEntry: () => {
        if (!accessorValid) throw new Error('webkit accessor expired');
        return {
          isFile: true,
          isDirectory: false,
          name: 'fallback.txt',
          file(success: (file: File) => void) { success(fallbackFile); },
        };
      },
    };

    assert.deepEqual(await collectDroppedFolderFiles([item]), [
      { file: fallbackFile, relativePath: 'fallback.txt' },
    ]);
  });

  it('rejects the first modern leaf above the entry budget before getFile', async () => {
    const getFileCalls = [0, 0, 0];
    const root = {
      kind: 'directory' as const,
      name: 'root',
      async *values() {
        for (let index = 0; index < 3; index += 1) {
          yield {
            kind: 'file' as const,
            name: `${index}.txt`,
            getFile: async () => {
              getFileCalls[index] += 1;
              return fakeFile(`${index}.txt`);
            },
          };
        }
      },
    };

    await assert.rejects(
      () => collectDroppedFolderFiles(
        [{ getAsFileSystemHandle: async () => root }],
        { maxEntries: 2 },
      ),
      /entry count/i,
    );
    assert.deepEqual(getFileCalls, [1, 1, 0]);
  });

  it('rejects the first WebKit repeated-batch leaf above the budget before file()', async () => {
    const fileCalls = [0, 0, 0];
    const entries = fileCalls.map((_, index) => ({
      isFile: true as const,
      isDirectory: false as const,
      name: `${index}.txt`,
      file(success: (file: File) => void) {
        fileCalls[index] += 1;
        success(fakeFile(`${index}.txt`));
      },
    }));
    let batchIndex = 0;
    const root = {
      isFile: false as const,
      isDirectory: true as const,
      name: 'root',
      createReader() {
        const batches = [[entries[0]], [entries[1]], [entries[2]], []];
        return {
          readEntries(success: (batch: typeof entries) => void) {
            success(batches[batchIndex++] ?? []);
          },
        };
      },
    };

    await assert.rejects(
      () => collectDroppedFolderFiles(
        [{ webkitGetAsEntry: () => root }],
        { maxEntries: 2 },
      ),
      /entry count/i,
    );
    assert.deepEqual(fileCalls, [1, 1, 0]);
  });

  it('rejects a known over-budget modern path before getFile', async () => {
    let getFileCalls = 0;
    const fileHandle = {
      kind: 'file' as const,
      name: 'too-long.txt',
      getFile: async () => {
        getFileCalls += 1;
        return fakeFile('too-long.txt');
      },
    };

    await assert.rejects(
      () => collectDroppedFolderFiles(
        [{ getAsFileSystemHandle: async () => fileHandle }],
        { maxPathBytes: 4 },
      ),
      /path bytes/i,
    );
    assert.equal(getFileCalls, 0);
  });

  it('stops traversal immediately after a read exceeds aggregate bytes', async () => {
    const getFileCalls = [0, 0, 0];
    const root = {
      kind: 'directory' as const,
      name: 'root',
      async *values() {
        for (let index = 0; index < 3; index += 1) {
          yield {
            kind: 'file' as const,
            name: `${index}.bin`,
            getFile: async () => {
              getFileCalls[index] += 1;
              return fakeFile(`${index}.bin`, index < 2 ? 2 : 1);
            },
          };
        }
      },
    };

    await assert.rejects(
      () => collectDroppedFolderFiles(
        [{ getAsFileSystemHandle: async () => root }],
        { maxAggregateFileBytes: 3 },
      ),
      /aggregate file size/i,
    );
    assert.deepEqual(getFileCalls, [1, 1, 0]);
  });
});

describe('received folder payload safety', () => {
  const safePayload = {
    folders: [],
    files: [
      { id: 'file_one', name: 'root/a.txt', size: 1, type: 'text/plain', status: 'ready' as const, progress: 0 },
      { id: 'file_two', name: 'root/nested/b.txt', size: 2, type: 'text/plain', status: 'ready' as const, progress: 0 },
      { id: 'file_three', name: 'rooted/c.txt', size: 3, type: 'text/plain', status: 'ready' as const, progress: 0 },
    ],
  };

  it('validates peer paths and rebuilds folder summaries from safe file entries', () => {
    const normalized = normalizeFolderSyncPayload(safePayload);

    assert.deepEqual(normalized.folders, [
      { path: 'root', name: 'root', fileCount: 1, totalSize: 1 },
      { path: 'root/nested', name: 'nested', fileCount: 1, totalSize: 2 },
      { path: 'rooted', name: 'rooted', fileCount: 1, totalSize: 3 },
    ]);
    assert.deepEqual(normalized.files.map(file => file.name), [
      'root/a.txt',
      'root/nested/b.txt',
      'rooted/c.txt',
    ]);
  });

  it('rejects a peer payload before it can reach directory APIs', () => {
    assert.throws(() => normalizeFolderSyncPayload({
      folders: [],
      files: [{ ...safePayload.files[0], name: '../escape.txt' }],
    }), /relative folder path/i);
  });

  it('matches selected directories by validated segments and returns safe relative paths', () => {
    const selected = selectFolderFiles(safePayload, 'root');

    assert.deepEqual(selected.map(item => ({ id: item.fileInfo.id, relativePath: item.relativePath })), [
      { id: 'file_one', relativePath: 'a.txt' },
      { id: 'file_two', relativePath: 'nested/b.txt' },
    ]);
  });

  it('rejects an invalid selector and does not prefix-match sibling names', () => {
    assert.throws(() => selectFolderFiles(safePayload, '../root'), /relative folder path/i);
    assert.deepEqual(
      selectFolderFiles(safePayload, 'rooted').map(item => item.fileInfo.id),
      ['file_three'],
    );
  });

  it('treats the display label as a real directory name rather than a root sentinel', () => {
    const payload = {
      folders: [],
      files: [
        { id: 'root_file', name: 'root.txt', size: 1, type: 'text/plain', status: 'ready' as const, progress: 0 },
        { id: 'label_file', name: '(根目录)/x.txt', size: 1, type: 'text/plain', status: 'ready' as const, progress: 0 },
      ],
    };

    assert.deepEqual(selectFolderFiles(payload, null).map(item => item.fileInfo.id), ['root_file']);
    assert.deepEqual(selectFolderFiles(payload, '(根目录)').map(item => item.fileInfo.id), ['label_file']);
  });

  it('rejects a file whose path is an ancestor of another file path', () => {
    assert.throws(() => normalizeFolderSyncPayload({
      folders: [],
      files: [
        { id: 'ancestor', name: 'a', size: 1, type: '', status: 'ready', progress: 0 },
        { id: 'child', name: 'a/b.txt', size: 1, type: '', status: 'ready', progress: 0 },
      ],
    }), /ancestor|collision/i);
  });

  it('rejects an inbound catalog whose aggregate size is not a safe integer', () => {
    assert.throws(() => normalizeFolderSyncPayload({
      folders: [],
      files: [
        { id: 'huge_file', name: 'huge.bin', size: Number.MAX_SAFE_INTEGER, type: '', status: 'ready', progress: 0 },
        { id: 'extra_file', name: 'extra.bin', size: 1, type: '', status: 'ready', progress: 0 },
      ],
    }), /aggregate file size/i);
  });
});
