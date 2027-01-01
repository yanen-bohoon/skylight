/**
 * bench-registry 测试替身：假文件系统（含可控 barrier、按操作/次序注入故障、大小写模式）、
 * 假时钟与 P1 合法 bench 记录夹具。测试不触碰真实设备/串口；真实文件系统只用于权限回归。
 */
import { deriveBenchId } from '../host/bench-contract.js';
import { createHostEvidence } from '../host/bench-host-issuer.js';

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
 * 假文件系统：实现 bench-registry 需要的 9 个异步方法（含 `realpath`）并记录操作历史。
 * - `readFile` 只返回字节（`Buffer`），与严格入口的 fatal UTF-8 契约一致；
 *   `setFileBytes(path, bytes)` 可直接写入原始字节（用于 byte-level 损坏回归）。
 * - `caseInsensitive` 模拟 Windows 大小写不敏感文件系统路径解析；
 * - `holdNext(op, { write })` 在指定操作中途挂起（write: 'full' | 'partial'），返回 entered/release；
 * - `failNext(op, { code, skipCount, after })` / `failAlways(op, { code })` 注入稳定失败；
 * - `write` 的 after='partial' 会先写一半临时文件再抛错，用于覆盖半写回滚。
 */
const isRootPath = (value) => value === '/' || /^[A-Za-z]:[\\/]?$/u.test(value);

const parentPath = (value) => {
  const text = String(value);
  if (isRootPath(text)) return null;
  const trimmed = text.replace(/[\\/]+$/u, '');
  if (trimmed.length === 0) return null;
  const separator = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  if (separator < 0) return null;
  if (separator === 0) return '/';
  const parent = trimmed.slice(0, separator);
  if (/^[A-Za-z]:$/u.test(parent)) return `${parent}\\`;
  return parent;
};

export function createFakeFileSystem(initial = {}, { caseInsensitive = false } = {}) {
  const files = new Map();
  // 原始字节文件（损坏 UTF-8 用例）；存在时优先于 files 返回。
  const byteFiles = new Map();
  const modes = new Map();
  const directories = new Set();
  const writes = [];
  const renames = [];
  const chmods = [];
  const mkdirs = [];
  const unlinks = [];
  const fsyncFiles = [];
  const fsyncDirs = [];
  const operations = [];
  // 路径规范化查询单独记录，不混入存储操作序列（operations）。
  const realpaths = [];
  const faults = new Map();
  const alwaysFaults = new Map();
  let pendingHold = null;

  const keyOf = (value) => {
    const text = String(value);
    return caseInsensitive ? text.toLowerCase() : text;
  };

  const ensureAncestors = (filePath) => {
    let parent = parentPath(filePath);
    while (parent !== null) {
      directories.add(keyOf(parent));
      if (isRootPath(parent)) break;
      parent = parentPath(parent);
    }
  };

  const install = (path, text, mode = undefined) => {
    const key = keyOf(path);
    byteFiles.delete(key);
    files.set(key, String(text));
    if (mode !== undefined) modes.set(key, mode);
    else if (!modes.has(key)) modes.set(key, 0o600);
    ensureAncestors(path);
  };

  const installBytes = (path, bytes, mode = undefined) => {
    const key = keyOf(path);
    files.delete(key);
    byteFiles.set(key, Buffer.from(bytes));
    if (mode !== undefined) modes.set(key, mode);
    else if (!modes.has(key)) modes.set(key, 0o600);
    ensureAncestors(path);
  };

  const hasEntry = (key) => files.has(key) || byteFiles.has(key);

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
    directories,
    writes,
    renames,
    chmods,
    mkdirs,
    unlinks,
    fsyncFiles,
    fsyncDirs,
    operations,
    realpaths,
    setFile(path, text, mode = undefined) {
      install(path, text, mode);
    },
    setFileBytes(path, bytes, mode = undefined) {
      installBytes(path, bytes, mode);
    },
    setCaseInsensitive(value) {
      const next = value === true;
      if (next === caseInsensitive) return;
      throw new Error('caseInsensitive is fixed at construction time');
    },
    readText(path) {
      const key = keyOf(path);
      if (files.has(key)) return files.get(key);
      if (byteFiles.has(key)) return byteFiles.get(key).toString('utf8');
      return undefined;
    },
    readBytes(path) {
      const key = keyOf(path);
      if (byteFiles.has(key)) return Buffer.from(byteFiles.get(key));
      if (files.has(key)) return Buffer.from(files.get(key), 'utf8');
      return undefined;
    },
    hasFile(path) {
      return hasEntry(keyOf(path));
    },
    modeOf(path) {
      return modes.get(keyOf(path));
    },
    hasDirectory(path) {
      return directories.has(keyOf(path));
    },
    tempFiles() {
      return [...files.keys(), ...byteFiles.keys()].filter((key) => key.endsWith('.tmp'));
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
      const key = keyOf(path);
      if (!hasEntry(key)) {
        const error = new Error(`ENOENT: ${path}`);
        error.code = 'ENOENT';
        throw error;
      }
      void encoding;
      // 测试替身只提供字节；严格模式由 bench-registry 自己 fatal 解码。
      return byteFiles.has(key) ? Buffer.from(byteFiles.get(key)) : Buffer.from(files.get(key), 'utf8');
    },

    async writeFile(path, data, options = {}) {
      operations.push({ op: 'writeFile', path, mode: options.mode });
      const key = keyOf(path);
      const fault = takeFault('writeFile');
      if (fault !== null) {
        if (fault.after === 'partial') {
          const text = String(data);
          byteFiles.delete(key);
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
          byteFiles.delete(key);
          files.set(key, text.slice(0, Math.max(1, Math.floor(text.length / 2))));
          await hold.released;
        } else if (hold.write === 'full') {
          byteFiles.delete(key);
          files.set(key, String(data));
          await hold.released;
        } else {
          await hold.released;
        }
      }
      const text = String(data);
      byteFiles.delete(key);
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
      if (!hasEntry(fromKey)) {
        const error = new Error(`ENOENT: ${from}`);
        error.code = 'ENOENT';
        throw error;
      }
      const toKey = keyOf(to);
      if (byteFiles.has(fromKey)) {
        byteFiles.set(toKey, byteFiles.get(fromKey));
        byteFiles.delete(fromKey);
        files.delete(toKey);
      } else {
        byteFiles.delete(toKey);
        files.set(toKey, files.get(fromKey));
        files.delete(fromKey);
      }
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
      const raw = String(path);
      if (options.recursive !== true) {
        if (!directories.has(keyOf(raw)) && !isRootPath(raw)) directories.add(keyOf(raw));
        return undefined;
      }
      const missing = [];
      let current = raw;
      while (current !== null && current.length > 0) {
        if (directories.has(keyOf(current)) || isRootPath(current)) break;
        missing.unshift(current);
        current = parentPath(current);
      }
      if (missing.length === 0) return undefined;
      for (const item of missing) directories.add(keyOf(item));
      return missing[0];
    },

    async chmod(path, mode) {
      operations.push({ op: 'chmod', path, mode });
      const fault = takeFault('chmod');
      if (fault !== null) throw fault.error;
      const key = keyOf(path);
      if (!hasEntry(key)) {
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
      if (!hasEntry(key)) {
        const error = new Error(`ENOENT: ${path}`);
        error.code = 'ENOENT';
        throw error;
      }
      files.delete(key);
      byteFiles.delete(key);
      modes.delete(key);
      unlinks.push(path);
    },

    async fsyncFile(path) {
      operations.push({ op: 'fsyncFile', path });
      const fault = takeFault('fsyncFile');
      if (fault !== null) throw fault.error;
      if (!hasEntry(keyOf(path))) {
        const error = new Error(`ENOENT: ${path}`);
        error.code = 'ENOENT';
        throw error;
      }
      fsyncFiles.push(path);
    },

    async realpath(path) {
      const text = String(path);
      realpaths.push(text);
      const fault = takeFault('realpath');
      if (fault !== null) throw fault.error;
      const key = keyOf(text);
      if (isRootPath(text) || hasEntry(key) || directories.has(key)) return text;
      const error = new Error(`ENOENT: ${text}`);
      error.code = 'ENOENT';
      throw error;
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

/**
 * 为测试夹具记录签发真实 Host 证据（只用于测试；生产写路径必须由 Host 枚举层提供）。
 * 支持夹具使用的 usb-mac / usb-serial 绑定，其他已知 kind 按 canonical 字段映射。
 */
export function hostEvidenceFor(target) {
  const bindings = Array.isArray(target) ? target : target?.bindings;
  if (!Array.isArray(bindings)) throw new Error('hostEvidenceFor requires a bench or bindings array');
  const evidence = [];
  for (const binding of bindings) {
    if (binding === null || typeof binding !== 'object') {
      throw new Error('hostEvidenceFor received a non-object binding');
    }
    const match = /^bench-v1:[^:]+:([^:]+):(.+)$/u.exec(binding.stableDeviceId ?? '');
    if (match === null) {
      throw new Error(`hostEvidenceFor cannot parse stableDeviceId ${String(binding.stableDeviceId)}`);
    }
    const [, kind, canonical] = match;
    let input;
    if (kind === 'usb-mac') {
      input = { role: binding.role, kind, identitySource: binding.identitySource, mac: canonical };
    } else if (kind === 'usb-serial') {
      input = { role: binding.role, kind, identitySource: binding.identitySource, serial: canonical };
    } else if (kind === 'chip-uid24') {
      input = { role: binding.role, kind, identitySource: binding.identitySource, uid: canonical };
    } else if (kind === 'ssh-host') {
      const colon = canonical.indexOf(':');
      input = {
        role: binding.role,
        kind,
        identitySource: binding.identitySource,
        hostRef: canonical.slice(0, colon),
        hostKeyFingerprint: canonical.slice(colon + 1),
      };
    } else {
      throw new Error(`hostEvidenceFor does not support stable identity kind ${kind}`);
    }
    const created = createHostEvidence(input);
    if (created === null || typeof created !== 'object' || created.ok !== true) {
      throw new Error(`hostEvidenceFor failed to issue evidence: ${JSON.stringify(created)}`);
    }
    evidence.push(created);
  }
  return evidence;
}

export function withBindingRevision(bench, bindingRevision) {
  return { ...bench, bindingRevision };
}

export function makeDocument(projects = {}, revision = 0, version = 1) {
  return { version, revision, projects };
}
