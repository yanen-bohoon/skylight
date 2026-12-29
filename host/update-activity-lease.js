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
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

export const UPDATE_ACTIVITY_DIR_NAME = 'update';
export const UPDATE_ACTIVITY_LEASE_FILE = 'activity-lease.json';
export const UPDATE_HOST_ACTIVE_FILE = 'host-hardware-active.json';
export const UPDATE_LEASE_LOCK_SUFFIX = '.lock';
export const UPDATE_LEASE_STALE_LOCK_MS = 5_000;
const UPDATE_LEASE_STATES = new Set(['applying', 'rolling-back', 'recovering']);
const LOCK_OWNER_PREFIX = 'owner-';
const LOCK_OWNER_SUFFIX = '.json';
// 严格匹配 randomUUID() 产出的 RFC 4122 v4 UUID（版本位 4、变体位 8/9/a/b）。
const STAGE_TOKEN_RE = /^([1-9]\d*)-([1-9]\d*)-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;
const MAX_STAGE_OWNER_BYTES = 4096;
const MAX_LOCK_ENTRY_BYTES = 64 * 1024;
const WIN_DELETE = 0x00010000;
const WIN_FILE_READ_DATA = 0x00000001;
const WIN_FILE_READ_ATTRIBUTES = 0x00000080;
const WIN_SYNCHRONIZE = 0x00100000;
const WIN_SHARE_RW = 0x00000003;
const WIN_SHARE_RWD = 0x00000007;
const WIN_OPEN_EXISTING = 3;
const WIN_FLAG_OPEN_REPARSE_POINT = 0x00200000;
const WIN_FLAG_BACKUP_SEMANTICS = 0x02000000;
const WIN_ATTR_DIRECTORY = 0x00000010;
const WIN_ATTR_REPARSE_POINT = 0x00000400;
const WIN_FILE_DISPOSITION_INFO = 4;
const WIN_ERROR_FILE_NOT_FOUND = 2;
const WIN_ERROR_PATH_NOT_FOUND = 3;
const WIN_EPOCH_DIFF_MS = 11644473600000n;
const WIN_INVALID_HANDLE_ADDR = process.arch === 'ia32' ? 0xffffffffn : 0xffffffffffffffffn;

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

function sameHandleIdentity(expected, actual) {
  if (!expected || !actual) return false;
  if (expected.vol !== actual.vol) return false;
  return expected.fileIndex === 0n || expected.fileIndex === actual.fileIndex;
}

let cachedHandleFs = null;
let cachedHandleFsLoaded = false;

/**
 * 同步懒加载 OS 无跟随句柄删除原语：
 * - Windows：kernel32 CreateFileW(FILE_FLAG_OPEN_REPARSE_POINT) + GetFileInformationByHandle +
 *   GetFinalPathNameByHandleW + ReadFile + SetFileInformationByHandle(FileDispositionInfo)；
 * - POSIX：libc open/openat(O_DIRECTORY|O_NOFOLLOW) + fstat + read + unlinkat(dirfd)。
 * 不可用时返回 null（调用方 fail-closed，不退回到可变路径 unlinkSync）。
 */
function loadHandleFs() {
  if (cachedHandleFsLoaded) return cachedHandleFs;
  cachedHandleFsLoaded = true;
  let koffi;
  try {
    const req = createRequire(import.meta.url);
    const mod = req('koffi');
    koffi = mod?.default ?? mod;
  } catch {
    cachedHandleFs = null;
    return null;
  }
  if (!koffi || typeof koffi.load !== 'function') {
    cachedHandleFs = null;
    return null;
  }
  if (process.platform === 'win32') {
    const kernel32 = koffi.load('kernel32.dll');
    const fn = (ret, name, types) => kernel32.func('__stdcall', name, ret, types);
    const CreateFileW = fn('void*', 'CreateFileW', ['str16', 'uint32', 'uint32', 'void*', 'uint32', 'uint32', 'void*']);
    const ReadFile = fn('bool', 'ReadFile', ['void*', 'uint8*', 'uint32', 'uint32*', 'void*']);
    const CloseHandle = fn('bool', 'CloseHandle', ['void*']);
    const GetLastError = fn('uint32', 'GetLastError', []);
    const GetFileInformationByHandle = fn('bool', 'GetFileInformationByHandle', ['void*', 'uint8*']);
    const GetFinalPathNameByHandleW = fn('uint32', 'GetFinalPathNameByHandleW', ['void*', 'uint16*', 'uint32', 'uint32']);
    const SetFileInformationByHandle = fn('bool', 'SetFileInformationByHandle', ['void*', 'int', 'uint8*', 'uint32']);

    const isInvalidHandle = (handle) => {
      if (handle === null || handle === undefined) return true;
      const addr = BigInt(koffi.address(handle));
      return addr === 0n || addr === WIN_INVALID_HANDLE_ADDR;
    };

    const getHandleInfo = (handle) => {
      const buf = new Uint8Array(52);
      if (!GetFileInformationByHandle(handle, buf)) return null;
      const dv = new DataView(buf.buffer);
      const attrs = dv.getUint32(0, true);
      const ftLow = BigInt(dv.getUint32(20, true));
      const ftHigh = BigInt(dv.getUint32(24, true));
      const mtimeMs = Number(((ftHigh << 32n) | ftLow) / 10000n - WIN_EPOCH_DIFF_MS);
      const vol = BigInt(dv.getUint32(28, true));
      const size = (BigInt(dv.getUint32(32, true)) << 32n) | BigInt(dv.getUint32(36, true));
      const fileIndex = (BigInt(dv.getUint32(44, true)) << 32n) | BigInt(dv.getUint32(48, true));
      return { attrs, mtimeMs, vol, size, fileIndex };
    };

    const getFinalPath = (handle) => {
      let buf = new Uint16Array(512);
      let len = GetFinalPathNameByHandleW(handle, buf, buf.length, 0);
      if (len === 0) return null;
      if (len >= buf.length) {
        buf = new Uint16Array(len + 1);
        len = GetFinalPathNameByHandleW(handle, buf, buf.length, 0);
        if (len === 0 || len >= buf.length) return null;
      }
      return Buffer.from(buf.buffer, 0, len * 2).toString('utf16le');
    };

    const readHandleUtf8 = (handle, maxBytes) => {
      const chunks = [];
      let total = 0;
      const chunk = new Uint8Array(Math.min(maxBytes + 1, 8192));
      const bytesRead = new Uint32Array(1);
      for (;;) {
        const remaining = maxBytes + 1 - total;
        if (remaining <= 0) return null;
        const toRead = Math.min(chunk.length, remaining);
        if (!ReadFile(handle, chunk, toRead, bytesRead, null)) return null;
        const n = bytesRead[0];
        if (n === 0) break;
        total += n;
        if (total > maxBytes) return null;
        chunks.push(Buffer.from(chunk.subarray(0, n)));
      }
      return Buffer.concat(chunks).toString('utf8');
    };

    const setDeleteDisposition = (handle) => SetFileInformationByHandle(
      handle,
      WIN_FILE_DISPOSITION_INFO,
      new Uint8Array([1]),
      1,
    );

    const openPinnedDir = (parentReal, dirPath, expectedName, { shareDelete = false, expectedIdentity = null } = {}) => {
      const share = shareDelete ? WIN_SHARE_RWD : WIN_SHARE_RW;
      const access = WIN_DELETE | WIN_FILE_READ_ATTRIBUTES | WIN_SYNCHRONIZE;
      const flags = WIN_FLAG_BACKUP_SEMANTICS | WIN_FLAG_OPEN_REPARSE_POINT;
      const handle = CreateFileW(dirPath, access, share, null, WIN_OPEN_EXISTING, flags, null);
      if (isInvalidHandle(handle)) {
        const err = GetLastError();
        return { ok: false, notFound: err === WIN_ERROR_FILE_NOT_FOUND || err === WIN_ERROR_PATH_NOT_FOUND };
      }
      const close = () => {
        try { CloseHandle(handle); } catch { /* ignore */ }
      };
      const info = getHandleInfo(handle);
      if (info === null
        || (info.attrs & WIN_ATTR_REPARSE_POINT) !== 0
        || (info.attrs & WIN_ATTR_DIRECTORY) === 0) {
        close();
        return { ok: false, notFound: false };
      }
      if (expectedIdentity !== null && !sameHandleIdentity(expectedIdentity, info)) {
        close();
        return { ok: false, notFound: false };
      }
      const finalPath = getFinalPath(handle);
      const expectedDirPath = path.join(parentReal, expectedName);
      if (finalPath === null || normalizeRealPath(finalPath) !== normalizeRealPath(expectedDirPath)) {
        close();
        return { ok: false, notFound: false };
      }
      return {
        ok: true,
        handle,
        info,
        finalPath,
        expectedDirPath,
        close,
      };
    };

    const verifyPinnedDirAtPath = (pinnedDir) => {
      const currentFinal = getFinalPath(pinnedDir.handle);
      if (currentFinal === null) return false;
      return normalizeRealPath(currentFinal) === normalizeRealPath(pinnedDir.expectedDirPath);
    };

    const inspectAndDeleteChildFile = (pinnedDir, fileName, { maxBytes = MAX_LOCK_ENTRY_BYTES, shareDelete = false, shouldDelete }) => {
      if (!verifyPinnedDirAtPath(pinnedDir)) return { ok: false, notFound: false, deleted: false };
      const childPath = path.join(pinnedDir.expectedDirPath, fileName);
      const share = shareDelete ? WIN_SHARE_RWD : WIN_SHARE_RW;
      const access = WIN_DELETE | WIN_FILE_READ_DATA | WIN_FILE_READ_ATTRIBUTES | WIN_SYNCHRONIZE;
      const handle = CreateFileW(childPath, access, share, null, WIN_OPEN_EXISTING, WIN_FLAG_OPEN_REPARSE_POINT, null);
      if (isInvalidHandle(handle)) {
        const err = GetLastError();
        return { ok: false, notFound: err === WIN_ERROR_FILE_NOT_FOUND || err === WIN_ERROR_PATH_NOT_FOUND, deleted: false };
      }
      try {
        if (!verifyPinnedDirAtPath(pinnedDir)) return { ok: false, notFound: false, deleted: false };
        const info = getHandleInfo(handle);
        if (info === null
          || (info.attrs & WIN_ATTR_REPARSE_POINT) !== 0
          || (info.attrs & WIN_ATTR_DIRECTORY) !== 0) {
          return { ok: false, notFound: false, deleted: false };
        }
        const finalPath = getFinalPath(handle);
        const expectedFilePath = path.join(pinnedDir.finalPath, fileName);
        if (finalPath === null || normalizeRealPath(finalPath) !== normalizeRealPath(expectedFilePath)) {
          return { ok: false, notFound: false, deleted: false };
        }
        if (info.size > BigInt(maxBytes)) {
          return { ok: false, notFound: false, deleted: false };
        }
        const text = readHandleUtf8(handle, maxBytes);
        if (text === null) return { ok: false, notFound: false, deleted: false };
        if (typeof shouldDelete === 'function' && shouldDelete({ text, info }) !== true) {
          return { ok: true, notFound: false, deleted: false };
        }
        if (!verifyPinnedDirAtPath(pinnedDir)) return { ok: false, notFound: false, deleted: false };
        const deleted = Boolean(setDeleteDisposition(handle));
        return { ok: true, notFound: false, deleted };
      } finally {
        try { CloseHandle(handle); } catch { /* ignore */ }
      }
    };

    const deletePinnedDir = (pinnedDir) => {
      if (!verifyPinnedDirAtPath(pinnedDir)) return false;
      return Boolean(setDeleteDisposition(pinnedDir.handle));
    };

    cachedHandleFs = { openPinnedDir, inspectAndDeleteChildFile, deletePinnedDir };
    return cachedHandleFs;
  }

  if (process.platform === 'linux' || process.platform === 'darwin') {
    const libName = process.platform === 'darwin' ? 'libSystem.B.dylib' : 'libc.so.6';
    const libc = koffi.load(libName);
    const cOpen = libc.func('int open(const char *path, int oflag)');
    const cOpenAt = libc.func('int openat(int dirfd, const char *path, int oflag)');
    const cUnlinkAt = libc.func('int unlinkat(int dirfd, const char *path, int flag)');
    const AT_REMOVEDIR = process.platform === 'darwin' ? 0x80 : 0x200;
    const O_DIR_NOFOLLOW = (fsConstants.O_RDONLY ?? 0)
      | (fsConstants.O_DIRECTORY ?? 0)
      | (fsConstants.O_NOFOLLOW ?? 0)
      | (fsConstants.O_CLOEXEC ?? 0);
    const O_FILE_NOFOLLOW = (fsConstants.O_RDONLY ?? 0)
      | (fsConstants.O_NOFOLLOW ?? 0)
      | (fsConstants.O_CLOEXEC ?? 0);
    const ENOENT_ERRNO = Number(koffi.os?.errno?.ENOENT ?? 2);

    const openPinnedDir = (parentReal, _dirPath, expectedName, { expectedIdentity = null } = {}) => {
      const parentFd = cOpen(parentReal, (fsConstants.O_RDONLY ?? 0) | (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_CLOEXEC ?? 0));
      if (parentFd < 0) return { ok: false, notFound: koffi.errno() === ENOENT_ERRNO };
      const dirFd = cOpenAt(parentFd, expectedName, O_DIR_NOFOLLOW);
      if (dirFd < 0) {
        const notFound = koffi.errno() === ENOENT_ERRNO;
        try { closeSync(parentFd); } catch { /* ignore */ }
        return { ok: false, notFound };
      }
      const close = () => {
        try { closeSync(dirFd); } catch { /* ignore */ }
        try { closeSync(parentFd); } catch { /* ignore */ }
      };
      let st;
      try {
        st = fstatSync(dirFd, { bigint: true });
      } catch {
        close();
        return { ok: false, notFound: false };
      }
      if (!st.isDirectory()) {
        close();
        return { ok: false, notFound: false };
      }
      const info = { vol: st.dev, fileIndex: st.ino, mtimeMs: Number(st.mtimeMs), size: st.size };
      if (expectedIdentity !== null && !sameHandleIdentity(expectedIdentity, info)) {
        close();
        return { ok: false, notFound: false };
      }
      return {
        ok: true,
        parentFd,
        dirFd,
        expectedName,
        info,
        finalPath: path.join(parentReal, expectedName),
        expectedDirPath: path.join(parentReal, expectedName),
        close,
      };
    };

    const inspectAndDeleteChildFile = (pinnedDir, fileName, { maxBytes = MAX_LOCK_ENTRY_BYTES, shouldDelete }) => {
      const childFd = cOpenAt(pinnedDir.dirFd, fileName, O_FILE_NOFOLLOW);
      if (childFd < 0) {
        return { ok: false, notFound: koffi.errno() === ENOENT_ERRNO, deleted: false };
      }
      try {
        const st = fstatSync(childFd, { bigint: true });
        if (!st.isFile() || st.size > BigInt(maxBytes)) {
          return { ok: false, notFound: false, deleted: false };
        }
        const info = { vol: st.dev, fileIndex: st.ino, mtimeMs: Number(st.mtimeMs), size: st.size };
        const buf = Buffer.alloc(Number(st.size));
        let offset = 0;
        while (offset < buf.length) {
          const n = readSync(childFd, buf, offset, buf.length - offset, offset);
          if (n <= 0) break;
          offset += n;
        }
        const text = buf.subarray(0, offset).toString('utf8');
        if (typeof shouldDelete === 'function' && shouldDelete({ text, info }) !== true) {
          return { ok: true, notFound: false, deleted: false };
        }
      } catch {
        return { ok: false, notFound: false, deleted: false };
      } finally {
        try { closeSync(childFd); } catch { /* ignore */ }
      }
      const deleted = cUnlinkAt(pinnedDir.dirFd, fileName, 0) === 0;
      return { ok: true, notFound: false, deleted };
    };

    const deletePinnedDir = (pinnedDir) => {
      const checkFd = cOpenAt(pinnedDir.parentFd, pinnedDir.expectedName, O_DIR_NOFOLLOW);
      if (checkFd < 0) return false;
      try {
        const st = fstatSync(checkFd, { bigint: true });
        if (!st.isDirectory() || !sameHandleIdentity(pinnedDir.info, { vol: st.dev, fileIndex: st.ino })) {
          return false;
        }
      } catch {
        return false;
      } finally {
        try { closeSync(checkFd); } catch { /* ignore */ }
      }
      return cUnlinkAt(pinnedDir.parentFd, pinnedDir.expectedName, AT_REMOVEDIR) === 0;
    };

    cachedHandleFs = { openPinnedDir, inspectAndDeleteChildFile, deletePinnedDir };
    return cachedHandleFs;
  }

  cachedHandleFs = null;
  return null;
}

function captureDirIdentity(parentReal, dirPath, expectedName) {
  const handleFs = loadHandleFs();
  if (handleFs !== null) {
    const opened = handleFs.openPinnedDir(parentReal, dirPath, expectedName, { shareDelete: true });
    if (!opened.ok) return null;
    const identity = { vol: opened.info.vol, fileIndex: opened.info.fileIndex };
    opened.close();
    return identity;
  }
  try {
    const st = lstatSync(dirPath, { bigint: true });
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    return { vol: st.dev, fileIndex: st.ino };
  } catch {
    return null;
  }
}

function tryEvictStaleLock(lockDir, aliveCheck) {
  const handleFs = loadHandleFs();
  if (handleFs === null) return false;
  let parentReal;
  try {
    parentReal = realpathNative(path.dirname(lockDir));
  } catch {
    return false;
  }
  const lockDirName = path.basename(lockDir);
  // 允许存活持有者并发释放，因此用 shareDelete:true；所有子项读删与目录删除均基于无跟随句柄与最终路径校验。
  const opened = handleFs.openPinnedDir(parentReal, lockDir, lockDirName, { shareDelete: true });
  if (!opened.ok) return opened.notFound;
  try {
    let entries;
    try {
      entries = readdirSync(lockDir);
    } catch (error) {
      return error?.code === 'ENOENT';
    }
    if (entries.length === 0) {
      if (Date.now() - opened.info.mtimeMs <= UPDATE_LEASE_STALE_LOCK_MS) return false;
      return handleFs.deletePinnedDir(opened);
    }
    let evictedAny = false;
    for (const entry of entries) {
      let liveOwner = false;
      const isOwnerFile = entry.startsWith(LOCK_OWNER_PREFIX) && entry.endsWith(LOCK_OWNER_SUFFIX);
      const res = handleFs.inspectAndDeleteChildFile(opened, entry, {
        maxBytes: MAX_LOCK_ENTRY_BYTES,
        shareDelete: true,
        shouldDelete: ({ text, info }) => {
          if (isOwnerFile) {
            let parsed = null;
            try {
              parsed = JSON.parse(text);
            } catch {
              parsed = null;
            }
            const holderPid = parsed !== null && typeof parsed === 'object' ? validPid(parsed.pid) : null;
            if (holderPid !== null) {
              if (!isConfirmedDead(holderPid, aliveCheck)) {
                liveOwner = true;
                return false;
              }
              return true;
            }
          }
          return Date.now() - info.mtimeMs > UPDATE_LEASE_STALE_LOCK_MS;
        },
      });
      if (liveOwner) return false;
      if (res.deleted) evictedAny = true;
      else if (!res.notFound && !res.ok) return false;
    }
    if (!evictedAny) return false;
    return handleFs.deletePinnedDir(opened);
  } finally {
    opened.close();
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
  const handleFs = loadHandleFs();
  if (handleFs === null) return;
  let parentReal;
  try {
    parentReal = realpathNative(path.dirname(lock.lockDir));
  } catch {
    return;
  }
  const opened = handleFs.openPinnedDir(parentReal, lock.lockDir, path.basename(lock.lockDir), {
    shareDelete: true,
    expectedIdentity: lock.identity,
  });
  if (!opened.ok) return;
  try {
    handleFs.inspectAndDeleteChildFile(opened, lock.ownerName, {
      maxBytes: MAX_STAGE_OWNER_BYTES,
      shareDelete: true,
      shouldDelete: ({ text }) => {
        try {
          const parsed = JSON.parse(text);
          return parsed !== null
            && typeof parsed === 'object'
            && parsed.lockToken === lock.lockToken
            && parsed.pid === process.pid;
        } catch {
          return false;
        }
      },
    });
    handleFs.deletePinnedDir(opened);
  } finally {
    opened.close();
  }
}

function cleanupStagedLockDir(lockParent, stagedDir, stagedDirName, ownerName, lockToken, expectedIdentity) {
  const handleFs = loadHandleFs();
  if (handleFs === null || expectedIdentity === null) return;
  let parentReal;
  try {
    parentReal = realpathNative(lockParent);
  } catch {
    return;
  }
  const opened = handleFs.openPinnedDir(parentReal, stagedDir, stagedDirName, {
    shareDelete: false,
    expectedIdentity,
  });
  if (!opened.ok) return;
  try {
    handleFs.inspectAndDeleteChildFile(opened, ownerName, {
      maxBytes: MAX_STAGE_OWNER_BYTES,
      shareDelete: false,
      shouldDelete: ({ text }) => {
        if (text.trim() === '') return true;
        try {
          const parsed = JSON.parse(text);
          return parsed !== null
            && typeof parsed === 'object'
            && parsed.lockToken === lockToken
            && parsed.pid === process.pid;
        } catch {
          return true;
        }
      },
    });
    handleFs.deletePinnedDir(opened);
  } finally {
    opened.close();
  }
}

function parseStageDirToken(entry, stagePrefix) {
  const token = entry.slice(stagePrefix.length);
  const match = STAGE_TOKEN_RE.exec(token);
  if (match === null) return null;
  const pid = validPid(Number(match[1]));
  if (pid === null) return null;
  return { token, pid, expectedOwnerName: `${LOCK_OWNER_PREFIX}${token}${LOCK_OWNER_SUFFIX}` };
}

/**
 * 清理发布前异常退出遗留的过期私有 stage 目录：
 * - 通过无跟随目录句柄（Windows FILE_FLAG_OPEN_REPARSE_POINT 且不共享 DELETE；POSIX O_DIRECTORY|O_NOFOLLOW）锁定目标，
 *   并在句柄上直接核验非重解析点、最终路径为 lockParent 直接子目录与目录 mtime 年龄；
 * - 只接受精确匹配 v4 UUID 的 stage-<pid>-<seq>-<uuid> 目录，且目录内只能有 0 个或恰好 1 个同名 owner-<token>.json 普通文件；
 * - 子文件通过无跟随句柄读取并原句柄设删除位（或 POSIX unlinkat(dirfd)），无可变路径 unlink 与目录回迁。
 */
function sweepStaleStagedLockDirs(lockParent, stagePrefix, aliveCheck, ownStagedDir) {
  const handleFs = loadHandleFs();
  if (handleFs === null) return;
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

    const opened = handleFs.openPinnedDir(parentReal, full, entry, { shareDelete: false });
    if (!opened.ok) continue;
    try {
      if (now - opened.info.mtimeMs <= UPDATE_LEASE_STALE_LOCK_MS) continue;
      let innerEntries;
      try {
        innerEntries = readdirSync(full);
      } catch {
        continue;
      }
      if (innerEntries.length > 1) continue;
      if (innerEntries.length === 1) {
        if (innerEntries[0] !== parsedStage.expectedOwnerName) continue;
        const delFile = handleFs.inspectAndDeleteChildFile(opened, parsedStage.expectedOwnerName, {
          maxBytes: MAX_STAGE_OWNER_BYTES,
          shareDelete: false,
          shouldDelete: ({ text }) => {
            if (text.trim() === '') return true;
            let parsed;
            try {
              parsed = JSON.parse(text);
            } catch {
              return true;
            }
            if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
            const innerPid = validPid(parsed.pid);
            if (innerPid !== null && !isConfirmedDead(innerPid, aliveCheck)) return false;
            if (typeof parsed.lockToken === 'string' && parsed.lockToken !== parsedStage.token) return false;
            return true;
          },
        });
        if (!delFile.deleted && !delFile.notFound) continue;
      }
      handleFs.deletePinnedDir(opened);
    } finally {
      opened.close();
    }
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
  const stagedDirName = `${stagePrefix}${lockToken}`;
  const stagedDir = path.join(lockParent, stagedDirName);
  const stagedOwnerFile = path.join(stagedDir, ownerName);
  sweepStaleStagedLockDirs(lockParent, stagePrefix, aliveCheck, stagedDir);

  // 先在私有暂存目录内完整落盘所有者标记，再原子 rename 发布到 lockDir：
  // 锁目录对外可见的瞬间已带存活所有者身份，消除 mkdir -> owner 落盘之间的空目录回收窗口。
  mkdirSync(stagedDir);
  let stagedIdentity = null;
  try {
    stagedIdentity = captureDirIdentity(realpathNative(lockParent), stagedDir, stagedDirName);
  } catch {
    stagedIdentity = null;
  }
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
      const lockIdentity = stagedIdentity ?? captureDirIdentity(realpathNative(lockParent), lockDir, lockDirName);
      const lock = {
        lockDir,
        lockToken,
        ownerName,
        ownerFile: path.join(lockDir, ownerName),
        dev: lockStat.dev,
        ino: lockStat.ino,
        identity: lockIdentity,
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
    if (!published) {
      cleanupStagedLockDir(lockParent, stagedDir, stagedDirName, ownerName, lockToken, stagedIdentity);
    }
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
