import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const MAP_PATH = path.join(ROOT, 'scripts/ci/requirements-map.json');

/** 核心需求必须全部有映射；删掉任何一条都会在这里变红。 */
export const REQUIRED_REQUIREMENT_IDS = Object.freeze([
  'REQ-DEBUG-A1', 'REQ-DEBUG-A2', 'REQ-DEBUG-A3', 'REQ-DEBUG-A4',
  'REQ-DEBUG-A5', 'REQ-DEBUG-A6', 'REQ-DEBUG-A7', 'REQ-DEBUG-A8',
  'REQ-LIFECYCLE-S2-01', 'REQ-LIFECYCLE-S2-02', 'REQ-LIFECYCLE-S2-03',
  'REQ-LIFECYCLE-S2-04', 'REQ-LIFECYCLE-S2-05', 'REQ-LIFECYCLE-S2-06',
  'REQ-LIFECYCLE-S2-07',
  'REQ-LIFECYCLE-S3-01', 'REQ-LIFECYCLE-S3-02', 'REQ-LIFECYCLE-S3-03',
  'REQ-LIFECYCLE-S3-04', 'REQ-LIFECYCLE-S3-05', 'REQ-LIFECYCLE-S3-06',
  'REQ-LIFECYCLE-S3-07',
  'REQ-ARCH-G2', 'REQ-ARCH-G3', 'REQ-ARCH-G4',
  'REQ-MCP-BUDGET-18K', 'REQ-PROJECT-SCOPE-D9',
]);

const TEST_DECL = /\btest\s*\(\s*(?:'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"|`((?:\\.|[^`\\])*)`)/g;

/** 测试文件里实际声明的 test('...') 标题集合。 */
export function declaredTestTitles(source) {
  const titles = new Set();
  for (const match of source.matchAll(TEST_DECL)) {
    const raw = match[1] ?? match[2] ?? match[3] ?? '';
    titles.add(raw.replace(/\\(['"`\\])/g, '$1'));
  }
  return titles;
}

export function loadRequirementsMap(root = ROOT, mapPath = MAP_PATH) {
  const raw = readFileSync(mapPath, 'utf8');
  return JSON.parse(raw);
}

function safeRelative(value) {
  if (typeof value !== 'string' || value.trim() === '') return false;
  if (path.isAbsolute(value) || value.includes('\0')) return false;
  const normalized = value.split('\\').join('/');
  return !normalized.split('/').includes('..');
}

/**
 * 校验映射表本身：需求源锚点存在、验收文件存在且非空、验收测试标题在文件里真实声明。
 * 任何缺失/断链都返回 violations，不做静默跳过。
 */
export function validateRequirementsMap(map, { root = ROOT } = {}) {
  const violations = [];
  if (map === null || typeof map !== 'object' || map.schema !== 1) {
    return { violations: ['requirements-map: schema 必须为 1'], requirements: [] };
  }
  if (!Array.isArray(map.requirements) || map.requirements.length === 0) {
    return { violations: ['requirements-map: requirements 必须是非空数组'], requirements: [] };
  }
  const seenIds = new Set();
  const seenTests = new Map();
  for (const entry of map.requirements) {
    if (entry === null || typeof entry !== 'object') {
      violations.push('requirements-map: 需求条目必须是对象');
      continue;
    }
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (id === '') {
      violations.push('requirements-map: 需求条目缺少 id');
      continue;
    }
    if (seenIds.has(id)) violations.push(`requirements-map: 重复需求 id ${id}`);
    seenIds.add(id);
    if (typeof entry.title !== 'string' || entry.title.trim() === '') {
      violations.push(`${id}: 缺少 title`);
    }

    const source = entry.source;
    if (source === null || typeof source !== 'object' || !safeRelative(source.file)
      || typeof source.marker !== 'string' || source.marker.trim() === '') {
      violations.push(`${id}: source 必须是 {file, marker}`);
    } else {
      const sourcePath = path.join(root, source.file);
      if (!existsSync(sourcePath) || !statSync(sourcePath).isFile()) {
        violations.push(`${id}: 需求来源文件不存在 ${source.file}`);
      } else if (!readFileSync(sourcePath, 'utf8').includes(source.marker)) {
        violations.push(`${id}: 需求来源 ${source.file} 不含锚点 ${JSON.stringify(source.marker)}`);
      }
    }

    if (!Array.isArray(entry.acceptance) || entry.acceptance.length === 0) {
      violations.push(`${id}: 缺少可执行验收映射`);
      continue;
    }
    for (const link of entry.acceptance) {
      if (link === null || typeof link !== 'object' || !safeRelative(link.file)
        || typeof link.test !== 'string' || link.test.trim() === '') {
        violations.push(`${id}: 验收映射必须是 {file, test}`);
        continue;
      }
      const normalized = link.file.split('\\').join('/');
      if (!normalized.startsWith('test/') || !normalized.endsWith('.test.mjs')) {
        violations.push(`${id}: 验收映射必须指向 test/*.test.mjs，实际 ${link.file}`);
      }
      const testPath = path.join(root, normalized);
      if (!existsSync(testPath) || !statSync(testPath).isFile() || statSync(testPath).size === 0) {
        violations.push(`${id}: 验收测试文件不存在或为空 ${link.file}`);
        continue;
      }
      const key = `${entry.id}\0${normalized}\0${link.test}`;
      if (seenTests.has(key)) {
        violations.push(`${id}: 重复映射同一验收测试 ${link.file} :: ${link.test}`);
      }
      seenTests.set(key, id);
      if (!declaredTestTitles(readFileSync(testPath, 'utf8')).has(link.test)) {
        violations.push(`${id}: ${link.file} 中找不到验收测试 ${JSON.stringify(link.test)}`);
      }
    }
  }

  for (const required of REQUIRED_REQUIREMENT_IDS) {
    if (!seenIds.has(required)) violations.push(`requirements-map: 缺少核心需求映射 ${required}`);
  }
  return { violations, requirements: map.requirements };
}

function parseTap(output) {
  const results = new Map();
  for (const line of String(output).split(/\r?\n/)) {
    const match = /^(not ok|ok)\s+(\d+)\s+-\s+(.*)$/.exec(line);
    if (match === null) continue;
    const status = match[1];
    let title = match[3];
    let skipped = false;
    const directive = /\s+#\s+(SKIP|TODO)\b(.*)$/i.exec(title);
    if (directive !== null) {
      skipped = true;
      title = title.slice(0, directive.index).trimEnd();
    }
    results.set(title, { ok: status === 'ok' && !skipped, skipped, status });
  }
  return results;
}

/** 真正运行每个映射指向的测试文件，并要求映射的测试标题 executed 且 ok（skip 不算通过）。 */
export function runAcceptanceTests(map, {
  root = ROOT,
  spawnSyncImpl = spawnSync,
  timeoutMs = 180_000,
} = {}) {
  const violations = [];
  const byFile = new Map();
  for (const entry of map.requirements ?? []) {
    for (const link of entry.acceptance ?? []) {
      if (!byFile.has(link.file)) byFile.set(link.file, []);
      byFile.get(link.file).push({ id: entry.id, test: link.test });
    }
  }
  let filesRun = 0;
  let testsVerified = 0;
  for (const [file, expected] of [...byFile.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const fullPath = path.join(root, file);
    const run = spawnSyncImpl(
      process.execPath,
      ['--test', '--test-isolation=none', '--test-reporter=tap', fullPath],
      { cwd: root, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 },
    );
    filesRun += 1;
    if (run.error !== undefined && run.error !== null) {
      violations.push(`${file}: 测试进程无法启动 (${run.error.code ?? run.error.message})`);
      continue;
    }
    if (run.status !== 0) {
      const failLines = String(run.stdout ?? '')
        .split(/\r?\n/)
        .filter((line) => /^not ok\s+\d+\s+-/.test(line))
        .slice(0, 5);
      violations.push(`${file}: 测试退出码 ${run.status}${failLines.length ? `；失败：${failLines.join(' | ')}` : ''}`);
    }
    const results = parseTap(run.stdout);
    for (const { id, test } of expected) {
      const result = results.get(test);
      if (result === undefined) {
        violations.push(`${id}: 运行 ${file} 时未执行验收测试 ${JSON.stringify(test)}`);
      } else if (result.skipped) {
        violations.push(`${id}: 验收测试被跳过 ${file} :: ${test}`);
      } else if (!result.ok) {
        violations.push(`${id}: 验收测试失败 ${file} :: ${test}`);
      } else {
        testsVerified += 1;
      }
    }
  }
  return { violations, filesRun, testsVerified };
}
