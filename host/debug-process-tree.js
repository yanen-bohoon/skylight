/**
 * OpenOCD 适配器自 spawn 进程树的 Windows Job Object 跟踪（N4 残余）。
 *
 * 为什么需要它：Windows `taskkill /PID <root> /T /F` 只能从**仍存活**的根进程向下枚举
 * 子进程；若 OpenOCD 或包装脚本优雅退出、但留下脱离的孙进程（父 pid 已消失），
 * `taskkill /T` 与按根 pid 的组信号都找不到它们。
 *
 * 这里只把**自己 spawn 的那棵树的根 pid** 放进一个新建的匿名 Job Object（句柄不可继承），
 * 由 Windows 内核保证之后创建的子/孙进程自动继承该 Job 成员资格：
 * - 回收时对 Job 调 `TerminateJobObject`，并按需保留 `taskkill /PID <root> /T /F` 兜底；
 * - 关闭 Job 句柄前显式 `TerminateJobObject`，不依赖 Host 自己被杀时的句柄释放；
 * - Job Object 只包含本适配器 spawn 后放进来的成员，绝不按映像名扫、不碰别的进程。
 *
 * 边界与回退：
 * - 只在 `platform === 'win32'` 启用；POSIX 仍走适配器已有的独立进程组 `kill(-pid)`；
 * - 子进程在放入 Job 前就已经退出、或放入失败（例如已在限制中）、或 koffi 不可用：
 *   静默记为 `active:false`，退回原有 `taskkill /T` 路径，不使 `open` 失败；
 * - koffi 懒加载（与 `serial-native-close.js` 同一模式），非 Windows 或测试注入时不加载原生模块。
 *
 * 缓冲布局按 x64 原生结构显式写入偏移，避免平台对齐差异：
 * JOBOBJECT_EXTENDED_LIMIT_INFORMATION (144 B)：BasicLimitInformation.LimitFlags 在偏移 16；
 * LimitFlags 只设 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE (0x2000)`（其余限制全为 0 = 不限）。
 */

const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS = 9;
const JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION_CLASS = 1;
const EXTENDED_LIMIT_BYTES = 144;
const ACCOUNTING_BYTES = 48;
const ACTIVE_PROCESSES_OFFSET = 40;
const LIMIT_FLAGS_OFFSET = 16;

// PROCESS_SET_QUOTA (0x0100) | PROCESS_TERMINATE (0x0001) | PROCESS_QUERY_LIMITED_INFORMATION (0x1000)
const PROCESS_RIGHTS_FOR_ASSIGN = 0x1101;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const STILL_ACTIVE = 259;

export function createWindowsJobApi({ koffiModule } = {}) {
  const koffi = koffiModule?.default ?? koffiModule;
  if (koffi === null || typeof koffi?.load !== 'function') {
    throw new Error('koffi 不可用');
  }
  const kernel32 = koffi.load('kernel32.dll');
  // koffi 3 形态：`kernel32.func('__stdcall', name, ret, types)`（或 `func(ret, name, types)` 不含调用约定时
  // 必须写 `__stdcall` 前缀的完整签名字符串）。这里统一用 cconv 参数形态避免歧义。
  const fn = (ret, name, types) => kernel32.func('__stdcall', name, ret, types);
  return {
    CreateJobObjectW: fn('void*', 'CreateJobObjectW', ['void*', 'str16']),
    SetInformationJobObject: fn('bool', 'SetInformationJobObject', ['void*', 'int', 'void*', 'uint32']),
    QueryInformationJobObject: fn('bool', 'QueryInformationJobObject', ['void*', 'int', 'void*', 'uint32', 'void*']),
    AssignProcessToJobObject: fn('bool', 'AssignProcessToJobObject', ['void*', 'void*']),
    TerminateJobObject: fn('bool', 'TerminateJobObject', ['void*', 'uint32']),
    OpenProcess: fn('void*', 'OpenProcess', ['uint32', 'bool', 'uint32']),
    GetExitCodeProcess: fn('bool', 'GetExitCodeProcess', ['void*', 'void*']),
    CloseHandle: fn('bool', 'CloseHandle', ['void*']),
    IsProcessInJob: fn('bool', 'IsProcessInJob', ['void*', 'void*', 'void*']),
  };
}

/**
 * 创建一棵进程树的 Job 跟踪器。
 *
 * @param {{
 *   platform?: string,
 *   api?: object | null,
 *   loadApi?: () => object | Promise<object>,
 * }} [options]
 */
export function createProcessTreeTracker({
  platform = process.platform,
  api = null,
  loadApi = null,
} = {}) {
  let jobHandle = null;
  let active = false;
  let assignedRootPid = null;
  let lastError = null;

  async function ensureApi() {
    if (api !== null) return api;
    if (loadApi !== null) return loadApi();
    const mod = await import('koffi');
    return createWindowsJobApi({ koffiModule: mod.default ?? mod });
  }

  async function createForPid(rootPid) {
    if (platform !== 'win32' || active || jobHandle !== null) return { ok: active, active };
    if (!Number.isInteger(rootPid) || rootPid <= 0) return { ok: false, active: false };
    let handle = null;
    let procHandle = null;
    try {
      const k = await ensureApi();
      handle = k.CreateJobObjectW(null, null);
      if (!handle) {
        jobHandle = null;
        return { ok: false, active: false };
      }
      const info = Buffer.alloc(EXTENDED_LIMIT_BYTES);
      info.writeUInt32LE(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, LIMIT_FLAGS_OFFSET);
      const configured = k.SetInformationJobObject(handle, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS, info, info.length);
      if (configured !== true) {
        k.CloseHandle(handle);
        jobHandle = null;
        return { ok: false, active: false };
      }
      procHandle = k.OpenProcess(PROCESS_RIGHTS_FOR_ASSIGN, false, rootPid);
      if (!procHandle) {
        k.CloseHandle(handle);
        jobHandle = null;
        return { ok: false, active: false };
      }
      const assigned = k.AssignProcessToJobObject(handle, procHandle);
      k.CloseHandle(procHandle);
      procHandle = null;
      if (assigned !== true) {
        k.CloseHandle(handle);
        jobHandle = null;
        return { ok: false, active: false };
      }
      jobHandle = handle;
      active = true;
      assignedRootPid = rootPid;
      return { ok: true, active: true };
    } catch (error) {
      lastError = error?.message ?? String(error);
      if (jobHandle !== null) {
        try { (await ensureApi()).CloseHandle(jobHandle); } catch { /* ignore */ }
      }
      jobHandle = null;
      active = false;
      return { ok: false, active: false };
    }
  }

  /** 给已在 Job 里的进程句柄判活（避免 Windows 已退出 pid 仍可被 OpenProcess 打开的误判）。 */
  async function isPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      const k = await ensureApi();
      const h = k.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
      if (!h) return false;
      const code = Buffer.alloc(4);
      const ok = k.GetExitCodeProcess(h, code);
      k.CloseHandle(h);
      return ok === true && code.readUInt32LE(0) === STILL_ACTIVE;
    } catch {
      return true;
    }
  }

  async function activeProcesses() {
    if (jobHandle === null || active !== true) return 0;
    try {
      const k = await ensureApi();
      const info = Buffer.alloc(ACCOUNTING_BYTES);
      const ok = k.QueryInformationJobObject(jobHandle, JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION_CLASS, info, info.length, null);
      if (ok !== true) return 0;
      return info.readUInt32LE(ACTIVE_PROCESSES_OFFSET);
    } catch {
      return 0;
    }
  }

  /**
   * 终止本 Job 里仍存活的全部进程（含父进程退出后脱离的孙进程）。不关句柄，可重复调用。
   */
  async function terminate(exitCode = 1) {
    if (jobHandle === null || active !== true) return false;
    try {
      const k = await ensureApi();
      return k.TerminateJobObject(jobHandle, exitCode) === true;
    } catch {
      return false;
    }
  }

  /** 关闭 Job 句柄（若有存活成员且设了 KILL_ON_JOB_CLOSE，内核也会一并终止）。幂等。 */
  async function disposeHandle() {
    if (jobHandle === null) return;
    const handle = jobHandle;
    jobHandle = null;
    active = false;
    try {
      const k = await ensureApi();
      k.CloseHandle(handle);
    } catch {
      // 句柄已失效。
    }
  }

  function stats() {
    return {
      jobActive: active,
      jobAssignedRootPid: assignedRootPid,
      jobHandleOpen: jobHandle !== null,
      jobLastError: lastError,
    };
  }

  return Object.freeze({ createForPid, terminate, activeProcesses, isPidAlive, disposeHandle, stats });
}
