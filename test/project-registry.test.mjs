import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { JsonFileDocumentStore } from '../host/ssh-storage.js';
import {
  ProjectRegistry,
  ProjectRegistryError,
  deriveProjectKey,
  normalizeAbsoluteFolder,
  resolveProjectInput,
  resolveProjectsFile,
} from '../host/project-registry.js';
import { createHostServices } from '../app/services.mjs';

const ROOT_TOKEN = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 19 + 3) & 0xff)).toString('base64url');

async function harness(t, legacyKeys = async () => []) {
  const dir = await mkdtemp(path.join(tmpdir(), 'sky-projects-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'projects.json');
  const make = (keys = legacyKeys) => new ProjectRegistry({
    documentStore: new JsonFileDocumentStore({ path: file }),
    legacyKeys: keys,
    now: () => 1000,
  });
  return { dir, file, registry: make(), make };
}

test('projects: normalizeAbsoluteFolder handles Windows/UNC/POSIX and dot segments', () => {
  assert.equal(normalizeAbsoluteFolder('C:\\Work\\EmbA'), 'C:\\Work\\EmbA');
  assert.equal(normalizeAbsoluteFolder('c:/work//embA/'), 'C:\\work\\embA');
  assert.equal(normalizeAbsoluteFolder(' C:\\Work\\EmbA\\.\\src\\.. '), 'C:\\Work\\EmbA');
  assert.equal(normalizeAbsoluteFolder('C:\\Work\\..\\..\\'), 'C:\\');
  assert.equal(normalizeAbsoluteFolder('\\\\server\\share\\Dir\\'), '\\\\server\\share\\Dir');
  assert.equal(normalizeAbsoluteFolder('/work/a/../b/'), '/work/b');
  assert.equal(normalizeAbsoluteFolder('relative/path'), null);
  assert.equal(normalizeAbsoluteFolder('C:relative'), null);
  assert.equal(normalizeAbsoluteFolder(''), null);
});

test('projects: resolveProjectInput priority exact > deepest inside > unique folder beneath', () => {
  const projects = [
    { key: 'emb', name: '嵌入式项目A', folders: ['C:\\Work\\EmbA'], },
    { key: 'deep', name: 'Deep', folders: ['C:\\Work\\EmbA\\firmware'], },
    { key: 'p1', name: 'P1', folders: ['/work/a'] },
  ];
  assert.equal(resolveProjectInput('C:\\Work\\EmbA', projects), 'emb');
  assert.equal(resolveProjectInput('c:/work/emba/', projects), 'emb');
  assert.equal(resolveProjectInput('C:\\Work\\EmbA\\sub\\..\\docs', projects), 'emb');
  assert.equal(resolveProjectInput('C:\\Work\\EmbA\\firmware', projects), 'deep', '精确匹配优先于父级内');
  assert.equal(resolveProjectInput('C:\\Work\\EmbA\\firmware\\build', projects), 'deep', '取最深匹配');
  assert.equal(resolveProjectInput('C:\\Work', projects), 'C:\\Work', '输入下有多个项目文件夹 → 歧义保持原值');
  assert.equal(resolveProjectInput('C:\\Work', [{ key: 'emb', folders: ['C:\\Work\\EmbA'] }]), 'emb', '源文件夹在输入路径之下（唯一项目）');
  assert.equal(resolveProjectInput('C:\\Work\\EmbA2', projects), 'C:\\Work\\EmbA2', '段边界不误匹配');
  assert.equal(resolveProjectInput('C:\\No\\Such\\Folder', projects), 'C:\\No\\Such\\Folder');
  assert.equal(resolveProjectInput('emb', projects), 'emb', '非绝对路径按项目键原值');
  assert.equal(resolveProjectInput('  C:\\Work\\EmbA  ', projects), 'emb');
  assert.equal(resolveProjectInput('/work/a/sub', projects), 'p1');
  assert.equal(resolveProjectInput('/work/a', projects), 'p1');
  assert.equal(resolveProjectInput('/work/b', projects), '/work/b');
  // 多个项目文件夹位于输入之下 → 歧义保持原值，不猜。
  assert.equal(resolveProjectInput('C:\\Work', [
    { key: 'a', folders: ['C:\\Work\\A'] },
    { key: 'b', folders: ['C:\\Work\\B'] },
  ]), 'C:\\Work');
  // 精确重复异常重复 → 歧义保持原值。
  assert.equal(resolveProjectInput('C:\\Work\\A', [
    { key: 'a', folders: ['C:\\Work\\A'] },
    { key: 'b', folders: ['c:/work/a'] },
  ]), 'C:\\Work\\A');
});

test('projects: deriveProjectKey keeps safe ASCII names and slugs Chinese/spaces with ordinal', () => {
  assert.equal(deriveProjectKey('Embedded_A', []), 'Embedded_A');
  assert.equal(deriveProjectKey('Embedded A', []), 'embedded-a');
  assert.equal(deriveProjectKey('嵌入式项目A', []), 'project');
  assert.equal(deriveProjectKey('嵌入式项目B', ['project']), 'project-2');
  assert.equal(deriveProjectKey('Embedded A', ['Embedded A']), 'embedded-a');
  assert.equal(deriveProjectKey('Embedded A', ['embedded-a']), 'embedded-a-2');
  assert.equal(deriveProjectKey('uncategorized', []), 'project');
  assert.throws(() => deriveProjectKey('   ', []), /项目名称/);
  assert.throws(() => deriveProjectKey('x'.repeat(41), []), /最多 40/);
});

test('projects: CRUD persists across restart, rejects duplicates and invalid input', async (t) => {
  const { file, registry, make } = await harness(t);
  const created = await registry.create({
    name: '嵌入式项目A',
    folders: ['C:/Work/EmbA/', 'C:\\Work\\EmbA\\fw\\..\\lib'],
  });
  assert.equal(created.key, 'project');
  assert.equal(created.name, '嵌入式项目A');
  assert.deepEqual(created.folders, ['C:\\Work\\EmbA', 'C:\\Work\\EmbA\\lib']);
  assert.deepEqual(await registry.list(), [created]);

  const persisted = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(persisted.version, 1);
  assert.equal(persisted.projects.project.name, '嵌入式项目A');

  // 重启（新实例读同一文件）后仍在。
  const restarted = make();
  assert.deepEqual(await restarted.list(), [created]);
  assert.equal(await restarted.resolveProjectInput('c:\\work\\emba\\src'), 'project');

  // 重名（大小写/空白不敏感）、重复文件夹、非法路径、无文件夹都拒绝。
  await assert.rejects(() => restarted.create({ name: ' 嵌入式项目A ', folders: ['C:\\Other'] }), /已存在/);
  await assert.rejects(() => restarted.create({ name: 'Other', folders: ['c:/work/emba'] }), /已属于项目/);
  await assert.rejects(() => restarted.create({ name: 'Other', folders: ['relative'] }), /绝对路径/);
  await assert.rejects(() => restarted.create({ name: 'Other', folders: [] }), /至少需要/);
  await assert.rejects(() => restarted.create({ name: '', folders: ['C:\\Other'] }), /非空/);

  const second = await restarted.create({ name: 'Second', folders: ['D:\\Second'] });
  assert.equal(second.key, 'Second');
  assert.equal((await restarted.list()).length, 2);

  await restarted.delete('project');
  assert.deepEqual((await make().list()).map((entry) => entry.key), ['Second']);
  await assert.rejects(() => restarted.delete('project'), (error) => (
    error instanceof ProjectRegistryError && error.code === 'session/validation-failed'
  ));
});

test('projects: legacy project keys merge as read-only entries and uncategorized is excluded', async (t) => {
  const legacy = ['legacy-proj', 'project', 'uncategorized', '__proto__', '  ', 'legacy-proj'];
  const { registry } = await harness(t, async () => legacy);
  const created = await registry.create({ name: 'Fresh', folders: ['C:\\Work\\P'] });
  assert.equal(created.key, 'Fresh');
  const listed = await registry.list();
  assert.deepEqual(listed.map((entry) => entry.key), ['Fresh', 'legacy-proj', 'project']);
  assert.deepEqual(listed.find((entry) => entry.key === 'legacy-proj'), {
    key: 'legacy-proj', name: 'legacy-proj', folders: [], legacy: true,
  });
  assert.equal(listed.some((entry) => entry.key === 'uncategorized'), false);
});

test('projects: storage root resolver places projects.json next to ssh/', () => {
  assert.equal(
    resolveProjectsFile({ env: { SKYLIGHT_HOME: 'C:\\sky-home' }, platform: 'win32', home: 'C:\\Users\\u' }),
    path.join('C:\\sky-home', 'projects.json'),
  );
  assert.equal(
    resolveProjectsFile({ env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }, platform: 'win32', home: 'C:\\Users\\u' }),
    path.join('C:\\Users\\u\\AppData\\Local', 'skylight', 'projects.json'),
  );
});

test('projects: rename updates name/updatedAt, persists, rejects duplicates, missing and legacy keys', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sky-projects-rename-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'projects.json');
  let clock = 100;
  const registry = new ProjectRegistry({
    documentStore: new JsonFileDocumentStore({ path: file }),
    legacyKeys: async () => ['legacy-proj'],
    now: () => clock,
  });
  const first = await registry.create({ name: 'Embedded A', folders: ['C:\\Work\\EmbA'] });
  const second = await registry.create({ name: 'Project B', folders: ['C:\\Work\\ProjB'] });
  clock = 200;
  const renamed = await registry.rename({ key: first.key, name: '  嵌入式 A  ' });
  assert.deepEqual(renamed, { key: first.key, name: '嵌入式 A', folders: ['C:\\Work\\EmbA'] });
  const persisted = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(persisted.projects[first.key].name, '嵌入式 A');
  assert.equal(persisted.projects[first.key].updatedAt, 200);
  assert.equal(persisted.projects[first.key].createdAt, 100);

  // 重启后仍是新名字；大小写不同、同名（排除自身）都允许。
  const restarted = new ProjectRegistry({
    documentStore: new JsonFileDocumentStore({ path: file }),
    legacyKeys: async () => ['legacy-proj'],
    now: () => 300,
  });
  assert.equal((await restarted.list()).find((entry) => entry.key === first.key).name, '嵌入式 A');
  assert.equal((await restarted.rename({ key: first.key, name: 'embedded a' })).name, 'embedded a');

  // 重名（与其他持久项目 / legacy 键）拒绝，且不写文件。
  const before = await readFile(file, 'utf8');
  await assert.rejects(
    () => restarted.rename({ key: first.key, name: second.name }),
    (error) => error.code === 'session/validation-failed' && /已存在/.test(error.message),
  );
  await assert.rejects(
    () => restarted.rename({ key: first.key, name: 'LEGACY-PROJ' }),
    (error) => error.code === 'session/validation-failed' && /已存在/.test(error.message),
  );
  // 缺键 → not-found；legacy 条目 → 明确不支持；空名/控制字符 → validation。
  await assert.rejects(
    () => restarted.rename({ key: 'missing', name: 'X' }),
    (error) => error.code === 'session/not-found',
  );
  await assert.rejects(
    () => restarted.rename({ key: 'legacy-proj', name: 'X' }),
    (error) => error.code === 'session/validation-failed' && error.details?.cause === 'legacy-project',
  );
  await assert.rejects(
    () => restarted.rename({ key: first.key, name: '   ' }),
    (error) => error.code === 'session/validation-failed',
  );
  await assert.rejects(
    () => restarted.rename({ key: first.key, name: 'bad\u0001name' }),
    (error) => error.code === 'session/validation-failed',
  );
  assert.equal(await readFile(file, 'utf8'), before);
});

test('composition: createHostServices merges session/SSH legacy keys and persists projects', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'sky-projects-services-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'ssh');
  const logsDir = path.join(root, 'logs');
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(dataDir, 'ssh-profiles.json'), JSON.stringify({
    version: 1,
    projects: {
      'legacy-ssh': { profiles: {} },
      uncategorized: { profiles: {} },
    },
  }), 'utf8');
  await writeFile(path.join(dataDir, 'terminal-archives.json'), JSON.stringify({
    version: 1,
    archives: {
      a1: { sessionId: 'a1', projectKey: 'legacy-archive' },
      a2: { sessionId: 'a2', projectKey: 'uncategorized' },
    },
  }), 'utf8');

  const services = createHostServices({ dataDir, logsDir, now: () => 42, warn: () => {} });
  try {
    const legacy = await services.projects.list();
    assert.deepEqual(legacy.map((entry) => entry.key).sort(), ['legacy-ssh'], '旧 terminal-archives.json 已不再读取（D4 删除）');
    const created = await services.projects.create({ name: 'Embedded A', folders: ['C:\\Work\\EmbA'] });
    assert.equal(created.key, 'embedded-a');
    assert.equal(JSON.parse(await readFile(path.join(dataDir, 'projects.json'), 'utf8')).projects['embedded-a'].name, 'Embedded A');
  } finally {
    await services.dispose();
  }

  const restarted = createHostServices({ dataDir, logsDir, now: () => 43, warn: () => {} });
  try {
    const listed = await restarted.projects.list();
    assert.ok(listed.some((entry) => entry.key === 'embedded-a' && entry.folders[0] === 'C:\\Work\\EmbA'));
    assert.equal(listed.some((entry) => entry.key === 'uncategorized'), false);
  } finally {
    await restarted.dispose();
  }
});

void ROOT_TOKEN;
