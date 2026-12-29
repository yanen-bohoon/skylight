/**
 * 自动更新活动门：<storageRoot>/update/activity-lease.json 与在途硬件操作台账。
 *
 * 客户端更新引擎在进入安装/回滚前取得独占租约；Rune 与 Host 共用同一文件：
 * 租约存在期间 Host 拒绝新写控制/烧录/调试/采集动作，等旧操作结算完才允许开始安装，
 * 回滚完成后由引擎释放。文件存在但损坏/不可读时按占用处理（fail-closed）。
 */
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';

export const UPDATE_ACTIVITY_DIR_NAME = 'update';
export const UPDATE_ACTIVITY_LEASE_FILE = 'activity-lease.json';
export const UPDATE_HOST_ACTIVE_FILE = 'host-hardware-active.json';
export const UPDATE_LEASE_LOCK_SUFFIX = '.lock';
export const UPDATE_LEASE_STALE_LOCK_MS = 5_000;
const UPDATE_LEASE_STATES = new Set(['applying', 'rolling-back', 'recovering']);
const LOCK_OWNER_PREFIX = 'owner-';
const LOCK_OWNER_SUFFIX = '.json';
const STAGE_TOKEN_RE = /^([1-9]\d*)-([1-9]\d*)-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const MAX_STAGE_OWNER_BYTES = 4096;

let tokenSequence = 0;
const inProcessHandedOffOwners = new Set();

function createLeaseOwnerId() {
  tokenSequence += 1;
  return `${process.pid}-${tokenSequence}-${randomUUID()}`;
}

function validOwnerId(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function validPid(value) {
  return Number.isInteger(value) && value > 0 ? value : null;
}

function extractOwnerId(ownerOrOptions) {
  if (typeof ownerOrOptions === 'string') return validOwnerId(ownerOrOptions);
  if (ownerOrOptions !== null && typeof ownerOrOptions === 'object') {
    return validOwnerId(ownerOrOptions.ownerId);
  }
  return null;
}

/** 进程存活探针：ESRCH 表示已退出；EPERM 或其他异常一律按存活处理（fail-closed）。 */
export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    return true;
  }
}

export function updateActivityPaths(storageRoot) {
  const directory = path.join(path.resolve(String(storageRoot)), UPDATE_ACTIVITY_DIR_NAME);
  return {
    directory,
    leaseFile: path.join(directory, UPDATE_ACTIVITY_LEASE_FILE),
    activeFile: path.join(directory, UPDATE_HOST_ACTIVE_FILE),
    lockDir: path.join(directory, `${UPDATE_ACTIVITY_LEASE_FILE}${UPDATE_LEASE_LOCK_SUFFIX}`),
  };
}

function sleepSync(ms) {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(cell, 0, 0, ms);
}

function isConfirmedDead(pid, aliveCheck) {
  if (validPid(pid) === null) return false;
  try {
    return aliveCheck(pid) === false;
  } catch {
    return false;
  }
}

function realpathNative(targetPath) {
  return typeof realpathSync.native === 'function' ? realpathSync.native(targetPath) : realpathSync(targetPath);
}

function normalizeRealPath(rawPath) {
  let value = String(rawPath);
  if (value.startsWith('\\\\?\\UNC\\')) value = `\\\\${value.slice(8)}`;
  else if (value.startsWith('\\\\?\\')) value = value.slice(4);
  const root = path.parse(value).root;
  if (value !== root) value = value.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function isDirectNonLinkChildDir(parentReal, childPath, expectedName) {
  let lstat;
  try {
    lstat = lstatSync(childPath, { bigint: true });
  } catch {
    return null;
  }
  if (lstat.isSymbolicLink() || !lstat.isDirectory()) return null;
  let childReal;
  try {
    childReal = realpathNative(childPath);
  } catch {
    return null;
  }
  if (normalizeRealPath(path.dirname(childReal)) !== normalizeRealPath(parentReal)) return null;
  if (normalizeRealPath(childReal) !== normalizeRealPath(path.join(parentReal, expectedName))) return null;
  return { lstat, realPath: childReal };
}

function isDirectNonLinkChildFile(dirReal, filePath, expectedName) {
  let lstat;
  try {
    lstat = lstatSync(filePath, { bigint: true });
  } catch {
    return null;
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) return null;
  let fileReal;
  try {
    fileReal = realpathNative(filePath);
  } catch {
    return null;
  }
  if (normalizeRealPath(path.dirname(fileReal)) !== normalizeRealPath(dirReal)) return null;
  if (normalizeRealPath(fileReal) !== normalizeRealPath(path.join(dirReal, expectedName))) return null;
  return { lstat, realPath: fileReal };
}

function sameDirIdentity(before, after) {
  if (!before || !after) return false;
  if (before.dev !== after.dev) return false;
  return before.ino === 0n || before.ino === after.ino;
}

function tryEvictStaleLock(lockDir, aliveCheck) {
  let parentReal;
  try {
    parentReal = realpathNative(path.dirname(lockDir));
  } catch {
    return false;
  }
  const checkedLock = isDirectNonLinkChildDir(parentReal, lockDir, path.basename(lockDir));
  if (checkedLock === null) {
    return !existsSync(lockDir);
  }
  let entries;
  try {
    entries = readdirSync(lockDir);
  } catch (error) {
    return error?.code === 'ENOENT';
  }
  if (entries.length === 0) {
    try {
      const age = Date.now() - Number(checkedLock.lstat.mtimeMs);
      if (age <= UPDATE_LEASE_STALE_LOCK_MS) return false;
      rmdirSync(lockDir);
      return true;
    } catch (error) {
      return error?.code === 'ENOENT';
    }
  }
  let evictedAny = false;
  for (const entry of entries) {
    const entryPath = path.join(lockDir, entry);
    const checkedEntry = isDirectNonLinkChildFile(checkedLock.realPath, entryPath, entry);
    if (checkedEntry === null) return false;
    if (entry.startsWith(LOCK_OWNER_PREFIX) && entry.endsWith(LOCK_OWNER_SUFFIX)) {
      let text;
      try {
        text = readFileSync(entryPath, 'utf8');
      } catch (error) {
        if (error?.code === 'ENOENT') continue;
        return false;
      }
      let parsed = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
      const holderPid = parsed !== null && typeof parsed === 'object' ? validPid(parsed.pid) : null;
      if (holderPid !== null) {
        // 仅当持锁进程确认已退出（严格 false）才允许回收其锁文件；存活进程绝不因年龄被抢锁。
        if (!isConfirmedDead(holderPid, aliveCheck)) return false;
        try {
          unlinkSync(entryPath);
          evictedAny = true;
        } catch (error) {
          if (error?.code !== 'ENOENT') return false;
        }
      } else {
        try {
          const age = Date.now() - Number(checkedEntry.lstat.mtimeMs);
          if (age <= UPDATE_LEASE_STALE_LOCK_MS) return false;
          unlinkSync(entryPath);
          evictedAny = true;
        } catch (error) {
          if (error?.code !== 'ENOENT') return false;
        }
      }
    } else {
      try {
        const age = Date.now() - Number(checkedEntry.lstat.mtimeMs);
        if (age <= UPDATE_LEASE_STALE_LOCK_MS) return false;
        unlinkSync(entryPath);
        evictedAny = true;
      } catch (error) {
        if (error?.code !== 'ENOENT') return false;
      }
    }
  }
  if (!evictedAny) return false;
  try {
    rmdirSync(lockDir);
    return true;
  } catch (error) {
    return error?.code === 'ENOENT';
  }
}

function isLockOwnedBy(lock) {
  if (!lock || typeof lock.ownerFile !== 'string') return false;
  try {
    const dirStat = statSync(lock.lockDir, { bigint: true });
    if (lock.ino !== 0n && (dirStat.dev !== lock.dev || dirStat.ino !== lock.ino)) {
      return false;
    }
    const entries = readdirSync(lock.lockDir);
    const ownerEntries = entries.filter(
      (entry) => entry.startsWith(LOCK_OWNER_PREFIX) && entry.endsWith(LOCK_OWNER_SUFFIX),
    );
    if (ownerEntries.length !== 1 || ownerEntries[0] !== lock.ownerName) {
      return false;
    }
    const parsed = JSON.parse(readFileSync(lock.ownerFile, 'utf8'));
    return parsed !== null
      && typeof parsed === 'object'
      && parsed.lockToken === lock.lockToken
      && parsed.pid === process.pid;
  } catch {
    return false;
  }
}

function releaseLock(lock) {
  if (!lock) return;
  try {
    const dirStat = statSync(lock.lockDir, { bigint: true });
    if (lock.ino !== 0n && (dirStat.dev !== lock.dev || dirStat.ino !== lock.ino)) {
      return;
    }
  } catch {
    return;
  }
  try { unlinkSync(lock.ownerFile); } catch { /* ignore */ }
  // 非递归 rmdir：若目录已被继任者写入其 owner-<token>.json，则 ENOTEMPTY 失败，绝不误删继任者锁。
  try { rmdirSync(lock.lockDir); } catch { /* ignore */ }
}

function cleanupStagedLockDir(stagedDir, stagedOwnerFile) {
  try { unlinkSync(stagedOwnerFile); } catch { /* ignore */ }
  try { rmdirSync(stagedDir); } catch { /* ignore */ }
}

function parseStageDirToken(entry, stagePrefix) {
  const token = entry.slice(stagePrefix.length);
  const match = STAGE_TOKEN_RE.exec(token);
  if (match === null) return null;
  const pid = validPid(Number(match[1]));
  if (pid === null) return null;
  return { token, pid, expectedOwnerName: `${LOCK_OWNER_PREFIX}${token}${LOCK_OWNER_SUFFIX}` };
}

function isSafeSweepableStageOwnerFile(dirReal, ownerPath, expectedOwnerName, stageToken, aliveCheck) {
  const checkedFile = isDirectNonLinkChildFile(dirReal, ownerPath, expectedOwnerName);
  if (checkedFile === null) return false;
  if (checkedFile.lstat.size > BigInt(MAX_STAGE_OWNER_BYTES)) return false;
  let text;
  try {
    text = readFileSync(ownerPath, 'utf8');
  } catch {
    return false;
  }
  if (text.trim() === '') return true;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    // 仅允许已死进程写一半截断的小文件被清理；非对象/异常大文件已在上面拒绝。
    return true;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const innerPid = validPid(parsed.pid);
  if (innerPid !== null && !isConfirmedDead(innerPid, aliveCheck)) return false;
  if (typeof parsed.lockToken === 'string' && parsed.lockToken !== stageToken) return false;
  return true;
}

/**
 * 清理发布前异常退出遗留的过期私有 stage 目录：
 * - 先以 lstatSync 拒绝符号链接/Windows junction 与重解析点，并用 realpath 确认是 lockParent 直接子目录；
 * - 只接受精确匹配 stage-<pid>-<seq>-<uuid> 的目录，且目录内只能有 0 个或恰好 1 个同名 owner-<token>.json 普通文件；
 * - 绝不对任意目录条目全量 unlink，且通过原子 rename 隔离 + 二次 lstat/dev/ino/realpath 校验防护 stat→unlink 替换竞态。
 */
function sweepStaleStagedLockDirs(lockParent, lockDirName, stagePrefix, aliveCheck, ownStagedDir) {
  let parentReal;
  let entries;
  try {
    parentReal = realpathNative(lockParent);
    entries = readdirSync(lockParent);
  } catch {
    return;
  }
  const now = Date.now();
  for (const entry of entries) {
    if (!entry.startsWith(stagePrefix)) continue;
    const full = path.join(lockParent, entry);
    if (full === ownStagedDir) continue;
    const parsedStage = parseStageDirToken(entry, stagePrefix);
    if (parsedStage === null || !isConfirmedDead(parsedStage.pid, aliveCheck)) continue;

    const checkedDir = isDirectNonLinkChildDir(parentReal, full, entry);
    if (checkedDir === null) continue;
    if (now - Number(checkedDir.lstat.mtimeMs) <= UPDATE_LEASE_STALE_LOCK_MS) continue;

    let innerEntries;
    try {
      innerEntries = readdirSync(full);
    } catch {
      continue;
    }
    if (innerEntries.length > 1) continue;
    if (innerEntries.length === 1) {
      if (innerEntries[0] !== parsedStage.expectedOwnerName) continue;
      const innerPath = path.join(full, parsedStage.expectedOwnerName);
      if (!isSafeSweepableStageOwnerFile(
        checkedDir.realPath,
        innerPath,
        parsedStage.expectedOwnerName,
        parsedStage.token,
        aliveCheck,
      )) {
        continue;
      }
    }

    // 二次核验目录身份后再原子 rename 到不可预测隔离名，防 stat→unlink 目录替换竞态。
    const preRenameCheck = isDirectNonLinkChildDir(parentReal, full, entry);
    if (preRenameCheck === null || !sameDirIdentity(checkedDir.lstat, preRenameCheck.lstat)) continue;

    const quarantineName = `.${lockDirName}.sweep-${createLeaseOwnerId()}`;
    const quarantinePath = path.join(lockParent, quarantineName);
    try {
      renameSync(full, quarantinePath);
    } catch {
      continue;
    }

    const postRenameCheck = isDirectNonLinkChildDir(parentReal, quarantinePath, quarantineName);
    if (postRenameCheck === null || !sameDirIdentity(checkedDir.lstat, postRenameCheck.lstat)) {
      // 检测到替换竞态（如被换为 junction/其他目录）：绝不对其内部执行任何 unlink。
      try { renameSync(quarantinePath, full); } catch { /* ignore */ }
      continue;
    }

    let qEntries;
    try {
      qEntries = readdirSync(quarantinePath);
    } catch {
      continue;
    }
    if (qEntries.length > 1) continue;
    if (qEntries.length === 1) {
      if (qEntries[0] !== parsedStage.expectedOwnerName) continue;
      const qInnerPath = path.join(quarantinePath, parsedStage.expectedOwnerName);
      if (!isSafeSweepableStageOwnerFile(
        postRenameCheck.realPath,
        qInnerPath,
        parsedStage.expectedOwnerName,
        parsedStage.token,
        aliveCheck,
      )) {
        continue;
      }
      const preUnlinkDir = isDirectNonLinkChildDir(parentReal, quarantinePath, quarantineName);
      if (preUnlinkDir === null || !sameDirIdentity(checkedDir.lstat, preUnlinkDir.lstat)) continue;
      try { unlinkSync(qInnerPath); } catch { continue; }
    }

    const preRmdirDir = isDirectNonLinkChildDir(parentReal, quarantinePath, quarantineName);
    if (preRmdirDir === null || !sameDirIdentity(checkedDir.lstat, preRmdirDir.lstat)) continue;
    try { rmdirSync(quarantinePath); } catch { /* ignore */ }
  }
}

function acquireLock(lockDir, options = {}) {
  const aliveCheck = typeof options?.lockIsProcessAlive === 'function' ? options.lockIsProcessAlive : isProcessAlive;
  const lockParent = path.dirname(lockDir);
  mkdirSync(lockParent, { recursive: true });
  const lockToken = createLeaseOwnerId();
  const ownerName = `${LOCK_OWNER_PREFIX}${lockToken}${LOCK_OWNER_SUFFIX}`;
  const lockDirName = path.basename(lockDir);
  const stagePrefix = `.${lockDirName}.stage-`;
  const stagedDir = path.join(lockParent, `${stagePrefix}${lockToken}`);
  const stagedOwnerFile = path.join(stagedDir, ownerName);
  sweepStaleStagedLockDirs(lockParent, lockDirName, stagePrefix, aliveCheck, stagedDir);

  // 先在私有暂存目录内完整落盘所有者标记，再原子 rename 发布到 lockDir：
  // 锁目录对外可见的瞬间已带存活所有者身份，消除 mkdir -> owner 落盘之间的空目录回收窗口。
  mkdirSync(stagedDir);
  let published = false;
  try {
    const fd = openSync(stagedOwnerFile, 'w');
    try {
      writeSync(fd, `${JSON.stringify({ pid: process.pid, lockToken, acquiredAt: new Date().toISOString() })}\n`);
    } finally {
      closeSync(fd);
    }

    const deadline = Date.now() + 2_000;
    const contentionCodes = new Set(['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES']);
    let missingAfterPermError = 0;
    for (;;) {
      try {
        renameSync(stagedDir, lockDir);
        published = true;
      } catch (error) {
        if (!contentionCodes.has(error?.code)) throw error;
        if (existsSync(lockDir)) {
          missingAfterPermError = 0;
          if (tryEvictStaleLock(lockDir, aliveCheck)) continue;
        } else if (error.code === 'EPERM' || error.code === 'EACCES') {
          missingAfterPermError += 1;
          if (missingAfterPermError > 5) throw error;
        } else {
          continue;
        }
        if (Date.now() > deadline) {
          const locked = new Error('update activity gate lock is busy');
          locked.code = 'update-lease-lock-busy';
          throw locked;
        }
        sleepSync(10);
        continue;
      }
      const lockStat = statSync(lockDir, { bigint: true });
      const lock = {
        lockDir,
        lockToken,
        ownerName,
        ownerFile: path.join(lockDir, ownerName),
        dev: lockStat.dev,
        ino: lockStat.ino,
      };
      if (!isLockOwnedBy(lock)) {
        releaseLock(lock);
        const lost = new Error('update activity gate lock lost immediately after publish');
        lost.code = 'update-lease-lock-lost';
        throw lost;
      }
      return lock;
    }
  } finally {
    if (!published) cleanupStagedLockDir(stagedDir, stagedOwnerFile);
  }
}

export function withUpdateActivityLock(paths, fn, options = {}) {
  const lock = acquireLock(paths.lockDir, options);
  try {
    return fn(lock);
  } finally {
    releaseLock(lock);
  }
}

function assertLockHeld(lock) {
  if (lock !== null && !isLockOwnedBy(lock)) {
    const lost = new Error('update activity gate lock lost before commit');
    lost.code = 'update-lease-lock-lost';
    throw lost;
  }
}

function writeJsonAtomic(filePath, value, lock = null) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.tmp-${process.pid}-${Date.now()}-${tokenSequence += 1}`;
  const fd = openSync(temp, 'w');
  try {
    writeSync(fd, `${JSON.stringify(value, null, 2)}\n`);
  } finally {
    closeSync(fd);
  }
  try {
    assertLockHeld(lock);
    renameSync(temp, filePath);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* ignore */ }
    throw error;
  }
}

/** 读取更新租约；文件存在但非法/不可读按占用处理（fail-closed）。 */
export function readUpdateActivityLease(paths) {
  let text;
  try {
    text = readFileSync(paths.leaseFile, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { active: false, reason: null, record: null };
    return { active: true, reason: 'update-lease-unreadable', record: null };
  }
  let record;
  try {
    record = JSON.parse(text);
  } catch {
    return { active: true, reason: 'update-lease-invalid', record: null };
  }
  if (record === null || typeof record !== 'object' || Array.isArray(record)
    || record.schemaVersion !== 1 || record.product !== 'Skylight'
    || typeof record.state !== 'string' || !UPDATE_LEASE_STATES.has(record.state)) {
    return { active: true, reason: 'update-lease-invalid', record: null };
  }
  return { active: true, reason: 'update-in-progress', record };
}

function readActiveOperationsFile(activeFile) {
  let text;
  try {
    text = readFileSync(activeFile, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    return [{ token: 'unreadable-host-activity', action: 'unknown', unreadable: true }];
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [{ token: 'invalid-host-activity', action: 'unknown', invalid: true }];
  }
  if (parsed === null || typeof parsed !== 'object' || parsed.schemaVersion !== 1 || !Array.isArray(parsed.operations)) {
    return [{ token: 'invalid-host-activity', action: 'unknown', invalid: true }];
  }
  return parsed.operations;
}

function writeActiveOperationsLocked(activeFile, operations, lock = null) {
  if (operations.length === 0) {
    assertLockHeld(lock);
    try { unlinkSync(activeFile); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
    return;
  }
  writeJsonAtomic(activeFile, { schemaVersion: 1, operations }, lock);
}

export function readHostActiveOperations(paths) {
  return readActiveOperationsFile(paths.activeFile);
}

export function isUpdateActivityLeaseOwnedBy(paths, ownerOrOptions = null) {
  const ownerId = extractOwnerId(ownerOrOptions);
  if (ownerId === null) return false;
  const lease = readUpdateActivityLease(paths);
  return lease.active && lease.record !== null && lease.record.ownerId === ownerId;
}

export function isUpdateActivityLeaseHandedOff(record) {
  if (record === null || typeof record !== 'object') return false;
  if (record.handoff === true) return true;
  const ownerId = validOwnerId(record.ownerId);
  const pid = validPid(record.pid);
  return pid === process.pid && ownerId !== null && inProcessHandedOffOwners.has(ownerId);
}

/**
 * 尝试取得更新安装租约：已有租约返回 update-in-progress；旧硬件操作未结算返回 host-operation-in-progress。
 * 每次签发全新 ownerId（绝不复用调用方传入 record 中的旧 ownerId）。
 */
export function acquireUpdateActivityLease(paths, record = {}) {
  return withUpdateActivityLock(paths, (lock) => {
    const lease = readUpdateActivityLease(paths);
    if (lease.active) return { ok: false, reason: lease.reason ?? 'update-in-progress' };
    const active = readActiveOperationsFile(paths.activeFile);
    if (active.length > 0) return { ok: false, reason: 'host-operation-in-progress', active };
    const now = new Date().toISOString();
    const ownerId = createLeaseOwnerId();
    const pid = validPid(record?.pid) ?? process.pid;
    const nextRecord = {
      ...record,
      schemaVersion: 1,
      product: 'Skylight',
      state: UPDATE_LEASE_STATES.has(record?.state) ? record.state : 'applying',
      ownerId,
      pid,
      startedAt: now,
      updatedAt: now,
    };
    delete nextRecord.handoff;
    writeJsonAtomic(paths.leaseFile, nextRecord, lock);
    return { ok: true, reason: null, ownerId, record: nextRecord };
  });
}

export function markUpdateActivityLease(paths, state, patch = {}, options = {}) {
  if (typeof state !== 'string' || !UPDATE_LEASE_STATES.has(state)) return false;
  const ownerId = extractOwnerId(options);
  if (ownerId === null) return false;
  return withUpdateActivityLock(paths, (lock) => {
    const lease = readUpdateActivityLease(paths);
    if (!lease.active || lease.record === null) return false;
    if (lease.record.ownerId !== ownerId) return false;
    const nextRecord = {
      ...lease.record,
      ...patch,
      schemaVersion: 1,
      product: 'Skylight',
      state,
      ownerId: lease.record.ownerId,
      pid: lease.record.pid,
      startedAt: lease.record.startedAt,
      updatedAt: new Date().toISOString(),
    };
    if (patch?.handoff === true) {
      nextRecord.handoff = true;
    } else if (patch?.handoff === false) {
      delete nextRecord.handoff;
    }
    writeJsonAtomic(paths.leaseFile, nextRecord, lock);
    return true;
  });
}

/**
 * 确认仍持有租约时显式交接给下一次恢复入口（保持 Host 阻断）；
 * 若写盘因瞬时 EPERM/锁忙失败但磁盘仍确认为本进程本 ownerId 持有，记录同进程交接以允许原进程重试。
 */
export function handoffUpdateActivityLease(paths, state, patch = {}, options = {}) {
  const ownerId = extractOwnerId(options);
  if (ownerId === null) return { handedOff: false, persisted: false, reason: 'owner-required' };
  const targetState = UPDATE_LEASE_STATES.has(state) ? state : 'recovering';
  try {
    const marked = markUpdateActivityLease(paths, targetState, { ...patch, handoff: true }, { ownerId });
    if (!marked) return { handedOff: false, persisted: false, reason: 'owner-mismatch' };
    inProcessHandedOffOwners.add(ownerId);
    return { handedOff: true, persisted: true, reason: null };
  } catch (error) {
    const current = readUpdateActivityLease(paths);
    if (current.active
      && current.record !== null
      && current.record.ownerId === ownerId
      && current.record.pid === process.pid) {
      inProcessHandedOffOwners.add(ownerId);
      return { handedOff: true, persisted: false, reason: 'write-failed', error };
    }
    return { handedOff: false, persisted: false, reason: 'owner-unconfirmed', error };
  }
}


/**
 * 恢复未决事务时原子接管租约：
 * - 若 Host 仍有在途旧操作（或台账不可读），返回延后（host-operation-in-progress）；
 * - 若已有租约文件损坏/不可读，按占用 fail-closed 拒绝接管；
 * - 若已有有效租约且未显式交接，仅当原所有者进程探针严格返回 false 时才允许接管，
 *   存活、探针返回 null/undefined/异常或缺少有效 pid 时一律拒绝接管（update-in-progress）；
 * - 接管成功时每次签发全新 ownerId（绝不复用传入 record 中的旧 ownerId）并将状态置为 recovering。
 */
export function takeoverUpdateActivityLease(paths, record = {}, options = {}) {
  const aliveCheck = typeof options?.isProcessAlive === 'function' ? options.isProcessAlive : isProcessAlive;
  return withUpdateActivityLock(paths, (lock) => {
    const active = readActiveOperationsFile(paths.activeFile);
    if (active.length > 0) return { ok: false, reason: 'host-operation-in-progress', active };
    const existing = readUpdateActivityLease(paths);
    let previousOwnerId = null;
    let previousPid = null;
    if (existing.active) {
      if (existing.record === null) {
        return { ok: false, reason: existing.reason ?? 'update-lease-invalid' };
      }
      previousOwnerId = validOwnerId(existing.record.ownerId);
      previousPid = validPid(existing.record.pid);
      if (!isUpdateActivityLeaseHandedOff(existing.record)) {
        if (previousPid === null || !isConfirmedDead(previousPid, aliveCheck)) {
          return { ok: false, reason: 'update-in-progress', ownerId: previousOwnerId, pid: previousPid };
        }
      }
    }
    const now = new Date().toISOString();
    const ownerId = createLeaseOwnerId();
    const pid = validPid(record?.pid) ?? process.pid;
    const nextRecord = {
      ...record,
      schemaVersion: 1,
      product: 'Skylight',
      state: 'recovering',
      ownerId,
      pid,
      startedAt: now,
      updatedAt: now,
      ...(previousOwnerId !== null ? { previousOwnerId } : {}),
      ...(previousPid !== null ? { previousPid } : {}),
    };
    delete nextRecord.handoff;
    writeJsonAtomic(paths.leaseFile, nextRecord, lock);
    if (previousOwnerId !== null) inProcessHandedOffOwners.delete(previousOwnerId);
    return { ok: true, reason: null, ownerId, record: nextRecord };
  });
}

/** 恢复未决事务时接管旧租约（保留阻塞 Host 的语义，每次签发全新 ownerId）。 */
export function forceUpdateActivityLease(paths, record = {}) {
  return withUpdateActivityLock(paths, (lock) => {
    const now = new Date().toISOString();
    const ownerId = createLeaseOwnerId();
    const pid = validPid(record?.pid) ?? process.pid;
    const nextRecord = {
      ...record,
      schemaVersion: 1,
      product: 'Skylight',
      state: 'recovering',
      ownerId,
      pid,
      startedAt: now,
      updatedAt: now,
    };
    delete nextRecord.handoff;
    writeJsonAtomic(paths.leaseFile, nextRecord, lock);
    return true;
  });
}

/**
 * 释放活动租约：仅当传入的 ownerId 与磁盘租约 ownerId 匹配时才删除；
 * 缺少 ownerId、租约损坏/不可读或归属不匹配时 fail-closed 不删除，防止旧租约释放新租约。
 */
export function releaseUpdateActivityLease(paths, ownerOrOptions = null) {
  const ownerId = extractOwnerId(ownerOrOptions);
  if (ownerId === null) {
    return { released: false, reason: 'owner-required' };
  }
  return withUpdateActivityLock(paths, (lock) => {
    const lease = readUpdateActivityLease(paths);
    if (!lease.active) {
      inProcessHandedOffOwners.delete(ownerId);
      return { released: false, reason: 'not-found' };
    }
    if (lease.record === null) {
      return { released: false, reason: lease.reason ?? 'update-lease-invalid' };
    }
    const currentOwnerId = validOwnerId(lease.record.ownerId);
    if (currentOwnerId === null || currentOwnerId !== ownerId) {
      return { released: false, reason: 'owner-mismatch', currentOwnerId };
    }
    assertLockHeld(lock);
    try {
      unlinkSync(paths.leaseFile);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    inProcessHandedOffOwners.delete(ownerId);
    return { released: true, reason: null };
  });
}

/** Host 动作开始前的原子门：租约占用则拒绝；否则登记在途操作，结算时移除。 */
export function beginHostHardwareOperation(paths, action) {
  return withUpdateActivityLock(paths, (lock) => {
    const lease = readUpdateActivityLease(paths);
    if (lease.active) return { allowed: false, reason: lease.reason ?? 'update-in-progress' };
    const operations = readActiveOperationsFile(paths.activeFile);
    if (operations.some((entry) => entry.unreadable === true || entry.invalid === true)) {
      return { allowed: false, reason: 'host-operation-unreadable' };
    }
    tokenSequence += 1;
    const token = `${process.pid}-${Date.now()}-${tokenSequence}`;
    operations.push({ token, action, pid: process.pid, startedAt: new Date().toISOString() });
    writeActiveOperationsLocked(paths.activeFile, operations, lock);
    return { allowed: true, token, reason: null };
  });
}

export function endHostHardwareOperation(paths, token) {
  if (typeof token !== 'string' || token === '') return;
  try {
    withUpdateActivityLock(paths, (lock) => {
      const operations = readActiveOperationsFile(paths.activeFile);
      if (operations.some((entry) => entry.unreadable === true || entry.invalid === true)) return;
      const left = operations.filter((entry) => entry.token !== token);
      writeActiveOperationsLocked(paths.activeFile, left, lock);
    });
  } catch {
    // 结算失败时保留在途标记，宁可持续阻止更新也不静默清空。
  }
}

export function updateActivityLeaseExists(leaseFile) {
  try {
    return existsSync(leaseFile) || statSync(leaseFile).isFile();
  } catch {
    return false;
  }
}
