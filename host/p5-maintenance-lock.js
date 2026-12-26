/**
 * P5 maintenance mutual exclusion: one kernel-exclusive lock shared by ordinary
 * storage writes, migration, Host startup and rollback.
 *
 * Why this exists: a lock created with `wx` / renamed or deleted by path races
 * when the parent directory is removed by a concurrent release, and token
 * files can be observed/replaced by path. This module instead keeps a stable
 * private directory and a persistent lock file, and asks the OS kernel to own
 * exclusivity:
 * - POSIX: `flock(fd, LOCK_EX | LOCK_NB)` on an open file descriptor;
 * - Windows: `CreateFileW` + `LockFileEx` on a fixed byte range beyond the
 *   small metadata prefix.
 *
 * The handle stays open for the whole critical section and is released only
 * through that handle. Process death closes the descriptor/handle, so the
 * kernel releases the lock automatically; there is deliberately no PID/time
 * stale-lock takeover and no path-based lock deletion or replacement.
 * Directory/file metadata is validated first and unclear permissions or
 * ownership fail closed. Only transient creation races are retried a bounded
 * number of times.
 */

import { constants as fsConstants, lstat, mkdir, open, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const P5_MAINTENANCE_DIR = '.p5-maintenance';
export const P5_MAINTENANCE_LOCK_FILE = 'maintenance.lock';

const TRANSIENT_RETRY_LIMIT = 4;
const TRANSIENT_RETRY_DELAY_MS = 5;
const METADATA_RETRY_LIMIT = 4;
const METADATA_RETRY_DELAY_MS = 5;
const METADATA_MAX_BYTES = 16 * 1024;
const POSIX_LOCK_EX = 2;
const POSIX_LOCK_NB = 4;
const POSIX_LOCK_UN = 8;
const WINDOWS_GENERIC_READ_WRITE = 0xc0000000;
const WINDOWS_SHARE_READ_WRITE_DELETE = 7;
const WINDOWS_OPEN_ALWAYS = 4;
const WINDOWS_OPEN_EXISTING = 3;
const WINDOWS_FILE_ATTRIBUTE_NORMAL = 0x80;
const WINDOWS_LOCKFILE_FAIL_IMMEDIATELY = 1;
const WINDOWS_LOCKFILE_EXCLUSIVE_LOCK = 2;
const WINDOWS_LOCK_OFFSET = 1024 * 1024;
const WINDOWS_OVERLAPPED_BYTES = 32;
const WINDOWS_OVERLAPPED_OFFSET_OFFSET = 16;
const WINDOWS_ERROR_SHARING_VIOLATION = 32;
const WINDOWS_ERROR_LOCK_VIOLATION = 33;

/** P5 维护锁错误：迁移器/存储/回滚共用同一套跨进程锁，各自再映射成自己的对外错误。 */
export class P5MaintenanceLockError extends Error {
  constructor(reason, message, details = {}) {
    super(message);
    this.name = 'P5MaintenanceLockError';
    this.code = 'ssh/p5-lock';
    this.reason = reason;
    this.details = details;
  }
}

function assertLockPath(value, name = 'path') {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`SSH storage ${name} must be a non-empty string`);
  }
  return value;
}

function lockSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function lockError(message, details = {}) {
  return new P5MaintenanceLockError('lock-failed', message, {
    file: P5_MAINTENANCE_LOCK_FILE,
    recordId: 'P5',
    ...details,
  });
}

function busyError(holderKind, pid, timedOut = false) {
  const suffix = pid === null || pid === undefined ? '' : ` (pid ${pid})`;
  const message = timedOut
    ? `another P5 maintenance operation is running (${holderKind}${suffix})`
    : `P5 maintenance lock is held by ${holderKind}${suffix}`;
  return new P5MaintenanceLockError('migration-busy', message, {
    file: P5_MAINTENANCE_LOCK_FILE,
    recordId: 'P5',
    holderKind,
    pid: pid ?? null,
  });
}

function isTransientFsError(error) {
  return error?.code === 'ENOENT'
    || error?.code === 'EEXIST'
    || error?.code === 'EINTR'
    || error?.code === 'EAGAIN';
}

/** Stable path under sshDir: private directory owned by maintenance, never migration-p5. */
export function p5MaintenanceLockPath(sshDir) {
  return join(assertLockPath(sshDir, 'sshDir'), P5_MAINTENANCE_DIR, P5_MAINTENANCE_LOCK_FILE);
}

const lockStates = new Map();
function stateFor(lockPath) {
  let state = lockStates.get(lockPath);
  if (state === undefined) {
    state = { holder: null, tail: Promise.resolve(), pending: [] };
    lockStates.set(lockPath, state);
  }
  return state;
}

let kernelApiPromise = null;
let kernelApiPlatform = null;

async function loadKernelApi(platform = process.platform) {
  if (kernelApiPromise !== null && kernelApiPlatform === platform) return kernelApiPromise;
  kernelApiPlatform = platform;
  kernelApiPromise = (async () => {
    let imported;
    try {
      imported = await import('koffi');
    } catch (error) {
      throw lockError(`P5 maintenance kernel lock is unavailable: ${error?.message ?? String(error)}`);
    }
    const koffi = imported?.default ?? imported;
    if (koffi === null || typeof koffi?.load !== 'function') {
      throw lockError('P5 maintenance kernel lock is unavailable: koffi is not usable');
    }
    if (platform === 'win32') {
      const kernel32 = koffi.load('kernel32.dll');
      const fn = (ret, name, types) => kernel32.func('__stdcall', name, ret, types);
      return {
        platform: 'win32',
        koffi,
        CreateFileW: fn('void*', 'CreateFileW', ['str16', 'uint32', 'uint32', 'void*', 'uint32', 'uint32', 'void*']),
        LockFileEx: fn('bool', 'LockFileEx', ['void*', 'uint32', 'uint32', 'uint32', 'uint32', 'void*']),
        UnlockFileEx: fn('bool', 'UnlockFileEx', ['void*', 'uint32', 'uint32', 'uint32', 'void*']),
        CloseHandle: fn('bool', 'CloseHandle', ['void*']),
        GetLastError: fn('uint32', 'GetLastError', []),
      };
    }
    if (platform === 'linux' || platform === 'darwin') {
      const libName = platform === 'darwin' ? 'libSystem.B.dylib' : 'libc.so.6';
      const libc = koffi.load(libName);
      const flock = libc.func('int flock(int fd, int operation)');
      return {
        platform: 'posix',
        koffi,
        flock,
        errno: () => koffi.errno(),
        setErrno: (value) => koffi.errno(value),
        ewouldblock: Number(koffi.os?.errno?.EWOULDBLOCK ?? 11),
        eagain: Number(koffi.os?.errno?.EAGAIN ?? 11),
      };
    }
    throw lockError(`P5 maintenance kernel lock is unavailable on platform ${platform}`);
  })();
  return kernelApiPromise;
}

async function validatePrivateDirectory(lockDir) {
  let stats;
  try {
    stats = await lstat(lockDir);
  } catch (error) {
    throw lockError(`unable to inspect P5 maintenance lock directory: ${error?.message ?? String(error)}`);
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw lockError('P5 maintenance lock directory is not a private directory');
  }
  if (process.platform !== 'win32' && typeof process.getuid === 'function') {
    if (stats.uid !== process.getuid()) {
      throw lockError('P5 maintenance lock directory ownership is unclear');
    }
    if ((stats.mode & 0o077) !== 0) {
      throw lockError('P5 maintenance lock directory permissions are not private');
    }
  }
}

async function ensureLockDirectory(lockDir) {
  for (let attempt = 0; attempt < TRANSIENT_RETRY_LIMIT; attempt += 1) {
    try {
      await mkdir(lockDir, { recursive: true, mode: 0o700 });
      await validatePrivateDirectory(lockDir);
      return;
    } catch (error) {
      if (error instanceof P5MaintenanceLockError) throw error;
      if (isTransientFsError(error) && attempt + 1 < TRANSIENT_RETRY_LIMIT) {
        await lockSleep(TRANSIENT_RETRY_DELAY_MS);
        continue;
      }
      throw lockError(`unable to create P5 maintenance lock directory: ${error?.message ?? String(error)}`);
    }
  }
  throw lockError('unable to create P5 maintenance lock directory');
}

async function validatePosixLockFile(fh) {
  let stats;
  try {
    stats = await fh.stat();
  } catch (error) {
    throw lockError(`unable to inspect P5 maintenance lock file: ${error?.message ?? String(error)}`);
  }
  if (!stats.isFile()) {
    throw lockError('P5 maintenance lock path is not a regular file');
  }
  if (typeof process.getuid === 'function') {
    if (stats.uid !== process.getuid()) {
      throw lockError('P5 maintenance lock file ownership is unclear');
    }
    if ((stats.mode & 0o077) !== 0) {
      throw lockError('P5 maintenance lock file permissions are not private');
    }
  }
}

async function openLockHandle(lockPath, api) {
  if (api.platform === 'win32') {
    try {
      const stats = await lstat(lockPath);
      if (stats.isSymbolicLink() || !stats.isFile()) {
        throw lockError('P5 maintenance lock path is not a regular file');
      }
    } catch (error) {
      if (error instanceof P5MaintenanceLockError) throw error;
      if (error?.code !== 'ENOENT') {
        throw lockError(`unable to inspect P5 maintenance lock file: ${error?.message ?? String(error)}`);
      }
    }
    const handle = api.CreateFileW(
      lockPath,
      WINDOWS_GENERIC_READ_WRITE,
      WINDOWS_SHARE_READ_WRITE_DELETE,
      null,
      WINDOWS_OPEN_ALWAYS,
      WINDOWS_FILE_ATTRIBUTE_NORMAL,
      null,
    );
    if (handle === null || handle === undefined || handle === 0) {
      const code = api.GetLastError();
      throw lockError(`unable to open P5 maintenance lock file (win32 error ${code})`);
    }
    return { platform: 'win32', handle };
  }
  const flags = fsConstants.O_RDWR
    | fsConstants.O_CREAT
    | (fsConstants.O_NOFOLLOW ?? 0);
  let fh;
  try {
    fh = await open(lockPath, flags, 0o600);
  } catch (error) {
    if (error?.code === 'ELOOP') {
      throw lockError('P5 maintenance lock path is a symbolic link');
    }
    throw error;
  }
  try {
    await validatePosixLockFile(fh);
  } catch (error) {
    await fh.close().catch(() => {});
    throw error;
  }
  return { platform: 'posix', fh, fd: fh.fd };
}

async function closeLockHandle(handle, api) {
  if (handle.platform === 'win32') {
    try { api.CloseHandle(handle.handle); } catch { /* best effort */ }
    return;
  }
  try { await handle.fh.close(); } catch { /* best effort */ }
}

async function tryKernelLock(handle, api) {
  if (api.platform === 'win32') {
    const overlapped = Buffer.alloc(WINDOWS_OVERLAPPED_BYTES);
    overlapped.writeUInt32LE(WINDOWS_LOCK_OFFSET, WINDOWS_OVERLAPPED_OFFSET_OFFSET);
    const flags = WINDOWS_LOCKFILE_EXCLUSIVE_LOCK | WINDOWS_LOCKFILE_FAIL_IMMEDIATELY;
    const ok = api.LockFileEx(handle.handle, flags, 0, 1, 0, overlapped);
    if (ok === true) return { acquired: true, overlapped };
    const code = api.GetLastError();
    if (code === WINDOWS_ERROR_LOCK_VIOLATION || code === WINDOWS_ERROR_SHARING_VIOLATION) {
      return { acquired: false, busy: true };
    }
    throw lockError(`unable to acquire P5 maintenance kernel lock (win32 error ${code})`);
  }
  api.setErrno(0);
  const result = api.flock(handle.fd, POSIX_LOCK_EX | POSIX_LOCK_NB);
  if (result === 0) return { acquired: true };
  const errno = api.errno();
  if (errno === api.ewouldblock || errno === api.eagain) {
    return { acquired: false, busy: true };
  }
  throw lockError(`unable to acquire P5 maintenance kernel lock (errno ${errno})`);
}

async function unlockKernelHandle(handle, api, lockResult) {
  try {
    if (handle.platform === 'win32') {
      try {
        if (lockResult?.overlapped !== undefined) {
          api.UnlockFileEx(handle.handle, 0, 1, 0, lockResult.overlapped);
        }
      } finally {
        api.CloseHandle(handle.handle);
      }
      return;
    }
    try {
      api.setErrno(0);
      api.flock(handle.fd, POSIX_LOCK_UN);
    } finally {
      await handle.fh.close();
    }
  } catch {
    // Closing the descriptor/handle still releases the kernel lock on both
    // platforms; a late or repeated release must never throw or touch another
    // holder's lock by path.
  }
}

async function readHolderMeta(lockPath) {
  for (let attempt = 0; attempt < METADATA_RETRY_LIMIT; attempt += 1) {
    try {
      const text = await readFile(lockPath, 'utf8');
      if (text.length > 0) {
        const record = JSON.parse(text);
        if (record !== null && typeof record === 'object' && typeof record.kind === 'string' && record.kind !== '') {
          return {
            kind: record.kind,
            pid: Number.isInteger(record.pid) ? record.pid : null,
          };
        }
      }
    } catch {
      // Holder may be replacing the metadata prefix; retry briefly.
    }
    if (attempt + 1 < METADATA_RETRY_LIMIT) await lockSleep(METADATA_RETRY_DELAY_MS);
  }
  return null;
}

async function writeHolderMeta(handle, lockPath, record, api) {
  const text = JSON.stringify(record);
  if (text.length > METADATA_MAX_BYTES) {
    throw lockError('P5 maintenance lock metadata is too large');
  }
  if (api.platform === 'win32') {
    await writeFile(lockPath, text, { encoding: 'utf8' });
    return;
  }
  await handle.fh.truncate(0);
  const buffer = Buffer.from(text, 'utf8');
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.fh.write(buffer, offset, buffer.length - offset, offset);
    if (!Number.isInteger(bytesWritten) || bytesWritten <= 0) {
      throw lockError('unable to write P5 maintenance lock metadata');
    }
    offset += bytesWritten;
  }
}

/**
 * Acquire the P5 maintenance kernel lock.
 *
 * In-process callers queue behind the current holder; cross-process callers
 * contend on the kernel lock. When the lock is busy, the holder metadata
 * prefix is consulted only to decide whether `rejectKinds` must fail fast;
 * ownership itself is always the kernel lock, never the metadata.
 */
export async function acquireP5MaintenanceLock({
  sshDir,
  waitMs = 10000,
  pollMs = 25,
  kind = 'migration',
  rejectKinds = [],
} = {}) {
  const lockPath = p5MaintenanceLockPath(sshDir);
  const lockDir = join(assertLockPath(sshDir, 'sshDir'), P5_MAINTENANCE_DIR);
  const state = stateFor(lockPath);
  const rejected = new Set(Array.isArray(rejectKinds) ? rejectKinds : []);
  const deadline = Date.now() + Math.max(0, Number.isFinite(waitMs) ? waitMs : 10000);

  const pendingHead = state.pending[0] ?? null;
  const blocker = state.holder ?? pendingHead;
  if (state.holder !== null && rejected.has(state.holder.kind)) {
    throw busyError(state.holder.kind, state.holder.pid);
  }
  // A queued turn is already a holder-to-be: zero-wait/expired callers must
  // reject immediately instead of waiting for the first caller to finish.
  if (blocker !== null && Date.now() >= deadline) {
    throw busyError(blocker.kind, blocker.pid, true);
  }

  const pendingEntry = { kind, pid: process.pid };
  state.pending.push(pendingEntry);
  let releaseTurn;
  const turn = new Promise((resolve) => { releaseTurn = resolve; });
  const previous = state.tail;
  state.tail = previous.then(() => turn);
  let turnReleased = false;
  const finishTurn = () => {
    if (turnReleased) return;
    turnReleased = true;
    const index = state.pending.indexOf(pendingEntry);
    if (index >= 0) state.pending.splice(index, 1);
    releaseTurn();
  };

  const remaining = deadline - Date.now();
  if (remaining > 0) {
    let timer = null;
    const outcome = await Promise.race([
      previous.then(() => 'turn'),
      new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), remaining); }),
    ]);
    if (timer !== null) clearTimeout(timer);
    if (outcome === 'timeout') {
      const blockerNow = state.holder ?? state.pending.find((entry) => entry !== pendingEntry) ?? null;
      finishTurn();
      throw busyError(blockerNow?.kind ?? 'unknown', blockerNow?.pid ?? null, true);
    }
  } else {
    await previous;
  }
  let handle = null;
  let api = null;
  let lockResult = null;
  let locked = false;
  try {
    api = await loadKernelApi();
    await ensureLockDirectory(lockDir);
    for (let attempt = 0; attempt < TRANSIENT_RETRY_LIMIT; attempt += 1) {
      try {
        handle = await openLockHandle(lockPath, api);
        break;
      } catch (error) {
        if (error instanceof P5MaintenanceLockError) throw error;
        if (isTransientFsError(error) && attempt + 1 < TRANSIENT_RETRY_LIMIT) {
          await lockSleep(TRANSIENT_RETRY_DELAY_MS);
          continue;
        }
        throw lockError(`unable to open P5 maintenance lock file: ${error?.message ?? String(error)}`);
      }
    }
    if (handle === null) throw lockError('unable to open P5 maintenance lock file');

    for (;;) {
      const result = await tryKernelLock(handle, api);
      if (result.acquired) {
        lockResult = result;
        locked = true;
        break;
      }
      const meta = await readHolderMeta(lockPath);
      const holderKind = meta?.kind ?? 'unknown';
      if (meta !== null && rejected.has(holderKind)) {
        throw busyError(holderKind, meta.pid);
      }
      if (Date.now() >= deadline) {
        throw busyError(holderKind, meta?.pid ?? null, true);
      }
      await lockSleep(Math.max(1, Number.isFinite(pollMs) ? pollMs : 25));
    }

    const token = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(16).slice(2)}`;
    try {
      await writeHolderMeta(handle, lockPath, {
        version: 2,
        pid: process.pid,
        kind,
        startedAt: Date.now(),
      }, api);
    } catch (error) {
      await unlockKernelHandle(handle, api, lockResult);
      locked = false;
      handle = null;
      throw error instanceof P5MaintenanceLockError
        ? error
        : lockError(`unable to write P5 maintenance lock metadata: ${error?.message ?? String(error)}`);
    }
    state.holder = { kind, pid: process.pid, token };
    let released = false;
    return {
      path: lockPath,
      token,
      kind,
      async release() {
        if (released) return;
        released = true;
        try {
          await unlockKernelHandle(handle, api, lockResult);
        } finally {
          if (state.holder?.token === token) state.holder = null;
          finishTurn();
        }
      },
    };
  } catch (error) {
    if (handle !== null) {
      if (locked) await unlockKernelHandle(handle, api, lockResult);
      else await closeLockHandle(handle, api);
    }
    finishTurn();
    throw error;
  }
}

/**
 * Read-only kernel probe used by Host status/startup checks. It never creates
 * or deletes the lock directory/file and never trusts metadata as ownership.
 */
export async function isP5MaintenanceLockHeld({ sshDir, ignoreLockToken = null } = {}) {
  const lockPath = p5MaintenanceLockPath(sshDir);
  const state = lockStates.get(lockPath);
  if (state?.holder !== undefined && state.holder !== null) {
    if (typeof ignoreLockToken === 'string' && ignoreLockToken !== '' && state.holder.token === ignoreLockToken) {
      return false;
    }
    return true;
  }
  let stats;
  try {
    stats = await lstat(lockPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw lockError(`unable to inspect P5 maintenance lock file: ${error?.message ?? String(error)}`);
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw lockError('P5 maintenance lock path is not a regular file');
  }
  const api = await loadKernelApi();
  let handle = null;
  if (api.platform === 'win32') {
    const raw = api.CreateFileW(
      lockPath,
      WINDOWS_GENERIC_READ_WRITE,
      WINDOWS_SHARE_READ_WRITE_DELETE,
      null,
      WINDOWS_OPEN_EXISTING,
      WINDOWS_FILE_ATTRIBUTE_NORMAL,
      null,
    );
    if (raw === null || raw === undefined || raw === 0) {
      const code = api.GetLastError();
      if (code === 2) return false; // ERROR_FILE_NOT_FOUND
      throw lockError(`unable to open P5 maintenance lock file (win32 error ${code})`);
    }
    handle = { platform: 'win32', handle: raw };
  } else {
    const flags = fsConstants.O_RDWR | (fsConstants.O_NOFOLLOW ?? 0);
    let fh;
    try {
      fh = await open(lockPath, flags);
    } catch (error) {
      if (error?.code === 'ENOENT') return false;
      if (error?.code === 'ELOOP') throw lockError('P5 maintenance lock path is a symbolic link');
      throw lockError(`unable to open P5 maintenance lock file: ${error?.message ?? String(error)}`);
    }
    try {
      await validatePosixLockFile(fh);
    } catch (error) {
      await fh.close().catch(() => {});
      throw error;
    }
    handle = { platform: 'posix', fh, fd: fh.fd };
  }
  try {
    const result = await tryKernelLock(handle, api);
    if (result.acquired) {
      await unlockKernelHandle(handle, api, result);
      return false;
    }
    await closeLockHandle(handle, api);
    return true;
  } catch (error) {
    await closeLockHandle(handle, api);
    throw error;
  }
}
