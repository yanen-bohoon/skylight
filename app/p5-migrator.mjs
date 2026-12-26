/**
 * P5 / G5 一次性切换迁移器（RFC §3.3、§4.2.4 U3）。
 *
 * 原子边界：`--phase P5 --commit`（即 `commit: true`）完成且标记文件落盘后，旧路径
 * 不再被生产读写；未落标记前生产只读旧路径。全程不叠环境开关、不做双写。
 *
 * 五个可执行保证（全部由测试实跑验证）：
 *  1. 确定性派生 ID（devSessionId/channelId/archiveId/generation）：同输入必得同输出。
 *  2. 幂等：已完成阶段重跑先校验清单 SHA-256 再 no-op；中断阶段按清单断点续跑，
 *     步骤输出本身确定性可重算，重复执行不产生重复事件或重复归档。
 *  3. 失败中止：身份、generation、校验和、写盘或守卫任一失败立即中止，恢复快照、
 *     不暴露半新半旧文档、不写完成标记，并保留失败报告（reason/file/recordId）。
 *  4. 冷备 30 天：切换前原样字节复制 ssh/、logs/ 与点名 JSON 文档到
 *     `<coldBackupRoot>/cold-backup/P5-<timestamp>/`，附清单/字节数/SHA-256；
 *     期间只读、不被生产路径读写，超期由 `cleanupExpiredColdBackups` 按容量治理清理。
 *  5. 身份升级：旧 stableId 只作 endpoint 候选线索（candidate），不升格 targetDeviceId；
 *     只有 device-identity / board-id / 当前代次对齐的 user-binding 给 confirmed。
 *     未归位 uncategorized 标 `pending` 待归属，不塞默认桶；无法确认代次的旧事件标
 *     `validity:'unverified'` 只进历史归档（migrated-p5-history.json），不进当前投影。
 */

import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { lstatSync } from 'node:fs';
import {
  copyFile,
  cp,
  link,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { TIMELINE_EVENT_KINDS, TIMELINE_VALIDITY_STATES } from '../host/device-timeline.js';
import { EVIDENCE_REF_KINDS, normalizeEvidenceRef } from '../host/devsession-contract.js';
import { P5_MAINTENANCE_LOCK_FILE } from '../host/ssh-storage.js';

export const P5_PHASE = 'P5';
export const P5_MIGRATION_DIR = 'migration-p5';
export const P5_MANIFEST_FILE = 'manifest.json';
export const P5_MARKER_FILE = 'migration-p5.json';
export const P5_FAILURE_REPORT_FILE = 'failure-report.json';
export { P5_MAINTENANCE_LOCK_FILE };
const P5_LEGACY_SOURCE_INDEX = 'legacy-sources.json';
const P5_LEGACY_SOURCE_DIR = 'legacy-sources';
export const P5_HISTORY_FILENAME = 'migrated-p5-history.json';
export const COLD_BACKUP_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const COLD_BACKUP_TOP_FILES = Object.freeze([
  'device-timeline.json',
  'flash-records.json',
  'terminal-archives.json',
]);
const LEGACY_TERMINAL_ARCHIVE_FILE = 'terminal-archives.json';
const UNCATEGORIZED_KEY = 'uncategorized';
const LEGACY_DEFAULT_KEY = 'io-workbench-default';
const CONFIRMED_IDENTITY_EVIDENCE = new Set(['device-identity', 'board-id']);
const EXCLUDED_COLD_SUBDIRS = new Set(['cold-backup', P5_MIGRATION_DIR, '.storage-staging']);
const SHA256_RE = /^[0-9a-f]{64}$/;

export class P5MigrationError extends Error {
  constructor(reason, message, details = {}) {
    super(message);
    this.name = 'P5MigrationError';
    this.code = 'migrate/p5-failed';
    this.reason = reason;
    this.details = details;
  }
}

const sha256Hex = (buffer) => createHash('sha256').update(buffer).digest('hex');
const canonicalJson = (value) => JSON.stringify(value, null, 2) + '\n';

function assertInside(root, target, label) {
  const rel = relative(resolve(root), resolve(target));
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new P5MigrationError('guard-path', `${label} escapes its allowed root`, { file: label });
  }
  return target;
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** P5 迁移维护锁：与 host 启停/生产写入共用的跨进程排他边界（`migration-p5/maintenance.lock`）。 */
function p5MaintenanceLockPath(sshDir) {
  return join(sshDir, P5_MIGRATION_DIR, P5_MAINTENANCE_LOCK_FILE);
}

async function acquireP5MaintenanceLock({ sshDir, waitMs = 10000, pollMs = 25 }) {
  const lockPath = p5MaintenanceLockPath(sshDir);
  const token = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(16).slice(2)}`;
  const deadline = Date.now() + Math.max(0, Number.isFinite(waitMs) ? waitMs : 10000);
  for (;;) {
    await mkdir(dirname(lockPath), { recursive: true });
    try {
      await writeFile(lockPath, JSON.stringify({
        version: 1, pid: process.pid, token, startedAt: Date.now(),
      }), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      return {
        path: lockPath,
        token,
        async release() {
          try {
            const text = await readFile(lockPath, 'utf8');
            const record = JSON.parse(text);
            if (record?.token === token) await rm(lockPath, { force: true });
          } catch {
            // 锁已被清理/接管：绝不误删他人的锁。
          }
        },
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        throw new P5MigrationError('lock-failed', `unable to acquire P5 maintenance lock: ${error?.message ?? String(error)}`, {
          file: P5_MAINTENANCE_LOCK_FILE, recordId: P5_PHASE,
        });
      }
    }
    let raw = null;
    try {
      raw = await readFile(lockPath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      throw new P5MigrationError('lock-failed', `unable to read P5 maintenance lock: ${error?.message ?? String(error)}`, {
        file: P5_MAINTENANCE_LOCK_FILE, recordId: P5_PHASE,
      });
    }
    let record = null;
    try { record = JSON.parse(raw); } catch { record = null; }
    const alive = record !== null && Number.isInteger(record.pid) && isProcessAlive(record.pid);
    if (!alive) {
      // 死进程留下的维护锁：与迁移器存储锁同一套安全退役（核对移走的是同一份文件）。
      const retired = `${lockPath}.stale-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(16).slice(2)}`;
      try {
        await rename(lockPath, retired);
      } catch (error) {
        if (error?.code === 'ENOENT') continue;
        throw new P5MigrationError('lock-failed', `unable to retire stale P5 maintenance lock: ${error?.message ?? String(error)}`, {
          file: P5_MAINTENANCE_LOCK_FILE, recordId: P5_PHASE,
        });
      }
      let movedRaw = null;
      try { movedRaw = await readFile(retired, 'utf8'); } catch { movedRaw = null; }
      if (movedRaw === raw) {
        await rm(retired, { force: true }).catch(() => {});
        continue;
      }
      try { await link(retired, lockPath); } catch { /* 原位已被占用则保留新锁 */ }
      await rm(retired, { force: true }).catch(() => {});
      continue;
    }
    if (Date.now() >= deadline) {
      throw new P5MigrationError('migration-busy', `another P5 migration is running (pid ${record.pid})`, {
        file: P5_MAINTENANCE_LOCK_FILE, recordId: P5_PHASE,
      });
    }
    await sleep(pollMs);
  }
}

/** 迁移前确认 Host 未在运行（活 host.lock.json 视为占用；死 pid 的陈旧线索不阻塞）。 */
async function assertNoActiveHost({ dataDir, sshDir, hostLockFile = null }) {
  const candidates = new Set([join(dataDir, 'host.lock.json'), join(dirname(sshDir), 'host.lock.json')]);
  if (typeof hostLockFile === 'string' && hostLockFile !== '') candidates.add(hostLockFile);
  for (const file of candidates) {
    let text;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      throw new P5MigrationError('host-active', 'unable to inspect host lock before P5 migration', {
        file: basename(file), recordId: P5_PHASE,
      });
    }
    let record = null;
    try { record = JSON.parse(text); } catch { record = null; }
    if (record !== null && Number.isInteger(record.pid) && !isProcessAlive(record.pid)) continue;
    throw new P5MigrationError('host-active', `Host is running (${basename(file)}); stop Host before P5 migration`, {
      file: basename(file), recordId: P5_PHASE,
    });
  }
}

async function pathExists(target) {
  try {
    await lstat(target);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

async function readJsonSafe(file) {
  try {
    const raw = await readFile(file);
    return { exists: true, value: JSON.parse(raw.toString('utf8')), raw };
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, value: null, raw: null };
    throw new P5MigrationError('checksum-parse', `corrupt JSON document: ${basename(file)}`, { file: basename(file) });
  }
}

async function writeFileAtomic(file, content, hooks = {}) {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.p5tmp-${process.pid}-${sha256Hex(Buffer.from(String(file))).slice(0, 8)}`;
  await writeFile(temp, content, { mode: 0o600 });
  hooks.afterTempWrite?.(file, temp);
  await rename(temp, file);
  hooks.afterAtomicWrite?.(file);
}

async function writeJsonAtomic(file, value, hooks = {}) {
  const text = canonicalJson(value);
  await writeFileAtomic(file, text, hooks);
  return { text, sha256: sha256Hex(Buffer.from(text, 'utf8')) };
}

/** 确定性派生：同 seed 恒得同一不透明 id 段。 */
export function deriveP5Id(prefix, seedParts) {
  const digest = sha256Hex(Buffer.from(JSON.stringify(seedParts), 'utf8')).slice(0, 24);
  return `${prefix}_${digest}`;
}

export function deriveP5Identity({ legacySessionId, channelRole = 'serial', bootEpoch = null, generation = null }) {
  const devSessionId = deriveP5Id('ds', ['devSession', String(legacySessionId)]);
  const channelId = deriveP5Id('ch', ['channel', devSessionId, channelRole]);
  const hasGeneration = Number.isInteger(generation) || Number.isInteger(bootEpoch);
  const resolvedGeneration = Number.isInteger(generation)
    ? Math.max(0, generation)
    : (Number.isInteger(bootEpoch) ? Math.max(0, bootEpoch) : 0);
  const generationDeterministic = deriveP5Id('gen', ['generation', devSessionId, String(resolvedGeneration)]);
  void generationDeterministic;
  const archiveId = deriveP5Id('arc', ['archive', devSessionId, channelId, resolvedGeneration]);
  return {
    devSessionId,
    channelId,
    generation: resolvedGeneration,
    archiveId,
    generationConfirmed: hasGeneration,
  };
}

async function collectFiles(rootDir, { skipNames = new Set() } = {}) {
  const out = [];
  async function walk(dir) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (dir === rootDir && skipNames.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue; // 冷备/清单不跟随符号链接
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) {
        const buf = await readFile(full);
        out.push({ absolute: full, relative: relative(rootDir, full).split(sep).join('/'), bytes: buf.length, sha256: sha256Hex(buf) });
      }
    }
  }
  if (await pathExists(rootDir)) {
    const info = await lstat(rootDir);
    if (!info.isDirectory()) {
      throw new P5MigrationError('guard-source', `expected directory, found file`, { file: basename(rootDir) });
    }
    await walk(rootDir);
  }
  return out;
}

/** 冷备位置解析：`coldBackupRoot/cold-backup/P5-<timestamp>`。 */
export function resolveColdBackupDir({ coldBackupRoot, timestamp, phase = P5_PHASE }) {
  const stamp = typeof timestamp === 'string' && timestamp.trim() !== ''
    ? timestamp.trim().replace(/[:.]/g, '-')
    : String(Date.now());
  return join(coldBackupRoot, 'cold-backup', `${phase}-${stamp}`);
}

/**
 * 切换前原样冷备：字节级复制 ssh/、logs/ 与点名 JSON 文档，写 manifest 并校验哈希。
 * `coldBackupRoot` 自身位于 `<dataDir>/cold-backup/...`（或调用方指定的 dataDir）。
 */
export async function createP5ColdBackup({
  coldBackupRoot,
  sshDir,
  logsDir,
  extraDocDirs = [],
  timestamp = null,
  phase = P5_PHASE,
  hooks = {},
} = {}) {
  if (typeof coldBackupRoot !== 'string' || coldBackupRoot.trim() === '') {
    throw new P5MigrationError('guard-source', 'coldBackupRoot is required');
  }
  const backupDir = resolveColdBackupDir({ coldBackupRoot, timestamp, phase });
  if (await pathExists(backupDir)) {
    // 同时间戳重入：校验既有冷备完整后复用，绝不覆盖原样冷备。
    const existing = await verifyColdBackup(backupDir);
    if (!existing.ok) throw new P5MigrationError('cold-backup-corrupt', 'existing cold backup failed SHA-256 verification', { file: basename(backupDir) });
    return existing;
  }
  const stagingDir = `${backupDir}.staging-${process.pid}`;
  await rm(stagingDir, { recursive: true, force: true });
  await mkdir(stagingDir, { recursive: true });

  const roots = [];
  const sshTarget = join(stagingDir, 'ssh');
  // 冷备只取切换前的旧源：过滤迁移工作目录、符号链接与冷备目录本身；ssh-key-secrets.json 原样字节复制但永不打开解析。
  if (sshDir && await pathExists(sshDir)) {
    await cp(sshDir, sshTarget, {
      recursive: true,
      filter: (src) => {
        const base = basename(src);
        if (EXCLUDED_COLD_SUBDIRS.has(base) || base === 'cold-backup') return false;
        // 只按 lstat 拒绝符号链接；cp 从 sshDir 向下遍历，无需 realpath 前缀比较（Windows
        // 短路径/大小写/重解析点会让 realpath 前缀比较误过滤源文件）。
        try {
          if (lstatSync(src).isSymbolicLink()) return false;
        } catch {
          return false;
        }
        return true;
      },
    });
  } else {
    await mkdir(sshTarget, { recursive: true });
  }
  roots.push(sshTarget);

  const logsTarget = join(stagingDir, 'logs');
  if (logsDir && await pathExists(logsDir)) {
    await cp(logsDir, logsTarget, { recursive: true });
  } else {
    await mkdir(logsTarget, { recursive: true });
  }
  roots.push(logsTarget);

  // 点名的三份 JSON 原样复制到冷备根（优先 ssh/ 内的实例，再查 extraDocDirs）。
  for (const name of COLD_BACKUP_TOP_FILES) {
    const candidates = [join(sshTarget, name), ...extraDocDirs.map((dir) => join(dir, name))];
    for (const candidate of candidates) {
      if (await pathExists(candidate)) {
        await copyFile(candidate, join(stagingDir, name));
        break;
      }
    }
  }

  // 生成原样冷备文件清单（不含 manifest 自身）。
  const files = [];
  async function walkManifest(dir) {
    const entries = (await readdir(dir, { withFileTypes: true }))
      .filter((entry) => entry.name !== 'cold-backup-manifest.json' && !entry.isSymbolicLink())
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walkManifest(full);
      else if (entry.isFile()) {
        const buf = await readFile(full);
        files.push({ path: relative(stagingDir, full).split(sep).join('/'), bytes: buf.length, sha256: sha256Hex(buf) });
      }
    }
  }
  await walkManifest(stagingDir);
  const createdAtMs = Date.now();
  const manifest = {
    phase,
    createdAtMs,
    timestamp: timestamp ?? String(createdAtMs),
    retentionUntilMs: createdAtMs + COLD_BACKUP_RETENTION_MS,
    files,
    totalBytes: files.reduce((sum, file) => sum + file.bytes, 0),
  };
  await writeJsonAtomic(join(stagingDir, 'cold-backup-manifest.json'), manifest, hooks);
  await mkdir(dirname(backupDir), { recursive: true });
  await rename(stagingDir, backupDir);
  const verified = await verifyColdBackup(backupDir);
  if (!verified.ok) {
    throw new P5MigrationError('cold-backup-checksum', 'cold backup verification failed immediately after write', {
      file: verified.mismatches[0]?.path ?? 'cold-backup-manifest.json',
    });
  }
  return verified;
}

/** 只读校验冷备：核对清单自哈希之外每个文件的字节数与 SHA-256。 */
export async function verifyColdBackup(backupDir) {
  const manifestPath = join(backupDir, 'cold-backup-manifest.json');
  if (!(await pathExists(manifestPath))) return { ok: false, dir: backupDir, mismatches: [{ path: 'cold-backup-manifest.json' }] };
  const { value: manifest } = await readJsonSafe(manifestPath);
  const mismatches = [];
  for (const item of manifest?.files ?? []) {
    const full = join(backupDir, item.path);
    assertInside(backupDir, full, item.path);
    if (!(await pathExists(full))) {
      mismatches.push({ path: item.path, reason: 'missing' });
      continue;
    }
    const buf = await readFile(full);
    if (buf.length !== item.bytes || sha256Hex(buf) !== item.sha256) {
      mismatches.push({ path: item.path, reason: 'sha256-or-size' });
    }
  }
  return { ok: mismatches.length === 0, dir: backupDir, manifest, mismatches };
}

/**
 * 冷备保留治理：30 天内一律保留不动；超期（或总容量超 maxBytes 上限的治理清理）
 * 只清理由本模块创建、带合法 cold-backup-manifest.json 且目录名匹配 `P<n>-...` 的冷备。
 * 生产代码永不 import 本模块，因此冷备不被生产读写。
 */
export async function cleanupExpiredColdBackups({
  coldBackupRoot,
  now = Date.now(),
  retentionMs = COLD_BACKUP_RETENTION_MS,
  maxBytes = Infinity,
  maxKeep = Infinity,
  dryRun = false,
} = {}) {
  const parent = join(coldBackupRoot, 'cold-backup');
  let entries = [];
  try {
    entries = await readdir(parent, { withFileTypes: true });
  } catch {
    return { removed: [], kept: [], freedBytes: 0 };
  }
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^P\d+-.+/.test(entry.name)) continue;
    const dir = join(parent, entry.name);
    assertInside(parent, dir, entry.name);
    const verified = await verifyColdBackup(dir);
    if (!verified.manifest) continue;
    candidates.push({
      name: entry.name,
      dir,
      createdAtMs: verified.manifest.createdAtMs ?? 0,
      totalBytes: verified.manifest.totalBytes ?? 0,
      expired: now - (verified.manifest.createdAtMs ?? 0) >= retentionMs,
    });
  }
  candidates.sort((a, b) => a.createdAtMs - b.createdAtMs || a.name.localeCompare(b.name));
  const removed = [];
  const kept = [];
  let totalBytes = candidates.reduce((sum, item) => sum + item.totalBytes, 0);
  for (let index = 0; index < candidates.length; index += 1) {
    const item = candidates[index];
    const capacityOver = totalBytes > maxBytes || (candidates.length - removed.length) > maxKeep;
    if (item.expired || capacityOver) {
      removed.push(item.name);
      totalBytes -= item.totalBytes;
      if (!dryRun) await rm(item.dir, { recursive: true, force: true });
    } else {
      kept.push(item.name);
    }
  }
  return { removed, kept, freedBytes: candidates.filter((item) => removed.includes(item.name)).reduce((sum, item) => sum + item.totalBytes, 0), dryRun };
}

/**
 * 把旧 `stableId` / 身份线索映射为迁移后的目标绑定结论（纯函数，永不升格 stableId）。
 */
export function mapLegacyTargetIdentity({
  stableId = null,
  projectKey = null,
  identityEvidence = [],
  confirmedTargetDeviceId = null,
  userBinding = null,
  generation = null,
  currentGeneration = null,
} = {}) {
  const evidence = Array.isArray(identityEvidence) ? identityEvidence.filter((item) => typeof item === 'string') : [];
  const strong = evidence.filter((item) => CONFIRMED_IDENTITY_EVIDENCE.has(item));
  if (strong.length > 0 && confirmedTargetDeviceId) {
    return {
      targetDeviceId: confirmedTargetDeviceId,
      binding: 'confirmed',
      identityEvidence: [...new Set([...evidence, ...strong])],
      endpointHint: typeof stableId === 'string' && stableId !== '' ? { stableId } : null,
    };
  }
  if (evidence.includes('user-binding') && confirmedTargetDeviceId
    && userBinding !== null && userBinding !== undefined
    && generation !== null && currentGeneration !== null
    && userBinding.generation === generation
    && currentGeneration === generation) {
    return {
      targetDeviceId: confirmedTargetDeviceId,
      binding: 'confirmed',
      identityEvidence: [...new Set([...evidence, 'user-binding'])],
      endpointHint: typeof stableId === 'string' && stableId !== '' ? { stableId } : null,
    };
  }
  // 旧 stableId / PnP / COM 一律只落 endpoint 线索（candidate / unverified），不升格 targetDeviceId。
  return {
    targetDeviceId: null,
    binding: stableId ? 'candidate' : 'unverified',
    identityEvidence: evidence,
    endpointHint: typeof stableId === 'string' && stableId !== '' ? { stableId, status: 'candidate' } : null,
    ...(projectKey !== null ? { projectKey } : {}),
  };
}

function mapLegacyProjectKey(legacyKey, projectAssignments, projectRegistryKeys) {
  const raw = typeof legacyKey === 'string' ? legacyKey.trim() : '';
  const registrySet = new Set(projectRegistryKeys);
  if (raw === '' || raw === UNCATEGORIZED_KEY || raw === LEGACY_DEFAULT_KEY) {
    // 旧 uncategorized 会话：按项目注册表显式归位，未归位标 pending，绝不自动落默认桶。
    const assigned = projectAssignments?.[raw || LEGACY_DEFAULT_KEY] ?? projectAssignments?.defaultLegacy ?? null;
    if (typeof assigned === 'string' && assigned.trim() !== '' && assigned !== UNCATEGORIZED_KEY && registrySet.has(assigned)) {
      return { projectKey: assigned, attribution: 'assigned' };
    }
    return { projectKey: null, attribution: 'pending' };
  }
  if (!registrySet.has(raw)) {
    return { projectKey: null, attribution: 'pending' };
  }
  return { projectKey: raw, attribution: 'explicit' };
}

function legacyRefsOf(rawRefs, identity, projectKey, generation, source, atFallback) {
  if (!Array.isArray(rawRefs)) return [];
  const out = [];
  for (const item of rawRefs) {
    if (item === null || typeof item !== 'object') continue;
    if (item.kind !== undefined && !EVIDENCE_REF_KINDS.includes(item.kind)) continue;
    // 旧双形状读取兼容（迁移器唯一一次性读取点）：rawByteOffset → 独立 raw ref。
    if (item.rawByteOffset !== undefined && item.rawByteOffset !== null) {
      out.push({
        kind: 'raw',
        archiveId: item.archiveId ?? identity.archiveId,
        channelId: item.channelId ?? identity.channelId,
        sessionId: item.sessionId ?? identity.sessionId,
        source: item.source ?? source,
        ...projectKey !== null ? { projectKey } : {},
        devSessionId: identity.devSessionId,
        generation,
        byteOffset: item.rawByteOffset,
        length: item.length ?? 0,
        sha256: typeof item.sha256 === 'string' ? item.sha256 : EMPTY_SHA,
        at: item.at ?? atFallback,
      });
      continue;
    }
    const kind = item.kind ?? (item.byteOffset !== undefined && item.offsetBytes === undefined ? 'raw' : 'log');
    const ref = {
      kind,
      archiveId: item.archiveId ?? identity.archiveId,
      channelId: item.channelId ?? identity.channelId,
      sessionId: item.sessionId ?? identity.sessionId,
      source: item.source ?? source,
      ...projectKey !== null ? { projectKey } : {},
      devSessionId: identity.devSessionId,
      generation,
      ...(kind === 'log'
        ? { lineCursor: item.lineCursor ?? 0, offsetBytes: item.offsetBytes ?? item.byteOffset ?? 0 }
        : { byteOffset: item.byteOffset ?? 0 }),
      length: item.length ?? 0,
      sha256: typeof item.sha256 === 'string' ? item.sha256 : EMPTY_SHA,
      at: item.at ?? atFallback,
    };
    if (normalizeEvidenceRef(ref) !== null) out.push(ref);
  }
  return out.slice(0, 8);
}

const EMPTY_SHA = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

const TIMELINE_DETAIL_FORBIDDEN = new Set(['ansi', 'screen', 'raw', 'bytes', 'data', 'chunk', 'path']);
const TIMELINE_ABSOLUTE_PATH = /(?:[A-Za-z]:[\\/]|\\\\|(?:^|[\s"'=(])\/(?:[^\s/]+\/)*)/;
const TIMELINE_ANSI = /\u001b\[/;

/** 时间线落盘字段与 host/device-timeline.js 同一口径：拒宿主路径/ANSI，截断短文本。 */
function timelineText(value, max = 128) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '' || TIMELINE_ANSI.test(trimmed) || TIMELINE_ABSOLUTE_PATH.test(trimmed)) return null;
  return trimmed.slice(0, max);
}

function timelineUntil(value) {
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(Math.trunc(value)).toISOString();
  return null;
}

function timelineDetails(details) {
  if (details === null || typeof details !== 'object' || Array.isArray(details)) return null;
  const out = {};
  for (const [key, value] of Object.entries(details).slice(0, 16)) {
    if (typeof key !== 'string' || key === '' || key.length > 48) continue;
    if (TIMELINE_DETAIL_FORBIDDEN.has(key.toLowerCase())) continue;
    if (typeof value === 'string') {
      if (TIMELINE_ANSI.test(value) || TIMELINE_ABSOLUTE_PATH.test(value)) continue;
      out[key] = value.slice(0, 160);
    } else if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
    else if (typeof value === 'boolean') out[key] = value;
  }
  return Object.keys(out).length === 0 ? null : out;
}

/**
 * 纯函数变换：旧文档 → 新文档集合（不含文件 IO，供断点续跑逐阶段重算比对）。
 * 读取 `ssh-profiles.json` / `projects.json` 的项目注册表键与显式归位映射。
 */
function buildP5Plan({
  timelineDoc,
  flashDoc,
  legacyArchivesDoc,
  sshAuditDoc,
  hostAuditDoc,
  projectsDoc,
  sshProfilesDoc,
  projectAssignments = {},
  identityEvidenceByStableId = {},
  metadataForArchive = {},
}) {
  const registryProjects = projectsDoc?.projects && typeof projectsDoc.projects === 'object'
    ? Object.keys(projectsDoc.projects).filter((key) => key && key !== UNCATEGORIZED_KEY)
    : [];
  const profileProjects = sshProfilesDoc?.projects && typeof sshProfilesDoc.projects === 'object'
    ? Object.keys(sshProfilesDoc.projects).filter((key) => key && key !== UNCATEGORIZED_KEY)
    : [];
  const registryKeys = [...new Set([...registryProjects, ...profileProjects])];
  for (const assigned of Object.values(projectAssignments ?? {})) {
    if (typeof assigned === 'string' && assigned && assigned !== UNCATEGORIZED_KEY) registryKeys.push(assigned);
  }

  const devSessions = new Map(); // devSessionId -> record
  const historyEvents = [];
  const channelArchives = new Map(); // archiveId -> record

  const ensureSession = ({ legacySessionId, role, generation, generationConfirmed, targetInfo, executionHostId, projectInfo, createdAt }) => {
    const identity = deriveP5Identity({ legacySessionId, channelRole: role, generation });
    const devSessionId = projectInfo.attribution === 'pending'
      ? identity.devSessionId
      : identity.devSessionId;
    const record = devSessions.get(devSessionId) ?? {
      devSessionId,
      projectKey: projectInfo.projectKey,
      attribution: projectInfo.attribution,
      targetDeviceId: null,
      endpointCandidates: [],
      executionHostIds: [],
      generation,
      state: 'closed',
      channels: [],
    };
    for (const channel of record.channels) {
      if (channel.role === role) return { record, identity: channel };
    }
    const channelIdentity = deriveP5Identity({ legacySessionId: `${devSessionId}:${role}`, channelRole: role, generation });
    const channel = {
      ...channelIdentity,
      sessionId: devSessionId,
      role,
      source: role === 'ssh' ? 'ssh' : 'serial',
      generationConfirmed,
      executionHostId: executionHostId ?? null,
      projectKey: projectInfo.projectKey,
    };
    record.channels.push(channel);
    if (executionHostId && !record.executionHostIds.includes(executionHostId)) record.executionHostIds.push(executionHostId);
    if (targetInfo.binding === 'confirmed' && record.targetDeviceId === null) {
      record.targetDeviceId = targetInfo.targetDeviceId;
    }
    if (targetInfo.endpointHint && !record.endpointCandidates.some((c) => c.stableId === targetInfo.endpointHint.stableId)) {
      record.endpointCandidates.push(targetInfo.endpointHint);
    }
    void createdAt;
    devSessions.set(devSessionId, record);
    return { record, identity: channel };
  };

  // 1) 旧 device-timeline.json：事件白名单过滤 + 代次确认 + 身份升级。
  //    已确认代次且项目已归位的事件写入生产 DeviceTimelineStore 新文档形态（seq 全局单调）；
  //    无法确认代次或项目待归属的旧事件只进历史归档，不进当前时间线投影。
  const timelineEntries = new Map(); // `${projectKey}\0${deviceId}` -> DeviceTimeline 设备条目
  let timelineNextSeq = 1;
  for (const device of timelineDoc?.devices ?? []) {
    if (device === null || typeof device !== 'object') continue;
    for (const event of device.events ?? []) {
      if (event === null || typeof event !== 'object') continue;
      if (!TIMELINE_EVENT_KINDS.includes(event.kind)) {
        throw new P5MigrationError('guard-kind', `timeline event kind ${String(event.kind)} is not in the fact whitelist`, {
          recordId: String(event.seq ?? event.kind),
          file: 'device-timeline.json',
        });
      }
      const projectInfo = mapLegacyProjectKey(device.projectKey, projectAssignments, registryKeys);
      const stableId = typeof device.deviceId === 'string' && device.deviceId.trim() !== '' ? device.deviceId : null;
      const targetInfo = mapLegacyTargetIdentity({
        stableId,
        projectKey: projectInfo.projectKey,
        identityEvidence: identityEvidenceByStableId?.[stableId]?.identityEvidence ?? [],
        confirmedTargetDeviceId: identityEvidenceByStableId?.[stableId]?.targetDeviceId ?? null,
      });
      const sessionId = typeof event.sessionId === 'string' && event.sessionId !== '' ? event.sessionId : `device:${String(stableId)}`;
      const generationValue = Number.isInteger(event.generation) ? event.generation : null;
      const { identity } = ensureSession({
        legacySessionId: sessionId,
        role: 'serial',
        generation: generationValue,
        generationConfirmed: generationValue !== null,
        targetInfo,
        executionHostId: null,
        projectInfo,
      });
      const confirmedGeneration = event.generation !== undefined || event.bootEpoch !== undefined;
      const atMs = typeof event.at === 'string' ? Date.parse(event.at) : Number(event.at);
      const validAt = Number.isFinite(atMs)
        ? atMs
        : (Number.isFinite(device.updatedAt) ? device.updatedAt : 0);
      const evidenceRefs = legacyRefsOf(event.evidenceRefs, { ...identity, sessionId }, projectInfo.projectKey, identity.generation, 'serial', validAt);
      const validity = confirmedGeneration
        ? (TIMELINE_VALIDITY_STATES.includes(event.validity) ? event.validity : 'observed')
        : (TIMELINE_VALIDITY_STATES.includes(event.validity) ? event.validity : 'unverified');
      const historyOnly = !confirmedGeneration
        || projectInfo.attribution === 'pending'
        || projectInfo.projectKey === null
        || stableId === null;
      if (historyOnly) {
        historyEvents.push({
          kind: event.kind,
          at: new Date(validAt).toISOString(),
          devSessionId: identity.devSessionId,
          channelId: identity.channelId,
          generation: identity.generation,
          projectKey: projectInfo.projectKey,
          attribution: projectInfo.attribution,
          targetDeviceId: targetInfo.targetDeviceId,
          binding: targetInfo.binding,
          deviceId: targetInfo.targetDeviceId,
          deviceKey: device.deviceId,
          sessionId: identity.sessionId,
          validity,
          historyOnly: true,
          evidenceRefs,
        });
        continue;
      }
      const key = `${projectInfo.projectKey}\u0000${stableId}`;
      let entry = timelineEntries.get(key);
      if (entry === undefined) {
        entry = {
          projectKey: projectInfo.projectKey,
          deviceId: stableId,
          bootEpoch: Number.isInteger(device.bootEpoch) && device.bootEpoch >= 0 ? device.bootEpoch : 0,
          expiredThroughSeq: null,
          expiredCount: 0,
          updatedAt: validAt,
          events: [],
        };
        timelineEntries.set(key, entry);
      }
      const eventBootEpoch = Number.isInteger(event.bootEpoch) && event.bootEpoch >= 0
        ? event.bootEpoch
        : entry.bootEpoch;
      const timelineEvent = {
        seq: timelineNextSeq,
        at: new Date(validAt).toISOString(),
        kind: event.kind,
        sessionId: identity.sessionId,
        bootEpoch: eventBootEpoch,
        evidenceRefs,
        validity,
      };
      timelineNextSeq += 1;
      for (const [name, max] of [
        ['port', 128], ['fromPort', 128], ['toPort', 128], ['flashId', 128],
        ['firmwareSha256', 128], ['reason', 160], ['outcome', 160],
      ]) {
        const text = timelineText(event[name], max);
        if (text !== null) timelineEvent[name] = text;
      }
      const until = timelineUntil(event.until);
      if (until !== null) timelineEvent.until = until;
      const details = timelineDetails(event.details);
      if (details !== null) timelineEvent.details = details;
      entry.events.push(timelineEvent);
      entry.updatedAt = Math.max(entry.updatedAt, validAt);
      entry.bootEpoch = Math.max(entry.bootEpoch, eventBootEpoch);
    }
  }

  // 2) 旧 flash-records.json：只归 FlashRecord，保留原 evidenceRef 单形状，关联 devSessionId。
  const flashRecords = [];
  for (const record of flashDoc?.records ?? []) {
    if (record === null || typeof record !== 'object' || typeof record.flashId !== 'string') {
      throw new P5MigrationError('identity-record', 'FlashRecord missing flashId', { file: 'flash-records.json', recordId: String(record?.flashId ?? '?') });
    }
    const projectInfo = mapLegacyProjectKey(record.deviceKey?.projectKey, projectAssignments, registryKeys);
    const stableId = record.deviceKey?.deviceId ?? null;
    const targetInfo = mapLegacyTargetIdentity({ stableId, projectKey: projectInfo.projectKey });
    const legacySessionId = typeof record.sessionId === 'string' && record.sessionId !== '' ? record.sessionId : `flash:${record.flashId}`;
    const { identity } = ensureSession({
      legacySessionId,
      role: 'serial',
      generation: null,
      generationConfirmed: false,
      targetInfo,
      executionHostId: null,
      projectInfo,
    });
    const atMs = Date.parse(record.finishedAt ?? record.startedAt ?? '') || 0;
    const evidenceRefs = legacyRefsOf(record.evidenceRefs, { ...identity, sessionId: legacySessionId }, projectInfo.projectKey, identity.generation, 'serial', atMs);
    flashRecords.push({
      flashId: record.flashId,
      sessionId: legacySessionId,
      devSessionId: identity.devSessionId,
      channelId: identity.channelId,
      projectKey: projectInfo.projectKey,
      targetDeviceId: targetInfo.targetDeviceId,
      binding: targetInfo.binding,
      // FlashRecord 的 deviceKey 是设备稳定身份过滤键（FlashRecordStore.list({projectKey, stableId})），
      // 与确认后的 targetDeviceId 分列，绝不拿 null targetDeviceId 覆盖旧 deviceKey。
      deviceKey: { projectKey: projectInfo.projectKey, deviceId: stableId ?? targetInfo.targetDeviceId ?? null },
      portAtStart: record.portAtStart ?? null,
      offset: record.offset ?? null,
      executed: record.executed === true,
      exitCode: record.exitCode ?? null,
      verification: record.verification ?? 'unknown',
      deviceAfter: record.deviceAfter ?? 'unverified',
      outcome: record.outcome ?? 'unknown',
      startedAt: record.startedAt ?? null,
      finishedAt: record.finishedAt ?? null,
      firmware: record.firmware ?? null,
      evidenceRefs,
    });
  }

  // 3) 旧 terminal-archives.json：SSH 旧档案按 executionHostId 归位，绝不按 targetDeviceId 归并。
  const archives = legacyArchivesDoc?.archives && typeof legacyArchivesDoc.archives === 'object'
    ? Object.values(legacyArchivesDoc.archives)
    : (Array.isArray(legacyArchivesDoc?.archives) ? legacyArchivesDoc.archives : []);
  const legacyArchiveRefs = new Map(); // `${projectKey}\0${legacySessionId}` -> ref
  for (const archive of archives) {
    if (archive === null || typeof archive !== 'object') continue;
    const legacySessionId = archive.sessionId ?? archive.id;
    if (typeof legacySessionId !== 'string' || legacySessionId === '') {
      throw new P5MigrationError('identity-record', 'legacy archive missing sessionId', { file: LEGACY_TERMINAL_ARCHIVE_FILE, recordId: 'unknown' });
    }
    const projectInfo = mapLegacyProjectKey(archive.projectKey, projectAssignments, registryKeys);
    const hostName = typeof archive.host === 'string' && archive.host !== '' ? archive.host : null;
    const executionHostId = archive.executionHostId ?? (hostName !== null
      ? deriveP5Id('exec-host', ['ssh', projectInfo.projectKey ?? 'pending', hostName, archive.port ?? 22])
      : null);
    const meta = metadataForArchive?.[legacySessionId] ?? {};
    const generation = Number.isInteger(archive.generation) ? archive.generation : (Number.isInteger(meta.generation) ? meta.generation : null);
    const { identity } = ensureSession({
      legacySessionId,
      role: 'ssh',
      generation,
      generationConfirmed: generation !== null,
      targetInfo: { targetDeviceId: null, binding: 'unverified', endpointHint: null },
      executionHostId,
      projectInfo,
    });
    const archiveId = meta.archiveId ?? identity.archiveId;
    const targetArchive = identity.channelId;
    channelArchives.set(archiveId, {
      archiveId,
      channelId: targetArchive,
      devSessionId: identity.devSessionId,
      sessionId: legacySessionId,
      projectKey: projectInfo.projectKey,
      executionHostId,
      source: 'ssh',
      generation: identity.generation,
      validity: generation === null ? 'unverified' : 'observed',
    });
    legacyArchiveRefs.set(`${projectInfo.projectKey ?? 'pending'}\0${legacySessionId}`, {
      archiveId, channelId: targetArchive, sessionId: legacySessionId, projectKey: projectInfo.projectKey, devSessionId: identity.devSessionId, executionHostId,
    });
  }

  // 4) Audit：host-audit 与 ssh-audit 分域输出，绝不重叠；各自补统一 evidenceRefs 字段（保留既有键）。
  const mapAuditEntries = (entries, isSshDomain) => (Array.isArray(entries) ? entries : []).map((entry) => {
    const copy = { ...entry };
    const key = copy.project ?? copy.projectKey;
    const projectInfo = mapLegacyProjectKey(key, projectAssignments, registryKeys);
    if (isSshDomain) copy.projectKey = projectInfo.projectKey;
    else copy.project = projectInfo.projectKey;
    const legacySessionId = typeof copy.sessionId === 'string' ? copy.sessionId : null;
    const matched = legacySessionId !== null
      ? [...legacyArchiveRefs.entries()].find(([k]) => k.endsWith(`\0${legacySessionId}`))?.[1]
      : null;
    if (matched !== undefined) {
      const refs = legacyRefsOf(copy.details?.evidenceRefs, matched, matched.projectKey, 0, isSshDomain ? 'ssh' : 'serial', copy.at ?? 0);
      if (!isSshDomain) {
        // 保留原 details（如 reason/port 等），只补统一 evidenceRefs；不得把既有明细清空成 {}。
        const originalDetails = copy.details !== null && typeof copy.details === 'object' && !Array.isArray(copy.details)
          ? { ...copy.details }
          : null;
        if (refs.length > 0) copy.details = { ...(originalDetails ?? {}), evidenceRefs: refs };
        else if (originalDetails !== null) copy.details = originalDetails;
        copy.evidenceRefs = refs;
        copy.devSessionId = matched.devSessionId;
        copy.channelId = matched.channelId;
      }
    }
    return copy;
  });

  const migratedSessions = [...devSessions.values()].sort((a, b) => a.devSessionId.localeCompare(b.devSessionId));
  return {
    sessions: {
      version: 1,
      phase: P5_PHASE,
      devSessions: migratedSessions,
    },
    timeline: {
      version: 1,
      nextSeq: timelineNextSeq,
      devices: [...timelineEntries.values()].sort((left, right) =>
        left.projectKey.localeCompare(right.projectKey) || left.deviceId.localeCompare(right.deviceId)),
      evictedDevices: [],
    },
    history: { version: 1, events: historyEvents },
    flash: { version: 1, records: flashRecords.slice(-500) },
    hostAudit: { version: 1, entries: mapAuditEntries(hostAuditDoc?.entries, false).slice(-2000) },
    sshAudit: { version: 1, events: mapAuditEntries(sshAuditDoc?.events, true).slice(-2000) },
    channelArchives: { version: 1, channels: [...channelArchives.values()] },
  };
}

/**
 * 读取旧源并构建确定性产物清单（stage 顺序即应用顺序；snapshot 在第一个字节写入前建立）。
 */
async function readLegacyInputs({ sshDir, logsDir, dataDir, snapshotDir = null }) {
  const sshFile = (name) => join(sshDir, name);
  // 断点续跑（写出中被 SIGKILL）：旧源字节只认最初建立的 legacy-sources 快照，
  // 绝不再按候选路径从已被覆盖的磁盘文档重读；原目标字节快照（snapshot-files.json）
  // 只负责回滚恢复，二者用途分离。
  let sourceSnapshotListed = null;
  if (snapshotDir !== null) {
    const targetIndex = await readJsonSafe(join(snapshotDir, 'snapshot-files.json'));
    if (!targetIndex.exists || !Array.isArray(targetIndex.value?.files)) {
      throw new P5MigrationError('snapshot-missing', 'pre-switch snapshot index is missing', {
        file: 'snapshot-files.json', recordId: P5_PHASE,
      });
    }
    const sourceIndex = await readJsonSafe(join(snapshotDir, P5_LEGACY_SOURCE_INDEX));
    if (!sourceIndex.exists || !Array.isArray(sourceIndex.value?.files)) {
      throw new P5MigrationError('snapshot-missing', 'legacy source snapshot index is missing', {
        file: P5_LEGACY_SOURCE_INDEX, recordId: P5_PHASE,
      });
    }
    sourceSnapshotListed = sourceIndex.value.files;
  }
  const sourceDocs = {};
  const readDoc = async (name, candidates) => {
    if (sourceSnapshotListed !== null) {
      const item = sourceSnapshotListed.find((entry) => entry?.name === name || entry?.file === name);
      if (item === undefined) {
        throw new P5MigrationError('snapshot-missing', `legacy source snapshot has no entry for ${name}`, {
          file: name, recordId: P5_PHASE,
        });
      }
      if (item.existed !== true) return { exists: false, value: null, raw: null };
      const snapshotFile = typeof item.snapshotFile === 'string' && item.snapshotFile !== ''
        ? item.snapshotFile
        : join(P5_LEGACY_SOURCE_DIR, name);
      let raw;
      try {
        raw = await readFile(join(snapshotDir, snapshotFile));
      } catch (error) {
        if (error?.code === 'ENOENT') {
          throw new P5MigrationError('snapshot-missing', `legacy source snapshot file is missing: ${name}`, {
            file: name, recordId: P5_PHASE,
          });
        }
        throw error;
      }
      if (typeof item.sha256 === 'string' && sha256Hex(raw) !== item.sha256) {
        throw new P5MigrationError('snapshot-corrupt', `legacy source snapshot checksum mismatch: ${name}`, {
          file: name, recordId: P5_PHASE,
        });
      }
      let value;
      try {
        value = JSON.parse(raw.toString('utf8'));
      } catch {
        throw new P5MigrationError('checksum-parse', `corrupt JSON document: ${name}`, { file: name });
      }
      return { exists: true, value, raw };
    }
    for (const candidate of candidates) {
      const result = await readJsonSafe(candidate);
      if (result.exists) {
        sourceDocs[name] = { existed: true, raw: result.raw };
        return result;
      }
    }
    sourceDocs[name] = { existed: false, raw: null };
    return { exists: false, value: null, raw: null };
  };
  const candidatesFor = (name) => [
    sshFile(name),
    join(dataDir, name),
    ...(Array.isArray(logsDir) ? logsDir.map((dir) => join(dirname(dir), name)) : []),
  ];
  const timeline = await readDoc('device-timeline.json', candidatesFor('device-timeline.json'));
  const flash = await readDoc('flash-records.json', candidatesFor('flash-records.json'));
  const legacyArchives = await readDoc(LEGACY_TERMINAL_ARCHIVE_FILE, candidatesFor(LEGACY_TERMINAL_ARCHIVE_FILE));
  const hostAudit = await readDoc('host-audit.json', [sshFile('host-audit.json')]);
  const sshAudit = await readDoc('ssh-audit.json', [sshFile('ssh-audit.json')]);
  const projects = await readDoc('projects.json', [join(dataDir, 'projects.json'), sshFile('projects.json')]);
  const sshProfiles = await readDoc('ssh-profiles.json', [sshFile('ssh-profiles.json')]);

  // 归档元数据（只读）：meta.json 的 archiveId/channelId/generation 供 SSH 归档归位对齐。
  const archiveMeta = {};
  const projectDirs = await readdir(logsDir, { withFileTypes: true }).catch(() => []);
  for (const projectEntry of projectDirs) {
    if (!projectEntry.isDirectory() || projectEntry.isSymbolicLink()) continue;
    const projectDir = join(logsDir, projectEntry.name);
    const sessionDirs = await readdir(projectDir, { withFileTypes: true }).catch(() => []);
    for (const sessionEntry of sessionDirs) {
      if (!sessionEntry.isDirectory() || sessionEntry.isSymbolicLink()) continue;
      const metaFile = join(projectDir, sessionEntry.name, 'meta.json');
      const meta = await readJsonSafe(metaFile);
      if (meta.exists && typeof meta.value.sessionId === 'string') {
        archiveMeta[meta.value.sessionId] = meta.value;
      }
    }
  }
  return { timeline, flash, legacyArchives, hostAudit, sshAudit, projects, sshProfiles, archiveMeta, sources: sourceDocs };
}

function outputDocumentsForPlan(plan, inputs) {
  // ssh-audit.json 与 host-audit.json 各自保留原 schema；无引用匹配的原记录不改形状。
  const cleanHostAuditEntries = (inputs.hostAudit.value?.entries ?? []).map((entry) => {
    const mapped = plan.hostAudit.entries.find((candidate) =>
      candidate.at === entry.at && candidate.action === entry.action && candidate.sessionId === entry.sessionId);
    if (mapped === undefined) return entry;
    const out = { ...entry, project: mapped.project };
    if (mapped.details !== undefined) out.details = mapped.details;
    else if (entry.details !== undefined) out.details = entry.details;
    return out;
  });
  const cleanSshAuditEvents = (inputs.sshAudit.value?.events ?? []).map((entry) => {
    const mapped = plan.sshAudit.events.find((candidate) =>
      candidate.at === entry.at && candidate.type === entry.type);
    if (mapped === undefined) return entry;
    return { ...entry, projectKey: mapped.projectKey };
  });

  const migrationOwned = (name) => join(inputs.sshDir, P5_MIGRATION_DIR, name);
  // 输出位置：
  // - device-timeline.json / flash-records.json / host-audit.json / ssh-audit.json 在 sshDir：
  //   生产 createSshStorage 直接读取这四个槽位，迁移后即进入生产权威读取路径；
  // - sessions-index.json / channel-index.json / migrated-p5-history.json 放在 migration-p5/：
  //   它们是迁移审计/历史归档（未确认代次旧事件只进历史归档），不冒充生产文档，也不写生产读不到的根文件。
  // mutable:true 的四个生产文档在切换后会被生产继续追加，重跑 no-op 时按形状校验而非字节 SHA。
  return [
    { id: 'device-timeline', file: join(inputs.sshDir, 'device-timeline.json'), value: plan.timeline, mutable: true },
    { id: 'flash-records', file: join(inputs.sshDir, 'flash-records.json'), value: plan.flash, mutable: true },
    { id: 'host-audit', file: join(inputs.sshDir, 'host-audit.json'), value: { version: 1, entries: cleanHostAuditEntries }, mutable: true },
    { id: 'ssh-audit', file: join(inputs.sshDir, 'ssh-audit.json'), value: { version: 1, events: cleanSshAuditEvents }, mutable: true },
    { id: 'sessions-index', file: migrationOwned('sessions-index.json'), value: plan.sessions },
    { id: 'channel-index', file: migrationOwned('channel-index.json'), value: plan.channelArchives },
    { id: 'history-archive', file: migrationOwned(P5_HISTORY_FILENAME), value: plan.history },
  ];
}

const relativeToSsh = (sshDir, file) => relative(sshDir, file).split(sep).join('/');

/** 切换后生产会继续追加的文档：重跑 no-op 只校验文档基本形状，不再要求与迁移时字节相同。 */
function mutableDocumentShapeProblem(id, value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || value.version !== 1) return 'shape';
  switch (id) {
    case 'device-timeline':
      return Array.isArray(value.devices) && Array.isArray(value.evictedDevices) ? null : 'shape';
    case 'flash-records':
      return Array.isArray(value.records) ? null : 'shape';
    case 'host-audit':
      return Array.isArray(value.entries) ? null : 'shape';
    case 'ssh-audit':
      return Array.isArray(value.events) ? null : 'shape';
    default:
      return null;
  }
}

/**
 * 执行 P5 一次性切换迁移。
 *
 * `commit` 必须为 true（对应 `app/migrate.mjs --phase P5 --commit`）；否则只做 dry-run 预检并返回计划摘要，
 * 不落完成标记也不改动源文件。
 */
async function verifyCompletedP5Migration({ sshDir: resolvedSshDir, markerPath, manifestPath, existingMarker, hooks }) {
    // 已完成阶段重跑：先校验清单↔标记绑定，再校验产物后 no-op。
    // 四个生产文档（mutable）在切换后会被生产追加，只校验存在与文档形状；
    // migration-p5 内的索引/历史归档仍是不可变产物，逐字节校验 SHA-256。
    const manifestRead = await readJsonSafe(manifestPath);
    if (!manifestRead.exists || manifestRead.value?.version !== 1 || manifestRead.value?.phase !== P5_PHASE
      || !Array.isArray(manifestRead.value?.artifacts)) {
      throw new P5MigrationError('manifest-sha256', 'completion marker SHA-256 does not match manifest', {
        file: P5_MARKER_FILE, recordId: P5_PHASE,
      });
    }
    let manifestValue = manifestRead.value;
    const markerSha = sha256Hex(existingMarker.raw);
    if (manifestValue.markerSha256 !== markerSha) {
      // 极窄崩溃窗口：标记已原子落盘、清单还没回写 markerSha256。仅当清单产物与标记内
      // artifactsSha256 完全一致且标记前清单已完结时自愈，否则拒绝。
      const markerArtifacts = Array.isArray(existingMarker.value?.artifactsSha256) ? existingMarker.value.artifactsSha256 : null;
      const sameArtifacts = markerArtifacts !== null
        && JSON.stringify(markerArtifacts) === JSON.stringify(manifestValue.artifacts);
      if (markerArtifacts === null || !sameArtifacts) {
        throw new P5MigrationError('manifest-sha256', 'completion marker SHA-256 does not match manifest', {
          file: P5_MARKER_FILE, recordId: P5_PHASE,
        });
      }
      manifestValue = { ...manifestValue, inProgress: false, completed: true, markerSha256: markerSha };
      await writeJsonAtomic(manifestPath, manifestValue, hooks);
    }
    const mismatches = [];
    for (const artifact of manifestValue.artifacts) {
      const target = join(resolvedSshDir, artifact.file);
      if (!(await pathExists(target))) {
        mismatches.push({ file: artifact.file, reason: 'missing' });
        continue;
      }
      if (artifact.mutable === true) {
        let parsed;
        try {
          parsed = JSON.parse(await readFile(target, 'utf8'));
        } catch {
          mismatches.push({ file: artifact.file, reason: 'corrupt' });
          continue;
        }
        const shapeProblem = mutableDocumentShapeProblem(artifact.id, parsed);
        if (shapeProblem !== null) mismatches.push({ file: artifact.file, reason: shapeProblem });
        continue;
      }
      const buf = await readFile(target);
      if (sha256Hex(buf) !== artifact.sha256) mismatches.push({ file: artifact.file, reason: 'sha256' });
    }
    if (mismatches.length > 0) {
      throw new P5MigrationError('checksum-artifact', 'completed phase artifacts failed verification', {
        file: mismatches[0].file, recordId: mismatches[0].reason,
      });
    }
    return { status: 'noop', phase: P5_PHASE, marker: existingMarker.value, manifest: manifestValue };
}

export async function runP5Migration({
  dataDir = null,
  sshDir = null,
  logsDir = null,
  coldBackupRoot = null,
  commit = false,
  timestamp = null,
  projectAssignments = {},
  identityEvidenceByStableId = {},
  now = Date.now,
  hooks = {},
  smokeTest = null,
  lockWaitMs = 10000,
  hostLockFile = null,
} = {}) {
  const resolvedSshDir = sshDir ?? (dataDir !== null ? (basename(dataDir) === 'ssh' ? dataDir : join(dataDir, 'ssh')) : null);
  if (resolvedSshDir === null) throw new P5MigrationError('guard-source', 'sshDir or dataDir is required');
  const resolvedDataDir = dataDir ?? dirname(resolvedSshDir);
  const resolvedLogsDir = logsDir ?? join(dirname(resolvedSshDir), 'logs');
  const coldRoot = coldBackupRoot ?? resolvedDataDir;
  // 冷备目标不能落在源目录内造成自复制（若 coldRoot === resolvedDataDir，放在 dataDir/cold-backup/ 下，
  // 而源是 dataDir/ssh 与 dataDir/logs，二者互不包含，合法）。
  assertInside(resolvedDataDir, resolvedSshDir, 'sshDir');

  const migrationDir = join(resolvedSshDir, P5_MIGRATION_DIR);
  const manifestPath = join(migrationDir, P5_MANIFEST_FILE);
  const markerPath = join(resolvedSshDir, P5_MARKER_FILE);
  const failureReportPath = join(migrationDir, P5_FAILURE_REPORT_FILE);
  const snapshotDir = join(migrationDir, 'pre-switch-snapshot');
  const snapshotIndexPath = join(snapshotDir, 'snapshot-files.json');

  const existingMarker = await readJsonSafe(markerPath);
  if (existingMarker.exists) {
    return verifyCompletedP5Migration({ sshDir: resolvedSshDir, markerPath, manifestPath, existingMarker, hooks });
  }

  let maintenanceLock = null;
  try {
    if (commit) {
      maintenanceLock = await acquireP5MaintenanceLock({ sshDir: resolvedSshDir, waitMs: lockWaitMs });
      try {
        await assertNoActiveHost({ dataDir: resolvedDataDir, sshDir: resolvedSshDir, hostLockFile });
      } catch (error) {
        await maintenanceLock.release();
        maintenanceLock = null;
        throw error;
      }
      const markerAfterLock = await readJsonSafe(markerPath);
      if (markerAfterLock.exists) {
        await maintenanceLock.release();
        maintenanceLock = null;
        return await verifyCompletedP5Migration({
          sshDir: resolvedSshDir, markerPath, manifestPath, existingMarker: markerAfterLock, hooks,
        });
      }
    }

  const previousManifestRead = await readJsonSafe(manifestPath);
  const previousManifest = previousManifestRead.exists && previousManifestRead.value !== null
    && typeof previousManifestRead.value === 'object'
    ? previousManifestRead.value
    : null;
  const resuming = previousManifest !== null
    && previousManifest.version === 1 && previousManifest.phase === P5_PHASE
    && previousManifest.inProgress === true && previousManifest.completed !== true;
  const resumeSnapshot = resuming;

  let inputs;
  try {
    inputs = await readLegacyInputs({
      sshDir: resolvedSshDir,
      logsDir: resolvedLogsDir,
      dataDir: resolvedDataDir,
      snapshotDir: resumeSnapshot ? snapshotDir : null,
    });
  } catch (error) {
    const failureReport = {
      phase: P5_PHASE,
      reason: error instanceof P5MigrationError ? error.reason : 'read-failed',
      message: error?.message ?? String(error),
      file: error?.details?.file ?? 'legacy-input',
      recordId: error?.details?.recordId ?? P5_PHASE,
      failedAtMs: Math.trunc(now()),
      restoredSnapshot: true,
      snapshotUntouched: true,
    };
    await mkdir(migrationDir, { recursive: true });
    await writeFile(failureReportPath, canonicalJson(failureReport), { mode: 0o600 });
    throw error instanceof P5MigrationError
      ? new P5MigrationError(failureReport.reason, failureReport.message, { file: failureReport.file, recordId: failureReport.recordId, failureReportPath })
      : error;
  }
  let plan;
  try {
    plan = buildP5Plan({
      timelineDoc: inputs.timeline.value,
      flashDoc: inputs.flash.value,
      legacyArchivesDoc: inputs.legacyArchives.value,
      sshAuditDoc: inputs.sshAudit.value,
      hostAuditDoc: inputs.hostAudit.value,
      projectsDoc: inputs.projects.value,
      sshProfilesDoc: inputs.sshProfiles.value,
      projectAssignments,
      identityEvidenceByStableId,
      metadataForArchive: inputs.archiveMeta,
    });
    if (typeof hooks.beforeGuard === 'function') {
      hooks.beforeGuard(plan);
    }
    // 守卫检查：所有派生 ID 合法、每个事件/记录的 generation 为非负整数、sha256 合法、kind 在白名单。
    for (const session of plan.sessions.devSessions) {
      for (const channel of session.channels) {
        if (!Number.isInteger(channel.generation) || channel.generation < 0 || typeof channel.archiveId !== 'string') {
          throw new P5MigrationError('guard-generation', `channel ${channel.channelId} has invalid generation/archiveId`, {
            file: 'sessions-index.json', recordId: channel.channelId,
          });
        }
      }
      if (session.targetDeviceId !== null && session.projectKey === null) {
        throw new P5MigrationError('guard-identity', `confirmed target in unattributed session ${session.devSessionId}`, {
          file: 'sessions-index.json', recordId: session.devSessionId,
        });
      }
    }
    for (const record of plan.flash.records) {
      for (const ref of record.evidenceRefs) {
        if (!SHA256_RE.test(ref.sha256) || normalizeEvidenceRef(ref) === null) {
          throw new P5MigrationError('guard-checksum', `FlashRecord ${record.flashId} has invalid evidenceRef`, {
            file: 'flash-records.json', recordId: record.flashId,
          });
        }
      }
    }
  } catch (error) {
    const failureReport = {
      phase: P5_PHASE,
      reason: error instanceof P5MigrationError ? error.reason : 'guard-failed',
      message: error?.message ?? String(error),
      file: error?.details?.file ?? 'device-timeline.json',
      recordId: error?.details?.recordId ?? P5_PHASE,
      failedAtMs: Math.trunc(now()),
      restoredSnapshot: true,
      snapshotUntouched: true,
    };
    await mkdir(migrationDir, { recursive: true });
    await writeFile(failureReportPath, canonicalJson(failureReport), { mode: 0o600 });
    throw new P5MigrationError(failureReport.reason, failureReport.message, { file: failureReport.file, recordId: failureReport.recordId, failureReportPath });
  }
  const outputs = outputDocumentsForPlan(plan, { ...inputs, sshDir: resolvedSshDir });

  if (!commit) {
    return { status: 'dry-run', phase: P5_PHASE, outputs: outputs.map((item) => ({ id: item.id, bytes: Buffer.byteLength(canonicalJson(item.value)) })), plan };
  }

  // 1) 冷备（在动任何目标文件之前完成并校验 SHA-256；与源字节完全相同）。
  //    断点续跑沿用原清单记录的冷备目录，不重复生成新冷备目录。
  const previousColdDir = typeof previousManifest?.coldBackupDir === 'string'
    ? previousManifest.coldBackupDir
    : null;
  let coldBackup;
  try {
    if (previousColdDir !== null) {
      const verified = await verifyColdBackup(previousColdDir);
      if (!verified.ok) {
        throw new P5MigrationError('cold-backup-corrupt', 'manifest cold-backup failed SHA-256 verification on resume', {
          file: 'cold-backup-manifest.json', recordId: basename(previousColdDir),
        });
      }
      coldBackup = verified;
    } else {
      coldBackup = await createP5ColdBackup({
        coldBackupRoot: coldRoot,
        sshDir: resolvedSshDir,
        logsDir: resolvedLogsDir,
        extraDocDirs: [resolvedDataDir, dirname(resolvedSshDir)],
        timestamp,
        hooks,
      });
    }
  } catch (error) {
    if (error instanceof P5MigrationError) throw error;
    throw new P5MigrationError('cold-backup-failed', error?.message ?? String(error), { file: 'cold-backup', recordId: P5_PHASE });
  }
  hooks.afterColdBackup?.(coldBackup.dir);

  // 2) 切换前快照（仅本迁移会覆盖的新文档与标记，写失败时精确恢复）。
  //    续跑必须沿用最初快照：半成品文档已覆盖磁盘，但切换前旧字节只在快照里。
  const snapshot = new Map();
  await mkdir(migrationDir, { recursive: true });
  if (resumeSnapshot) {
    const indexRead = await readJsonSafe(snapshotIndexPath);
    const listed = indexRead.exists && Array.isArray(indexRead.value?.files) ? indexRead.value.files : null;
    if (listed === null) {
      throw new P5MigrationError('snapshot-missing', 'pre-switch target snapshot index is missing', {
        file: 'snapshot-files.json', recordId: P5_PHASE,
      });
    }
    for (const output of outputs) {
      const rel = relativeToSsh(resolvedSshDir, output.file);
      const item = listed.find((entry) => (entry?.path ?? entry?.file) === rel || entry?.file === rel);
      if (item === undefined) {
        throw new P5MigrationError('snapshot-missing', `pre-switch snapshot has no entry for ${rel}`, {
          file: rel, recordId: P5_PHASE,
        });
      }
      if (item.existed !== true) {
        snapshot.set(output.file, null);
        continue;
      }
      const snapshotFile = typeof item.snapshotFile === 'string' && item.snapshotFile !== ''
        ? item.snapshotFile
        : basename(output.file);
      let snapshotBytes;
      try {
        snapshotBytes = await readFile(join(snapshotDir, snapshotFile));
      } catch (error) {
        if (error?.code === 'ENOENT') {
          throw new P5MigrationError('snapshot-missing', `pre-switch snapshot file is missing: ${rel}`, {
            file: rel, recordId: P5_PHASE,
          });
        }
        throw error;
      }
      if ((Number.isInteger(item.bytes) && snapshotBytes.length !== item.bytes)
        || (typeof item.sha256 === 'string' && sha256Hex(snapshotBytes) !== item.sha256)) {
        throw new P5MigrationError('snapshot-corrupt', `pre-switch snapshot checksum mismatch: ${rel}`, {
          file: rel, recordId: P5_PHASE,
        });
      }
      snapshot.set(output.file, snapshotBytes);
    }
  } else {
    await rm(snapshotDir, { recursive: true, force: true });
    await mkdir(snapshotDir, { recursive: true });
    const listed = [];
    for (const output of outputs) {
      const existed = await pathExists(output.file);
      const bytes = existed ? await readFile(output.file) : null;
      snapshot.set(output.file, bytes);
      const rel = relativeToSsh(resolvedSshDir, output.file);
      const snapshotFile = basename(output.file);
      listed.push({
        path: rel, file: rel, snapshotFile, existed: bytes !== null,
        ...(bytes !== null ? { bytes: bytes.length, sha256: sha256Hex(bytes) } : {}),
      });
      if (bytes !== null) {
        await writeFile(join(snapshotDir, snapshotFile), bytes, { mode: 0o600 });
      }
    }
    await writeJsonAtomic(snapshotIndexPath, { files: listed });
    // 与「原目标字节快照」分开保存实际解析到的旧源字节：备用路径（如 dataDir/flash-records.json）
    // 即使目标 ssh/ 原不存在，续跑也由这份源快照重算，绝不因 target existed:false 丢记录。
    const sourceDir = join(snapshotDir, P5_LEGACY_SOURCE_DIR);
    await rm(sourceDir, { recursive: true, force: true });
    await mkdir(sourceDir, { recursive: true });
    const sourceFiles = [];
    for (const [name, source] of Object.entries(inputs.sources ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
      if (source?.existed === true && Buffer.isBuffer(source.raw)) {
        const snapshotFile = `${P5_LEGACY_SOURCE_DIR}/${name}`;
        await writeFile(join(snapshotDir, snapshotFile), source.raw, { mode: 0o600 });
        sourceFiles.push({
          name,
          existed: true,
          snapshotFile,
          bytes: source.raw.length,
          sha256: sha256Hex(source.raw),
        });
      } else {
        sourceFiles.push({ name, existed: false });
      }
    }
    await writeJsonAtomic(join(snapshotDir, P5_LEGACY_SOURCE_INDEX), { version: 1, files: sourceFiles });
  }
  const snapshotMarker = null;

  // 3) 写清单（断点续跑依据）：在第一个产物字节写入前落盘，inProgress:true 让生产读侧
  //    在完成标记未落时继续读快照旧文档，而不是半成品。
  let manifest;
  if (resuming) {
    manifest = {
      ...previousManifest,
      inProgress: true,
      completed: false,
      coldBackupDir: coldBackup.dir,
      completedSteps: Array.isArray(previousManifest.completedSteps) ? previousManifest.completedSteps : [],
      artifacts: Array.isArray(previousManifest.artifacts) ? previousManifest.artifacts : [],
    };
  } else {
    manifest = {
      version: 1,
      phase: P5_PHASE,
      inProgress: true,
      completed: false,
      coldBackupDir: coldBackup.dir,
      completedSteps: [],
      artifacts: [],
    };
  }
  await writeJsonAtomic(manifestPath, manifest, hooks);
  const doneSteps = new Set(manifest.completedSteps);

  try {
    for (const output of outputs) {
      if (doneSteps.has(output.id)) {
        // 断点续跑：已完成步骤且磁盘文件与清单 SHA-256 一致才跳过（不重复写、不重复追加）；
        // 文件缺失或哈希不符说明中断发生在提交该步清单之前，按清单确定性重算补齐该步。
        const record = manifest.artifacts.find((artifact) => artifact.id === output.id);
        if (record !== undefined && (await pathExists(output.file))
          && sha256Hex(await readFile(output.file)) === record.sha256) {
          continue;
        }
      }
      const { sha256 } = await writeJsonAtomic(output.file, output.value, {
        ...hooks,
        afterTempWrite: (file, temp) => hooks.afterTempWrite?.(output.id, file, temp),
        afterAtomicWrite: (file) => hooks.afterAtomicWrite?.(output.id, file),
      });
      hooks.afterStepWrite?.(output.id, output.file);
      // 写后读回校验 SHA-256（校验和失败立即中止）。
      const written = await readFile(output.file);
      if (sha256Hex(written) !== sha256) {
        throw new P5MigrationError('checksum-write', `written artifact ${output.id} failed read-back SHA-256`, {
          file: relativeToSsh(resolvedSshDir, output.file), recordId: output.id,
        });
      }
      manifest = {
        ...manifest,
        completedSteps: [...new Set([...doneSteps, output.id])],
        artifacts: [...manifest.artifacts.filter((artifact) => artifact.id !== output.id), {
          id: output.id,
          file: relativeToSsh(resolvedSshDir, output.file),
          sha256,
          bytes: Buffer.byteLength(canonicalJson(output.value)),
          ...(output.mutable === true ? { mutable: true } : {}),
        }].sort((a, b) => a.id.localeCompare(b.id)),
      };
      doneSteps.add(output.id);
      await writeJsonAtomic(manifestPath, manifest, hooks);
    }

    // 4) 切换后冒烟（可选回调）：在写完成标记之前做，失败则恢复快照并撤销临时产物。
    if (typeof smokeTest === 'function') {
      const smoke = await smokeTest({ outputs, manifest });
      if (smoke === false || smoke?.ok === false) {
        throw new P5MigrationError('smoke-failed', 'post-switch smoke test failed before marker commit', {
          file: P5_MARKER_FILE, recordId: smoke?.reason ?? 'smoke',
        });
      }
    }

    // 5) 原子落完成标记（最后一步）：标记落盘后生产只读新文档；清单回写 markerSha256。
    const markerBody = { version: 1, phase: P5_PHASE, doneAtMs: Math.trunc(now()), coldBackupDir: coldBackup.dir, artifactsSha256: manifest.artifacts };
    const markerWrite = await writeJsonAtomic(markerPath, markerBody, hooks);
    manifest = { ...manifest, inProgress: false, completed: true, completedAtMs: Math.trunc(now()), markerSha256: markerWrite.sha256 };
    await writeJsonAtomic(manifestPath, manifest, hooks);
    return { status: 'committed', phase: P5_PHASE, marker: markerBody, coldBackupDir: coldBackup.dir, manifest };
  } catch (error) {
    // 失败中止：恢复切换前快照、删除本阶段新建的临时产物、不写完成标记、保留失败报告。
    let restoreError = null;
    for (const [file, previous] of snapshot) {
      try {
        if (previous === null) await rm(file, { force: true });
        else await writeFileAtomic(file, previous, {});
      } catch (failure) {
        restoreError = restoreError ?? failure;
      }
    }
    if (restoreError !== null) {
      // 恢复失败/快照缺失：保持阻断（inProgress 不清、完成标记不保留），
      // 让生产读侧继续停在快照/阻断视图，绝不回落读取半成品；维护锁随函数退出释放，
      // 但 manifest.inProgress 仍会阻止生产写入与 Host 启动。
      await rm(markerPath, { force: true }).catch(() => {});
      const failureReport = {
        phase: P5_PHASE,
        reason: 'snapshot-restore-failed',
        message: `${error?.message ?? String(error)}; snapshot restore failed: ${restoreError?.message ?? String(restoreError)}`,
        file: error?.details?.file ?? (error?.details?.id ? `${error.details.id}.json` : P5_MANIFEST_FILE),
        recordId: error?.details?.recordId ?? P5_PHASE,
        failedAtMs: Math.trunc(now()),
        restoredSnapshot: false,
      };
      await mkdir(migrationDir, { recursive: true });
      await writeFile(failureReportPath, canonicalJson(failureReport), { mode: 0o600 }).catch(() => {});
      throw new P5MigrationError(failureReport.reason, failureReport.message, {
        file: failureReport.file, recordId: failureReport.recordId, failureReportPath,
      });
    }
    if (snapshotMarker === null) await rm(markerPath, { force: true });
    else await writeFileAtomic(markerPath, snapshotMarker);
    // 同步续跑清单：快照恢复后仍与产物 SHA-256 匹配的已完成步骤保留，其余移出 completedSteps。
    const surviving = [];
    for (const artifact of manifest.artifacts ?? []) {
      const target = join(resolvedSshDir, artifact.file);
      if (snapshot.get(target) !== null && snapshot.get(target) !== undefined
        && sha256Hex(snapshot.get(target)) === artifact.sha256
        && doneSteps.has(artifact.id)) {
        surviving.push(artifact);
      }
    }
    manifest = {
      ...manifest,
      inProgress: false,
      completed: false,
      completedSteps: surviving.map((artifact) => artifact.id),
      artifacts: surviving,
    };
    await writeJsonAtomic(manifestPath, manifest, {}).catch(() => {});
    const failureReport = {
      phase: P5_PHASE,
      reason: error instanceof P5MigrationError ? error.reason : 'write-failed',
      message: error?.message ?? String(error),
      file: error?.details?.file ?? (error?.details?.id ? `${error.details.id}.json` : P5_MANIFEST_FILE),
      recordId: error?.details?.recordId ?? P5_PHASE,
      failedAtMs: Math.trunc(now()),
      restoredSnapshot: true,
    };
    await mkdir(migrationDir, { recursive: true });
    await writeFile(failureReportPath, canonicalJson(failureReport), { mode: 0o600 });
    throw new P5MigrationError(failureReport.reason, failureReport.message, {
      file: failureReport.file, recordId: failureReport.recordId, failureReportPath,
    });
  }
  } finally {
    if (maintenanceLock !== null) await maintenanceLock.release();
  }
}

/** 回滚判据判定（RFC §4.2.4 第 4 条，纯函数可测）。 */
export function evaluateP5Rollback({
  markerLanded,
  postSwitchSmokeOk,
  coldBackupCreatedAtMs,
  now = Date.now(),
  modifiedByLaterPhase = false,
  retentionMs = COLD_BACKUP_RETENTION_MS,
}) {
  if (markerLanded !== true) {
    return { allowed: true, mode: 'discard-temp', action: 'keep-reading-old-and-delete-temp', reason: 'marker-not-landed' };
  }
  const expired = now - (Number.isFinite(coldBackupCreatedAtMs) ? coldBackupCreatedAtMs : 0) >= retentionMs;
  if (expired || modifiedByLaterPhase === true) {
    return {
      allowed: false,
      mode: 'manual-review',
      reason: modifiedByLaterPhase === true ? 'modified-by-later-phase' : 'cold-backup-expired',
    };
  }
  if (postSwitchSmokeOk === false) {
    return { allowed: true, mode: 'atomic-snapshot-restore', action: 'restore-pre-switch-snapshot-and-remove-marker', reason: 'post-switch-smoke-failed' };
  }
  return { allowed: false, mode: 'not-required', reason: 'switch-healthy' };
}

/** 从切换前快照恢复被覆盖的生产文档：existed:false 的目标删除，existed:true 的原字节写回。 */
async function restorePreSwitchSnapshot({ sshDir, snapshotDir }) {
  if (!(await pathExists(snapshotDir))) return false;
  const index = await readJsonSafe(join(snapshotDir, 'snapshot-files.json'));
  const listed = index.exists && Array.isArray(index.value?.files) ? index.value.files : null;
  if (listed !== null) {
    for (const item of listed) {
      const rel = typeof item?.path === 'string' && item.path !== '' ? item.path : item?.file;
      if (typeof rel !== 'string' || rel === '') continue;
      const target = join(sshDir, rel);
      assertInside(sshDir, target, rel);
      if (item.existed !== true) {
        await rm(target, { force: true });
        continue;
      }
      const snapshotFile = typeof item.snapshotFile === 'string' && item.snapshotFile !== ''
        ? item.snapshotFile
        : basename(rel);
      const bytes = await readFile(join(snapshotDir, snapshotFile));
      if ((Number.isInteger(item.bytes) && bytes.length !== item.bytes)
        || (typeof item.sha256 === 'string' && sha256Hex(bytes) !== item.sha256)) {
        throw new P5MigrationError('snapshot-corrupt', `pre-switch snapshot checksum mismatch: ${rel}`, {
          file: rel, recordId: P5_PHASE,
        });
      }
      await writeFileAtomic(target, bytes);
    }
    return true;
  }
  const snapshotFiles = await collectFiles(snapshotDir);
  for (const item of snapshotFiles) {
    const target = join(sshDir, item.relative);
    assertInside(sshDir, target, item.relative);
    await writeFileAtomic(target, await readFile(item.absolute));
  }
  return true;
}

/** 回滚/失败恢复后把清单标记为非进行中，生产读侧回到活文档（不再命中快照视图）。 */
async function deactivateMigrationManifest(sshDir) {
  const manifestPath = join(sshDir, P5_MIGRATION_DIR, P5_MANIFEST_FILE);
  const current = await readJsonSafe(manifestPath);
  if (!current.exists || current.value === null || typeof current.value !== 'object') return;
  const { markerSha256: _marker, ...rest } = current.value;
  await writeJsonAtomic(manifestPath, { ...rest, inProgress: false, completed: false }, {}).catch(() => {});
}

async function removeTempFiles(root) {
  let removed = 0;
  const walk = async (dir) => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      if (entry.name.includes('.p5tmp') || entry.name.includes('.staging-')) {
        await rm(full, { force: true });
        removed += 1;
      }
    }
  };
  await walk(root);
  return removed;
}

/** 判据 ①② 的可执行原子回滚实现：marker 未落 → 恢复快照并清理临时新文档；marker 已落 + 冒烟失败 → 从快照恢复并撤标记。 */
export async function rollbackP5Migration({
  sshDir,
  snapshotDir = null,
  postSwitchSmokeOk = false,
  coldBackupCreatedAtMs = Date.now(),
  now = Date.now,
  modifiedByLaterPhase = false,
} = {}) {
  const markerPath = join(sshDir, P5_MARKER_FILE);
  const markerExists = await pathExists(markerPath);
  const decision = evaluateP5Rollback({
    markerLanded: markerExists,
    postSwitchSmokeOk,
    coldBackupCreatedAtMs,
    now,
    modifiedByLaterPhase,
  });
  if (!decision.allowed) return { ...decision, rolledBack: false };

  const resolvedSnapshot = snapshotDir ?? join(sshDir, P5_MIGRATION_DIR, 'pre-switch-snapshot');
  const manifestRead = await readJsonSafe(join(sshDir, P5_MIGRATION_DIR, P5_MANIFEST_FILE));
  const migrationInProgress = manifestRead.exists && manifestRead.value?.inProgress === true;
  // 另一个活着的迁移进程持锁时，回滚不得抢锁/破坏进行中的切换。
  const lockPath = p5MaintenanceLockPath(sshDir);
  try {
    const lockText = await readFile(lockPath, 'utf8');
    const lockRecord = JSON.parse(lockText);
    if (Number.isInteger(lockRecord?.pid) && lockRecord.pid !== process.pid && isProcessAlive(lockRecord.pid)) {
      return { ...decision, allowed: false, rolledBack: false, reason: 'migration-busy' };
    }
  } catch { /* 无锁或陈旧锁：按恢复流程处理 */ }
  const releaseLock = async () => {
    await rm(lockPath, { force: true }).catch(() => {});
  };
  if (decision.mode === 'discard-temp') {
    // 判据①：标记未落盘。若中断发生在写出过程中（SIGKILL/钩子失败），生产读侧已由快照视图
    // 屏蔽半成品；回滚必须把被覆盖文档恢复成快照原字节、删除本阶段新建文件，再清临时文件。
    // 迁移未完成（manifest inProgress）但快照缺失/恢复失败时保持阻断，绝不 deactivate 回落半成品。
    if (migrationInProgress && !(await pathExists(join(resolvedSnapshot, 'snapshot-files.json')))) {
      return { ...decision, allowed: false, rolledBack: false, reason: 'snapshot-missing', restoredSnapshot: false };
    }
    let removed = 0;
    let restoredSnapshot = false;
    try {
      restoredSnapshot = await restorePreSwitchSnapshot({ sshDir, snapshotDir: resolvedSnapshot });
    } catch {
      if (migrationInProgress) {
        return { ...decision, allowed: false, rolledBack: false, reason: 'snapshot-restore-failed', restoredSnapshot: false };
      }
      throw new P5MigrationError('snapshot-restore-failed', 'failed to restore pre-switch snapshot', {
        file: 'snapshot-files.json', recordId: P5_PHASE,
      });
    }
    if (migrationInProgress && !restoredSnapshot) {
      return { ...decision, allowed: false, rolledBack: false, reason: 'snapshot-missing', restoredSnapshot: false };
    }
    try {
      removed = await removeTempFiles(sshDir);
      await rm(markerPath, { force: true });
      await deactivateMigrationManifest(sshDir);
      await releaseLock();
    } catch (error) {
      if (migrationInProgress) {
        return { ...decision, allowed: false, rolledBack: false, reason: 'snapshot-restore-failed', restoredSnapshot: false };
      }
      throw error;
    }
    return { ...decision, rolledBack: true, removedTempFiles: removed, restoredSnapshot };
  }

  if (!(await pathExists(resolvedSnapshot))
    || !(await pathExists(join(resolvedSnapshot, 'snapshot-files.json')))) {
    return { ...decision, allowed: false, rolledBack: false, reason: 'snapshot-missing' };
  }
  let restored = false;
  try {
    restored = await restorePreSwitchSnapshot({ sshDir, snapshotDir: resolvedSnapshot });
  } catch {
    return { ...decision, allowed: false, rolledBack: false, reason: 'snapshot-restore-failed', restoredSnapshot: false };
  }
  if (!restored) {
    return { ...decision, allowed: false, rolledBack: false, reason: 'snapshot-missing' };
  }
  await rm(markerPath, { force: true });
  await deactivateMigrationManifest(sshDir);
  await releaseLock();
  return { ...decision, rolledBack: true, removedMarker: true, restoredSnapshot: true };
}
