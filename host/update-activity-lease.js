/**
 * 自动更新活动门：<storageRoot>/update/activity-lease.json 与在途硬件操作台账。
 *
 * 客户端更新引擎在进入安装/回滚前取得独占租约；Rune 与 Host 共用同一文件：
 * 租约存在期间 Host 拒绝新写控制/烧录/调试/采集动作，等旧操作结算完才允许开始安装，
 * 回滚完成后由引擎释放。文件存在但损坏/不可读时按占用处理（fail-closed）。
 */
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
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

let tokenSequence = 0;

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

function acquireLock(lockDir) {
  mkdirSync(path.dirname(lockDir), { recursive: true });
  const deadline = Date.now() + 2_000;
  for (;;) {
    try {
      mkdirSync(lockDir);
      return;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      try {
        const age = Date.now() - statSync(lockDir).mtimeMs;
        if (age > UPDATE_LEASE_STALE_LOCK_MS) {
          rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        // Lock vanished between attempts; retry.
      }
      if (Date.now() > deadline) {
        const locked = new Error('update activity gate lock is busy');
        locked.code = 'update-lease-lock-busy';
        throw locked;
      }
      sleepSync(10);
    }
  }
}

export function withUpdateActivityLock(paths, fn) {
  acquireLock(paths.lockDir);
  try {
    return fn();
  } finally {
    try { rmSync(paths.lockDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function writeJsonAtomic(filePath, value) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.tmp-${process.pid}-${Date.now()}-${tokenSequence += 1}`;
  const fd = openSync(temp, 'w');
  try {
    writeSync(fd, `${JSON.stringify(value, null, 2)}\n`);
  } finally {
    closeSync(fd);
  }
  try {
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

function writeActiveOperationsLocked(activeFile, operations) {
  if (operations.length === 0) {
    try { unlinkSync(activeFile); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
    return;
  }
  writeJsonAtomic(activeFile, { schemaVersion: 1, operations });
}

export function readHostActiveOperations(paths) {
  return readActiveOperationsFile(paths.activeFile);
}

/**
 * 尝试取得更新安装租约：已有租约返回 update-in-progress；旧硬件操作未结算返回 host-operation-in-progress。
 * 调用方须按 fail-closed 在非 allowed 时延后。
 */
export function acquireUpdateActivityLease(paths, record = {}) {
  return withUpdateActivityLock(paths, () => {
    const lease = readUpdateActivityLease(paths);
    if (lease.active) return { ok: false, reason: lease.reason ?? 'update-in-progress' };
    const active = readActiveOperationsFile(paths.activeFile);
    if (active.length > 0) return { ok: false, reason: 'host-operation-in-progress', active };
    const now = new Date().toISOString();
    writeJsonAtomic(paths.leaseFile, {
      schemaVersion: 1,
      product: 'Skylight',
      state: 'applying',
      pid: process.pid,
      startedAt: now,
      updatedAt: now,
      ...record,
    });
    return { ok: true, reason: null };
  });
}

export function markUpdateActivityLease(paths, state, patch = {}) {
  return withUpdateActivityLock(paths, () => {
    const lease = readUpdateActivityLease(paths);
    if (!lease.active || lease.record === null) return false;
    writeJsonAtomic(paths.leaseFile, {
      ...lease.record,
      ...patch,
      state,
      updatedAt: new Date().toISOString(),
    });
    return true;
  });
}


/** 恢复未决事务时原子接管租约：若 Host 仍有在途旧操作（或台账不可读）则返回延后；否则接管为 recovering。 */
export function takeoverUpdateActivityLease(paths, record = {}) {
  return withUpdateActivityLock(paths, () => {
    const active = readActiveOperationsFile(paths.activeFile);
    if (active.length > 0) return { ok: false, reason: 'host-operation-in-progress', active };
    const now = new Date().toISOString();
    writeJsonAtomic(paths.leaseFile, {
      schemaVersion: 1,
      product: 'Skylight',
      state: 'recovering',
      pid: process.pid,
      startedAt: now,
      updatedAt: now,
      ...record,
    });
    return { ok: true, reason: null };
  });
}

/** 恢复未决事务时接管旧租约（保留阻塞 Host 的语义，不因子进程 pid 失效而放开）。 */
export function forceUpdateActivityLease(paths, record = {}) {
  return withUpdateActivityLock(paths, () => {
    const now = new Date().toISOString();
    writeJsonAtomic(paths.leaseFile, {
      schemaVersion: 1,
      product: 'Skylight',
      state: 'recovering',
      pid: process.pid,
      startedAt: now,
      updatedAt: now,
      ...record,
    });
    return true;
  });
}

export function releaseUpdateActivityLease(paths) {
  return withUpdateActivityLock(paths, () => {
    try {
      unlinkSync(paths.leaseFile);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  });
}

/** Host 动作开始前的原子门：租约占用则拒绝；否则登记在途操作，结算时移除。 */
export function beginHostHardwareOperation(paths, action) {
  return withUpdateActivityLock(paths, () => {
    const lease = readUpdateActivityLease(paths);
    if (lease.active) return { allowed: false, reason: lease.reason ?? 'update-in-progress' };
    const operations = readActiveOperationsFile(paths.activeFile);
    if (operations.some((entry) => entry.unreadable === true || entry.invalid === true)) {
      return { allowed: false, reason: 'host-operation-unreadable' };
    }
    tokenSequence += 1;
    const token = `${process.pid}-${Date.now()}-${tokenSequence}`;
    operations.push({ token, action, pid: process.pid, startedAt: new Date().toISOString() });
    writeActiveOperationsLocked(paths.activeFile, operations);
    return { allowed: true, token, reason: null };
  });
}

export function endHostHardwareOperation(paths, token) {
  if (typeof token !== 'string' || token === '') return;
  try {
    withUpdateActivityLock(paths, () => {
      const operations = readActiveOperationsFile(paths.activeFile);
      if (operations.some((entry) => entry.unreadable === true || entry.invalid === true)) return;
      const left = operations.filter((entry) => entry.token !== token);
      writeActiveOperationsLocked(paths.activeFile, left);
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
