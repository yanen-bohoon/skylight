import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  LEGACY_LOG_DIRECTORY,
  MIGRATION_MARKER_FILE,
  SSH_DOCUMENTS,
  UNCATEGORIZED_LOG_DIRECTORY,
  runUncategorizedMigration,
} from '../app/migrate.mjs';
import { JsonFileDocumentStore } from '../host/ssh-storage.js';

/**
 * U6 契约 §3.6：三步一次性迁移的六条断言。
 *
 * 全部落在临时目录里，并且真的走磁盘——迁移的价值就在"文件确实搬了/没搬"，
 * 用内存假文件系统测不出改名与"两边不动"。
 */

const hash16 = (text) => createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), 'u6-migrate-'));
  return { root, dataDir: join(root, 'data'), logsDir: join(root, 'logs'), sshDir: join(root, 'data', 'ssh') };
}

async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value), 'utf8');
}

const j = (...parts) => parts.join('\\');

function seededSshDocuments() {
  return {
    'ssh-profiles.json': { version: 1, projects: { 'io-workbench-default': { profiles: { p1: { id: 'p1', projectKey: 'io-workbench-default' } } } } },
    'ssh-host-keys.json': {
      version: 1,
      hosts: {},
      events: [{ id: 'e1', projectKey: 'io-workbench-default', host: 'h' }, { id: 'e2', projectKey: null }],
    },
    'ssh-audit.json': { version: 1, events: [{ id: 'a1', projectKey: 'io-workbench-default' }] },
    'terminal-archives.json': { version: 1, archives: { s1: { sessionId: 's1', projectKey: 'io-workbench-default' } } },
  };
}

function recorder() {
  const warnings = [];
  return { warnings, warn: (message) => warnings.push(message) };
}

test('migration: logs dir a9ddcf91ce0131e2 → 770a5f097cd8e61e', async () => {
  // 自算复核：目录名不是抄来的字面量，而是契约里那条 sha256 前 16 位的式子。
  assert.equal(hash16('io-workbench-default'), 'a9ddcf91ce0131e2');
  assert.equal(hash16('uncategorized'), '770a5f097cd8e61e');
  assert.equal(LEGACY_LOG_DIRECTORY, 'a9ddcf91ce0131e2');
  assert.equal(UNCATEGORIZED_LOG_DIRECTORY, '770a5f097cd8e61e');

  const paths = await workspace();
  try {
    await mkdir(join(paths.logsDir, 'a9ddcf91ce0131e2', 'sess-1'), { recursive: true });
    await writeFile(join(paths.logsDir, 'a9ddcf91ce0131e2', 'sess-1', 'meta.json'), '{"sessionId":"sess-1"}');

    const recorderState = recorder();
    const result = await runUncategorizedMigration({ ...paths, warn: recorderState.warn });

    assert.equal(result.logDirectory, 'renamed');
    assert.equal(existsSync(join(paths.logsDir, 'a9ddcf91ce0131e2')), false, 'the old directory is gone');
    assert.equal(
      await readFile(join(paths.logsDir, '770a5f097cd8e61e', 'sess-1', 'meta.json'), 'utf8'),
      '{"sessionId":"sess-1"}',
      'the archives moved with the directory, not rewritten',
    );
    assert.ok(result.markerWritten, 'a clean run writes the marker');
    const marker = JSON.parse(await readFile(join(paths.dataDir, MIGRATION_MARKER_FILE), 'utf8'));
    assert.deepEqual(Object.keys(marker).sort(), ['doneAt', 'version'], 'the marker is exactly {doneAt, version}');
    assert.equal(marker.version, 1);
    assert.equal(typeof marker.doneAt, 'number');
  } finally {
    await rm(paths.root, { recursive: true, force: true });
  }
});

test('migration: old and new dir both exist → warn and skip, both untouched', async () => {
  const paths = await workspace();
  try {
    const legacyFile = join(paths.logsDir, 'a9ddcf91ce0131e2', 'sess-old', 'meta.json');
    const currentFile = join(paths.logsDir, '770a5f097cd8e61e', 'sess-new', 'meta.json');
    await mkdir(dirname(legacyFile), { recursive: true });
    await mkdir(dirname(currentFile), { recursive: true });
    await writeFile(legacyFile, '{"sessionId":"sess-old"}');
    await writeFile(currentFile, '{"sessionId":"sess-new"}');

    const recorderState = recorder();
    const result = await runUncategorizedMigration({ ...paths, warn: recorderState.warn });

    assert.equal(result.logDirectory, 'conflict');
    assert.ok(recorderState.warnings.some((message) => message.includes('同时存在')), 'the conflict is logged');
    assert.equal(await readFile(legacyFile, 'utf8'), '{"sessionId":"sess-old"}', 'the old side is not deleted');
    assert.equal(await readFile(currentFile, 'utf8'), '{"sessionId":"sess-new"}', 'the new side is not overwritten');
    // 冲突是有意的跳过：步骤 2 照做，标记照写，下次启动不再重试改名。
    assert.ok(result.markerWritten, 'a conflict still counts as step 1 success');
  } finally {
    await rm(paths.root, { recursive: true, force: true });
  }
});

test('migration: four ssh documents rewrite io-workbench-default', async () => {
  const paths = await workspace();
  try {
    for (const [name, value] of Object.entries(seededSshDocuments())) {
      await writeJson(join(paths.sshDir, name), value);
    }

    const result = await runUncategorizedMigration(paths);
    assert.deepEqual([...result.rewritten].sort(), [...SSH_DOCUMENTS].sort());

    // 读回来用正式 store：改完之后必须是各模块认得的合法文档。
    const profiles = await new JsonFileDocumentStore({ path: join(paths.sshDir, 'ssh-profiles.json') }).read();
    assert.deepEqual(Object.keys(profiles.projects), ['uncategorized']);
    assert.equal(profiles.projects.uncategorized.profiles.p1.projectKey, 'uncategorized');

    const hostKeys = await new JsonFileDocumentStore({ path: join(paths.sshDir, 'ssh-host-keys.json') }).read();
    assert.equal(hostKeys.events[0].projectKey, 'uncategorized');
    assert.equal(hostKeys.events[1].projectKey, null, 'a null projectKey stays null');

    const audit = await new JsonFileDocumentStore({ path: join(paths.sshDir, 'ssh-audit.json') }).read();
    assert.equal(audit.events[0].projectKey, 'uncategorized');

    const archives = await new JsonFileDocumentStore({ path: join(paths.sshDir, 'terminal-archives.json') }).read();
    assert.equal(archives.archives.s1.projectKey, 'uncategorized');

    for (const name of SSH_DOCUMENTS) {
      assert.equal(
        (await readFile(join(paths.sshDir, name), 'utf8')).includes('io-workbench-default'),
        false,
        `${name} carries no old key`,
      );
    }
  } finally {
    await rm(paths.root, { recursive: true, force: true });
  }
});

test('migration: ssh-key-secrets.json is never opened', async () => {
  const paths = await workspace();
  try {
    const secretsPath = join(paths.sshDir, 'ssh-key-secrets.json');
    const secretsText = JSON.stringify({ version: 1, secrets: { k1: 'cipher-blob' } });
    await writeJson(secretsPath, JSON.parse(secretsText));
    const before = await stat(secretsPath);

    const readPaths = [];
    let writeCalls = 0;
    const result = await runUncategorizedMigration({
      ...paths,
      // 每次读都记下来：只要有人碰过密钥文档，路径就会出现在这里。
      readDocument: async (path) => {
        readPaths.push(path);
        return new JsonFileDocumentStore({ path }).read();
      },
      writeDocument: async (path, value) => {
        writeCalls += 1;
        await new JsonFileDocumentStore({ path }).write(value);
      },
    });

    assert.deepEqual(result.warnings, []);
    // 四份文档会被"探一次"（缺失即跳过），密钥文档连这一次都不能有。
    assert.deepEqual(
      readPaths.map((path) => path.slice(dirname(path).length + 1)).sort(),
      [...SSH_DOCUMENTS].sort(),
      'exactly the four contract documents are touched, nothing else',
    );
    assert.equal(writeCalls, 0);
    assert.equal(await readFile(secretsPath, 'utf8'), secretsText, 'content is byte-identical');
    assert.equal((await stat(secretsPath)).mtimeMs, before.mtimeMs, 'not even rewritten');
  } finally {
    await rm(paths.root, { recursive: true, force: true });
  }
});

test('migration: marker written only when steps 1 and 2 succeed', async () => {
  // ① 单文件失败：只告警，不写标记，不阻断启动（其它文件照改）。
  const paths = await workspace();
  try {
    for (const [name, value] of Object.entries(seededSshDocuments())) {
      await writeJson(join(paths.sshDir, name), value);
    }
    // 半截 JSON：正是 JsonFileDocumentStore 报 storage-corrupt 的那种。
    await writeFile(join(paths.sshDir, 'ssh-audit.json'), '{"version":1,"events":[');

    const recorderState = recorder();
    const result = await runUncategorizedMigration({ ...paths, warn: recorderState.warn });

    assert.equal(result.skipped, false, 'a failed step does not block startup');
    assert.equal(result.markerWritten, false, 'no marker while a step failed');
    assert.equal(existsSync(join(paths.dataDir, MIGRATION_MARKER_FILE)), false);
    assert.ok(recorderState.warnings.some((message) => message.includes('ssh-audit.json')), 'the failing file is named');
    assert.equal(result.rewritten.includes('ssh-profiles.json'), true, 'the other files were still rewritten');
    assert.equal(await readFile(join(paths.sshDir, 'ssh-audit.json'), 'utf8'), '{"version":1,"events":[', 'the broken file is left alone');

    // ② 步骤 1 失败：同样不写标记，且启动照旧往下走。
    const second = await workspace();
    try {
      await mkdir(join(second.logsDir, 'a9ddcf91ce0131e2'), { recursive: true });
      const secondRecorder = recorder();
      const secondResult = await runUncategorizedMigration({
        ...second,
        warn: secondRecorder.warn,
        rename: async () => {
          throw Object.assign(new Error('EBUSY: locked'), { code: 'EBUSY' });
        },
      });
      assert.equal(secondResult.logDirectory, 'failed');
      assert.equal(secondResult.markerWritten, false, 'a failed rename blocks the marker');
      assert.equal(existsSync(join(second.dataDir, MIGRATION_MARKER_FILE)), false);
      assert.ok(existsSync(join(second.logsDir, 'a9ddcf91ce0131e2')), 'the old directory survives the failed rename');
      assert.ok(secondRecorder.warnings.some((message) => message.includes('改名失败')));
    } finally {
      await rm(second.root, { recursive: true, force: true });
    }
  } finally {
    await rm(paths.root, { recursive: true, force: true });
  }
});

test('migration: running twice is a no-op', async () => {
  const paths = await workspace();
  try {
    await mkdir(join(paths.logsDir, 'a9ddcf91ce0131e2', 'sess-1'), { recursive: true });
    for (const [name, value] of Object.entries(seededSshDocuments())) {
      await writeJson(join(paths.sshDir, name), value);
    }

    const first = await runUncategorizedMigration(paths);
    assert.equal(first.markerWritten, true);

    const snapshot = async () => {
      const entries = {};
      for (const name of SSH_DOCUMENTS) {
        const path = join(paths.sshDir, name);
        entries[name] = { text: await readFile(path, 'utf8'), mtimeMs: (await stat(path)).mtimeMs };
      }
      entries[MIGRATION_MARKER_FILE] = {
        text: await readFile(join(paths.dataDir, MIGRATION_MARKER_FILE), 'utf8'),
        mtimeMs: (await stat(join(paths.dataDir, MIGRATION_MARKER_FILE))).mtimeMs,
      };
      return entries;
    };
    const before = await snapshot();

    const second = await runUncategorizedMigration(paths);
    assert.equal(second.skipped, true, 'the marker short-circuits the whole run');
    assert.equal(second.markerWritten, false);
    assert.deepEqual(second.rewritten, []);
    assert.deepEqual(second.warnings, []);
    assert.deepEqual(await snapshot(), before, 'not one byte, not one mtime moved');
  } finally {
    await rm(paths.root, { recursive: true, force: true });
  }
});
