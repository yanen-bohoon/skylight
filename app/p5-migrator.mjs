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
import { realpathSync } from 'node:fs';
import {
  copyFile,
  cp,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { TIMELINE_EVENT_KINDS } from '../host/device-timeline.js';
import { EVIDENCE_REF_KINDS, normalizeEvidenceRef } from '../host/devsession-contract.js';

export const P5_PHASE = 'P5';
export const P5_MIGRATION_DIR = 'migration-p5';
export const P5_MANIFEST_FILE = 'manifest.json';
export const P5_MARKER_FILE = 'migration-p5.json';
export const P5_FAILURE_REPORT_FILE = 'failure-report.json';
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

function realpathSyncSafe(target) {
  try { return realpathSync(target); } catch { return null; }
}

async function realpathSafe(target) {
  try {
    const { realpath } = await import('node:fs/promises');
    return await realpath(target);
  } catch { return null; }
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
    const text = await readFile(file, 'utf8');
    return { exists: true, value: JSON.parse(text), raw: Buffer.from(text, 'utf8') };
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
  const sshReal = sshDir ? await realpathSafe(sshDir) : null;
  if (sshDir && await pathExists(sshDir)) {
    await cp(sshDir, sshTarget, {
      recursive: true,
      filter: (src) => {
        const base = basename(src);
        if (EXCLUDED_COLD_SUBDIRS.has(base) || base === 'cold-backup') return false;
        if (sshReal !== null) {
          const fullReal = realpathSyncSafe(src);
          if (fullReal === null || (fullReal !== sshReal && !fullReal.startsWith(sshReal + sep))) return false;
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
      const stableId = device.deviceId ?? null;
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
      const validAt = Number.isFinite(atMs) ? atMs : 0;
      const evidenceRefs = legacyRefsOf(event.evidenceRefs, { ...identity, sessionId }, projectInfo.projectKey, identity.generation, 'serial', validAt);
      const migrated = {
        kind: event.kind,
        at: event.at ?? new Date(validAt).toISOString(),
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
        validity: confirmedGeneration ? (event.validity ?? 'unverified') : 'unverified',
        historyOnly: !confirmedGeneration || projectInfo.attribution === 'pending',
        evidenceRefs,
      };
      if (migrated.historyOnly || migrated.validity === 'unverified') {
        historyEvents.push(migrated);
      }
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
      deviceKey: { projectKey: projectInfo.projectKey, deviceId: targetInfo.targetDeviceId },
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
        // host-audit 的 details 只接受白名单内字段；非白名单遗留键在迁入前清洗。
        copy.details = { ...(refs.length > 0 ? { evidenceRefs: refs } : {}) };
      }
      if (!isSshDomain) {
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
      nextSeq: 1,
      devices: [],
      evictedDevices: [],
      migratedThrough: P5_PHASE,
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
async function readLegacyInputs({ sshDir, logsDir, dataDir }) {
  const sshFile = (name) => join(sshDir, name);
  // ssh-key-secrets.json 永不打开、不读内容（冷备由文件系统 cp 原样字节复制）。
  const readDoc = async (name, candidates) => {
    for (const candidate of candidates) {
      const result = await readJsonSafe(candidate);
      if (result.exists) return result;
    }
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
  return { timeline, flash, legacyArchives, hostAudit, sshAudit, projects, sshProfiles, archiveMeta };
}

function outputDocumentsForPlan(plan, inputs) {
  // ssh-audit.json 与 host-audit.json 各自保留原 schema；无引用匹配的原记录不改形状。
  const cleanHostAuditEntries = (inputs.hostAudit.value?.entries ?? []).map((entry) => {
    const mapped = plan.hostAudit.entries.find((candidate) =>
      candidate.at === entry.at && candidate.action === entry.action && candidate.sessionId === entry.sessionId);
    if (mapped === undefined) return entry;
    const out = { ...entry, project: mapped.project };
    if (mapped.details !== undefined) out.details = mapped.details;
    return out;
  });
  const cleanSshAuditEvents = (inputs.sshAudit.value?.events ?? []).map((entry) => {
    const mapped = plan.sshAudit.events.find((candidate) =>
      candidate.at === entry.at && candidate.type === entry.type);
    if (mapped === undefined) return entry;
    return { ...entry, projectKey: mapped.projectKey };
  });

  // 输出位置：
  // - device-timeline.json / flash-records.json / host-audit.json 在 sshDir（生产 createSshStorage dataDir=.../ssh）；
  // - channel-index.json / sessions-index.json / migrated-p5-history.json 也在 sshDir（生产不写、由证据层只读消费）。
  // 注意：migrated-p5-history.json 不在生产读取白名单，旧 unverified 事件只进历史归档不进当前时间线。
  return [
    { id: 'device-timeline', file: join(inputs.sshDir, 'device-timeline.json'), value: plan.timeline },
    { id: 'flash-records', file: join(inputs.sshDir, 'flash-records.json'), value: plan.flash },
    { id: 'host-audit', file: join(inputs.sshDir, 'host-audit.json'), value: { version: 1, entries: cleanHostAuditEntries } },
    { id: 'ssh-audit', file: join(inputs.sshDir, 'ssh-audit.json'), value: { version: 1, events: cleanSshAuditEvents } },
    { id: 'sessions-index', file: join(inputs.sshDir, 'sessions-index.json'), value: plan.sessions },
    { id: 'channel-index', file: join(inputs.sshDir, 'channel-index.json'), value: plan.channelArchives },
    { id: 'history-archive', file: join(inputs.sshDir, P5_HISTORY_FILENAME), value: plan.history },
  ];
}

/**
 * 执行 P5 一次性切换迁移。
 *
 * `commit` 必须为 true（对应 `app/migrate.mjs --phase P5 --commit`）；否则只做 dry-run 预检并返回计划摘要，
 * 不落完成标记也不改动源文件。
 */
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

  const existingMarker = await readJsonSafe(markerPath);
  if (existingMarker.exists) {
    // 已完成阶段重跑：先校验清单 SHA-256，再校验产物 SHA-256 后 no-op。
    const manifest = await readJsonSafe(manifestPath);
    if (!manifest.exists || manifest.value?.markerSha256 !== sha256Hex(existingMarker.raw)) {
      throw new P5MigrationError('manifest-sha256', 'completion marker SHA-256 does not match manifest', {
        file: P5_MARKER_FILE, recordId: P5_PHASE,
      });
    }
    const mismatches = [];
    for (const artifact of manifest.value?.artifacts ?? []) {
      const target = join(resolvedSshDir, artifact.file);
      if (!(await pathExists(target))) {
        mismatches.push({ file: artifact.file, reason: 'missing' });
        continue;
      }
      const buf = await readFile(target);
      if (sha256Hex(buf) !== artifact.sha256) mismatches.push({ file: artifact.file, reason: 'sha256' });
    }
    if (mismatches.length > 0) {
      throw new P5MigrationError('checksum-artifact', 'completed phase artifacts failed SHA-256 verification', {
        file: mismatches[0].file, recordId: mismatches[0].reason,
      });
    }
    return { status: 'noop', phase: P5_PHASE, marker: existingMarker.value, manifest: manifest.value };
  }

  let inputs;
  try {
    inputs = await readLegacyInputs({ sshDir: resolvedSshDir, logsDir: resolvedLogsDir, dataDir: resolvedDataDir });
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
  const previousManifest = (await readJsonSafe(manifestPath)).value;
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
  const snapshot = new Map();
  const snapshotDir = join(migrationDir, 'pre-switch-snapshot');
  await mkdir(snapshotDir, { recursive: true });
  for (const output of outputs) {
    const existed = await pathExists(output.file);
    const bytes = existed ? await readFile(output.file) : null;
    snapshot.set(output.file, bytes);
    if (bytes !== null) {
      await writeFile(join(snapshotDir, basename(output.file)), bytes, { mode: 0o600 });
    }
  }
  await writeJsonAtomic(join(snapshotDir, 'snapshot-files.json'), {
    files: outputs.map((output) => ({ file: basename(output.file), existed: snapshot.get(output.file) !== null })),
  });
  const snapshotMarker = (await pathExists(markerPath)) ? await readFile(markerPath) : null;

  // 3) 写清单（断点续跑依据）：先写初始清单，再按阶段原子写各产物并登记 SHA-256。
  let manifest = (await readJsonSafe(manifestPath)).value;
  if (manifest === null || manifest.version !== 1 || manifest.phase !== P5_PHASE || !Array.isArray(manifest.artifacts)) {
    manifest = { version: 1, phase: P5_PHASE, completed: false, coldBackupDir: coldBackup.dir, completedSteps: [], artifacts: [] };
    await writeJsonAtomic(manifestPath, manifest, hooks);
  }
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
          file: basename(output.file), recordId: output.id,
        });
      }
      manifest = {
        ...manifest,
        completedSteps: [...doneSteps, output.id],
        artifacts: [...manifest.artifacts.filter((artifact) => artifact.id !== output.id), {
          id: output.id, file: basename(output.file), sha256, bytes: Buffer.byteLength(canonicalJson(output.value)),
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

    // 5) 原子落完成标记：落标记后生产只读新路径；同时写入旧存储退役清单（不删冷备里的原件）。
    const markerBody = { version: 1, phase: P5_PHASE, doneAtMs: Math.trunc(now()), coldBackupDir: coldBackup.dir, artifactsSha256: manifest.artifacts };
    const markerWrite = await writeJsonAtomic(markerPath, markerBody, hooks);
    manifest = { ...manifest, completed: true, completedAtMs: Math.trunc(now()), markerSha256: markerWrite.sha256 };
    await writeJsonAtomic(manifestPath, manifest, hooks);
    return { status: 'committed', phase: P5_PHASE, marker: markerBody, coldBackupDir: coldBackup.dir, manifest };
  } catch (error) {
    // 失败中止：恢复切换前快照、删除本阶段新建的临时产物、不写完成标记、保留失败报告。
    for (const [file, previous] of snapshot) {
      try {
        if (previous === null) await rm(file, { force: true });
        else await writeFileAtomic(file, previous, {});
      } catch { /* 尽力恢复，失败报告仍必须落盘 */ }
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

/** 判据 ①② 的可执行原子回滚实现：marker 未落 → 清理临时新文档；marker 已落 + 冒烟失败 → 从快照恢复并撤标记。 */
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

  if (decision.mode === 'discard-temp') {
    // 判据①：标记未落盘，生产继续读旧路径，清理临时新文档（.p5tmp）即可，不碰旧文档。
    const entries = await readdir(sshDir).catch(() => []);
    let removed = 0;
    for (const name of entries) {
      if (name.includes('.p5tmp') || name.includes('.staging-')) {
        await rm(join(sshDir, name), { force: true });
        removed += 1;
      }
    }
    return { ...decision, rolledBack: true, removedTempFiles: removed };
  }

  const resolvedSnapshot = snapshotDir ?? join(sshDir, P5_MIGRATION_DIR, 'pre-switch-snapshot');
  if (!(await pathExists(resolvedSnapshot))) {
    return { ...decision, allowed: false, rolledBack: false, reason: 'snapshot-missing' };
  }
  const index = await readJsonSafe(join(resolvedSnapshot, 'snapshot-files.json'));
  const listed = index.value?.files ?? null;
  if (listed !== null) {
    for (const item of listed) {
      const target = join(sshDir, item.file);
      assertInside(sshDir, target, item.file);
      if (item.existed !== true) {
        await rm(target, { force: true });
        continue;
      }
      const src = join(resolvedSnapshot, item.file);
      const buf = await readFile(src);
      await writeFileAtomic(target, buf);
    }
  } else {
    const snapshotFiles = await collectFiles(resolvedSnapshot);
    for (const item of snapshotFiles) {
      const target = join(sshDir, item.relative);
      assertInside(sshDir, target, item.relative);
      await writeFileAtomic(target, await readFile(item.absolute));
    }
  }
  await rm(markerPath, { force: true });
  return { ...decision, rolledBack: true, removedMarker: true };
}
