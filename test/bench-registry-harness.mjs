/**
 * bench-registry 测试替身：假文件系统（含可控 barrier、按操作/次序注入故障、大小写模式）、
 * 假时钟与 P1 合法 bench 记录夹具。测试不触碰真实设备/串口；真实文件系统只用于权限回归。
 */
import { deriveBenchId } from '../host/bench-contract.js';

export const PROJECT_A = 'project-alpha';
export const PROJECT_B = 'project-beta';
export const MAC_A = 'AA:BB:CC:DD:EE:01';
export const MAC_B = 'AA:BB:CC:DD:EE:02';
export const MAC_C = 'AA:BB:CC:DD:EE:03';

const makeFault = (input) => {
  if (input instanceof Error) return { error: input, skipCount: 0, after: null };
  const spec = input !== null && typeof input === 'object' ? input : {};
  const error = new Error(spec.message ?? 'injected failure');
  error.code = spec.code ?? 'EIO';
  return {
    error,
    skipCount: Number.isInteger(spec.skipCount) && spec.skipCount > 0 ? spec.skipCount : 0,
    after: spec.after ?? null,
  };
};

/**
 * 假文件系统：实现 bench-registry 需要的 8 个异步方法并记录操作历史。
 * - `caseInsensitive` 模拟 Windows 大小写不敏感文件系统路径解析；
 * - `holdNext(op, { write })` 在指定操作中途挂起（write: 'full' | 'partial'），返回 entered/release；
 * - `failNext(op, { code, skipCount, after })` / `failAlways(op, { code })` 注入稳定失败；
 * - `write` 的 after='partial' 会先写一半临时文件再抛错，用于覆盖半写回滚。
 */
export function createFakeFileSystem(initial = {}, { caseInsensitive = false } = {}) {
  const files = new Map();
  const modes = new Map();
  const writes = [];
  const renames = [];
  const chmods = [];
  const mkdirs = [];
  const unlinks = [];
  const fsyncFiles = [];
  const fsyncDirs = [];
  const operations = [];
  const faults = new Map();
  const alwaysFaults = new Map();
  let pendingHold = null;

  const keyOf = (value) => {
    const text = String(value);
    return caseInsensitive ? text.toLowerCase() : text;
  };

  const install = (path, text, mode = undefined) => {
    const key = keyOf(path);
    files.set(key, String(text));
    if (mode !== undefined) modes.set(key, mode);
    else if (!modes.has(key)) modes.set(key, 0o600);
  };

  for (const [path, text] of Object.entries(initial)) install(path, text);

  const takeFault = (op) => {
    const always = alwaysFaults.get(op);
    if (always !== undefined) return { ...always, fatal: true };
    const queue = faults.get(op);
    if (queue === undefined || queue.length === 0) return null;
    const head = queue[0];
    if (head.skipCount > 0) {
      head.skipCount -= 1;
      return null;
    }
    queue.shift();
    if (queue.length === 0) faults.delete(op);
    return { ...head, fatal: true };
  };

  const takeHold = (op) => {
    if (pendingHold === null || pendingHold.op !== op) return null;
    const hold = pendingHold;
    pendingHold = null;
    hold.enteredResolve();
    return hold;
  };

  const api = {
    files,
    modes,
    writes,
    renames,
    chmods,
    mkdirs,
    unlinks,
    fsyncFiles,
    fsyncDirs,
    operations,
    setFile(path, text, mode = undefined) {
      install(path, text, mode);
    },
    setCaseInsensitive(value) {
      const next = value === true;
      if (next === caseInsensitive) return;
      throw new Error('caseInsensitive is fixed at construction time');
    },
    readText(path) {
      return files.has(keyOf(path)) ? files.get(keyOf(path)) : undefined;
    },
    hasFile(path) {
      return files.has(keyOf(path));
    },
    modeOf(path) {
      return modes.get(keyOf(path));
    },
    tempFiles() {
      return [...files.keys()].filter((key) => key.endsWith('.tmp'));
    },
    holdNext(op, options = {}) {
      if (pendingHold !== null) throw new Error('a hold is already armed');
      let enteredResolve;
      let releaseResolve;
      const entered = new Promise((resolve) => { enteredResolve = resolve; });
      const released = new Promise((resolve) => { releaseResolve = resolve; });
      pendingHold = {
        op,
        write: options.write ?? 'full',
        enteredResolve,
        released,
      };
      return {
        entered,
        release: () => releaseResolve(),
      };
    },
    failNext(op, input = {}) {
      const queue = faults.get(op) ?? [];
      queue.push(makeFault(input));
      faults.set(op, queue);
    },
    failAlways(op, input = {}) {
      const fault = makeFault(input);
      alwaysFaults.set(op, fault);
    },
    clearFaults() {
      faults.clear();
      alwaysFaults.clear();
    },

    async readFile(path, encoding) {
      operations.push({ op: 'readFile', path });
      const fault = takeFault('readFile');
      if (fault !== null) throw fault.error;
      if (!files.has(keyOf(path))) {
        const error = new Error(`ENOENT: ${path}`);
        error.code = 'ENOENT';
        throw error;
      }
      void encoding;
      return files.get(keyOf(path));
    },

    async writeFile(path, data, options = {}) {
      operations.push({ op: 'writeFile', path, mode: options.mode });
      const key = keyOf(path);
      const fault = takeFault('writeFile');
      if (fault !== null) {
        if (fault.after === 'partial') {
          const text = String(data);
          files.set(key, text.slice(0, Math.max(1, Math.floor(text.length / 2))));
          writes.push({ path, data: String(data), mode: options.mode, partial: true });
          throw fault.error;
        }
        throw fault.error;
      }
      const hold = takeHold('writeFile');
      if (hold !== null) {
        if (hold.write === 'partial') {
          const text = String(data);
          files.set(key, text.slice(0, Math.max(1, Math.floor(text.length / 2))));
          await hold.released;
        } else if (hold.write === 'full') {
          files.set(key, String(data));
          await hold.released;
        } else {
          await hold.released;
        }
      }
      const text = String(data);
      files.set(key, text);
      if (options.mode !== undefined) modes.set(key, options.mode);
      else if (!modes.has(key)) modes.set(key, 0o600);
      writes.push({ path, data: text, mode: options.mode });
    },

    async rename(from, to) {
      operations.push({ op: 'rename', from, to });
      const fault = takeFault('rename');
      if (fault !== null) throw fault.error;
      const fromKey = keyOf(from);
      if (!files.has(fromKey)) {
        const error = new Error(`ENOENT: ${from}`);
        error.code = 'ENOENT';
        throw error;
      }
      const toKey = keyOf(to);
      files.set(toKey, files.get(fromKey));
      files.delete(fromKey);
      if (modes.has(fromKey)) {
        modes.set(toKey, modes.get(fromKey));
        modes.delete(fromKey);
      }
      renames.push([from, to]);
    },

    async mkdir(path, options = {}) {
      operations.push({ op: 'mkdir', path, options });
      const fault = takeFault('mkdir');
      if (fault !== null) throw fault.error;
      mkdirs.push({ path, options });
    },

    async chmod(path, mode) {
      operations.push({ op: 'chmod', path, mode });
      const fault = takeFault('chmod');
      if (fault !== null) throw fault.error;
      const key = keyOf(path);
      if (!files.has(key)) {
        const error = new Error(`ENOENT: ${path}`);
        error.code = 'ENOENT';
        throw error;
      }
      modes.set(key, mode);
      chmods.push({ path, mode });
    },

    async unlink(path) {
      operations.push({ op: 'unlink', path });
      const fault = takeFault('unlink');
      if (fault !== null) throw fault.error;
      const key = keyOf(path);
      if (!files.has(key)) {
        const error = new Error(`ENOENT: ${path}`);
        error.code = 'ENOENT';
        throw error;
      }
      files.delete(key);
      modes.delete(key);
      unlinks.push(path);
    },

    async fsyncFile(path) {
      operations.push({ op: 'fsyncFile', path });
      const fault = takeFault('fsyncFile');
      if (fault !== null) throw fault.error;
      if (!files.has(keyOf(path))) {
        const error = new Error(`ENOENT: ${path}`);
        error.code = 'ENOENT';
        throw error;
      }
      fsyncFiles.push(path);
    },

    async fsyncDirectory(path) {
      operations.push({ op: 'fsyncDirectory', path });
      const fault = takeFault('fsyncDirectory');
      if (fault !== null) throw fault.error;
      fsyncDirs.push(path);
    },
  };
  return api;
}

export function createFakeClock(start = 1_760_000_000_000) {
  let value = start;
  return {
    now: () => value,
    set(next) { value = next; },
    advance(ms) { value += ms; },
  };
}

export const serialBinding = (serial = 'ABC123', overrides = {}) => ({
  role: 'serial',
  stableDeviceId: `bench-v1:serial:usb-serial:${serial}`,
  identitySource: 'usb-descriptor-serial',
  ...overrides,
});

export const probeBinding = (mac = MAC_A, overrides = {}) => ({
  role: 'probe',
  stableDeviceId: `bench-v1:probe:usb-mac:${mac}`,
  identitySource: 'usb-mac',
  probeRef: `probe-ref-${mac}`,
  ...overrides,
});

/**
 * 构造 P1 合法的持久 bench 记录。
 * @param {{ projectKey?: string, mac?: string, serial?: string, alias?: string, roles?: string[], bindingRevision?: number, bindings?: object[] }} [options]
 */
export function makeBench({
  projectKey = PROJECT_A,
  mac = MAC_A,
  serial = 'ABC123',
  alias = 'bench-alpha',
  roles = undefined,
  bindingRevision = 0,
  bindings = undefined,
} = {}) {
  const resolvedRoles = roles ?? ['serial'];
  const resolvedBindings = bindings ?? resolvedRoles.map((role) => {
    if (role === 'probe') return probeBinding(mac);
    if (role === 'serial') return serialBinding(serial);
    throw new Error(`unsupported fixture role ${role}`);
  });
  const targetId = `esp32s3:${mac}`;
  const derived = deriveBenchId({
    projectKey,
    targetId,
    profileRef: 'esp32s3',
    roles: resolvedBindings.map((binding) => binding.role),
    verified: true,
  });
  if (!derived.ok) throw new Error(`fixture benchId derivation failed: ${JSON.stringify(derived)}`);
  return {
    benchId: derived.benchId,
    projectKey,
    targetId,
    alias,
    profileRef: 'esp32s3',
    bindings: resolvedBindings,
    bindingRevision,
  };
}

export function withBindingRevision(bench, bindingRevision) {
  return { ...bench, bindingRevision };
}

export function makeDocument(projects = {}, revision = 0, version = 1) {
  return { version, revision, projects };
}
