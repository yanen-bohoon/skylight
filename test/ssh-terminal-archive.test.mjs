import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ChannelArchiveWriter,
} from '../host/log-archive.js';
import {
  buildSshArchiveView,
  readSshArchiveView,
  SSH_ARCHIVE_MAX_LINES,
  SSH_ARCHIVE_MAX_LINE_CHARS,
} from '../host/ssh-terminal-archive.js';
import { evidenceRefProblem } from '../host/devsession-contract.js';

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), `ssh-archive-${prefix}-`));
}

test('SSH 归档视图只读：从唯一归档源读转录与统一 evidenceRef，无 ANSI/无宿主路径', async () => {
  const directory = tempDir('view');
  const archive = new ChannelArchiveWriter({ directory, rawEnabled: true, fsyncIntervalMs: 200 });
  try {
    const writer = await archive.openSession({
      sessionId: 'ssh-1',
      projectKey: 'proj-a',
      kind: 'ssh',
      channelId: 'ssh-1:ssh',
      source: 'ssh',
      generation: 0,
    });
    await writer.updateMeta({
      host: 'example.com',
      user: 'dev',
      port: 2222,
      name: 'build',
      label: 'dev@example.com',
      cols: 100,
      rows: 30,
      origin: 'ai',
    });
    writer.appendLines([
      { text: 'prompt$ echo archived', source: 'device' },
      { text: 'archived', source: 'device' },
    ], { firstLineCursor: 1 });
    archive.rawPersisterOf('ssh-1').append(Buffer.from('prompt$ echo archived\r\narchived\r\n', 'utf8'));
    await archive.closeSession('ssh-1');

    // 归档里没有第二条存储文件（terminal-archives.json 已删除）。
    const all = [];
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) walk(join(dir, entry.name));
        else all.push(entry.name);
      }
    };
    walk(directory);
    assert.equal(all.includes('terminal-archives.json'), false);
    assert.equal(all.some((name) => name === 'lines.ndjson' || name === 'lines.ndjson.gz'), true);
    assert.equal(all.includes('raw.bin'), true);

    const view = await readSshArchiveView({ archive, projectKey: 'proj-a', sessionId: 'ssh-1', requireKind: 'ssh' });
    assert.equal(view.sessionId, 'ssh-1');
    assert.equal(view.transport, 'ssh');
    assert.equal(view.source, 'ssh');
    assert.equal(view.projectKey, 'proj-a');
    assert.equal(view.origin, 'ai');
    assert.equal(view.host, 'example.com');
    assert.equal(view.user, 'dev');
    assert.equal(view.port, 2222);
    assert.equal(view.name, 'build');
    assert.equal(view.label, 'dev@example.com');
    assert.equal(view.cols, 100);
    assert.equal(view.rows, 30);
    assert.deepEqual(view.lines, ['prompt$ echo archived', 'archived']);
    assert.equal('ansi' in view, false, '不得保存整屏 ANSI 快照');
    assert.equal('identityFile' in view, false, '不得保存密钥路径');
    assert.equal(JSON.stringify(view).includes(directory), false, '不得包含宿主绝对路径');

    assert.equal(Array.isArray(view.evidenceRefs), true);
    const logRef = view.evidenceRefs.find((ref) => ref.kind === 'log');
    const rawRef = view.evidenceRefs.find((ref) => ref.kind === 'raw');
    assert.ok(logRef, '必须有 log evidenceRef');
    assert.ok(rawRef, '必须有 raw evidenceRef');
    for (const ref of [logRef, rawRef]) {
      assert.equal(evidenceRefProblem(ref), null);
      assert.equal(ref.source, 'ssh');
      assert.equal(ref.sessionId, 'ssh-1');
      assert.equal(ref.channelId, 'ssh-1:ssh');
      assert.equal(typeof ref.archiveId, 'string');
      assert.equal(ref.archiveId, view.archiveId);
      assert.equal(typeof ref.sha256, 'string');
      assert.equal('path' in ref, false);
    }
    assert.equal(logRef.lineCursor, 1);
    assert.equal(typeof logRef.offsetBytes, 'number');
    assert.equal(logRef.length > 0, true);
    assert.equal(rawRef.byteOffset, 0);
    assert.equal(rawRef.length > 0, true);

    // 解析这两条引用可以按归档原字节核验摘要。
    for (const ref of [logRef, rawRef]) {
      const resolved = await archive.resolveEvidenceRef({ projectKey: 'proj-a', evidenceRef: ref });
      assert.equal(resolved.resolved, true);
      assert.equal(resolved.digestVerified, true);
      assert.equal(resolved.sha256, ref.sha256);
    }

    // 需要 kind=ssh 的查找不会把串口归档当成 SSH 归档。
    assert.equal(await readSshArchiveView({ archive, projectKey: 'proj-a', sessionId: 'ssh-1', requireKind: 'serial' }), null);
    assert.equal(await readSshArchiveView({ archive, projectKey: 'proj-a', sessionId: 'missing' }), null);
  } finally {
    archive.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('SSH 归档视图：展示上限有界，且不输出 ANSI/identityFile/空输入事件', () => {
  const lines = Array.from({ length: SSH_ARCHIVE_MAX_LINES + 25 }, (_, index) => `${index}:${'x'.repeat(SSH_ARCHIVE_MAX_LINE_CHARS + 10)}`);
  const view = buildSshArchiveView({
    meta: {
      sessionId: 'ssh-2',
      host: 'h',
      user: 'u',
      port: 22,
      ansi: 'should-not-leak',
      identityFile: 'C:/secret/key',
      origin: 'human',
    },
    lines,
    inputEvents: [
      { actor: 'agent', text: 'ls', at: 1 },
      { actor: 'human', text: '', at: 2 },
    ],
  });
  assert.equal(view.lines.length, SSH_ARCHIVE_MAX_LINES);
  assert.equal(view.lines.at(-1).startsWith(`${SSH_ARCHIVE_MAX_LINES + 24}:`), true);
  assert.equal(view.lines.every((line) => line.length <= SSH_ARCHIVE_MAX_LINE_CHARS), true);
  assert.deepEqual(view.inputEvents, [{ actor: 'agent', text: 'ls', at: 1 }]);
  assert.equal('ansi' in view, false);
  assert.equal('identityFile' in view, false);
  assert.equal(JSON.stringify(view).includes('should-not-leak'), false);
  assert.equal(JSON.stringify(view).includes('secret'), false);
  assert.equal(existsSync('terminal-archives.json'), false);
});
