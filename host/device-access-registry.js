/**
 * DOT-007：Host 私有、按项目可共享且可撤销的设备访问表（允许集合的唯一来源）。
 *
 * 与物理资源占用（`host/physical-port-lock.js`）严格分开：
 * - 本表只回答“哪个项目有权控制哪台设备/探针”，由 Host 本地受信管理面（已验证的
 *   root + shell，或等价受信启动器）写入；项目令牌、请求自报 MAC/COM/探针序列号、
 *   历史会话或首次 open 都无权写入或自动占有。
 * - 表文档落 `device-access.json`（原子写、按项目 revision 乐观并发），空集合即撤销。
 * - 每条设备引用必须同时给出目标身份与探针身份（多字段绑定），Host 在控制前用真实
 *   枚举/驱动证据核对；裸 COM / MAC / 探针序列号单独不足以入表。
 * - 复用 `DeviceService` 做运行时投影：受信条目会投影成项目内设备 + confirmed 探针端点，
 *   后续 `requireControl` 仍复核端点代次/绑定证据；但访问表本身才是权威允许集合。
 *
 * 本模块不 import 任何 UI/MCP/动作层，也不改变普通 serial 的首次连接路径。
 */

import { canonicalPortPath } from './physical-port-lock.js';
import {
  normalizeRequestedIdentity,
} from './port-catalog.js';
import {
  UNCATEGORIZED_PROJECT_KEY,
  projectKeyProblem,
} from './project-scope.js';

export const DEVICE_ACCESS_FILENAME = 'device-access.json';
const DOCUMENT_VERSION = 1;
const MAX_DEVICE_REFS = 64;
const MAC_PATTERN = /^[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5}$/;
const TARGET_DEVICE_PATTERN = /^esp32s3:([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})$/i;
const TOP_LEVEL_KEYS = Object.freeze(['deviceId', 'target', 'probe']);
const TARGET_KEYS = Object.freeze(['kind', 'mac']);
const PROBE_KEYS = Object.freeze([
  'probeRef', 'kind', 'locator', 'serialNumber', 'mac',
  'vendorId', 'productId', 'pnpId', 'stableId',
]);

export class DeviceAccessError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DeviceAccessError';
    this.code = code;
    if (details !== null && typeof details === 'object' && Object.keys(details).length > 0) {
      this.details = details;
    }
  }
}

const validationError = (message, details = {}) => new DeviceAccessError('session/validation-failed', message, details);

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const textOf = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

const macOf = (value) => {
  const text = textOf(value);
  if (text === null || !MAC_PATTERN.test(text)) return null;
  return text.toUpperCase();
};

/**
 * 仅启动器持有的受限设备访问身份：由 Host 在启动时从启动器注入的受限能力派生，
 * 不是 human/root，不具备关闭主机或终端输入能力，也不能在请求体中伪造。
 */
export function isTrustedLauncherCaller(identity) {
  return isPlainObject(identity)
    && identity.kind === 'launcher'
    && identity.actor === 'launcher'
    && identity.root === false
    && identity.capabilityVersion === 1
    && identity.capabilities?.launcherDeviceAccess === true
    && identity.capabilities?.humanTerminalInput === false
    && identity.capabilities?.shutdownHost === false
    && typeof identity.projectKey === 'string' && identity.projectKey.trim() !== ''
    && Array.isArray(identity.allowedRefs)
    && Number.isFinite(identity.expiresAt);
}

/** 受信调用方只认 Host 已验证的 root + shell 身份，或 Host 启动器受限能力身份。 */
export function isTrustedHostDeviceAccessCaller(identity) {
  if (isPlainObject(identity)
    && identity.root === true
    && identity.kind === 'shell'
    && identity.actor === 'human'
    && identity.capabilities?.humanTerminalInput === true
    && identity.capabilities?.shutdownHost === true) {
    return true;
  }
  return isTrustedLauncherCaller(identity);
}

function trustedCallerProblem(identity) {
  return isTrustedHostDeviceAccessCaller(identity) ? null : 'trusted-host-context-required';
}

function projectKeyOf(value) {
  const problem = projectKeyProblem(value);
  if (problem !== null) throw validationError(problem);
  const key = value.trim();
  if (key === UNCATEGORIZED_PROJECT_KEY) throw validationError('projectKey uncategorized is not an active project');
  return key;
}

function rejectUnknownKeys(value, allowed, label) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw validationError(`${label} 含未知字段 ${key}`, { field: key });
  }
}

function locatorKey(value) {
  const text = textOf(value);
  if (text === null) return null;
  // 端口路径/URI 统一走 item195 的规范路径；`\\.\COM7` / `com7` 与 `COM7` 归到同一键。
  return canonicalPortPath(text) ?? text.toUpperCase();
}

/**
 * 归一化一条受信设备引用。拒绝裸字符串/仅有 MAC/COM/探针序列号的输入，
 * 要求同时绑定目标设备身份与可核实探针身份；探针序列号必须与目标 MAC 相符。
 */
export function normalizeDeviceAccessRef(input) {
  if (!isPlainObject(input)) {
    throw validationError('deviceRefs[] 必须是含目标与探针绑定的对象，不接受裸 MAC/COM/序列号', {
      reason: 'device-ref-not-object',
    });
  }
  rejectUnknownKeys(input, TOP_LEVEL_KEYS, 'deviceRefs[]');
  const deviceIdText = textOf(input.deviceId);
  const deviceMatch = deviceIdText === null ? null : TARGET_DEVICE_PATTERN.exec(deviceIdText);
  if (deviceMatch === null) throw validationError('deviceRefs[].deviceId 必须是 esp32s3:<MAC>');
  const deviceMac = deviceMatch[1].toUpperCase();

  const target = input.target;
  if (!isPlainObject(target)) throw validationError('deviceRefs[].target 必须是对象');
  rejectUnknownKeys(target, TARGET_KEYS, 'deviceRefs[].target');
  if (target.kind !== 'esp32s3') throw validationError('deviceRefs[].target.kind 必须是 esp32s3');
  const targetMac = macOf(target.mac);
  if (targetMac === null) throw validationError('deviceRefs[].target.mac 必须是 MAC');
  if (targetMac !== deviceMac) throw validationError('deviceRefs[].target.mac 必须与 deviceId 一致');

  const probe = input.probe;
  if (!isPlainObject(probe)) throw validationError('deviceRefs[].probe 必须是对象（探针与目标关系不可缺失）');
  rejectUnknownKeys(probe, PROBE_KEYS, 'deviceRefs[].probe');
  const probeRef = textOf(probe.probeRef);
  const probeKind = textOf(probe.kind);
  const probeLocator = textOf(probe.locator);
  if (probeRef === null || probeKind === null || probeLocator === null) {
    throw validationError('deviceRefs[].probe 需要非空 probeRef / kind / locator（COM、MAC 或探针序列号单独不足）');
  }
  const probeSerialText = textOf(probe.serialNumber) ?? textOf(probe.mac);
  const probeSerial = macOf(probeSerialText);
  if (probeSerial === null) throw validationError('deviceRefs[].probe 需要合法 MAC 序列号');
  if (textOf(probe.mac) !== null && macOf(probe.mac) !== probeSerial) {
    throw validationError('deviceRefs[].probe.mac 与 serialNumber 不一致');
  }
  if (probeSerial !== targetMac) {
    throw validationError('deviceRefs[].probe 序列号必须与目标 MAC 形成可核实绑定');
  }
  const normalized = {
    deviceId: `esp32s3:${deviceMac}`,
    target: { kind: 'esp32s3', mac: targetMac },
    probe: {
      probeRef,
      kind: probeKind,
      locator: probeLocator,
      serialNumber: probeSerial,
      ...(textOf(probe.vendorId) === null ? {} : { vendorId: textOf(probe.vendorId).toUpperCase() }),
      ...(textOf(probe.productId) === null ? {} : { productId: textOf(probe.productId).toUpperCase() }),
      ...(textOf(probe.pnpId) === null ? {} : { pnpId: normalizeRequestedIdentity(probe.pnpId) }),
      ...(textOf(probe.stableId) === null ? {} : { stableId: normalizeRequestedIdentity(probe.stableId) }),
    },
  };
  return Object.freeze(normalized);
}

function cloneRef(ref) {
  return {
    deviceId: ref.deviceId,
    target: { ...ref.target },
    probe: { ...ref.probe },
  };
}

/** 访问条目与真实枚举探针的核对（目标 + 探针多字段，而不是单看一个字段）。 */
export function accessRefMatchesProbe(ref, probe) {
  if (!isPlainObject(ref) || !isPlainObject(probe)) return false;
  const targetMac = macOf(ref.target?.mac);
  const probeMac = macOf(probe.mac) ?? macOf(probe.serialNumber) ?? macOf(probe.serial);
  if (targetMac === null || probeMac === null || targetMac !== probeMac) return false;
  if (textOf(probe.probeRef) !== ref.probe.probeRef) return false;
  if (textOf(probe.kind) !== ref.probe.kind) return false;
  if (locatorKey(probe.locator) !== locatorKey(ref.probe.locator)) return false;
  if (ref.probe.vendorId !== undefined && textOf(probe.vendorId)?.toUpperCase() !== ref.probe.vendorId) return false;
  if (ref.probe.productId !== undefined && textOf(probe.productId)?.toUpperCase() !== ref.probe.productId) return false;
  if (ref.probe.pnpId !== undefined
    && normalizeRequestedIdentity(probe.pnpId) !== ref.probe.pnpId
    && normalizeRequestedIdentity(probe.pnpStableId) !== ref.probe.pnpId) return false;
  if (ref.probe.stableId !== undefined) {
    const candidate = textOf(probe.stableId) ?? textOf(probe.pnpId);
    if (normalizeRequestedIdentity(candidate) !== ref.probe.stableId) return false;
  }
  return true;
}

export function accessRefMatchesTarget(ref, targetDeviceId, targetMac = null) {
  if (!isPlainObject(ref)) return false;
  if (ref.deviceId !== targetDeviceId) return false;
  const refMac = macOf(ref.target?.mac);
  const wanted = macOf(targetMac) ?? (typeof targetDeviceId === 'string'
    ? macOf(targetDeviceId.startsWith('esp32s3:') ? targetDeviceId.slice('esp32s3:'.length) : null)
    : null);
  return refMac !== null && wanted !== null && refMac === wanted;
}

export function accessRefFingerprint(ref) {
  return fingerprintOf(normalizeDeviceAccessRef(ref));
}

function fingerprintOf(ref) {
  return [
    ref.deviceId,
    ref.target.mac,
    ref.probe.probeRef,
    ref.probe.kind,
    locatorKey(ref.probe.locator) ?? '',
    ref.probe.serialNumber,
    ref.probe.vendorId ?? '',
    ref.probe.productId ?? '',
    ref.probe.pnpId ?? '',
    ref.probe.stableId ?? '',
  ].join('\u0000');
}

export function accessEndpointIdOf(ref) {
  return `trusted-probe:${ref.probe.probeRef}`;
}

function emptyDocument() {
  return { version: DOCUMENT_VERSION, projects: {} };
}

function normalizeStoredEntry(projectKey, entry) {
  if (!isPlainObject(entry) || entry.projectKey !== projectKey
    || !Number.isInteger(entry.revision) || entry.revision < 0
    || !Array.isArray(entry.devices)) {
    throw new DeviceAccessError('host/internal', 'device-access.json 格式损坏');
  }
  let devices;
  try {
    devices = entry.devices.map((item) => normalizeDeviceAccessRef(item));
  } catch {
    throw new DeviceAccessError('host/internal', 'device-access.json 含非法设备引用');
  }
  return {
    projectKey,
    revision: entry.revision,
    updatedAt: Number.isFinite(entry.updatedAt) ? entry.updatedAt : null,
    devices,
  };
}

function assertDocument(document) {
  if (document === undefined || document === null) return emptyDocument();
  if (!isPlainObject(document) || document.version !== DOCUMENT_VERSION
    || !isPlainObject(document.projects)) {
    throw new DeviceAccessError('host/internal', 'device-access.json 格式损坏');
  }
  const projects = {};
  for (const [key, entry] of Object.entries(document.projects)) {
    let projectKey;
    try {
      projectKey = projectKeyOf(key);
    } catch {
      throw new DeviceAccessError('host/internal', 'device-access.json 含非法项目键');
    }
    projects[projectKey] = normalizeStoredEntry(projectKey, entry);
  }
  return { version: DOCUMENT_VERSION, projects };
}

function publicEntry(entry) {
  return {
    projectKey: entry.projectKey,
    revision: entry.revision,
    updatedAt: entry.updatedAt,
    devices: entry.devices.map(cloneRef),
  };
}

/**
 * Host 私有的设备访问表 + DeviceService 运行时投影。
 */
export class DeviceAccessRegistry {
  #documents;
  #devices;
  #now;
  #queue = Promise.resolve();
  // 最近一次经队列加载/写入的规范文档；只供同步活体绑定复核（capture 回调等无 await 场景）。
  #cache = null;

  constructor({ documentStore, devices = null, now = Date.now } = {}) {
    if (documentStore === null || typeof documentStore !== 'object'
      || typeof documentStore.read !== 'function' || typeof documentStore.write !== 'function') {
      throw new TypeError('DeviceAccessRegistry requires a documentStore with read() and write()');
    }
    if (typeof now !== 'function') throw new TypeError('DeviceAccessRegistry now must be a function');
    this.#documents = documentStore;
    this.#devices = devices;
    this.#now = now;
  }

  #enqueue(operation) {
    const next = this.#queue.then(operation, operation);
    this.#queue = next.catch(() => {});
    return next;
  }

  async #load() {
    try {
      const document = assertDocument(await this.#documents.read());
      this.#cache = document;
      return document;
    } catch (error) {
      if (error instanceof DeviceAccessError) throw error;
      throw new DeviceAccessError('host/internal', '设备访问表存储不可用');
    }
  }

  async #write(document) {
    try {
      await this.#documents.write(document);
      this.#cache = document;
    } catch {
      throw new DeviceAccessError('host/internal', '设备访问表写入失败');
    }
  }

  #assertTrusted(caller) {
    if (isPlainObject(caller) && caller.kind === 'launcher') {
      if (!isTrustedLauncherCaller(caller)) {
        throw new DeviceAccessError('host/unauthorized', '启动器设备访问身份不可验证', {
          reason: 'launcher-caller-invalid',
        });
      }
      if (this.#now() >= caller.expiresAt) {
        throw new DeviceAccessError('host/unauthorized', '启动器设备访问能力已过期', {
          reason: 'launcher-capability-expired',
          expiresAt: caller.expiresAt,
        });
      }
      return;
    }
    const problem = trustedCallerProblem(caller);
    if (problem !== null) {
      throw new DeviceAccessError('host/unauthorized', '设备访问表只接受 Host 已验证的受信管理面', {
        reason: problem,
      });
    }
  }

  #assertCallerProject(caller, key) {
    if (!isTrustedLauncherCaller(caller)) return;
    if (caller.projectKey !== key) {
      throw new DeviceAccessError('host/unauthorized', '启动器能力绑定到其他项目，拒绝访问本项目的设备访问表', {
        reason: 'launcher-project-mismatch',
      });
    }
  }

  #assertCallerRefs(caller, refs) {
    if (!isTrustedLauncherCaller(caller)) return;
    let allowed;
    try {
      allowed = new Set(caller.allowedRefs.map((ref) => fingerprintOf(normalizeDeviceAccessRef(ref))));
    } catch {
      throw new DeviceAccessError('host/unauthorized', '启动器允许的设备集合不可验证', {
        reason: 'launcher-caller-invalid',
      });
    }
    for (const ref of refs) {
      if (!allowed.has(fingerprintOf(ref))) {
        throw new DeviceAccessError('host/unauthorized', '启动器不能授予其受限能力范围之外的设备', {
          reason: 'launcher-device-out-of-scope',
          deviceId: ref.deviceId,
        });
      }
    }
  }

  #bindingStatus(key, entry, binding) {
    if (!isPlainObject(binding) || !isPlainObject(binding.ref)
      || !Number.isInteger(binding.revision)
      || typeof binding.bindingVersion !== 'string'
      || typeof binding.endpointId !== 'string') {
      return { ok: false, reason: 'binding-unverified' };
    }
    if (binding.projectKey !== undefined && binding.projectKey !== key) {
      return { ok: false, reason: 'binding-unverified' };
    }
    if (entry === null || entry === undefined) {
      return { ok: false, reason: 'device-not-authorized', revision: 0 };
    }
    if (entry.revision !== binding.revision) {
      return {
        ok: false,
        reason: 'binding-version-changed',
        expectedRevision: binding.revision,
        revision: entry.revision,
      };
    }
    let fingerprint;
    let normalized;
    try {
      normalized = normalizeDeviceAccessRef(binding.ref);
      fingerprint = fingerprintOf(normalized);
    } catch {
      return { ok: false, reason: 'binding-unverified', revision: entry.revision };
    }
    const match = entry.devices.find((ref) => fingerprintOf(ref) === fingerprint);
    if (match === undefined) {
      return { ok: false, reason: 'device-not-authorized', revision: entry.revision };
    }
    const bindingVersion = `${key}:${entry.revision}:${fingerprint}`;
    const endpointId = accessEndpointIdOf(match);
    if (binding.bindingVersion !== bindingVersion || binding.endpointId !== endpointId) {
      return { ok: false, reason: 'binding-unverified', revision: entry.revision };
    }
    return {
      ok: true,
      revision: entry.revision,
      bindingVersion,
      endpointId,
      ref: cloneRef(match),
    };
  }

  /** 把一条受信引用投影到 DeviceService（设备 + confirmed 探针端点）。 */
  #projectRef(projectKey, ref, at) {
    if (this.#devices === null || typeof this.#devices?.observeEndpoint !== 'function') return null;
    const scope = { level: 'project', projectKey };
    const mac = ref.target.mac;
    try {
      this.#devices.deviceState({ scope, deviceId: ref.deviceId, now: at });
    } catch (error) {
      if (error?.code !== 'device/not-found') throw error;
      this.#devices.addDevice({
        projectKey,
        deviceId: ref.deviceId,
        alias: `ESP32-S3 ${mac}`,
        identityEvidence: [{
          kind: 'device-identity',
          value: mac,
          source: 'host:trusted-device-access',
          observedAt: at,
        }],
        createdAt: at,
      });
    }
    return this.#devices.observeEndpoint({
      projectKey,
      endpointId: accessEndpointIdOf(ref),
      kind: 'probe',
      locator: ref.probe.locator,
      deviceId: ref.deviceId,
      bindingEvidence: [{
        kind: 'device-identity',
        value: mac,
        source: 'host:trusted-device-access',
        observedAt: at,
      }],
      present: true,
      observedAt: at,
      source: 'host:trusted-device-access',
    });
  }

  #disconnectRef(projectKey, ref, at) {
    if (this.#devices === null || typeof this.#devices?.disconnectDevice !== 'function') return;
    try {
      this.#devices.disconnectDevice({
        scope: { level: 'project', projectKey },
        deviceId: ref.deviceId,
        at,
        reason: 'device-access-revoked',
      });
    } catch {
      // 投影清理失败不改变权威访问表：下一次控制仍以本表为准。
    }
  }

  /**
   * Host 本地受信管理面的唯一写入口。
   *
   * @param {string} projectKey
   * @param {Array<object>} deviceRefs 完整设备引用数组；空数组即撤销
   * @param {number} expectedRevision 当前项目访问表版本（首次为 0）
   * @param {object} caller Host 已验证的身份上下文（root + shell）
   */
  async setProjectDeviceAccess(projectKey, deviceRefs, expectedRevision, caller) {
    return this.#enqueue(async () => {
      this.#assertTrusted(caller);
      const key = projectKeyOf(projectKey);
      this.#assertCallerProject(caller, key);
      if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
        throw validationError('expectedRevision 必须是非负整数');
      }
      if (!Array.isArray(deviceRefs)) throw validationError('deviceRefs 必须是数组');
      if (deviceRefs.length > MAX_DEVICE_REFS) throw validationError(`deviceRefs 最多 ${MAX_DEVICE_REFS} 个`);
      const normalized = [];
      const seen = new Set();
      for (const item of deviceRefs) {
        const ref = normalizeDeviceAccessRef(item);
        const fingerprint = fingerprintOf(ref);
        if (seen.has(fingerprint)) throw validationError('deviceRefs 不能重复', { reason: 'device-ref-duplicate' });
        seen.add(fingerprint);
        normalized.push(ref);
      }
      this.#assertCallerRefs(caller, normalized);
      const document = await this.#load();
      const previous = document.projects[key] ?? { projectKey: key, revision: 0, updatedAt: null, devices: [] };
      if (previous.revision !== expectedRevision) {
        throw new DeviceAccessError('device/stale', '设备访问表版本已变化，拒绝覆盖', {
          reason: 'access-revision-mismatch',
          projectKey: key,
          expectedRevision,
          revision: previous.revision,
        });
      }
      const at = this.#now();
      const next = {
        projectKey: key,
        revision: previous.revision + 1,
        updatedAt: at,
        devices: normalized,
      };
      document.projects[key] = next;
      await this.#write(document);
      // 访问表写入本身不登记设备：运行时投影只在控制前/成功后由受信条目按需建立，
      // 失败/未执行的 open 不得在 DeviceService 留下自动占有痕迹。
      const nextKeys = new Set(next.devices.map(fingerprintOf));
      for (const oldRef of previous.devices) {
        if (!nextKeys.has(fingerprintOf(oldRef))) this.#disconnectRef(key, oldRef, at);
      }
      return publicEntry(next);
    });
  }

  /** 受信只读查询（管理面核对 revision/当前设备范围）。 */
  async getProjectDeviceAccess(projectKey, caller) {
    return this.#enqueue(async () => {
      this.#assertTrusted(caller);
      const key = projectKeyOf(projectKey);
      this.#assertCallerProject(caller, key);
      const document = await this.#load();
      const entry = document.projects[key] ?? { projectKey: key, revision: 0, updatedAt: null, devices: [] };
      return publicEntry(entry);
    });
  }

  /** 运行时内部快照：只返回本项目的允许集合，不含任何其他项目信息。 */
  async snapshot(projectKey) {
    return this.#enqueue(async () => {
      let key;
      try {
        key = projectKeyOf(projectKey);
      } catch {
        return { projectKey: null, revision: 0, devices: [] };
      }
      const document = await this.#load();
      const entry = document.projects[key] ?? { projectKey: key, revision: 0, updatedAt: null, devices: [] };
      return {
        projectKey: key,
        revision: entry.revision,
        devices: entry.devices.map(cloneRef),
      };
    });
  }

  /** 本项目内按目标 deviceId 列出允许引用（越权请求拿不到其他项目内容）。 */
  async allowedRefsForTarget(projectKey, deviceId, targetMac = null) {
    const snap = await this.snapshot(projectKey);
    return snap.devices.filter((ref) => accessRefMatchesTarget(ref, deviceId, targetMac));
  }

  /** 现有会话的后续控制复核：只要当前表仍有该目标引用即可（完整探针核对在 open 前）。 */
  async isDeviceAllowed(projectKey, deviceId) {
    return (await this.allowedRefsForTarget(projectKey, deviceId)).length > 0;
  }

  /** 异步精确复核：登记通道访问绑定（项目 + revision + 完整探针/目标引用指纹）仍有效。 */
  async verifyBinding({ projectKey, binding } = {}) {
    return this.#enqueue(async () => {
      let key;
      try {
        key = projectKeyOf(projectKey);
      } catch {
        return { ok: false, reason: 'device-not-authorized' };
      }
      const document = await this.#load();
      return this.#bindingStatus(key, document.projects[key] ?? null, binding);
    });
  }

  /**
   * 同步活体绑定复核（capture 的 canCapture 等同步回调使用）：读取最近一次队列加载/写入的
   * 访问表缓存，核对登记绑定的 revision 与完整指纹；任何撤销/换绑/revision 推进立即失效。
   */
  checkLiveBinding(projectKey, binding) {
    let key;
    try {
      key = projectKeyOf(projectKey);
    } catch {
      return { ok: false, reason: 'device-not-authorized' };
    }
    if (this.#cache === null) return { ok: false, reason: 'binding-unverified' };
    return this.#bindingStatus(key, this.#cache.projects[key] ?? null, binding);
  }

  /** 同步目标级复核（open 的最终统一校验在拿到完整绑定前使用）。 */
  checkLiveTarget(projectKey, deviceId, targetMac = null) {
    let key;
    try {
      key = projectKeyOf(projectKey);
    } catch {
      return { ok: false, reason: 'device-not-authorized' };
    }
    if (this.#cache === null) return { ok: false, reason: 'binding-unverified' };
    const entry = this.#cache.projects[key] ?? null;
    if (entry === null) return { ok: false, reason: 'device-not-authorized' };
    const allowed = entry.devices.some((ref) => accessRefMatchesTarget(ref, deviceId, targetMac));
    return allowed
      ? { ok: true, revision: entry.revision }
      : { ok: false, reason: 'device-not-authorized', revision: entry.revision };
  }

  /**
   * open 前/驱动提交前的最终核对：绑定版本（revision）+ 目标/探针多字段 + 凭据关系。
   * 返回结构化结果；不返回任何其他项目或未授权设备的信息。
   */
  async verifyForOpen({ projectKey, target, probe, expectedRevision = null } = {}) {
    return this.#enqueue(async () => {
      let key;
      try {
        key = projectKeyOf(projectKey);
      } catch {
        return { ok: false, reason: 'device-not-authorized' };
      }
      const document = await this.#load();
      const entry = document.projects[key] ?? { projectKey: key, revision: 0, updatedAt: null, devices: [] };
      if (expectedRevision !== null && entry.revision !== expectedRevision) {
        return {
          ok: false,
          reason: 'binding-version-changed',
          expectedRevision,
          revision: entry.revision,
        };
      }
      const targetId = textOf(target?.deviceId);
      const targetMac = macOf(target?.mac);
      if (targetId === null || targetMac === null) return { ok: false, reason: 'device-not-authorized' };
      const match = entry.devices.find((ref) => accessRefMatchesTarget(ref, targetId, targetMac)
        && accessRefMatchesProbe(ref, probe));
      if (match === undefined) return { ok: false, reason: 'device-not-authorized', revision: entry.revision };
      return {
        ok: true,
        revision: entry.revision,
        bindingVersion: `${key}:${entry.revision}:${fingerprintOf(match)}`,
        endpointId: accessEndpointIdOf(match),
        ref: cloneRef(match),
      };
    });
  }

  /**
   * 控制成功证据就绪后的运行时投影：重新核对当前访问表 revision + 目标/探针关系，
   * 再把受信条目投影为 DeviceService 的设备 + confirmed 探针端点。
   * 失败/未成功 open 不会走到这里，因此不会产生“首次 open 自动占有”。
   */
  async projectForControl({ projectKey, target, probe, expectedRevision = null } = {}) {
    return this.#enqueue(async () => {
      let key;
      try {
        key = projectKeyOf(projectKey);
      } catch {
        return { ok: false, reason: 'device-not-authorized' };
      }
      const document = await this.#load();
      const entry = document.projects[key] ?? { projectKey: key, revision: 0, updatedAt: null, devices: [] };
      if (expectedRevision !== null && entry.revision !== expectedRevision) {
        return { ok: false, reason: 'binding-version-changed', expectedRevision, revision: entry.revision };
      }
      const targetId = textOf(target?.deviceId);
      const targetMac = macOf(target?.mac);
      if (targetId === null || targetMac === null) return { ok: false, reason: 'device-not-authorized' };
      const match = entry.devices.find((ref) => accessRefMatchesTarget(ref, targetId, targetMac)
        && accessRefMatchesProbe(ref, probe));
      if (match === undefined) return { ok: false, reason: 'device-not-authorized', revision: entry.revision };
      let projected;
      try {
        projected = this.#projectRef(key, match, this.#now());
      } catch {
        return { ok: false, reason: 'binding-unverified', revision: entry.revision };
      }
      if (projected === null || projected.binding !== 'confirmed' || projected.deviceId !== match.deviceId) {
        return { ok: false, reason: 'binding-unverified', revision: entry.revision };
      }
      return {
        ok: true,
        revision: entry.revision,
        bindingVersion: `${key}:${entry.revision}:${fingerprintOf(match)}`,
        endpointId: projected.endpointId,
        endpointGeneration: projected.generation,
        ref: cloneRef(match),
      };
    });
  }
}

export function createDeviceAccessRegistry(options = {}) {
  return new DeviceAccessRegistry(options);
}
