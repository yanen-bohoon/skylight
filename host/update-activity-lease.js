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
const WIN_GENERIC_WRITE = 0x40000000;
const WIN_DELETE = 0x00010000;
const WIN_FILE_READ_DATA = 0x00000001;
const WIN_FILE_LIST_DIRECTORY = 0x00000001;
const WIN_FILE_READ_ATTRIBUTES = 0x00000080;
const WIN_SYNCHRONIZE = 0x00100000;
const WIN_SHARE_RW = 0x00000003;
const WIN_SHARE_RWD = 0x00000007;
const WIN_CREATE_NEW = 1;
const WIN_OPEN_EXISTING = 3;
const WIN_FLAG_OPEN_REPARSE_POINT = 0x00200000;
const WIN_FLAG_BACKUP_SEMANTICS = 0x02000000;
const WIN_ATTR_DIRECTORY = 0x00000010;
const WIN_ATTR_REPARSE_POINT = 0x00000400;
const WIN_FILE_DISPOSITION_INFO = 4;
const WIN_FILE_DISPOSITION_INFO_EX = 21;
const WIN_FILE_DISPOSITION_POSIX_DELETE = 0x00000003;
const WIN_ERROR_INVALID_FUNCTION = 1;
const WIN_ERROR_FILE_NOT_FOUND = 2;
const WIN_ERROR_PATH_NOT_FOUND = 3;
const WIN_ERROR_ACCESS_DENIED = 5;
const WIN_ERROR_SHARING_VIOLATION = 32;
const WIN_ERROR_LOCK_VIOLATION = 33;
const WIN_ERROR_NOT_SUPPORTED = 50;
const WIN_ERROR_INVALID_PARAMETER = 87;
const WIN_ERROR_DIR_NOT_EMPTY = 145;
const WIN_EPOCH_DIFF_MS = 11644473600000n;
const WIN_INVALID_HANDLE_ADDR = process.arch === 'ia32' ? 0xffffffffn : 0xffffffffffffffffn;
const RELEASE_LOCK_RETRY_MS = 500;

let tokenSequence = 0;
const inProcessHandedOffOwners = new Set();
// 本进程已完成操作但释放未确认、且当次复核读失败无法确认归属的 ownerId 及其原始身份快照；
// 仅当后续读取到可解析租约且快照中的 ownerId/pid/target/startedAt 均与原始取得时一致时才允许按交接遗留清理。
const inProcessPendingReleaseOwners = new Map();
// 本进程已提交但释放未删净或发布残留的锁目录：严格绑定父目录与锁目录 dev/ino、目录项与 owner 身份，
// 仅在后续取锁前全部精确匹配时才恢复清理或隔离，绝不触碰另一进程的新活动锁。
const inProcessAbandonedLocks = new Map();

function abandonedLockKey(lockDirPath) {
  return normalizeRealPath(path.resolve(String(lockDirPath)));
}

function isLockOwnerFileName(entry) {
  return typeof entry === 'string'
    && entry.startsWith(LOCK_OWNER_PREFIX)
    && entry.endsWith(LOCK_OWNER_SUFFIX);
}

function isValidOwnerJsonForLock(text, lockToken, expectedPid = process.pid) {
  if (typeof text !== 'string' || typeof lockToken !== 'string' || lockToken === '') return false;
  try {
    const parsed = JSON.parse(text);
    return parsed !== null
      && typeof parsed === 'object'
      && !Array.isArray(parsed)
      && parsed.lockToken === lockToken
      && parsed.pid === expectedPid;
  } catch {
    return false;
  }
}

function hasLiveForeignOwnerJson(text, aliveCheck = isProcessAlive) {
  if (typeof text !== 'string') return false;
  try {
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const holderPid = validPid(parsed.pid);
    if (holderPid === null || holderPid === process.pid) return false;
    return !isConfirmedDead(holderPid, aliveCheck);
  } catch {
    return false;
  }
}

function sameSortedEntries(expected, actual) {
  if (!Array.isArray(expected) || !Array.isArray(actual)) return false;
  if (expected.length !== actual.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    if (expected[i] !== actual[i]) return false;
  }
  return true;
}

function snapshotResidualEntry(handleFs, opened, entryName, aliveCheck) {
  const fileRes = handleFs.inspectChildFileNoFollow(opened, entryName, { maxBytes: MAX_LOCK_ENTRY_BYTES });
  if (fileRes.ok) {
    if (!sameStrictHandleIdentity(fileRes.identity, fileRes.identity)) {
      return { ok: false, reason: 'entry-identity-degenerate' };
    }
    if (isLockOwnerFileName(entryName) && hasLiveForeignOwnerJson(fileRes.text, aliveCheck)) {
      return { ok: false, reason: 'live-foreign-owner' };
    }
    return {
      ok: true,
      snapshot: {
        name: entryName,
        kind: 'file',
        identity: fileRes.identity,
        text: fileRes.text,
      },
    };
  }
  if (!fileRes.notRegularFile) {
    return { ok: false, reason: fileRes.reason ?? 'entry-inspect-failed' };
  }
  try {
    const st = lstatSync(path.join(opened.expectedDirPath, entryName), { bigint: true });
    if (!handleFs.verifyPinnedDirAtPath(opened)) return { ok: false, reason: 'dir-moved' };
    if (st.ino === 0n) return { ok: false, reason: 'entry-identity-degenerate' };
    if (st.isSymbolicLink()) {
      return { ok: true, snapshot: { name: entryName, kind: 'symlink', dev: st.dev, ino: st.ino } };
    }
    if (st.isDirectory()) {
      return { ok: true, snapshot: { name: entryName, kind: 'dir', dev: st.dev, ino: st.ino } };
    }
    return { ok: false, reason: 'unsupported-entry' };
  } catch {
    return { ok: false, reason: 'entry-stat-failed' };
  }
}

function verifyResidualEntrySnapshot(handleFs, opened, snapshot, aliveCheck) {
  if (snapshot.kind === 'file') {
    const fileRes = handleFs.inspectChildFileNoFollow(opened, snapshot.name, { maxBytes: MAX_LOCK_ENTRY_BYTES });
    if (!fileRes.ok) return { ok: false, transientBusy: fileRes.transientBusy === true };
    if (!sameStrictHandleIdentity(snapshot.identity, fileRes.identity)) return { ok: false, transientBusy: false };
    if (fileRes.text !== snapshot.text) return { ok: false, transientBusy: false };
    if (isLockOwnerFileName(snapshot.name) && hasLiveForeignOwnerJson(fileRes.text, aliveCheck)) {
      return { ok: false, transientBusy: false };
    }
    return { ok: true, transientBusy: false };
  }
  if (snapshot.kind === 'dir' || snapshot.kind === 'symlink') {
    try {
      const st = lstatSync(path.join(opened.expectedDirPath, snapshot.name), { bigint: true });
      if (!handleFs.verifyPinnedDirAtPath(opened)) return { ok: false, transientBusy: false };
      if (st.dev !== snapshot.dev || st.ino !== snapshot.ino || snapshot.ino === 0n) {
        return { ok: false, transientBusy: false };
      }
      if (snapshot.kind === 'dir' && (st.isSymbolicLink() || !st.isDirectory())) {
        return { ok: false, transientBusy: false };
      }
      if (snapshot.kind === 'symlink' && !st.isSymbolicLink()) {
        return { ok: false, transientBusy: false };
      }
      return { ok: true, transientBusy: false };
    } catch {
      return { ok: false, transientBusy: false };
    }
  }
  return { ok: false, transientBusy: false };
}

function registerAbandonedLock(
  handleFs,
  pinnedParent,
  lock,
  reason,
  { source = 'release-failed', ownerDeletedBySelf = false, aliveCheck = isProcessAlive } = {},
) {
  if (!handleFs || !pinnedParent || !lock || !lock.lockDirName || !lock.ownerName || !lock.lockToken) return false;
  if (!handleFs.verifyPinnedParent(pinnedParent)) return false;
  if (!sameStrictHandleIdentity(pinnedParent.identity, pinnedParent.identity)) return false;
  if (!sameStrictHandleIdentity(lock.identity, lock.identity)) return false;

  const lockDir = path.join(pinnedParent.finalPath, lock.lockDirName);
  const opened = handleFs.openPinnedDir(pinnedParent, lockDir, lock.lockDirName, {
    shareDelete: true,
    expectedIdentity: lock.identity,
    strictIdentity: true,
  });
  if (!opened.ok) return false;
  try {
    if (!handleFs.verifyPinnedParent(pinnedParent) || !handleFs.verifyPinnedDirAtPath(opened)) return false;
    if (!sameStrictHandleIdentity(lock.identity, opened.identity)) return false;
    let entries;
    try {
      entries = readdirSync(opened.expectedDirPath).sort();
    } catch {
      return false;
    }

    const ownerPresent = entries.includes(lock.ownerName);
    let mode = null;
    let ownerFileIdentity = null;
    let ownerSnapshot = null;
    const extraSnapshots = [];

    if (ownerPresent) {
      const ownerRes = handleFs.inspectChildFileNoFollow(opened, lock.ownerName, { maxBytes: MAX_STAGE_OWNER_BYTES });
      if (source === 'release-failed') {
        if (ownerRes.ok) {
          if (!sameStrictHandleIdentity(ownerRes.identity, ownerRes.identity)) return false;
          if (!isValidOwnerJsonForLock(ownerRes.text, lock.lockToken, process.pid)) return false;
          ownerFileIdentity = ownerRes.identity;
        } else if (!ownerRes.transientBusy) {
          return false;
        }
        mode = 'owned';
      } else if (source === 'publish-lost') {
        if (!ownerRes.ok || !sameStrictHandleIdentity(ownerRes.identity, ownerRes.identity)) return false;
        if (hasLiveForeignOwnerJson(ownerRes.text, aliveCheck)) return false;
        if (isValidOwnerJsonForLock(ownerRes.text, lock.lockToken, process.pid)) {
          ownerFileIdentity = ownerRes.identity;
          mode = 'owned';
        } else {
          ownerSnapshot = {
            name: lock.ownerName,
            kind: 'file',
            identity: ownerRes.identity,
            text: ownerRes.text,
          };
          mode = 'publish-owner-mismatch';
        }
      } else {
        return false;
      }
    } else if (ownerDeletedBySelf) {
      mode = 'owner-deleted-residual';
    } else {
      return false;
    }

    for (const entry of entries) {
      if (entry === lock.ownerName) continue;
      const snap = snapshotResidualEntry(handleFs, opened, entry, aliveCheck);
      if (!snap.ok) return false;
      extraSnapshots.push(snap.snapshot);
    }

    inProcessAbandonedLocks.set(abandonedLockKey(lockDir), {
      mode,
      lockDir,
      lockDirName: lock.lockDirName,
      ownerName: lock.ownerName,
      lockToken: lock.lockToken,
      pid: process.pid,
      identity: opened.identity,
      parentIdentity: pinnedParent.identity,
      parentFinalPath: pinnedParent.finalPath,
      expectedEntries: entries,
      ownerFileIdentity,
      ownerSnapshot,
      extraSnapshots,
      reason: typeof reason === 'string' ? reason : (reason?.code ?? reason?.reason ?? null),
      recordedAt: Date.now(),
    });
    return true;
  } finally {
    opened.close();
  }
}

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

function stripExtendedWinPrefix(rawPath) {
  const value = String(rawPath);
  if (value.startsWith('\\\\?\\UNC\\')) return `\\\\${value.slice(8)}`;
  if (value.startsWith('\\\\?\\')) return value.slice(4);
  return value;
}

function normalizeRealPath(rawPath) {
  let value = stripExtendedWinPrefix(rawPath);
  const root = path.parse(value).root;
  if (value !== root) value = value.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function normalizeLeaseTarget(rawPath) {
  const value = stripExtendedWinPrefix(String(rawPath ?? '').trim());
  if (value === '') return '';
  let resolved = path.resolve(value);
  const root = path.parse(resolved).root;
  if (resolved !== root) resolved = resolved.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function leaseTargetsMatch(left, right, matcher = null) {
  if (typeof matcher === 'function') {
    try { return matcher(left, right) === true; } catch { return false; }
  }
  const a = normalizeLeaseTarget(left);
  const b = normalizeLeaseTarget(right);
  return a !== '' && a === b;
}

function patchMatchesHandoffRecord(record, patch) {
  if (patch === null || typeof patch !== 'object') return true;
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'handoff' || key === 'state' || key === 'ownerId' || key === 'pid') continue;
    if (record[key] !== value) return false;
  }
  return true;
}

/**
 * Win32 CreateFileW 调用统一恢复扩展长度前缀：getFinalPath 会剥掉 \\?\ 供 Node fs 与比较使用，
 * 若直接用普通路径调 CreateFileW，路径达到 MAX_PATH（259/260 边界）时会失败。
 * 已带 \\?\ 前缀原样返回；UNC 转为 \\?\UNC\...；盘符绝对路径转为 \\?\<drive>\...。
 */
function toWin32Path(rawPath) {
  const value = String(rawPath);
  if (value.startsWith('\\\\?\\') || value.startsWith('\\\\.\\')) return value;
  if (process.platform !== 'win32') return value;
  const normalized = path.win32.normalize(value);
  if (normalized.startsWith('\\\\')) return `\\\\?\\UNC\\${normalized.slice(2)}`;
  if (/^[A-Za-z]:[\\/]/.test(normalized)) return `\\\\?\\${normalized}`;
  const absolute = path.win32.resolve(value);
  if (absolute.startsWith('\\\\')) return `\\\\?\\UNC\\${absolute.slice(2)}`;
  return `\\\\?\\${absolute}`;
}

function sameHandleIdentity(expected, actual) {
  if (!expected || !actual) return false;
  if (expected.vol !== actual.vol) return false;
  return expected.fileIndex === 0n || expected.fileIndex === actual.fileIndex;
}

function sameStrictHandleIdentity(expected, actual) {
  if (!expected || !actual) return false;
  if (expected.vol !== actual.vol) return false;
  if (typeof expected.fileIndex !== 'bigint' || expected.fileIndex === 0n) return false;
  if (typeof actual.fileIndex !== 'bigint' || actual.fileIndex === 0n) return false;
  return expected.fileIndex === actual.fileIndex;
}

let cachedHandleFs = null;
let cachedHandleFsError = null;
let cachedHandleFsLoaded = false;

/**
 * 同步懒加载 OS 无跟随句柄原语：
 * - Windows：kernel32 CreateFileW(FILE_FLAG_OPEN_REPARSE_POINT) + GetFileInformationByHandle +
 *   GetFinalPathNameByHandleW + ReadFile/WriteFile + SetFileInformationByHandle(FileDispositionInfoEx/FileDispositionInfo)；
 * - POSIX：libc open/openat(O_DIRECTORY|O_NOFOLLOW) + fstat + read/write + unlinkat(dirfd)。
 * 任何初始化异常均完整捕获并缓存失败，调用方必须经 requireHandleFs() fail-closed，绝不退回半启用路径模式。
 */
function loadHandleFs() {
  if (cachedHandleFsLoaded) return cachedHandleFs;
  try {
    const req = createRequire(import.meta.url);
    const mod = req('koffi');
    const koffi = mod?.default ?? mod;
    if (!koffi || typeof koffi.load !== 'function') {
      throw new Error('koffi module is missing load()');
    }
    if (process.platform === 'win32') {
      const kernel32 = koffi.load('kernel32.dll');
      const fn = (ret, name, types) => kernel32.func('__stdcall', name, ret, types);
      const CreateFileW = fn('void*', 'CreateFileW', ['str16', 'uint32', 'uint32', 'void*', 'uint32', 'uint32', 'void*']);
      const ReadFile = fn('bool', 'ReadFile', ['void*', 'uint8*', 'uint32', 'uint32*', 'void*']);
      const WriteFile = fn('bool', 'WriteFile', ['void*', 'uint8*', 'uint32', 'uint32*', 'void*']);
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
        const nlink = dv.getUint32(40, true);
        const fileIndex = (BigInt(dv.getUint32(44, true)) << 32n) | BigInt(dv.getUint32(48, true));
        return { attrs, mtimeMs, vol, size, nlink, fileIndex };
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
        return stripExtendedWinPrefix(Buffer.from(buf.buffer, 0, len * 2).toString('utf16le'));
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

      const writeHandleAll = (handle, buffer) => {
        let offset = 0;
        const written = new Uint32Array(1);
        while (offset < buffer.length) {
          const slice = buffer.subarray(offset);
          if (!WriteFile(handle, slice, slice.length, written, null)) return false;
          const n = written[0];
          if (n === 0) return false;
          offset += n;
        }
        return true;
      };

      const setDeleteDisposition = (handle) => {
        // 优先使用 Windows 10+ FileDispositionInfoEx (DELETE | POSIX_SEMANTICS)：
        // 即使并发竞争者仍持有只读句柄，也会立即从父目录命名空间解除链接，防止留下空 lockDir。
        const posixBuf = new Uint8Array(4);
        new DataView(posixBuf.buffer).setUint32(0, WIN_FILE_DISPOSITION_POSIX_DELETE, true);
        if (SetFileInformationByHandle(handle, WIN_FILE_DISPOSITION_INFO_EX, posixBuf, 4)) {
          return { ok: true, errorCode: 0 };
        }
        const exErr = GetLastError();
        if (exErr === WIN_ERROR_INVALID_PARAMETER || exErr === WIN_ERROR_NOT_SUPPORTED || exErr === WIN_ERROR_INVALID_FUNCTION) {
          if (SetFileInformationByHandle(handle, WIN_FILE_DISPOSITION_INFO, new Uint8Array([1]), 1)) {
            return { ok: true, errorCode: 0 };
          }
          return { ok: false, errorCode: GetLastError() };
        }
        return { ok: false, errorCode: exErr };
      };

      const openPinnedParentDir = (parentPath) => {
        // FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE + WIN_SHARE_RW（不共享 DELETE）：
        // 多进程可同时打开父目录并在其下读写，但任何重命名/删除/替换为 junction 的行为都会被内核 EBUSY 阻断。
        const access = WIN_FILE_LIST_DIRECTORY | WIN_FILE_READ_ATTRIBUTES | WIN_SYNCHRONIZE;
        const flags = WIN_FLAG_BACKUP_SEMANTICS | WIN_FLAG_OPEN_REPARSE_POINT;
        const handle = CreateFileW(toWin32Path(parentPath), access, WIN_SHARE_RW, null, WIN_OPEN_EXISTING, flags, null);
        if (isInvalidHandle(handle)) {
          const err = GetLastError();
          return { ok: false, notFound: err === WIN_ERROR_FILE_NOT_FOUND || err === WIN_ERROR_PATH_NOT_FOUND, errorCode: err };
        }
        const close = () => {
          try { CloseHandle(handle); } catch { /* ignore */ }
        };
        const info = getHandleInfo(handle);
        if (info === null
          || (info.attrs & WIN_ATTR_REPARSE_POINT) !== 0
          || (info.attrs & WIN_ATTR_DIRECTORY) === 0) {
          close();
          return { ok: false, notFound: false, errorCode: 0 };
        }
        const finalPath = getFinalPath(handle);
        if (finalPath === null) {
          close();
          return { ok: false, notFound: false, errorCode: 0 };
        }
        return {
          ok: true,
          handle,
          info,
          identity: { vol: info.vol, fileIndex: info.fileIndex },
          finalPath,
          expectedDirPath: finalPath,
          requestedPath: parentPath,
          close,
        };
      };

      const verifyPinnedParent = (pinnedParent) => {
        if (!pinnedParent || !pinnedParent.handle) return false;
        const currentFinal = getFinalPath(pinnedParent.handle);
        if (currentFinal === null) return false;
        if (normalizeRealPath(currentFinal) !== normalizeRealPath(pinnedParent.finalPath)) return false;
        try {
          const st = lstatSync(pinnedParent.requestedPath, { bigint: true });
          if (st.isSymbolicLink() || !st.isDirectory()) return false;
          if (normalizeRealPath(realpathNative(pinnedParent.requestedPath)) !== normalizeRealPath(pinnedParent.finalPath)) {
            return false;
          }
        } catch {
          return false;
        }
        return true;
      };

      const openPinnedDir = (
        pinnedParent,
        dirPath,
        expectedName,
        { shareDelete = false, expectedIdentity = null, strictIdentity = false } = {},
      ) => {
        const parentReal = pinnedParent && pinnedParent.finalPath ? pinnedParent.finalPath : String(pinnedParent);
        const share = shareDelete ? WIN_SHARE_RWD : WIN_SHARE_RW;
        const access = WIN_DELETE | WIN_FILE_LIST_DIRECTORY | WIN_FILE_READ_ATTRIBUTES | WIN_SYNCHRONIZE;
        const flags = WIN_FLAG_BACKUP_SEMANTICS | WIN_FLAG_OPEN_REPARSE_POINT;
        const handle = CreateFileW(toWin32Path(dirPath), access, share, null, WIN_OPEN_EXISTING, flags, null);
        if (isInvalidHandle(handle)) {
          const err = GetLastError();
          const notFound = err === WIN_ERROR_FILE_NOT_FOUND || err === WIN_ERROR_PATH_NOT_FOUND;
          const transientBusy = err === WIN_ERROR_SHARING_VIOLATION
            || err === WIN_ERROR_LOCK_VIOLATION
            || err === WIN_ERROR_ACCESS_DENIED;
          return { ok: false, notFound, transientBusy, errorCode: err };
        }
        const close = () => {
          try { CloseHandle(handle); } catch { /* ignore */ }
        };
        const info = getHandleInfo(handle);
        if (info === null
          || (info.attrs & WIN_ATTR_REPARSE_POINT) !== 0
          || (info.attrs & WIN_ATTR_DIRECTORY) === 0) {
          close();
          return { ok: false, notFound: false, notDirectory: true, errorCode: 0 };
        }
        if (expectedIdentity !== null) {
          const identityMatches = strictIdentity
            ? sameStrictHandleIdentity(expectedIdentity, info)
            : sameHandleIdentity(expectedIdentity, info);
          if (!identityMatches) {
            close();
            return { ok: false, notFound: false, identityMismatch: true, errorCode: 0 };
          }
        }
        const finalPath = getFinalPath(handle);
        const expectedDirPath = path.join(parentReal, expectedName);
        if (finalPath === null || normalizeRealPath(finalPath) !== normalizeRealPath(expectedDirPath)) {
          close();
          return { ok: false, notFound: false, identityMismatch: true, errorCode: 0 };
        }
        return {
          ok: true,
          handle,
          info,
          identity: { vol: info.vol, fileIndex: info.fileIndex },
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

      const createExclusiveChildFile = (pinnedDir, fileName, content) => {
        if (!verifyPinnedDirAtPath(pinnedDir)) return { ok: false, reason: 'dir-moved' };
        const childPath = path.join(pinnedDir.expectedDirPath, fileName);
        const access = WIN_GENERIC_WRITE | WIN_FILE_READ_ATTRIBUTES | WIN_SYNCHRONIZE;
        // CREATE_NEW + FILE_FLAG_OPEN_REPARSE_POINT：若同名文件/symlink/hardlink 已存在立即失败，绝不覆盖外部目标。
        const handle = CreateFileW(toWin32Path(childPath), access, WIN_SHARE_RW, null, WIN_CREATE_NEW, WIN_FLAG_OPEN_REPARSE_POINT, null);
        if (isInvalidHandle(handle)) {
          return { ok: false, reason: 'create-failed', errorCode: GetLastError() };
        }
        try {
          if (!verifyPinnedDirAtPath(pinnedDir)) return { ok: false, reason: 'dir-moved' };
          const info = getHandleInfo(handle);
          if (info === null
            || (info.attrs & WIN_ATTR_REPARSE_POINT) !== 0
            || (info.attrs & WIN_ATTR_DIRECTORY) !== 0
            || info.nlink !== 1) {
            return { ok: false, reason: 'invalid-created-file' };
          }
          const finalPath = getFinalPath(handle);
          const expectedFilePath = path.join(pinnedDir.finalPath, fileName);
          if (finalPath === null || normalizeRealPath(finalPath) !== normalizeRealPath(expectedFilePath)) {
            return { ok: false, reason: 'final-path-mismatch' };
          }
          const payload = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
          if (!writeHandleAll(handle, payload)) {
            return { ok: false, reason: 'write-failed', errorCode: GetLastError() };
          }
          if (!verifyPinnedDirAtPath(pinnedDir)) return { ok: false, reason: 'dir-moved' };
          return { ok: true, reason: null };
        } finally {
          try { CloseHandle(handle); } catch { /* ignore */ }
        }
      };

      const inspectChildFileNoFollow = (pinnedDir, fileName, { maxBytes = MAX_LOCK_ENTRY_BYTES } = {}) => {
        if (!verifyPinnedDirAtPath(pinnedDir)) {
          return {
            ok: false,
            notFound: false,
            notRegularFile: false,
            tooLarge: false,
            transientBusy: false,
            errorCode: 0,
            reason: 'dir-moved',
          };
        }
        const childPath = path.join(pinnedDir.expectedDirPath, fileName);
        const access = WIN_FILE_READ_DATA | WIN_FILE_READ_ATTRIBUTES | WIN_SYNCHRONIZE;
        const flags = WIN_FLAG_BACKUP_SEMANTICS | WIN_FLAG_OPEN_REPARSE_POINT;
        const handle = CreateFileW(toWin32Path(childPath), access, WIN_SHARE_RWD, null, WIN_OPEN_EXISTING, flags, null);
        if (isInvalidHandle(handle)) {
          const err = GetLastError();
          const notFound = err === WIN_ERROR_FILE_NOT_FOUND || err === WIN_ERROR_PATH_NOT_FOUND;
          const transientBusy = err === WIN_ERROR_SHARING_VIOLATION
            || err === WIN_ERROR_LOCK_VIOLATION
            || err === WIN_ERROR_ACCESS_DENIED;
          return {
            ok: false,
            notFound,
            notRegularFile: false,
            tooLarge: false,
            transientBusy,
            errorCode: err,
            reason: 'open-failed',
          };
        }
        try {
          if (!verifyPinnedDirAtPath(pinnedDir)) {
            return {
              ok: false,
              notFound: false,
              notRegularFile: false,
              tooLarge: false,
              transientBusy: false,
              errorCode: 0,
              reason: 'dir-moved',
            };
          }
          const info = getHandleInfo(handle);
          if (info === null
            || (info.attrs & WIN_ATTR_REPARSE_POINT) !== 0
            || (info.attrs & WIN_ATTR_DIRECTORY) !== 0) {
            return {
              ok: false,
              notFound: false,
              notRegularFile: true,
              tooLarge: false,
              transientBusy: false,
              errorCode: 0,
              reason: 'not-regular-file',
            };
          }
          if (info.size > BigInt(maxBytes)) {
            return {
              ok: false,
              notFound: false,
              notRegularFile: false,
              tooLarge: true,
              transientBusy: false,
              errorCode: 0,
              reason: 'too-large',
            };
          }
          const finalPath = getFinalPath(handle);
          const expectedFilePath = path.join(pinnedDir.finalPath, fileName);
          if (finalPath === null || normalizeRealPath(finalPath) !== normalizeRealPath(expectedFilePath)) {
            return {
              ok: false,
              notFound: false,
              notRegularFile: true,
              tooLarge: false,
              transientBusy: false,
              errorCode: 0,
              reason: 'final-path-mismatch',
            };
          }
          const text = readHandleUtf8(handle, maxBytes);
          if (text === null) {
            const err = GetLastError();
            return {
              ok: false,
              notFound: false,
              notRegularFile: false,
              tooLarge: false,
              transientBusy: err === WIN_ERROR_SHARING_VIOLATION || err === WIN_ERROR_LOCK_VIOLATION,
              errorCode: err,
              reason: 'read-failed',
            };
          }
          return {
            ok: true,
            text,
            info,
            identity: { vol: info.vol, fileIndex: info.fileIndex },
            notFound: false,
            notRegularFile: false,
            tooLarge: false,
            transientBusy: false,
            errorCode: 0,
            reason: null,
          };
        } finally {
          try { CloseHandle(handle); } catch { /* ignore */ }
        }
      };

      const readChildFileNoFollow = (pinnedDir, fileName, { maxBytes = MAX_LOCK_ENTRY_BYTES } = {}) => {
        const inspected = inspectChildFileNoFollow(pinnedDir, fileName, { maxBytes });
        return inspected.ok ? inspected.text : null;
      };

      const inspectAndDeleteChildFile = (pinnedDir, fileName, { maxBytes = MAX_LOCK_ENTRY_BYTES, shareDelete = false, shouldDelete }) => {
        if (!verifyPinnedDirAtPath(pinnedDir)) return { ok: false, notFound: false, deleted: false, errorCode: 0 };
        const childPath = path.join(pinnedDir.expectedDirPath, fileName);
        const share = shareDelete ? WIN_SHARE_RWD : WIN_SHARE_RW;
        const access = WIN_DELETE | WIN_FILE_READ_DATA | WIN_FILE_READ_ATTRIBUTES | WIN_SYNCHRONIZE;
        const handle = CreateFileW(toWin32Path(childPath), access, share, null, WIN_OPEN_EXISTING, WIN_FLAG_OPEN_REPARSE_POINT, null);
        if (isInvalidHandle(handle)) {
          const err = GetLastError();
          return {
            ok: false,
            notFound: err === WIN_ERROR_FILE_NOT_FOUND || err === WIN_ERROR_PATH_NOT_FOUND,
            deleted: false,
            errorCode: err,
          };
        }
        try {
          if (!verifyPinnedDirAtPath(pinnedDir)) return { ok: false, notFound: false, deleted: false, errorCode: 0 };
          const info = getHandleInfo(handle);
          if (info === null
            || (info.attrs & WIN_ATTR_REPARSE_POINT) !== 0
            || (info.attrs & WIN_ATTR_DIRECTORY) !== 0) {
            return { ok: false, notFound: false, deleted: false, errorCode: 0 };
          }
          const finalPath = getFinalPath(handle);
          const expectedFilePath = path.join(pinnedDir.finalPath, fileName);
          if (finalPath === null || normalizeRealPath(finalPath) !== normalizeRealPath(expectedFilePath)) {
            return { ok: false, notFound: false, deleted: false, errorCode: 0 };
          }
          if (info.size > BigInt(maxBytes)) {
            return { ok: false, notFound: false, deleted: false, errorCode: 0 };
          }
          const text = readHandleUtf8(handle, maxBytes);
          if (text === null) return { ok: false, notFound: false, deleted: false, errorCode: 0 };
          if (typeof shouldDelete === 'function' && shouldDelete({ text, info }) !== true) {
            return { ok: true, notFound: false, deleted: false, errorCode: 0 };
          }
          if (!verifyPinnedDirAtPath(pinnedDir)) return { ok: false, notFound: false, deleted: false, errorCode: 0 };
          const disp = setDeleteDisposition(handle);
          return { ok: disp.ok, notFound: false, deleted: disp.ok, errorCode: disp.errorCode };
        } finally {
          try { CloseHandle(handle); } catch { /* ignore */ }
        }
      };

      const deletePinnedDir = (pinnedDir) => {
        if (!verifyPinnedDirAtPath(pinnedDir)) return { ok: false, errorCode: 0 };
        return setDeleteDisposition(pinnedDir.handle);
      };

      const deleteChildEntryNoFollow = (pinnedDir, fileName) => {
        if (!verifyPinnedDirAtPath(pinnedDir)) return { ok: false, notFound: false, deleted: false, errorCode: 0 };
        const childPath = path.join(pinnedDir.expectedDirPath, fileName);
        const access = WIN_DELETE | WIN_FILE_READ_ATTRIBUTES | WIN_SYNCHRONIZE;
        const flags = WIN_FLAG_BACKUP_SEMANTICS | WIN_FLAG_OPEN_REPARSE_POINT;
        const handle = CreateFileW(toWin32Path(childPath), access, WIN_SHARE_RWD, null, WIN_OPEN_EXISTING, flags, null);
        if (isInvalidHandle(handle)) {
          const err = GetLastError();
          return {
            ok: false,
            notFound: err === WIN_ERROR_FILE_NOT_FOUND || err === WIN_ERROR_PATH_NOT_FOUND,
            deleted: false,
            errorCode: err,
          };
        }
        try {
          if (!verifyPinnedDirAtPath(pinnedDir)) return { ok: false, notFound: false, deleted: false, errorCode: 0 };
          const info = getHandleInfo(handle);
          if (info === null) return { ok: false, notFound: false, deleted: false, errorCode: 0 };
          const finalPath = getFinalPath(handle);
          const expectedFilePath = path.join(pinnedDir.finalPath, fileName);
          if (finalPath === null) return { ok: false, notFound: false, deleted: false, errorCode: 0 };
          const finalNormalized = normalizeRealPath(finalPath);
          const expectedNormalized = normalizeRealPath(expectedFilePath);
          const isReparse = (info.attrs & WIN_ATTR_REPARSE_POINT) !== 0;
          if (!isReparse && finalNormalized !== expectedNormalized) {
            return { ok: false, notFound: false, deleted: false, errorCode: 0 };
          }
          if (!verifyPinnedDirAtPath(pinnedDir)) return { ok: false, notFound: false, deleted: false, errorCode: 0 };
          const disp = setDeleteDisposition(handle);
          return { ok: disp.ok, notFound: false, deleted: disp.ok, errorCode: disp.errorCode };
        } finally {
          try { CloseHandle(handle); } catch { /* ignore */ }
        }
      };

      const createChildDir = (_pinnedParent, dirPath) => {
        mkdirSync(dirPath);
      };

      const renameChildEntry = (_pinnedParent, fromPath, toPath) => {
        renameSync(fromPath, toPath);
      };

      cachedHandleFs = {
        openPinnedParentDir,
        verifyPinnedParent,
        openPinnedDir,
        verifyPinnedDirAtPath,
        createExclusiveChildFile,
        inspectChildFileNoFollow,
        readChildFileNoFollow,
        inspectAndDeleteChildFile,
        deletePinnedDir,
        deleteChildEntryNoFollow,
        createChildDir,
        renameChildEntry,
      };
      cachedHandleFsError = null;
      cachedHandleFsLoaded = true;
      return cachedHandleFs;
    }

    if (process.platform === 'linux' || process.platform === 'darwin') {
      const libName = process.platform === 'darwin' ? 'libSystem.B.dylib' : 'libc.so.6';
      const libc = koffi.load(libName);
      const cOpen = libc.func('int open(const char *path, int oflag)');
      const cOpenAt = libc.func('int openat(int dirfd, const char *path, int oflag)');
      const cOpenAtMode = libc.func('int openat(int dirfd, const char *path, int oflag, uint32 mode)');
      const cUnlinkAt = libc.func('int unlinkat(int dirfd, const char *path, int flag)');
      const cMkdirAt = libc.func('int mkdirat(int dirfd, const char *path, uint32 mode)');
      const cRenameAt = libc.func('int renameat(int olddirfd, const char *oldpath, int newdirfd, const char *newpath)');
      const AT_REMOVEDIR = process.platform === 'darwin' ? 0x80 : 0x200;
      const ERRNO_TABLE = koffi.os?.errno ?? (
        process.platform === 'darwin'
          ? { EPERM: 1, ENOENT: 2, EACCES: 13, EBUSY: 16, EEXIST: 17, ENOTDIR: 20, EISDIR: 21, EAGAIN: 35, ELOOP: 62, ENOTEMPTY: 66 }
          : { EPERM: 1, ENOENT: 2, EAGAIN: 11, EACCES: 13, EBUSY: 16, EEXIST: 17, ENOTDIR: 20, EISDIR: 21, ENOTEMPTY: 39, ELOOP: 40 }
      );
      const errnoNumber = (name) => Number(ERRNO_TABLE[name]);
      const errnoCode = (err) => {
        for (const [name, value] of Object.entries(ERRNO_TABLE)) {
          if (Number(value) === Number(err)) return name;
        }
        return 'EIO';
      };
      const throwErrnoError = (action) => {
        const err = koffi.errno();
        const code = errnoCode(err);
        const error = new Error(`${action} failed: ${code}`);
        error.code = code;
        throw error;
      };
      const O_DIR_NOFOLLOW = (fsConstants.O_RDONLY ?? 0)
        | (fsConstants.O_DIRECTORY ?? 0)
        | (fsConstants.O_NOFOLLOW ?? 0)
        | (fsConstants.O_CLOEXEC ?? 0);
      const O_FILE_NOFOLLOW = (fsConstants.O_RDONLY ?? 0)
        | (fsConstants.O_NOFOLLOW ?? 0)
        | (fsConstants.O_CLOEXEC ?? 0);
      const O_CREATE_EXCL_NOFOLLOW = (fsConstants.O_WRONLY ?? 1)
        | (fsConstants.O_CREAT ?? 0)
        | (fsConstants.O_EXCL ?? 0)
        | (fsConstants.O_NOFOLLOW ?? 0)
        | (fsConstants.O_CLOEXEC ?? 0);
      const ENOENT_ERRNO = errnoNumber('ENOENT');

      const openPinnedParentDir = (parentPath) => {
        const fd = cOpen(parentPath, O_DIR_NOFOLLOW);
        if (fd < 0) return { ok: false, notFound: koffi.errno() === ENOENT_ERRNO, errorCode: koffi.errno() };
        const close = () => { try { closeSync(fd); } catch { /* ignore */ } };
        let st;
        let finalPath;
        try {
          st = fstatSync(fd, { bigint: true });
          finalPath = realpathNative(parentPath);
        } catch {
          close();
          return { ok: false, notFound: false, errorCode: 0 };
        }
        if (!st.isDirectory()) {
          close();
          return { ok: false, notFound: false, errorCode: 0 };
        }
        const info = { vol: st.dev, fileIndex: st.ino, mtimeMs: Number(st.mtimeMs), size: st.size };
        return {
          ok: true,
          fd,
          dirFd: fd,
          info,
          identity: { vol: st.dev, fileIndex: st.ino },
          finalPath,
          expectedDirPath: finalPath,
          requestedPath: parentPath,
          close,
        };
      };

      const verifyPinnedParent = (pinnedParent) => {
        if (!pinnedParent || typeof pinnedParent.fd !== 'number') return false;
        try {
          const st = lstatSync(pinnedParent.requestedPath, { bigint: true });
          if (st.isSymbolicLink() || !st.isDirectory()) return false;
          if (!sameHandleIdentity(pinnedParent.identity, { vol: st.dev, fileIndex: st.ino })) return false;
          return normalizeRealPath(realpathNative(pinnedParent.requestedPath)) === normalizeRealPath(pinnedParent.finalPath);
        } catch {
          return false;
        }
      };

      const openPinnedDir = (
        pinnedParent,
        _dirPath,
        expectedName,
        { expectedIdentity = null, strictIdentity = false } = {},
      ) => {
        const parentFd = pinnedParent && typeof pinnedParent.fd === 'number' ? pinnedParent.fd : -1;
        if (parentFd < 0) return { ok: false, notFound: false, errorCode: 0 };
        const parentReal = pinnedParent.finalPath;
        const dirFd = cOpenAt(parentFd, expectedName, O_DIR_NOFOLLOW);
        if (dirFd < 0) {
          const err = koffi.errno();
          const code = errnoCode(err);
          const notFound = err === ENOENT_ERRNO;
          const notDirectory = code === 'ENOTDIR' || code === 'ELOOP';
          const transientBusy = code === 'EACCES' || code === 'EPERM' || code === 'EBUSY' || code === 'EAGAIN';
          return { ok: false, notFound, notDirectory, transientBusy, errorCode: err };
        }
        let closed = false;
        const close = () => {
          if (closed) return;
          closed = true;
          try { closeSync(dirFd); } catch { /* ignore */ }
        };
        let st;
        try {
          st = fstatSync(dirFd, { bigint: true });
        } catch {
          close();
          return { ok: false, notFound: false, errorCode: 0 };
        }
        if (!st.isDirectory()) {
          close();
          return { ok: false, notFound: false, notDirectory: true, errorCode: 0 };
        }
        const info = { vol: st.dev, fileIndex: st.ino, mtimeMs: Number(st.mtimeMs), size: st.size };
        if (expectedIdentity !== null) {
          const identityMatches = strictIdentity
            ? sameStrictHandleIdentity(expectedIdentity, info)
            : sameHandleIdentity(expectedIdentity, info);
          if (!identityMatches) {
            close();
            return { ok: false, notFound: false, identityMismatch: true, errorCode: 0 };
          }
        }
        return {
          ok: true,
          parentFd,
          dirFd,
          expectedName,
          info,
          identity: { vol: st.dev, fileIndex: st.ino },
          finalPath: path.join(parentReal, expectedName),
          expectedDirPath: path.join(parentReal, expectedName),
          close,
        };
      };

      const verifyPinnedDirAtPath = (pinnedDir) => {
        if (!pinnedDir || typeof pinnedDir.dirFd !== 'number') return false;
        if (!pinnedDir.expectedName) {
          try {
            const st = lstatSync(pinnedDir.requestedPath, { bigint: true });
            if (st.isSymbolicLink() || !st.isDirectory()) return false;
            const fdStat = fstatSync(pinnedDir.fd, { bigint: true });
            return sameHandleIdentity(pinnedDir.identity, { vol: fdStat.dev, fileIndex: fdStat.ino })
              && sameHandleIdentity(pinnedDir.identity, { vol: st.dev, fileIndex: st.ino });
          } catch {
            return false;
          }
        }
        const checkFd = cOpenAt(pinnedDir.parentFd, pinnedDir.expectedName, O_DIR_NOFOLLOW);
        if (checkFd < 0) return false;
        try {
          const st = fstatSync(checkFd, { bigint: true });
          return st.isDirectory() && sameHandleIdentity(pinnedDir.identity, { vol: st.dev, fileIndex: st.ino });
        } catch {
          return false;
        } finally {
          try { closeSync(checkFd); } catch { /* ignore */ }
        }
      };

      const createExclusiveChildFile = (pinnedDir, fileName, content) => {
        const childFd = cOpenAtMode(pinnedDir.dirFd, fileName, O_CREATE_EXCL_NOFOLLOW, 0o600);
        if (childFd < 0) return { ok: false, reason: 'create-failed', errorCode: koffi.errno() };
        let completed = false;
        try {
          const st = fstatSync(childFd, { bigint: true });
          if (!st.isFile() || st.nlink !== 1n) return { ok: false, reason: 'invalid-created-file' };
          const payload = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
          let offset = 0;
          while (offset < payload.length) {
            const n = writeSync(childFd, payload, offset, payload.length - offset);
            if (!Number.isInteger(n) || n <= 0 || n > payload.length - offset) {
              return { ok: false, reason: 'write-failed' };
            }
            offset += n;
          }
          const after = fstatSync(childFd, { bigint: true });
          if (!after.isFile() || after.size !== BigInt(payload.length)) {
            return { ok: false, reason: 'write-verification-failed' };
          }
          completed = true;
          return { ok: true, reason: null };
        } catch {
          return { ok: false, reason: 'write-failed' };
        } finally {
          if (!completed) {
            try { cUnlinkAt(pinnedDir.dirFd, fileName, 0); } catch { /* ignore */ }
          }
          try { closeSync(childFd); } catch { /* ignore */ }
        }
      };

      const inspectChildFileNoFollow = (pinnedDir, fileName, { maxBytes = MAX_LOCK_ENTRY_BYTES } = {}) => {
        if (!verifyPinnedDirAtPath(pinnedDir)) {
          return {
            ok: false,
            notFound: false,
            notRegularFile: false,
            tooLarge: false,
            transientBusy: false,
            errorCode: 0,
            reason: 'dir-moved',
          };
        }
        const childFd = cOpenAt(pinnedDir.dirFd, fileName, O_FILE_NOFOLLOW);
        if (childFd < 0) {
          const err = koffi.errno();
          const code = errnoCode(err);
          const notFound = err === ENOENT_ERRNO;
          const notRegularFile = code === 'ELOOP' || code === 'EISDIR';
          const transientBusy = code === 'EACCES' || code === 'EPERM' || code === 'EBUSY' || code === 'EAGAIN';
          return {
            ok: false,
            notFound,
            notRegularFile,
            tooLarge: false,
            transientBusy,
            errorCode: err,
            reason: 'open-failed',
          };
        }
        try {
          const st = fstatSync(childFd, { bigint: true });
          if (!st.isFile()) {
            return {
              ok: false,
              notFound: false,
              notRegularFile: true,
              tooLarge: false,
              transientBusy: false,
              errorCode: 0,
              reason: 'not-regular-file',
            };
          }
          if (st.size > BigInt(maxBytes)) {
            return {
              ok: false,
              notFound: false,
              notRegularFile: false,
              tooLarge: true,
              transientBusy: false,
              errorCode: 0,
              reason: 'too-large',
            };
          }
          const buf = Buffer.alloc(Number(st.size));
          let offset = 0;
          while (offset < buf.length) {
            const n = readSync(childFd, buf, offset, buf.length - offset, offset);
            if (n <= 0) break;
            offset += n;
          }
          const info = { vol: st.dev, fileIndex: st.ino, mtimeMs: Number(st.mtimeMs), size: st.size };
          return {
            ok: true,
            text: buf.subarray(0, offset).toString('utf8'),
            info,
            identity: { vol: st.dev, fileIndex: st.ino },
            notFound: false,
            notRegularFile: false,
            tooLarge: false,
            transientBusy: false,
            errorCode: 0,
            reason: null,
          };
        } catch {
          return {
            ok: false,
            notFound: false,
            notRegularFile: false,
            tooLarge: false,
            transientBusy: false,
            errorCode: 0,
            reason: 'read-failed',
          };
        } finally {
          try { closeSync(childFd); } catch { /* ignore */ }
        }
      };

      const readChildFileNoFollow = (pinnedDir, fileName, { maxBytes = MAX_LOCK_ENTRY_BYTES } = {}) => {
        const inspected = inspectChildFileNoFollow(pinnedDir, fileName, { maxBytes });
        return inspected.ok ? inspected.text : null;
      };

      const inspectAndDeleteChildFile = (pinnedDir, fileName, { maxBytes = MAX_LOCK_ENTRY_BYTES, shouldDelete }) => {
        const childFd = cOpenAt(pinnedDir.dirFd, fileName, O_FILE_NOFOLLOW);
        if (childFd < 0) {
          const err = koffi.errno();
          return { ok: false, notFound: err === ENOENT_ERRNO, deleted: false, errorCode: err };
        }
        try {
          let st;
          let text;
          try {
            st = fstatSync(childFd, { bigint: true });
            if (!st.isFile() || st.size > BigInt(maxBytes)) {
              return { ok: false, notFound: false, deleted: false, errorCode: 0 };
            }
            const info = { vol: st.dev, fileIndex: st.ino, mtimeMs: Number(st.mtimeMs), size: st.size };
            const buf = Buffer.alloc(Number(st.size));
            let offset = 0;
            while (offset < buf.length) {
              const n = readSync(childFd, buf, offset, buf.length - offset, offset);
              if (n <= 0) break;
              offset += n;
            }
            text = buf.subarray(0, offset).toString('utf8');
            if (typeof shouldDelete === 'function' && shouldDelete({ text, info }) !== true) {
              return { ok: true, notFound: false, deleted: false, errorCode: 0 };
            }
          } catch {
            return { ok: false, notFound: false, deleted: false, errorCode: 0 };
          }
          // Keep the verified child fd open across unlinkat, then confirm the same inode was unlinked
          // (nlink -> 0); if the directory entry was swapped in between, fail closed as not deleted.
          const okDel = cUnlinkAt(pinnedDir.dirFd, fileName, 0) === 0;
          const delErr = okDel ? 0 : koffi.errno();
          if (!okDel) {
            return { ok: false, notFound: delErr === ENOENT_ERRNO, deleted: false, errorCode: delErr };
          }
          let stillLinked = true;
          try {
            const after = fstatSync(childFd, { bigint: true });
            stillLinked = after.nlink !== 0n;
          } catch {
            stillLinked = true;
          }
          if (stillLinked) {
            return { ok: false, notFound: false, deleted: false, errorCode: 0 };
          }
          return { ok: true, notFound: false, deleted: true, errorCode: 0 };
        } finally {
          try { closeSync(childFd); } catch { /* ignore */ }
        }
      };

      const deletePinnedDir = (pinnedDir) => {
        if (!verifyPinnedDirAtPath(pinnedDir)) return { ok: false, errorCode: 0 };
        const okDel = cUnlinkAt(pinnedDir.parentFd, pinnedDir.expectedName, AT_REMOVEDIR) === 0;
        const delErr = okDel ? 0 : koffi.errno();
        if (!okDel) return { ok: false, errorCode: delErr };
        let stillLinked = true;
        try {
          const after = fstatSync(pinnedDir.dirFd, { bigint: true });
          stillLinked = after.nlink !== 0n;
        } catch {
          stillLinked = true;
        }
        if (stillLinked) return { ok: false, errorCode: 0 };
        return { ok: true, errorCode: 0 };
      };

      const deleteChildEntryNoFollow = (pinnedDir, fileName) => {
        if (!verifyPinnedDirAtPath(pinnedDir)) return { ok: false, notFound: false, deleted: false, errorCode: 0 };
        const targetFd = typeof pinnedDir.dirFd === 'number' ? pinnedDir.dirFd : -1;
        if (targetFd < 0) return { ok: false, notFound: false, deleted: false, errorCode: 0 };
        const okDel = cUnlinkAt(targetFd, fileName, 0) === 0;
        const delErr = okDel ? 0 : koffi.errno();
        return {
          ok: okDel,
          notFound: delErr === ENOENT_ERRNO,
          deleted: okDel,
          errorCode: delErr,
        };
      };

      const createChildDir = (pinnedParent, dirPath) => {
        const name = path.basename(String(dirPath));
        if (cMkdirAt(pinnedParent.fd, name, 0o700) !== 0) throwErrnoError('mkdirat');
      };

      const renameChildEntry = (pinnedParent, fromPath, toPath) => {
        const fromName = path.basename(String(fromPath));
        const toName = path.basename(String(toPath));
        if (cRenameAt(pinnedParent.fd, fromName, pinnedParent.fd, toName) !== 0) throwErrnoError('renameat');
      };

      cachedHandleFs = {
        openPinnedParentDir,
        verifyPinnedParent,
        openPinnedDir,
        verifyPinnedDirAtPath,
        createExclusiveChildFile,
        inspectChildFileNoFollow,
        readChildFileNoFollow,
        inspectAndDeleteChildFile,
        deletePinnedDir,
        deleteChildEntryNoFollow,
        createChildDir,
        renameChildEntry,
      };
      cachedHandleFsError = null;
      cachedHandleFsLoaded = true;
      return cachedHandleFs;
    }

    throw new Error(`unsupported platform for native handle backend: ${process.platform}`);
  } catch (error) {
    cachedHandleFs = null;
    cachedHandleFsError = error;
    cachedHandleFsLoaded = true;
    return null;
  }
}

function requireHandleFs() {
  const handleFs = loadHandleFs();
  if (handleFs === null) {
    const detail = cachedHandleFsError?.message ?? 'native handle backend unavailable';
    const err = new Error(`update activity gate handle backend unavailable: ${detail}`);
    err.code = 'update-lease-handle-fs-unavailable';
    throw err;
  }
  return handleFs;
}

function tryEvictStaleLock(handleFs, pinnedParent, lockDir, lockDirName, aliveCheck) {
  if (!handleFs.verifyPinnedParent(pinnedParent)) return false;
  // 允许存活持有者并发释放，因此用 shareDelete:true；所有子项读删与目录删除均基于无跟随句柄与最终路径校验。
  const opened = handleFs.openPinnedDir(pinnedParent, lockDir, lockDirName, { shareDelete: true });
  if (!opened.ok) return opened.notFound;
  try {
    let entries;
    try {
      entries = readdirSync(opened.expectedDirPath);
    } catch (error) {
      return error?.code === 'ENOENT';
    }
    if (entries.length === 0) {
      // stage+rename 原子发布保证存活持有者的 lockDir 永远非空；空目录只可能来自释放尾窗或旧崩溃，
      // 立即用目录句柄尝试删除（非空时内核以 DIR_NOT_EMPTY 拒绝），不让并发后继者白等 5 秒。
      return handleFs.deletePinnedDir(opened).ok;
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
    return handleFs.deletePinnedDir(opened).ok;
  } finally {
    opened.close();
  }
}

function isLockOwnedBy(lock) {
  if (!lock || !lock.pinnedParent || !lock.identity) return false;
  const handleFs = loadHandleFs();
  if (handleFs === null) return false;
  if (!handleFs.verifyPinnedParent(lock.pinnedParent)) return false;
  const opened = handleFs.openPinnedDir(
    lock.pinnedParent,
    lock.lockDir,
    lock.lockDirName,
    { shareDelete: true, expectedIdentity: lock.identity },
  );
  if (!opened.ok) return false;
  try {
    const entries = readdirSync(opened.expectedDirPath);
    if (entries.length !== 1 || entries[0] !== lock.ownerName) {
      return false;
    }
    const text = handleFs.readChildFileNoFollow(opened, lock.ownerName, { maxBytes: MAX_STAGE_OWNER_BYTES });
    if (text === null) return false;
    const parsed = JSON.parse(text);
    return parsed !== null
      && typeof parsed === 'object'
      && parsed.lockToken === lock.lockToken
      && parsed.pid === process.pid;
  } catch {
    return false;
  } finally {
    opened.close();
  }
}

function releaseLock(lock) {
  if (!lock) return { released: true, reason: null };
  const handleFs = requireHandleFs();
  try {
    if (!handleFs.verifyPinnedParent(lock.pinnedParent)) {
      return { released: false, reason: 'parent-changed' };
    }
    const deadline = Date.now() + RELEASE_LOCK_RETRY_MS;
    let ownerDeleted = false;
    let ownerDeletedBySelf = false;
    let dirDeleted = false;
    for (;;) {
      const opened = handleFs.openPinnedDir(
        lock.pinnedParent,
        lock.lockDir,
        lock.lockDirName,
        { shareDelete: true, expectedIdentity: lock.identity },
      );
      if (!opened.ok) {
        if (opened.notFound) {
          dirDeleted = true;
          break;
        }
        return { released: false, reason: 'lock-identity-mismatch' };
      }
      let otherEntriesRemain = false;
      try {
        if (!ownerDeleted) {
          let tokenMismatch = false;
          const fileRes = handleFs.inspectAndDeleteChildFile(opened, lock.ownerName, {
            maxBytes: MAX_STAGE_OWNER_BYTES,
            shareDelete: true,
            shouldDelete: ({ text }) => {
              const match = isValidOwnerJsonForLock(text, lock.lockToken, process.pid);
              if (!match) tokenMismatch = true;
              return match;
            },
          });
          if (tokenMismatch) {
            return { released: false, reason: 'owner-mismatch' };
          }
          if (fileRes.deleted) {
            ownerDeleted = true;
            ownerDeletedBySelf = true;
          } else if (fileRes.notFound) {
            ownerDeleted = true;
          }
        }
        if (ownerDeleted) {
          const delDir = handleFs.deletePinnedDir(opened);
          if (delDir.ok) {
            dirDeleted = true;
            break;
          }
          try {
            const remaining = readdirSync(opened.expectedDirPath);
            if (remaining.some((entry) => entry !== lock.ownerName)) {
              otherEntriesRemain = true;
            }
          } catch { /* ignore */ }
        }
      } finally {
        opened.close();
      }
      if (otherEntriesRemain || Date.now() > deadline) break;
      sleepSync(5);
    }
    if (!ownerDeleted || !dirDeleted) {
      registerAbandonedLock(handleFs, lock.pinnedParent, lock, 'update-lease-lock-release-failed', {
        source: 'release-failed',
        ownerDeletedBySelf,
      });
      const err = new Error('failed to release update activity gate lock cleanly');
      err.code = 'update-lease-lock-release-failed';
      throw err;
    }
    return { released: true, reason: null };
  } finally {
    try { lock.pinnedParent?.close(); } catch { /* ignore */ }
  }
}

function quarantineLockDir(handleFs, pinnedParent, lockDirPath, lockDirName, lockInfo) {
  if (!handleFs.verifyPinnedParent(pinnedParent)) return { ok: false, residual: true, reason: 'parent-changed' };
  const token = lockInfo.lockToken ?? `${process.pid}-${Date.now()}`;
  const quarantineName = `.${lockDirName}.abandoned-${token}`;
  const quarantinePath = path.join(pinnedParent.finalPath, quarantineName);
  try {
    handleFs.renameChildEntry(pinnedParent, lockDirPath, quarantinePath);
  } catch (error) {
    return { ok: false, residual: true, reason: 'quarantine-failed', errorCode: error?.code ?? null };
  }
  if (!handleFs.verifyPinnedParent(pinnedParent)) return { ok: false, residual: true, reason: 'parent-changed' };
  return { ok: true, residual: true, quarantined: true, quarantinePath, cleaned: 'quarantined' };
}

/**
 * 发布后身份丢失或目录不净时的即时清理（仅用于 acquireLock 发布失败当下，绝不做 quarantine）：
 * - 只经无跟随句柄删除本锁自身 token/pid 的 owner 文件、重解析链接本身（绝不跟随到外部目标）；
 * - 目录删净才移除 lockDir；仍有额外条目时保持 fail-closed 不删未知内容，由后续严格身份校验的
 *   recoverAbandonedLock 仅在 dev/ino、目录项与 owner 绑定完全匹配时再隔离或清理。
 */
function cleanupPublishedLockDir(handleFs, pinnedParent, lockInfo, { allowIdentityFallback = false } = {}) {
  if (!handleFs.verifyPinnedParent(pinnedParent)) return { ok: false, residual: true, reason: 'parent-changed' };
  const lockDirName = lockInfo.lockDirName ?? path.basename(lockInfo.lockDir);
  const lockDirPath = path.join(pinnedParent.finalPath, lockDirName);
  let opened = handleFs.openPinnedDir(pinnedParent, lockDirPath, lockDirName, {
    shareDelete: true,
    expectedIdentity: lockInfo.identity ?? null,
    strictIdentity: !allowIdentityFallback,
  });
  if (allowIdentityFallback && !opened.ok && !opened.notFound && lockInfo.identity !== null && lockInfo.identity !== undefined) {
    opened = handleFs.openPinnedDir(pinnedParent, lockDirPath, lockDirName, { shareDelete: true });
  }
  if (!opened.ok) {
    if (opened.notFound) return { ok: true, residual: false, cleaned: 'absent' };
    let st = null;
    try { st = lstatSync(lockDirPath); } catch { st = null; }
    if (st !== null && st.isSymbolicLink()) {
      const delLink = handleFs.deleteChildEntryNoFollow(pinnedParent, lockDirName);
      if (delLink.ok || delLink.notFound) return { ok: true, residual: false, cleaned: 'reparse-link' };
      return { ok: false, residual: true, reason: 'reparse-delete-failed' };
    }
    return { ok: false, residual: true, reason: 'lock-dir-open-failed' };
  }
  let closed = false;
  const closeOpened = () => {
    if (closed) return;
    closed = true;
    opened.close();
  };
  try {
    if (!handleFs.verifyPinnedParent(pinnedParent)) return { ok: false, residual: true, reason: 'parent-changed' };
    let entries;
    try {
      entries = readdirSync(opened.expectedDirPath);
    } catch {
      entries = null;
    }
    if (entries === null) {
      closeOpened();
      return { ok: false, residual: true, reason: 'list-failed' };
    }
    let ownerDeleted = false;
    if (lockInfo.ownerName && entries.includes(lockInfo.ownerName)) {
      const res = handleFs.inspectAndDeleteChildFile(opened, lockInfo.ownerName, {
        maxBytes: MAX_STAGE_OWNER_BYTES,
        shareDelete: true,
        shouldDelete: ({ text }) => {
          if (text.trim() === '') return true;
          return isValidOwnerJsonForLock(text, lockInfo.lockToken, process.pid);
        },
      });
      if (res.deleted) {
        ownerDeleted = true;
      } else if (!res.notFound) {
        let isLink = false;
        try { isLink = lstatSync(path.join(lockDirPath, lockInfo.ownerName)).isSymbolicLink(); } catch { isLink = false; }
        if (isLink) {
          handleFs.deleteChildEntryNoFollow(opened, lockInfo.ownerName);
        }
      }
    }
    let remaining;
    try {
      remaining = readdirSync(opened.expectedDirPath);
    } catch {
      remaining = null;
    }
    if (remaining === null) {
      closeOpened();
      return { ok: false, residual: true, reason: 'list-failed' };
    }
    if (remaining.length === 0) {
      const delDir = handleFs.deletePinnedDir(opened);
      closeOpened();
      if (delDir.ok) return { ok: true, residual: false, cleaned: 'directory', ownerDeleted };
    } else {
      closeOpened();
    }
    return { ok: false, residual: true, reason: 'lock-dir-not-empty', entries: remaining, ownerDeleted };
  } finally {
    closeOpened();
  }
}

/**
 * 严格的进程内遗留锁恢复：绝不复用 cleanupPublishedLockDir 的无身份 fallback。
 * 必须精确匹配父目录身份、当前 lockDir 的 dev/ino（非零）、目录项集合、ownerName、lockToken 与
 * owner/残留快照；任一不匹配一律只删除陈旧 Map 记录并保持当前 lockDir 原样。
 */
function cleanupAbandonedLockStrict(handleFs, pinnedParent, lockDirInParent, lockDirName, record, aliveCheck) {
  if (!handleFs.verifyPinnedParent(pinnedParent)) return { status: 'stale-mismatch' };
  if (!sameStrictHandleIdentity(record.parentIdentity, pinnedParent.identity)) return { status: 'stale-mismatch' };
  if (!sameStrictHandleIdentity(record.identity, record.identity)) return { status: 'stale-mismatch' };
  if (record.lockDirName !== lockDirName) return { status: 'stale-mismatch' };

  const opened = handleFs.openPinnedDir(pinnedParent, lockDirInParent, lockDirName, {
    shareDelete: true,
    expectedIdentity: record.identity,
    strictIdentity: true,
  });
  if (!opened.ok) {
    if (opened.transientBusy) return { status: 'transient-busy' };
    return { status: 'stale-mismatch' };
  }

  let closed = false;
  const closeOpened = () => {
    if (closed) return;
    closed = true;
    opened.close();
  };

  try {
    if (!handleFs.verifyPinnedParent(pinnedParent) || !handleFs.verifyPinnedDirAtPath(opened)) {
      return { status: 'stale-mismatch' };
    }
    if (!sameStrictHandleIdentity(record.identity, opened.identity)) {
      return { status: 'stale-mismatch' };
    }
    let currentEntries;
    try {
      currentEntries = readdirSync(opened.expectedDirPath).sort();
    } catch {
      return { status: 'transient-busy' };
    }
    if (!sameSortedEntries(record.expectedEntries, currentEntries)) {
      return { status: 'stale-mismatch' };
    }

    if (record.mode === 'owned') {
      if (!currentEntries.includes(record.ownerName)) return { status: 'stale-mismatch' };
      const ownerRes = handleFs.inspectChildFileNoFollow(opened, record.ownerName, { maxBytes: MAX_STAGE_OWNER_BYTES });
      if (!ownerRes.ok) {
        return { status: ownerRes.transientBusy ? 'transient-busy' : 'stale-mismatch' };
      }
      if (record.ownerFileIdentity !== null && !sameStrictHandleIdentity(record.ownerFileIdentity, ownerRes.identity)) {
        return { status: 'stale-mismatch' };
      }
      if (!isValidOwnerJsonForLock(ownerRes.text, record.lockToken, record.pid)) {
        return { status: 'stale-mismatch' };
      }
      for (const snap of record.extraSnapshots ?? []) {
        const verified = verifyResidualEntrySnapshot(handleFs, opened, snap, aliveCheck);
        if (!verified.ok) {
          return { status: verified.transientBusy ? 'transient-busy' : 'stale-mismatch' };
        }
      }

      const delOwner = handleFs.inspectAndDeleteChildFile(opened, record.ownerName, {
        maxBytes: MAX_STAGE_OWNER_BYTES,
        shareDelete: true,
        shouldDelete: ({ text }) => isValidOwnerJsonForLock(text, record.lockToken, record.pid),
      });
      if (!delOwner.deleted) {
        if (delOwner.notFound) return { status: 'stale-mismatch' };
        if (delOwner.ok) return { status: 'stale-mismatch' };
        return { status: 'transient-busy' };
      }

      let remaining;
      try {
        remaining = readdirSync(opened.expectedDirPath).sort();
      } catch {
        return { status: 'transient-busy' };
      }
      if (remaining.length === 0) {
        const delDir = handleFs.deletePinnedDir(opened);
        closeOpened();
        return delDir.ok ? { status: 'cleaned' } : { status: 'transient-busy' };
      }
      const expectedAfterOwnerDelete = record.expectedEntries.filter((entry) => entry !== record.ownerName);
      if (!sameSortedEntries(expectedAfterOwnerDelete, remaining)) {
        return { status: 'stale-mismatch' };
      }
      if (!handleFs.verifyPinnedParent(pinnedParent) || !handleFs.verifyPinnedDirAtPath(opened)) {
        return { status: 'stale-mismatch' };
      }
      closeOpened();
      const quarantined = quarantineLockDir(handleFs, pinnedParent, lockDirInParent, lockDirName, record);
      if (quarantined.ok) return { status: 'cleaned' };
      return quarantined.errorCode === 'ENOENT' ? { status: 'stale-mismatch' } : { status: 'transient-busy' };
    }

    if (record.mode === 'owner-deleted-residual') {
      if (currentEntries.includes(record.ownerName)) return { status: 'stale-mismatch' };
      for (const snap of record.extraSnapshots ?? []) {
        const verified = verifyResidualEntrySnapshot(handleFs, opened, snap, aliveCheck);
        if (!verified.ok) {
          return { status: verified.transientBusy ? 'transient-busy' : 'stale-mismatch' };
        }
      }
      if (currentEntries.length === 0) {
        const delDir = handleFs.deletePinnedDir(opened);
        closeOpened();
        return delDir.ok ? { status: 'cleaned' } : { status: 'transient-busy' };
      }
      if (!handleFs.verifyPinnedParent(pinnedParent) || !handleFs.verifyPinnedDirAtPath(opened)) {
        return { status: 'stale-mismatch' };
      }
      closeOpened();
      const quarantined = quarantineLockDir(handleFs, pinnedParent, lockDirInParent, lockDirName, record);
      if (quarantined.ok) return { status: 'cleaned' };
      return quarantined.errorCode === 'ENOENT' ? { status: 'stale-mismatch' } : { status: 'transient-busy' };
    }

    if (record.mode === 'publish-owner-mismatch') {
      if (!record.ownerSnapshot || !currentEntries.includes(record.ownerName)) return { status: 'stale-mismatch' };
      const ownerVerified = verifyResidualEntrySnapshot(handleFs, opened, record.ownerSnapshot, aliveCheck);
      if (!ownerVerified.ok) {
        return { status: ownerVerified.transientBusy ? 'transient-busy' : 'stale-mismatch' };
      }
      for (const snap of record.extraSnapshots ?? []) {
        const verified = verifyResidualEntrySnapshot(handleFs, opened, snap, aliveCheck);
        if (!verified.ok) {
          return { status: verified.transientBusy ? 'transient-busy' : 'stale-mismatch' };
        }
      }
      if (!handleFs.verifyPinnedParent(pinnedParent) || !handleFs.verifyPinnedDirAtPath(opened)) {
        return { status: 'stale-mismatch' };
      }
      closeOpened();
      const quarantined = quarantineLockDir(handleFs, pinnedParent, lockDirInParent, lockDirName, record);
      if (quarantined.ok) return { status: 'cleaned' };
      return quarantined.errorCode === 'ENOENT' ? { status: 'stale-mismatch' } : { status: 'transient-busy' };
    }

    return { status: 'stale-mismatch' };
  } finally {
    closeOpened();
  }
}

function recoverAbandonedLock(handleFs, pinnedParent, lockDirInParent, lockDirName, aliveCheck = isProcessAlive) {
  const key = abandonedLockKey(lockDirInParent);
  const record = inProcessAbandonedLocks.get(key);
  if (!record) return;
  const result = cleanupAbandonedLockStrict(handleFs, pinnedParent, lockDirInParent, lockDirName, record, aliveCheck);
  if (result.status === 'cleaned' || result.status === 'stale-mismatch') {
    inProcessAbandonedLocks.delete(key);
  }
}

function cleanupStagedLockDir(handleFs, pinnedParent, stagedDir, stagedDirName, ownerName, lockToken, expectedIdentity) {
  if (expectedIdentity === null || !handleFs.verifyPinnedParent(pinnedParent)) return;
  const opened = handleFs.openPinnedDir(pinnedParent, stagedDir, stagedDirName, {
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
 * - 基于已钉住的 pinnedParent 句柄与无跟随目录句柄（Windows FILE_FLAG_OPEN_REPARSE_POINT 且不共享 DELETE；
 *   POSIX O_DIRECTORY|O_NOFOLLOW），在句柄上核验非重解析点、最终路径与目录 mtime 年龄；
 * - 只接受精确匹配 v4 UUID 的 stage-<pid>-<seq>-<uuid> 目录，且目录内只能有 0 个或恰好 1 个同名 owner-<token>.json 普通文件；
 * - 子文件通过无跟随句柄读取并原句柄设删除位（或 POSIX unlinkat(dirfd)），无可变路径 unlink 与目录回迁。
 */
function sweepStaleStagedLockDirs(handleFs, pinnedParent, stagePrefix, aliveCheck, ownStagedDirName) {
  if (!handleFs.verifyPinnedParent(pinnedParent)) return;
  let entries;
  try {
    entries = readdirSync(pinnedParent.finalPath);
  } catch {
    return;
  }
  const now = Date.now();
  for (const entry of entries) {
    if (!entry.startsWith(stagePrefix) || entry === ownStagedDirName) continue;
    if (!handleFs.verifyPinnedParent(pinnedParent)) return;
    const parsedStage = parseStageDirToken(entry, stagePrefix);
    if (parsedStage === null || !isConfirmedDead(parsedStage.pid, aliveCheck)) continue;

    const full = path.join(pinnedParent.finalPath, entry);
    const opened = handleFs.openPinnedDir(pinnedParent, full, entry, { shareDelete: false });
    if (!opened.ok) continue;
    try {
      if (now - opened.info.mtimeMs <= UPDATE_LEASE_STALE_LOCK_MS) continue;
      let innerEntries;
      try {
        innerEntries = readdirSync(opened.expectedDirPath);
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
  const handleFs = requireHandleFs();
  const aliveCheck = typeof options?.lockIsProcessAlive === 'function' ? options.lockIsProcessAlive : isProcessAlive;
  const lockParent = path.dirname(lockDir);
  mkdirSync(lockParent, { recursive: true });
  // 整次锁生命周期固定父目录句柄（Windows 不共享 DELETE，POSIX O_DIRECTORY|O_NOFOLLOW），
  // 防止 sweep 后 lockParent 被替换为指向外部目录的 junction。
  const pinnedParent = handleFs.openPinnedParentDir(lockParent);
  if (!pinnedParent.ok) {
    const err = new Error('update activity gate parent directory is invalid or symlinked');
    err.code = 'update-lease-parent-invalid';
    throw err;
  }

  let transferredParent = false;
  try {
    const lockToken = createLeaseOwnerId();
    const ownerName = `${LOCK_OWNER_PREFIX}${lockToken}${LOCK_OWNER_SUFFIX}`;
    const lockDirName = path.basename(lockDir);
    const lockDirInParent = path.join(pinnedParent.finalPath, lockDirName);
    const stagePrefix = `.${lockDirName}.stage-`;
    const stagedDirName = `${stagePrefix}${lockToken}`;
    const stagedDir = path.join(pinnedParent.finalPath, stagedDirName);

    recoverAbandonedLock(handleFs, pinnedParent, lockDirInParent, lockDirName, aliveCheck);
    if (!handleFs.verifyPinnedParent(pinnedParent)) {
      const err = new Error('update activity gate parent directory changed during lock recovery');
      err.code = 'update-lease-parent-changed';
      throw err;
    }
    sweepStaleStagedLockDirs(handleFs, pinnedParent, stagePrefix, aliveCheck, stagedDirName);
    if (!handleFs.verifyPinnedParent(pinnedParent)) {
      const err = new Error('update activity gate parent directory changed before lock staging');
      err.code = 'update-lease-parent-changed';
      throw err;
    }

    // 先在私有暂存目录内通过已钉住的无跟随目录句柄独占创建并写入 owner，再原子 rename 发布到 lockDir。
    handleFs.createChildDir(pinnedParent, stagedDir);
    let stagedIdentity = null;
    let published = false;
    try {
      const openedStage = handleFs.openPinnedDir(pinnedParent, stagedDir, stagedDirName, { shareDelete: false });
      if (!openedStage.ok) {
        const err = new Error('update activity gate stage directory validation failed');
        err.code = 'update-lease-stage-invalid';
        throw err;
      }
      try {
        stagedIdentity = openedStage.identity;
        if (readdirSync(openedStage.expectedDirPath).length !== 0) {
          const err = new Error('update activity gate stage directory is not empty');
          err.code = 'update-lease-stage-invalid';
          throw err;
        }
        const ownerPayload = `${JSON.stringify({ pid: process.pid, lockToken, acquiredAt: new Date().toISOString() })}\n`;
        const created = handleFs.createExclusiveChildFile(openedStage, ownerName, ownerPayload);
        if (!created.ok) {
          const err = new Error(`failed to create stage owner file: ${created.reason}`);
          err.code = 'update-lease-stage-owner-failed';
          throw err;
        }
        if (!handleFs.verifyPinnedParent(pinnedParent) || !handleFs.verifyPinnedDirAtPath(openedStage)) {
          const err = new Error('update activity gate stage directory changed during owner write');
          err.code = 'update-lease-stage-invalid';
          throw err;
        }
      } finally {
        openedStage.close();
      }

      const deadline = Date.now() + 2_000;
      const contentionCodes = new Set(['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES']);
      let missingAfterPermError = 0;
      for (;;) {
        if (!handleFs.verifyPinnedParent(pinnedParent)) {
          const err = new Error('update activity gate parent directory changed before lock publish');
          err.code = 'update-lease-parent-changed';
          throw err;
        }
        try {
          handleFs.renameChildEntry(pinnedParent, stagedDir, lockDirInParent);
          published = true;
        } catch (error) {
          if (!contentionCodes.has(error?.code)) throw error;
          if (existsSync(lockDirInParent)) {
            missingAfterPermError = 0;
            if (tryEvictStaleLock(handleFs, pinnedParent, lockDirInParent, lockDirName, aliveCheck)) continue;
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
        const lock = {
          lockDir: lockDirInParent,
          lockDirName,
          lockToken,
          ownerName,
          ownerFile: path.join(lockDirInParent, ownerName),
          identity: stagedIdentity,
          pinnedParent,
        };
        // 严格将新锁身份绑定到 rename 前的 stagedIdentity，拦截 rename 后瞬间替换为同内容异目录的竞态。
        if (!handleFs.verifyPinnedParent(pinnedParent)) {
          const err = new Error('update activity gate parent directory changed after lock publish');
          err.code = 'update-lease-lock-lost';
          err.lockDirCleanup = { ok: false, residual: true, reason: 'parent-changed' };
          throw err;
        }
        const postPublish = handleFs.openPinnedDir(
          pinnedParent,
          lockDirInParent,
          lockDirName,
          { shareDelete: true, expectedIdentity: stagedIdentity },
        );
        if (!postPublish.ok) {
          const cleanup = cleanupPublishedLockDir(handleFs, pinnedParent, lock, { allowIdentityFallback: true });
          const lost = new Error('update activity gate lock directory identity changed after publish');
          lost.code = 'update-lease-lock-lost';
          lost.lockDirCleanup = cleanup;
          throw lost;
        }
        postPublish.close();

        if (!isLockOwnedBy(lock)) {
          const cleanup = cleanupPublishedLockDir(handleFs, pinnedParent, lock, { allowIdentityFallback: false });
          if (cleanup.residual) {
            registerAbandonedLock(handleFs, pinnedParent, lock, 'lock-lost', {
              source: 'publish-lost',
              ownerDeletedBySelf: cleanup.ownerDeleted === true,
              aliveCheck,
            });
          }
          const lost = new Error('update activity gate lock lost immediately after publish');
          lost.code = 'update-lease-lock-lost';
          lost.lockDirCleanup = cleanup;
          throw lost;
        }
        transferredParent = true;
        return lock;
      }
    } finally {
      if (!published) {
        cleanupStagedLockDir(handleFs, pinnedParent, stagedDir, stagedDirName, ownerName, lockToken, stagedIdentity);
      }
    }
  } finally {
    if (!transferredParent) {
      pinnedParent.close();
    }
  }
}

export function withUpdateActivityLock(paths, fn, options = {}) {
  const lock = acquireLock(paths.lockDir, options);
  let fnError = null;
  let result;
  try {
    result = fn(lock);
  } catch (error) {
    fnError = error;
  }
  let releaseError = null;
  let releaseResult = null;
  try {
    releaseResult = releaseLock(lock);
  } catch (error) {
    releaseError = error;
  }
  const releaseFailed = releaseError !== null
    || (releaseResult !== null && releaseResult?.released === false);
  if (fnError !== null) throw fnError;
  if (releaseFailed) {
    // fn 已提交（如写入新租约并签发 ownerId）后锁目录未删净时，保留可重试结果/ownerId 并登记遗留锁，
    // 由后续取锁前的显式恢复清理/隔离；不丢失 result 或让活动租约永久卡在 busy。
    if (result !== null && typeof result === 'object') {
      try {
        Object.defineProperty(result, 'lockReleasePending', {
          value: true,
          enumerable: false,
          configurable: true,
        });
        Object.defineProperty(result, 'lockReleaseError', {
          value: releaseError ?? new Error(`lock release failed: ${releaseResult?.reason ?? 'unknown'}`),
          enumerable: false,
          configurable: true,
        });
      } catch { /* ignore */ }
    }
    return result;
  }
  return result;
}

function assertLockHeld(lock) {
  if (lock !== null && !isLockOwnedBy(lock)) {
    const lost = new Error('update activity gate lock lost before commit');
    lost.code = 'update-lease-lock-lost';
    throw lost;
  }
}

function writeAllSync(fd, payload) {
  const buffer = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  let offset = 0;
  while (offset < buffer.length) {
    const remaining = buffer.length - offset;
    const written = writeSync(fd, buffer, offset, remaining);
    if (!Number.isInteger(written) || written <= 0 || written > remaining) {
      const err = new Error('short write while persisting update activity file');
      err.code = 'update-lease-write-failed';
      throw err;
    }
    offset += written;
  }
  return buffer.length;
}

function verifyWrittenFileSize(fd, expectedBytes) {
  const st = fstatSync(fd, { bigint: true });
  if (!st.isFile() || st.size !== BigInt(expectedBytes)) {
    const err = new Error('update activity file incomplete after write');
    err.code = 'update-lease-write-failed';
    throw err;
  }
}

function writeJsonAtomic(filePath, value, lock = null) {
  const targetDir = lock !== null && lock.pinnedParent
    ? lock.pinnedParent.finalPath
    : path.dirname(filePath);
  const targetPath = lock !== null && lock.pinnedParent
    ? path.join(lock.pinnedParent.finalPath, path.basename(filePath))
    : filePath;
  const pinnedPosix = lock !== null && lock.pinnedParent && typeof lock.pinnedParent.fd === 'number';
  if (lock !== null && lock.pinnedParent) {
    const handleFs = loadHandleFs();
    if (handleFs === null || !handleFs.verifyPinnedParent(lock.pinnedParent)) {
      const lost = new Error('update activity gate parent directory changed before commit');
      lost.code = 'update-lease-lock-lost';
      throw lost;
    }
  } else {
    mkdirSync(targetDir, { recursive: true });
  }
  const temp = `${targetPath}.tmp-${process.pid}-${Date.now()}-${tokenSequence += 1}`;
  const tempName = path.basename(temp);
  const payload = `${JSON.stringify(value, null, 2)}\n`;
  let tempCreated = false;
  try {
    if (pinnedPosix) {
      const handleFs = requireHandleFs();
      const created = handleFs.createExclusiveChildFile(lock.pinnedParent, tempName, payload);
      if (!created.ok) {
        const err = new Error(`failed to create temp file: ${created.reason}`);
        err.code = 'EIO';
        throw err;
      }
      tempCreated = true;
    } else {
      const exclFlags = (fsConstants.O_WRONLY ?? 1)
        | (fsConstants.O_CREAT ?? 0)
        | (fsConstants.O_EXCL ?? 0)
        | (fsConstants.O_NOFOLLOW ?? 0);
      const fd = openSync(temp, exclFlags, 0o600);
      tempCreated = true;
      try {
        const written = writeAllSync(fd, payload);
        verifyWrittenFileSize(fd, written);
      } finally {
        closeSync(fd);
      }
    }
    assertLockHeld(lock);
    if (pinnedPosix) {
      requireHandleFs().renameChildEntry(lock.pinnedParent, tempName, path.basename(targetPath));
    } else {
      renameSync(temp, targetPath);
    }
    if (lock !== null && lock.pinnedParent) {
      const handleFs = loadHandleFs();
      if (handleFs === null || !handleFs.verifyPinnedParent(lock.pinnedParent)) {
        const lost = new Error('update activity gate parent directory changed during commit');
        lost.code = 'update-lease-lock-lost';
        throw lost;
      }
    }
  } catch (error) {
    if (tempCreated) {
      try {
        if (pinnedPosix) {
          const handleFs = loadHandleFs();
          if (handleFs !== null && handleFs.verifyPinnedParent(lock.pinnedParent)) {
            handleFs.deleteChildEntryNoFollow(lock.pinnedParent, tempName);
          }
        } else if (lock === null || !lock.pinnedParent) {
          unlinkSync(temp);
        } else {
          const handleFs = loadHandleFs();
          if (handleFs !== null && handleFs.verifyPinnedParent(lock.pinnedParent)) unlinkSync(temp);
        }
      } catch { /* ignore */ }
    }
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
    if (lock !== null && lock.pinnedParent && typeof lock.pinnedParent.fd === 'number') {
      const handleFs = requireHandleFs();
      const del = handleFs.deleteChildEntryNoFollow(lock.pinnedParent, path.basename(activeFile));
      if (!del.ok && !del.notFound) {
        const err = new Error('failed to remove host active operations file');
        err.code = 'update-lease-write-failed';
        throw err;
      }
    } else {
      try { unlinkSync(activeFile); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
    }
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

function buildPendingReleaseSnapshot(record, ownerId) {
  if (record === null || typeof record !== 'object') return null;
  return {
    ownerId,
    pid: validPid(record.pid),
    target: typeof record.target === 'string' && record.target.trim() !== '' ? record.target : null,
    startedAt: typeof record.startedAt === 'string' && record.startedAt !== '' ? record.startedAt : null,
  };
}

function registerPendingReleaseOwner(ownerId, record = null) {
  const snapshot = buildPendingReleaseSnapshot(record, ownerId);
  if (snapshot === null) {
    inProcessPendingReleaseOwners.set(ownerId, { ownerId, pid: null, target: null, startedAt: null });
    return;
  }
  inProcessPendingReleaseOwners.set(ownerId, snapshot);
}

/** 登记本进程已完成操作但释放归属暂不可确认的 ownerId 与取得/进入 pending 时的原始身份快照。 */
export function markUpdateActivityLeaseReleasePending(ownerOrOptions = null, snapshot = null) {
  const ownerId = extractOwnerId(ownerOrOptions);
  if (ownerId === null) return false;
  if (snapshot !== null && typeof snapshot === 'object') {
    inProcessPendingReleaseOwners.set(ownerId, {
      ownerId,
      pid: validPid(snapshot.pid),
      target: typeof snapshot.target === 'string' && snapshot.target.trim() !== '' ? snapshot.target : null,
      startedAt: typeof snapshot.startedAt === 'string' && snapshot.startedAt !== '' ? snapshot.startedAt : null,
    });
  } else {
    inProcessPendingReleaseOwners.set(ownerId, { ownerId, pid: null, target: null, startedAt: null });
  }
  return true;
}

/** 读取本进程登记的 pending 原始身份快照（供恢复入口在首次读取前固定并对照锁内复核）。 */
export function getUpdateActivityLeasePendingSnapshot(ownerOrOptions = null) {
  const ownerId = extractOwnerId(ownerOrOptions);
  if (ownerId === null) return null;
  const snapshot = inProcessPendingReleaseOwners.get(ownerId);
  if (!snapshot) return null;
  return { ...snapshot };
}

/**
 * 尝试取得更新安装租约：已有租约返回 update-in-progress；旧硬件操作未结算返回 host-operation-in-progress。
 * 每次签发全新 ownerId（绝不复用调用方传入 record 中的旧 ownerId）。
 * 合同：record.target 可省略以兼容仅作占用门禁的调用方，但无 target 租约保持 Host 阻塞，
 * 且任何提供 record.target 的恢复/接管入口都会以 update-lease-invalid/target-mismatch 拒绝覆盖它；
 * 需要崩溃后可恢复的安装/回滚操作必须提供规范化的 installDir target。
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
function describeLeaseSnapshot(lease) {
  if (!lease.active) return { state: 'absent', reason: null, ownerId: null };
  if (lease.record === null) {
    return {
      state: lease.reason === 'update-lease-unreadable' ? 'unreadable' : 'invalid',
      reason: lease.reason ?? 'update-lease-invalid',
      ownerId: null,
    };
  }
  const ownerId = validOwnerId(lease.record.ownerId);
  if (ownerId === null) {
    return { state: 'invalid', reason: 'update-lease-invalid', ownerId: null };
  }
  return { state: 'present', reason: lease.reason ?? 'update-in-progress', ownerId };
}

function buildLeaseRecordForHandoff(leaseRecord, state, patch, ownerId) {
  const nextRecord = {
    ...leaseRecord,
    ...patch,
    schemaVersion: 1,
    product: 'Skylight',
    state,
    ownerId: leaseRecord.ownerId,
    pid: leaseRecord.pid,
    startedAt: leaseRecord.startedAt,
    updatedAt: new Date().toISOString(),
    handoff: true,
  };
  return nextRecord;
}

export function handoffUpdateActivityLease(paths, state, patch = {}, options = {}) {
  const ownerId = extractOwnerId(options);
  if (ownerId === null) {
    return {
      handedOff: false,
      persisted: false,
      reason: 'owner-required',
      latest: { state: 'unconfirmed', reason: 'owner-required', ownerId: null },
    };
  }
  const targetState = UPDATE_LEASE_STATES.has(state) ? state : 'recovering';
  try {
    return withUpdateActivityLock(paths, (lock) => {
      const lease = readUpdateActivityLease(paths);
      const latest = describeLeaseSnapshot(lease);
      if (!lease.active) {
        return { handedOff: false, persisted: false, reason: 'not-found', latest };
      }
      if (lease.record === null) {
        return { handedOff: false, persisted: false, reason: lease.reason ?? 'update-lease-invalid', latest };
      }
      if (lease.record.ownerId !== ownerId) {
        return { handedOff: false, persisted: false, reason: 'owner-mismatch', latest };
      }
      try {
        const nextRecord = buildLeaseRecordForHandoff(lease.record, targetState, patch, ownerId);
        writeJsonAtomic(paths.leaseFile, nextRecord, lock);
        inProcessHandedOffOwners.add(ownerId);
        inProcessPendingReleaseOwners.delete(ownerId);
        return {
          handedOff: true,
          persisted: true,
          reason: null,
          latest: { state: 'owned', reason: 'update-in-progress', ownerId },
        };
      } catch (error) {
        const current = readUpdateActivityLease(paths);
        const currentLatest = describeLeaseSnapshot(current);
        if (current.active
          && current.record !== null
          && current.record.ownerId === ownerId
          && current.record.pid === process.pid) {
          inProcessHandedOffOwners.add(ownerId);
          inProcessPendingReleaseOwners.delete(ownerId);
          const committed = current.record.handoff === true
            && current.record.state === targetState
            && patchMatchesHandoffRecord(current.record, patch);
          return {
            handedOff: true,
            persisted: committed,
            reason: committed ? (error?.code ?? 'commit-confirmed') : 'write-failed',
            error,
            latest: currentLatest,
          };
        }
        if (!current.active) {
          return { handedOff: false, persisted: false, reason: 'not-found', error, latest: currentLatest };
        }
        if (current.record !== null) {
          return { handedOff: false, persisted: false, reason: 'owner-mismatch', error, latest: currentLatest };
        }
        if (lease.record.pid === process.pid) {
          registerPendingReleaseOwner(ownerId, lease.record);
        }
        return { handedOff: false, persisted: false, reason: 'owner-unconfirmed', error, latest: currentLatest };
      }
    });
  } catch (error) {
    const current = readUpdateActivityLease(paths);
    const latest = describeLeaseSnapshot(current);
    if (current.active
      && current.record !== null
      && current.record.ownerId === ownerId
      && current.record.pid === process.pid) {
      inProcessHandedOffOwners.add(ownerId);
      inProcessPendingReleaseOwners.delete(ownerId);
      const committed = current.record.handoff === true
        && current.record.state === targetState
        && patchMatchesHandoffRecord(current.record, patch);
      return {
        handedOff: true,
        persisted: committed,
        reason: committed ? (error?.code ?? 'commit-confirmed') : 'write-failed',
        error,
        latest,
      };
    }
    if (!current.active) {
      return { handedOff: false, persisted: false, reason: 'not-found', error, latest };
    }
    if (current.record !== null) {
      return { handedOff: false, persisted: false, reason: 'owner-mismatch', error, latest };
    }
    return { handedOff: false, persisted: false, reason: 'owner-unconfirmed', error, latest };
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
  const expectedLease = options?.expectedLease ?? null;
  const verifyLocked = typeof options?.verifyLocked === 'function' ? options.verifyLocked : null;
  const matchesTarget = typeof options?.matchesTarget === 'function' ? options.matchesTarget : null;
  const allowLiveOwner = options?.allowLiveOwner === true;
  return withUpdateActivityLock(paths, (lock) => {
    const active = readActiveOperationsFile(paths.activeFile);
    if (active.length > 0) return { ok: false, reason: 'host-operation-in-progress', active };
    const existing = readUpdateActivityLease(paths);
    let previousOwnerId = null;
    let previousPid = null;
    if (expectedLease !== null) {
      if (typeof expectedLease !== 'object'
        || typeof expectedLease.ownerId !== 'string'
        || validPid(expectedLease.pid) === null
        || typeof expectedLease.target !== 'string') {
        return { ok: false, reason: 'update-lease-expected-invalid' };
      }
      if (!existing.active
        || existing.record === null
        || existing.record.ownerId !== expectedLease.ownerId
        || existing.record.pid !== expectedLease.pid
        || !leaseTargetsMatch(existing.record.target, expectedLease.target, matchesTarget)
        || (Object.prototype.hasOwnProperty.call(expectedLease, 'startedAt')
          && expectedLease.startedAt !== null
          && existing.record.startedAt !== expectedLease.startedAt)) {
        return { ok: false, reason: 'update-lease-changed' };
      }
    }
    const recordHasTarget = record !== null
      && typeof record === 'object'
      && Object.prototype.hasOwnProperty.call(record, 'target');
    const recordTarget = recordHasTarget
      && typeof record.target === 'string'
      && normalizeLeaseTarget(record.target) !== ''
      ? record.target
      : null;
    if (recordHasTarget && existing.active && existing.record !== null) {
      // 目标相关接管必须 fail-closed：磁盘旧租约缺失/空白/非字符串 target 视为未验证身份，
      // 不得因为字段不可比较而跳过跨目标守卫进入 handoff 覆盖写入。
      const existingTargetValid = typeof existing.record.target === 'string'
        && normalizeLeaseTarget(existing.record.target) !== '';
      if (!existingTargetValid) {
        return { ok: false, reason: 'update-lease-invalid' };
      }
      if (recordTarget === null || !leaseTargetsMatch(existing.record.target, recordTarget, matchesTarget)) {
        return { ok: false, reason: 'update-lease-target-mismatch' };
      }
    }
    if (verifyLocked !== null && verifyLocked(lock) !== true) {
      return { ok: false, reason: options?.verifyFailureReason ?? 'update-transaction-changed' };
    }
    if (existing.active) {
      if (existing.record === null) {
        return { ok: false, reason: existing.reason ?? 'update-lease-invalid' };
      }
      previousOwnerId = validOwnerId(existing.record.ownerId);
      previousPid = validPid(existing.record.pid);
      if (!isUpdateActivityLeaseHandedOff(existing.record) && allowLiveOwner !== true) {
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
    if (previousOwnerId !== null) {
      inProcessHandedOffOwners.delete(previousOwnerId);
      inProcessPendingReleaseOwners.delete(previousOwnerId);
    }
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
      inProcessPendingReleaseOwners.delete(ownerId);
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
    if (lock !== null && lock.pinnedParent && typeof lock.pinnedParent.fd === 'number') {
      const handleFs = requireHandleFs();
      const del = handleFs.deleteChildEntryNoFollow(lock.pinnedParent, path.basename(paths.leaseFile));
      if (!del.ok && !del.notFound) {
        const err = new Error('failed to remove update activity lease file');
        err.code = 'EACCES';
        throw err;
      }
    } else {
      try {
        unlinkSync(paths.leaseFile);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
    }
    inProcessHandedOffOwners.delete(ownerId);
    inProcessPendingReleaseOwners.delete(ownerId);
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
