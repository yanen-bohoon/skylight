/**
 * PR #9：首次连接认领（持久化归属，不是授权门）。
 *
 * Host 只按“项目 + 稳定设备身份（esp32s3:<MAC>）”持久记录首次连接事实，用于
 * 会话归属/时间线/设备对象连续性；是否允许连接由宿主可信连接与项目令牌作用域决定，
 * 这里从不返回授权结论。
 *
 * - 认领文档由 `host/ssh-storage.js` 的 `deviceClaims` 槽位提供（`device-claims.json`）；
 * - 同一探针标识上出现新的稳定设备身份时，预检只记录 observed/pending 观察并返回
 *   结构化 `identity-changed`，旧认领保持不动；只有实际 open 成功后 `claimDevice`
 *   才建立首次连接认领（含 firstClaimedAt / source=host:first-connect）；
 * - 不保存令牌、请求体或宿主路径。
 */

export const DEVICE_CLAIMS_FILENAME = 'device-claims.json';
export const DEVICE_CLAIMS_VERSION = 1;

export class DeviceClaimError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DeviceClaimError';
    this.code = code;
    if (details !== null && typeof details === 'object' && Object.keys(details).length > 0) {
      this.details = details;
    }
  }
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const textOf = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);
const MAC_RE = /^[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5}$/;
const SERIAL_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

const CLAIM_PROFILE_PREFIXES = new Set(['esp32s3', 'stm32u5a5', 'arm-cortex-m']);
const deviceIdentityOf = (deviceId) => {
  const text = textOf(deviceId);
  if (text === null) return null;
  const colon = text.indexOf(':');
  if (colon <= 0 || colon === text.length - 1) return null;
  const prefix = text.slice(0, colon).toLowerCase();
  const rawToken = text.slice(colon + 1);
  if (!CLAIM_PROFILE_PREFIXES.has(prefix)) return null;
  if (prefix === 'esp32s3') {
    if (!MAC_RE.test(rawToken)) return null;
    const token = rawToken.toUpperCase();
    return { deviceId: `${prefix}:${token}`, stableIdentity: token, prefix };
  }
  if (prefix === 'stm32u5a5') {
    // U5 目标身份固定为 96-bit UID（24 hex），拒绝短串/多段/前缀混入。
    if (!/^[0-9A-Fa-f]{24}$/.test(rawToken)) return null;
    const token = rawToken.toUpperCase();
    return { deviceId: `${prefix}:${token}`, stableIdentity: token, prefix };
  }
  if (!SERIAL_ID_RE.test(rawToken)) return null;
  const token = rawToken.toUpperCase();
  return { deviceId: `${prefix}:${token}`, stableIdentity: token, prefix };
};

const canonicalDeviceIdOf = (deviceId) => deviceIdentityOf(deviceId)?.deviceId ?? null;
const macOfDeviceId = (deviceId) => deviceIdentityOf(deviceId)?.stableIdentity ?? null;

const emptyDocument = () => ({ version: DEVICE_CLAIMS_VERSION, nextClaimSeq: 1, projects: {}, pending: [] });

function normalizeStoredEndpoint(endpoint) {
  if (!isPlainObject(endpoint)) return null;
  const probeRef = textOf(endpoint.probeRef);
  const locator = textOf(endpoint.locator);
  if (probeRef === null || locator === null) return null;
  return {
    probeRef,
    kind: textOf(endpoint.kind) ?? 'probe',
    locator,
    ...(textOf(endpoint.serialNumber) === null ? {} : { serialNumber: textOf(endpoint.serialNumber).toUpperCase() }),
    ...(textOf(endpoint.vendorId) === null ? {} : { vendorId: textOf(endpoint.vendorId).toUpperCase() }),
    ...(textOf(endpoint.productId) === null ? {} : { productId: textOf(endpoint.productId).toUpperCase() }),
    ...(textOf(endpoint.pnpId) === null ? {} : { pnpId: textOf(endpoint.pnpId) }),
    ...(textOf(endpoint.stableId) === null ? {} : { stableId: textOf(endpoint.stableId) }),
    firstSeenAt: Number.isFinite(endpoint.firstSeenAt) ? endpoint.firstSeenAt : 0,
    lastSeenAt: Number.isFinite(endpoint.lastSeenAt) ? endpoint.lastSeenAt : 0,
  };
}

function normalizeStoredClaim(projectKey, deviceId, raw) {
  const canonical = canonicalDeviceIdOf(deviceId);
  if (!isPlainObject(raw) || raw.projectKey !== projectKey
    || canonical === null || raw.deviceId !== deviceId && canonicalDeviceIdOf(raw.deviceId) !== canonical) {
    throw new DeviceClaimError('host/internal', 'device-claims.json 格式损坏');
  }
  const mac = macOfDeviceId(canonical);
  const stableIdentity = textOf(raw.stableIdentity)?.toUpperCase() ?? null;
  if (mac === null || stableIdentity === null || stableIdentity !== mac) {
    throw new DeviceClaimError('host/internal', 'device-claims.json 含非法设备身份');
  }
  if (!Number.isFinite(raw.firstClaimedAt) || !Number.isFinite(raw.lastSeenAt)) {
    throw new DeviceClaimError('host/internal', 'device-claims.json 格式损坏');
  }
  const endpoints = [];
  if (Array.isArray(raw.endpoints)) {
    for (const item of raw.endpoints) {
      const normalized = normalizeStoredEndpoint(item);
      if (normalized !== null) endpoints.push(normalized);
    }
  }
  return {
    projectKey,
    deviceId: canonical,
    stableIdentity,
    claimSeq: Number.isInteger(raw.claimSeq) && raw.claimSeq > 0 ? raw.claimSeq : 1,
    firstClaimedAt: raw.firstClaimedAt,
    lastSeenAt: raw.lastSeenAt,
    identityEvidence: Array.isArray(raw.identityEvidence)
      ? raw.identityEvidence
        .filter((item) => isPlainObject(item) && textOf(item.kind) !== null && textOf(item.value) !== null)
        .map((item) => ({
          kind: textOf(item.kind),
          value: textOf(item.value),
          source: textOf(item.source) ?? 'host:first-connect',
          observedAt: Number.isFinite(item.observedAt) ? item.observedAt : raw.firstClaimedAt,
        }))
        .slice(0, 8)
      : [],
    endpoints,
  };
}

function normalizePendingEntry(raw) {
  if (!isPlainObject(raw)) return null;
  const projectKey = textOf(raw.projectKey);
  const deviceId = canonicalDeviceIdOf(raw.deviceId);
  const mac = macOfDeviceId(deviceId);
  const stableIdentity = textOf(raw.stableIdentity)?.toUpperCase() ?? null;
  const probeRef = textOf(raw.probeRef);
  if (projectKey === null || projectKey !== projectKey.trim() || mac === null
    || stableIdentity !== mac || probeRef === null || !Number.isFinite(raw.observedAt)) return null;
  const source = textOf(raw.source) ?? 'host:identity-precheck';
  if (source === 'host:first-connect') return null;
  const previousDeviceId = textOf(raw.previousDeviceId);
  return {
    projectKey,
    deviceId,
    stableIdentity,
    probeRef,
    kind: 'device-identity',
    value: mac,
    source,
    status: 'pending',
    observed: true,
    observedAt: raw.observedAt,
    ...(previousDeviceId === null ? {} : { previousDeviceId }),
  };
}

function normalizeDocument(raw) {
  if (raw === undefined || raw === null) return emptyDocument();
  if (!isPlainObject(raw) || raw.version !== DEVICE_CLAIMS_VERSION || !isPlainObject(raw.projects)) {
    throw new DeviceClaimError('host/internal', 'device-claims.json 格式损坏');
  }
  let nextSeq = Number.isInteger(raw.nextClaimSeq) && raw.nextClaimSeq > 0 ? raw.nextClaimSeq : 1;
  const projects = {};
  for (const [projectKey, devices] of Object.entries(raw.projects)) {
    if (textOf(projectKey) === null || projectKey !== projectKey.trim() || !isPlainObject(devices)) {
      throw new DeviceClaimError('host/internal', 'device-claims.json 含非法项目键');
    }
    projects[projectKey] = {};
    for (const [deviceId, entry] of Object.entries(devices)) {
      const claim = normalizeStoredClaim(projectKey, deviceId, entry);
      if (Object.hasOwn(projects[projectKey], claim.deviceId)) {
        throw new DeviceClaimError('host/internal', 'device-claims.json 含重复设备身份');
      }
      nextSeq = Math.max(nextSeq, claim.claimSeq + 1);
      projects[projectKey][claim.deviceId] = claim;
    }
  }
  const pending = [];
  if (raw.pending !== undefined && raw.pending !== null) {
    if (!Array.isArray(raw.pending)) {
      throw new DeviceClaimError('host/internal', 'device-claims.json 格式损坏');
    }
    for (const item of raw.pending) {
      const normalized = normalizePendingEntry(item);
      if (normalized !== null) pending.push(normalized);
    }
  }
  return { version: DEVICE_CLAIMS_VERSION, nextClaimSeq: nextSeq, projects, pending };
}

const cloneClaim = (claim) => ({
  ...claim,
  identityEvidence: claim.identityEvidence.map((item) => ({ ...item })),
  endpoints: claim.endpoints.map((endpoint) => ({ ...endpoint })),
});

const clonePending = (entry) => ({ ...entry });

function upsertPending(document, observation) {
  if (!Array.isArray(document.pending)) document.pending = [];
  const index = document.pending.findIndex((item) => item.projectKey === observation.projectKey
    && item.deviceId === observation.deviceId && item.probeRef === observation.probeRef);
  if (index >= 0) document.pending[index] = observation;
  else document.pending.push(observation);
  if (document.pending.length > 64) document.pending.splice(0, document.pending.length - 64);
}

function removePendingForDevice(document, projectKey, deviceId) {
  if (!Array.isArray(document.pending) || document.pending.length === 0) return;
  document.pending = document.pending.filter((item) => !(item.projectKey === projectKey
    && item.deviceId === deviceId));
}

function endpointOfProbe(probe, at) {
  if (!isPlainObject(probe)) {
    throw new DeviceClaimError('session/validation-failed', '探针信息必须是对象');
  }
  const probeRef = textOf(probe.probeRef);
  const locator = textOf(probe.locator) ?? textOf(probe.path);
  if (probeRef === null || locator === null) {
    throw new DeviceClaimError('session/validation-failed', '探针需要 probeRef 与 locator');
  }
  const serialNumber = textOf(probe.serialNumber) ?? textOf(probe.serial) ?? textOf(probe.mac);
  const serialStorable = serialNumber !== null && (MAC_RE.test(serialNumber) || SERIAL_ID_RE.test(serialNumber));
  return {
    probeRef,
    kind: textOf(probe.kind) ?? 'probe',
    locator,
    ...(serialStorable ? { serialNumber: serialNumber.toUpperCase() } : {}),
    ...(textOf(probe.vendorId) === null ? {} : { vendorId: textOf(probe.vendorId).toUpperCase() }),
    ...(textOf(probe.productId) === null ? {} : { productId: textOf(probe.productId).toUpperCase() }),
    ...(textOf(probe.pnpId) === null ? {} : { pnpId: textOf(probe.pnpId) }),
    ...(textOf(probe.stableId) === null ? {} : { stableId: textOf(probe.stableId) }),
    firstSeenAt: at,
    lastSeenAt: at,
  };
}

function upsertEndpoint(claim, endpoint) {
  const index = claim.endpoints.findIndex((item) => item.probeRef === endpoint.probeRef);
  if (index >= 0) {
    const existing = claim.endpoints[index];
    claim.endpoints[index] = {
      ...existing,
      ...endpoint,
      firstSeenAt: existing.firstSeenAt,
      lastSeenAt: endpoint.lastSeenAt,
    };
    return;
  }
  claim.endpoints.push(endpoint);
  if (claim.endpoints.length > 16) claim.endpoints.splice(0, claim.endpoints.length - 16);
}

/**
 * 持久认领存储。未注入 documentStore 时退化为内存存储（仅直接构造调试服务的单测使用）。
 */
export class DeviceClaimStore {
  #documents;
  #now;
  #queue = Promise.resolve();
  #cache = null;

  constructor({ documentStore = null, now = Date.now } = {}) {
    if (documentStore !== null && (typeof documentStore !== 'object'
      || typeof documentStore.read !== 'function' || typeof documentStore.write !== 'function')) {
      throw new TypeError('DeviceClaimStore documentStore must provide read()/write()');
    }
    if (typeof now !== 'function') throw new TypeError('DeviceClaimStore now must be a function');
    this.#documents = documentStore;
    this.#now = now;
  }

  #enqueue(operation) {
    const next = this.#queue.then(operation, operation);
    this.#queue = next.catch(() => {});
    return next;
  }

  async #load() {
    if (this.#cache !== null) return this.#cache;
    if (this.#documents === null) {
      this.#cache = emptyDocument();
      return this.#cache;
    }
    let raw;
    try {
      raw = await this.#documents.read();
    } catch (error) {
      if (error instanceof DeviceClaimError) throw error;
      throw new DeviceClaimError('host/internal', '设备认领存储不可用', { reason: 'device-claim-read-failed' });
    }
    try {
      this.#cache = normalizeDocument(raw);
    } catch (error) {
      if (error instanceof DeviceClaimError) throw error;
      throw new DeviceClaimError('host/internal', 'device-claims.json 格式损坏');
    }
    return this.#cache;
  }

  async #save(document) {
    this.#cache = document;
    if (this.#documents === null) return;
    try {
      await this.#documents.write(document);
    } catch {
      // 写失败时丢弃已被修改的缓存；同实例后续读取重新以持久化为准，不暴露未落盘认领。
      this.#cache = null;
      throw new DeviceClaimError('host/internal', '设备认领写入失败', { reason: 'device-claim-write-failed' });
    }
  }

  async get(projectKey, deviceId) {
    const project = textOf(projectKey);
    const device = canonicalDeviceIdOf(deviceId);
    if (project === null || device === null) return null;
    return this.#enqueue(async () => {
      const document = await this.#load();
      const claim = document.projects?.[project]?.[device] ?? null;
      return claim === null ? null : cloneClaim(claim);
    });
  }

  async list(projectKey) {
    const project = textOf(projectKey);
    if (project === null) return [];
    return this.#enqueue(async () => {
      const document = await this.#load();
      return Object.values(document.projects?.[project] ?? {}).map(cloneClaim);
    });
  }

  async snapshot() {
    return this.#enqueue(async () => {
      const document = await this.#load();
      return JSON.parse(JSON.stringify(document));
    });
  }

  /**
   * 驱动提交前检查：“同一探针标识上出现不同稳定设备身份”= 换板/身份变化。
   * 旧认领保持不动；预检只记录 observed/pending 观察并返回结构化 identity-changed，
   * 绝不写 firstClaimedAt/source=host:first-connect。下一次使用新设备身份显式重试
   * 时按新对象继续，实际 open 成功后才由 claimDevice 登记首次连接（不是授权门）。
   */
  checkProbeIdentity({ projectKey, deviceId: rawDeviceId, probe, at = undefined } = {}) {
    const project = textOf(projectKey);
    const deviceId = canonicalDeviceIdOf(rawDeviceId);
    const mac = macOfDeviceId(deviceId);
    if (project === null || mac === null) {
      return Promise.reject(new DeviceClaimError('session/validation-failed', '项目键或稳定设备身份无效'));
    }
    const moment = at === undefined ? this.#now() : at;
    let endpoint;
    try {
      endpoint = endpointOfProbe(probe, moment);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.#enqueue(async () => {
      const document = await this.#load();
      const claims = document.projects[project] ?? {};
      const existing = claims[deviceId] ?? null;
      if (existing !== null) {
        return { ok: true, identityChanged: false, claim: cloneClaim(existing) };
      }
      // 同一探针标识最近一次认领属于另一台稳定设备：视为换板/身份变化。
      let latest = null;
      for (const claim of Object.values(claims)) {
        if (claim.deviceId === deviceId) continue;
        if (!claim.endpoints.some((item) => item.probeRef === endpoint.probeRef)) continue;
        if (latest === null || claim.claimSeq > latest.claimSeq) latest = claim;
      }
      if (latest === null) return { ok: true, identityChanged: false, claim: null };
      const pendingMatch = (document.pending ?? []).find((item) => item.projectKey === project
        && item.deviceId === deviceId && item.probeRef === endpoint.probeRef
        && item.stableIdentity === mac && item.previousDeviceId === latest.deviceId) ?? null;
      if (pendingMatch !== null) {
        return {
          ok: true,
          identityChanged: false,
          observed: true,
          pending: true,
          claim: null,
          evidence: clonePending(pendingMatch),
        };
      }
      const observation = {
        projectKey: project,
        deviceId,
        stableIdentity: mac,
        probeRef: endpoint.probeRef,
        kind: 'device-identity',
        value: mac,
        source: 'host:identity-precheck',
        status: 'pending',
        observed: true,
        observedAt: moment,
        previousDeviceId: latest.deviceId,
      };
      upsertPending(document, observation);
      await this.#save(document);
      return {
        ok: false,
        identityChanged: true,
        reason: 'identity-changed',
        previousDeviceId: latest.deviceId,
        deviceId,
        newObject: true,
        observed: true,
        pending: true,
        claim: null,
        evidence: clonePending(observation),
      };
    });
  }

  /**
   * open 拿到真实设备证据后建立/更新认领。设备身份由证据 MAC 决定；同项目同设备
   * 重复连接只更新端点和最后出现时间，不覆盖首次认领时间。
   */
  claimDevice({ projectKey, deviceId: rawDeviceId, probe, evidence = null, at = undefined } = {}) {
    const project = textOf(projectKey);
    const identity = deviceIdentityOf(rawDeviceId);
    const deviceId = identity?.deviceId ?? null;
    const mac = identity?.stableIdentity ?? null;
    if (project === null || mac === null) {
      return Promise.reject(new DeviceClaimError('session/validation-failed', '项目键或稳定设备身份无效'));
    }
    if (isPlainObject(evidence)) {
      const reportedTargetRaw = textOf(evidence.targetDeviceId)
        ?? textOf(evidence.targetIdentity?.deviceId)
        ?? (identity.prefix === 'stm32u5a5' ? textOf(evidence.identity?.uid) : null)
        ?? textOf(evidence.uid);
      if (reportedTargetRaw !== null) {
        const reportedCanonical = canonicalDeviceIdOf(reportedTargetRaw)
          ?? (reportedTargetRaw.includes(':') ? null : canonicalDeviceIdOf(`${identity.prefix}:${reportedTargetRaw}`));
        if (reportedCanonical !== deviceId) {
          return Promise.reject(new DeviceClaimError('device/identity-changed', '连接证据的目标身份与 deviceId 不一致', {
            reason: 'identity-changed',
            expected: deviceId,
            actual: reportedTargetRaw,
          }));
        }
      } else if (identity.prefix === 'esp32s3') {
        const evidenceMac = textOf(evidence.mac)?.toUpperCase() ?? null;
        if (evidenceMac !== null && evidenceMac !== mac) {
          return Promise.reject(new DeviceClaimError('device/identity-changed', '连接证据的设备身份与目标不一致', {
            reason: 'identity-changed',
            expected: deviceId,
            actual: `${identity.prefix}:${evidenceMac}`,
          }));
        }
      }
    }
    const moment = at === undefined ? this.#now() : at;
    let endpoint;
    try {
      endpoint = endpointOfProbe(probe, moment);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.#enqueue(async () => {
      const document = await this.#load();
      document.projects[project] ??= {};
      const existing = document.projects[project][deviceId] ?? null;
      if (existing !== null) {
        if (existing.stableIdentity !== mac) {
          return { ok: false, reason: 'identity-changed', deviceId, previousDeviceId: existing.deviceId };
        }
        existing.lastSeenAt = moment;
        upsertEndpoint(existing, endpoint);
        removePendingForDevice(document, project, deviceId);
        await this.#save(document);
        return { ok: true, created: false, claim: cloneClaim(existing) };
      }
      const created = {
        projectKey: project,
        deviceId,
        stableIdentity: mac,
        claimSeq: document.nextClaimSeq,
        firstClaimedAt: moment,
        lastSeenAt: moment,
        identityEvidence: [{
          kind: 'device-identity',
          value: mac,
          source: 'host:first-connect',
          observedAt: moment,
        }],
        endpoints: [endpoint],
      };
      document.nextClaimSeq += 1;
      document.projects[project][deviceId] = created;
      removePendingForDevice(document, project, deviceId);
      await this.#save(document);
      return { ok: true, created: true, claim: cloneClaim(created) };
    });
  }

  flush() {
    return this.#queue;
  }
}

export function createDeviceClaimStore(options = {}) {
  return new DeviceClaimStore(options);
}

export default DeviceClaimStore;
