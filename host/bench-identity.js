/**
 * 明窗目标板卡发现与四通道统一闭环 P1：L0 纯身份函数（无 I/O、无 Node 内建）。
 *
 * 在 `bench-contract.js` 的常量/schema/Host 证据载体之上实现：
 * - 类型化 v1 稳定设备 ID（`bench-v1:<role>:<kind>:<canonical>`）生成（只接受 Host 证据）；
 * - 克隆 serial 一致性判定（稳定 ID + VID/PID + 实例上下文三维一致）；
 * - 物理等价组 `equivalenceKeys` 与主所有权键 `canonicalOwnershipKey`（跨项目冲突判定）；
 * - benchId / targetId 等契约函数从 bench-contract 重新导出，保持既有导入路径。
 *
 * 重要设计选择：stableDeviceId 只由 `role + kind + canonical` 组成；VID/PID 与枚举实例上下文
 * 不进入 ID，而是作为辅助证据；克隆判定要求三者同时匹配才确认同一物理设备。
 */

import {
  BENCH_ERROR_CODES,
  HOST_REF_PATTERN,
  IDENTITY_SOURCE,
  KIND_ALLOWED_IDENTITY_SOURCES,
  ROLE_ALLOWED_STABLE_ID_KINDS,
  STABLE_DEVICE_ID_PREFIX,
  STABLE_ID_CASE_RULES,
  STABLE_ID_KINDS,
  STABLE_ID_ROLES,
  TARGET_PROFILE_FORMATS,
  benchFailure,
  benchProjectKeyFailure,
  canonicalIdentityForKind,
  safeArrayLength,
  snapshotArrayData,
  snapshotRecordData,
  snapshotTopFields,
  forbiddenSecretFailure,
  identitySourceFailure,
  isHostEvidence,
  readHostEvidence,
  normalizeContainerId,
  normalizeHostInstanceContext,
  normalizeSshFingerprintToken,
  normalizeVidPidPair,
  parseStableDeviceId,
  sha256Hex,
  targetProfileFailure,
} from './bench-contract.js';

export {
  checkBenchIdCollision,
  compareExpectedRevision,
  compareOptionalRevision,
  deriveBenchId,
  deriveBenchIdWithSalt,
  isHostEvidence,
  nextRevision,
  resolveBenchIdCollision,
  resolveTargetId,
  verifyBenchId,
} from './bench-contract.js';

export { sha256Hex };

const isCleanPlainObject = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
};
const hasOwn = (value, key) => Object.hasOwn(value, key);

function safeText(value) {
  try {
    return typeof value === 'string' ? value : String(value);
  } catch {
    return '[unprintable]';
  }
}

function unstableIdentity(message, details = {}, reason = 'unstable-device-id') {
  return benchFailure(BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID, message, details, reason);
}

/* ─────────────────────────── 稳定设备 ID ─────────────────────────── */

const SOURCE_TO_KIND = Object.freeze(
  Object.fromEntries(
    Object.entries(KIND_ALLOWED_IDENTITY_SOURCES).flatMap(([kind, sources]) => sources.map((source) => [source, kind])),
  ),
);

// 真实 Host 证据派生出的稳定 ID 结果登记表：只有本模块 `buildStableIdResult` 返回并冻结的
// 结果对象本身才在私有 WeakSet/WeakMap 中；spread 副本、JSON 恢复对象、反射拷贝与 Proxy 都
// 不在登记表内，因此无法伪造「Host 已核实上下文」来源。
const STABLE_ID_RESULTS = new WeakSet();
const STABLE_ID_RESULT_DATA = new WeakMap();

function buildStableIdResult({ role, evidence, publicEvidence, vidPid, declaredVidPid = null }) {
  const stableDeviceId = `${STABLE_DEVICE_ID_PREFIX}:${role}:${evidence.kind}:${evidence.canonical}`;
  const verifiedVidPid = vidPid ?? null;
  const auxiliary = Object.freeze({
    vidPid: verifiedVidPid,
    instanceContext: evidence.instanceContext ?? null,
    containerId: evidence.containerId ?? null,
    instanceToken: evidence.instanceToken ?? null,
    pnpInstance: evidence.pnpInstance ?? null,
  });
  const result = Object.freeze({
    ok: true,
    stableDeviceId,
    role,
    kind: evidence.kind,
    canonical: evidence.canonical,
    caseRule: STABLE_ID_CASE_RULES[evidence.kind],
    caseSensitive: STABLE_ID_CASE_RULES[evidence.kind] === 'case-sensitive',
    identitySource: evidence.identitySource,
    auxiliary,
    // 调用方在 Host 证据缺 VID/PID 时传入的声明值：只保留可见性，明确标为未核实，
    // 绝不写入 auxiliary.vidPid，也绝不被一致性判定当作已核实来源读取。
    ...(declaredVidPid === null ? {} : {
      declaredAuxiliary: Object.freeze({ vidPid: declaredVidPid, verified: false }),
    }),
    hostEvidence: publicEvidence ?? evidence,
  });
  STABLE_ID_RESULTS.add(result);
  STABLE_ID_RESULT_DATA.set(result, Object.freeze({
    stableDeviceId,
    role,
    kind: evidence.kind,
    canonical: evidence.canonical,
    vidPid: verifiedVidPid,
    instanceContext: auxiliary.instanceContext,
    containerId: auxiliary.containerId,
    instanceToken: auxiliary.instanceToken,
    pnpInstance: auxiliary.pnpInstance,
  }));
  return result;
}

/**
 * 从 Host 证据派生稳定 ID 的显式入口。
 * 证据必须由 Host 枚举层 `createHostEvidence` 签发（私有 WeakSet/WeakMap 登记 + 冻结快照）；
 * 普通 JSON 自报来源、spread 副本与反射 Symbol 伪造都会被拒绝。
 */
function createStableDeviceIdFromHostEvidenceCore(roleOrEvidence, evidenceOrRole, maybeOptions = {}) {
  let role;
  let hostEvidence;
  let options;
  if (isHostEvidence(roleOrEvidence)) {
    hostEvidence = roleOrEvidence;
    if (typeof evidenceOrRole === 'string') {
      role = evidenceOrRole;
      options = maybeOptions;
    } else {
      options = evidenceOrRole === undefined || evidenceOrRole === null ? {} : evidenceOrRole;
      if (isCleanPlainObject(options)) {
        // 只从自有数据描述符读取 role，绝不执行 options 上的访问器 getter；访问器由后续
        // snapshotRecordData(options, { accessors: 'reject' }) 统一拒绝。
        let roleDescriptor;
        try {
          roleDescriptor = Object.getOwnPropertyDescriptor(options, 'role');
        } catch {
          roleDescriptor = undefined;
        }
        if (roleDescriptor !== undefined && 'value' in roleDescriptor && roleDescriptor.value !== undefined) {
          role = roleDescriptor.value;
        }
      }
    }
  } else {
    role = roleOrEvidence;
    hostEvidence = evidenceOrRole;
    options = maybeOptions;
  }
  if (!isCleanPlainObject(options)) {
    return unstableIdentity('stable identity options must be a plain object', {}, 'invalid-identity-input');
  }
  const optionSnap = snapshotRecordData(options, { accessors: 'reject' });
  if (!optionSnap.ok) {
    return unstableIdentity('stable identity options cannot be read as plain data', {}, 'invalid-identity-input');
  }
  if ((role === undefined || role === null) && isHostEvidence(hostEvidence)) {
    const payload = readHostEvidence(hostEvidence);
    role = payload?.role ?? undefined;
  }
  if (role === undefined || role === null) {
    return benchFailure(
      BENCH_ERROR_CODES.UNSUPPORTED_BINDING_ROLE,
      'role is required to derive a stable device identity',
      {},
      'unsupported-binding-role',
    );
  }
  const merged = Object.assign({}, optionSnap.value, { role, hostEvidence });
  return createStableDeviceIdCore(merged);
}

export function createStableDeviceIdFromHostEvidence(...args) {
  try {
    return createStableDeviceIdFromHostEvidenceCore(...args);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID, 'stable identity input cannot be read', {}, 'invalid-identity-input');
  }
}


/**
 * 生成类型化 v1 稳定设备 ID：`bench-v1:<role>:<kind>:<canonical>`。
 *
 * 身份来源必须来自 Host 签发的证据载体：`input.hostEvidence` 必须由 Host 枚举层
 * `host/bench-host-issuer.js` 的 `createHostEvidence` 返回（冻结 + 私有登记表成员身份）。旧调用形态（直接把 `identitySource` 字符串放在请求里）
 * 仅保留用于稳定失败码的校验：来源非法/禁止/候选/与 kind 错配仍返回原有原因；来源看似
 * 可信但缺少 Host 证据时一律返回 bench/unstable-device-id（identity-source-not-host-evidence）。
 */
function createStableDeviceIdCore(input = {}) {
  if (!isCleanPlainObject(input)) {
    return unstableIdentity('stable identity input must be a plain object', {}, 'invalid-identity-input');
  }
  const inputSnap = snapshotTopFields(input, 'reject');
  if (!inputSnap.ok) {
    return unstableIdentity('stable identity input cannot be read', { field: inputSnap.field ?? null }, 'invalid-identity-input');
  }
  input = inputSnap.value;
  const secretFailure = forbiddenSecretFailure(input, 'identity');
  if (secretFailure !== null) return secretFailure;
  const role = input.role;
  if (role === 'rtt') {
    return benchFailure(
      BENCH_ERROR_CODES.RTT_NOT_BINDABLE,
      'RTT is derived from debug and never gets a stable device identity',
      { role },
      'rtt-not-bindable',
    );
  }
  if (!STABLE_ID_ROLES.includes(role)) {
    return benchFailure(
      BENCH_ERROR_CODES.UNSUPPORTED_BINDING_ROLE,
      `role ${safeText(role)} cannot own a bench stable device identity`,
      { role, allowed: STABLE_ID_ROLES },
      'unsupported-binding-role',
    );
  }

  if (hasOwn(input, 'hostEvidence')) {
    const publicEvidence = input.hostEvidence;
    const evidence = readHostEvidence(publicEvidence);
    if (evidence === null) {
      return unstableIdentity(
        'hostEvidence must be issued by the Host issuer (Host enumeration layer; frozen + private registry)',
        { role, reason: 'host-evidence-invalid' },
        'identity-source-not-host-evidence',
      );
    }
    if (hasOwn(input, 'kind') && input.kind !== undefined && input.kind !== evidence.kind) {
      return benchFailure(
        BENCH_ERROR_CODES.IDENTITY_MISMATCH,
        'stable identity kind does not match Host evidence kind',
        { role, kind: input.kind ?? null, evidenceKind: evidence.kind },
        'kind-evidence-mismatch',
      );
    }
    if (hasOwn(input, 'identitySource') && input.identitySource !== undefined && input.identitySource !== evidence.identitySource) {
      return benchFailure(
        BENCH_ERROR_CODES.IDENTITY_MISMATCH,
        'identitySource does not match Host evidence source',
        { role, identitySource: input.identitySource ?? null, evidenceSource: evidence.identitySource },
        'source-evidence-mismatch',
      );
    }
    if (evidence.role !== null && evidence.role !== role) {
      return benchFailure(
        BENCH_ERROR_CODES.IDENTITY_MISMATCH,
        `requested role ${role} does not match Host evidence role ${evidence.role}`,
        { role, evidenceRole: evidence.role },
        'role-evidence-mismatch',
      );
    }
    if (!ROLE_ALLOWED_STABLE_ID_KINDS[role].includes(evidence.kind)) {
      return benchFailure(
        BENCH_ERROR_CODES.IDENTITY_MISMATCH,
        `role ${role} cannot use stable identity kind ${evidence.kind}`,
        { role, kind: evidence.kind, allowed: ROLE_ALLOWED_STABLE_ID_KINDS[role] },
        'role-kind-mismatch',
      );
    }
    const rawFields = ['serial', 'value', 'mac', 'rawMac', 'uid', 'uid24', 'hostRef', 'hostKeyFingerprint', 'fingerprint'];
    if (rawFields.some((field) => hasOwn(input, field) && input[field] !== undefined)) {
      if (evidence.kind === 'ssh-host') {
        if (hasOwn(input, 'hostRef') && input.hostRef !== undefined && input.hostRef !== evidence.hostRef) {
          return benchFailure(
            BENCH_ERROR_CODES.IDENTITY_MISMATCH,
            'raw hostRef conflicts with Host evidence',
            { role, evidenceCanonical: evidence.canonical },
            'identity-evidence-mismatch',
          );
        }
        for (const field of ['hostKeyFingerprint', 'fingerprint']) {
          if (!hasOwn(input, field) || input[field] === undefined || input[field] === null) continue;
          const token = normalizeSshFingerprintToken(input[field]);
          if (token === null) {
            return unstableIdentity('ssh host key fingerprint must be canonical SHA256:<43 base64>', { field }, 'ssh-fingerprint-invalid');
          }
          if (token !== evidence.fingerprintToken) {
            return benchFailure(
              BENCH_ERROR_CODES.IDENTITY_MISMATCH,
              'raw host key fingerprint conflicts with Host evidence',
              { role, field, evidenceCanonical: evidence.canonical },
              'identity-evidence-mismatch',
            );
          }
        }
      } else {
        const canonical = canonicalIdentityForKind(evidence.kind, input);
        if (!canonical.ok) return canonical;
        if (canonical.canonical !== evidence.canonical) {
          return benchFailure(
            BENCH_ERROR_CODES.IDENTITY_MISMATCH,
            'raw identity fields do not match Host evidence canonical identity',
            { role, kind: evidence.kind, evidenceCanonical: evidence.canonical, inputCanonical: canonical.canonical },
            'identity-evidence-mismatch',
          );
        }
      }
    }
    // Host 证据的 VID/PID 是唯一可写入 auxiliary.vidPid 的可信值；调用方提供的 VID/PID
    // 只能与 Host 值冲突校验，缺失时绝不补齐（补值只作为未核实的 declaredAuxiliary 保留）。
    const hostVidPid = evidence.vidPid ?? null;
    const vidPid = hostVidPid;
    let declaredVidPid = null;
    if (hasOwn(input, 'vendorId') || hasOwn(input, 'productId') || hasOwn(input, 'vid') || hasOwn(input, 'pid')) {
      const aux = normalizeVidPidPair(input.vendorId ?? input.vid, input.productId ?? input.pid);
      if (!aux.ok) {
        return unstableIdentity('vendorId/productId auxiliary evidence is malformed', { reason: aux.reason }, aux.reason);
      }
      if (aux.vidPid !== null) {
        if (hostVidPid !== null && hostVidPid !== aux.vidPid) {
          return benchFailure(
            BENCH_ERROR_CODES.IDENTITY_MISMATCH,
            'vendorId/productId conflicts with Host evidence VID/PID',
            { evidenceVidPid: hostVidPid, inputVidPid: aux.vidPid },
            'vid-pid-mismatch',
          );
        }
        if (hostVidPid === null) declaredVidPid = aux.vidPid;
      }
    }
    return buildStableIdResult({ role, evidence, publicEvidence, vidPid, declaredVidPid });
  }

  // 旧调用路径：保留原有失败原因（非法值/来源错误），可信自报来源一律视为未验证。
  const kind = input.kind;
  if (!STABLE_ID_KINDS.includes(kind)) {
    return unstableIdentity(`stable identity kind ${safeText(kind)} is not supported`, { kind: kind ?? null }, 'stable-id-kind-unknown');
  }
  if (!ROLE_ALLOWED_STABLE_ID_KINDS[role].includes(kind)) {
    return benchFailure(
      BENCH_ERROR_CODES.IDENTITY_MISMATCH,
      `role ${role} cannot use stable identity kind ${kind}`,
      { role, kind, allowed: ROLE_ALLOWED_STABLE_ID_KINDS[role] },
      'role-kind-mismatch',
    );
  }
  const source = input.identitySource;
  const sourceFailure = identitySourceFailure(kind, source);
  if (sourceFailure !== null) return sourceFailure;
  const canonical = canonicalIdentityForKind(kind, input);
  if (!canonical.ok) return canonical;
  const auxiliary = normalizeVidPidPair(input.vendorId ?? input.vid, input.productId ?? input.pid);
  if (!auxiliary.ok) {
    return unstableIdentity('vendorId/productId auxiliary evidence is malformed', { reason: auxiliary.reason }, auxiliary.reason);
  }
  return unstableIdentity(
    'identitySource is caller-asserted; identity must come from a Host-issued evidence carrier (createHostEvidence)',
    { role, kind, identitySource: source },
    'identity-source-not-host-evidence',
  );
}

export function createStableDeviceId(...args) {
  try {
    return createStableDeviceIdCore(...args);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID, 'stable identity input cannot be read', {}, 'invalid-identity-input');
  }
}


/* ─────────────────────────── 身份证据一致性（克隆 serial） ─────────────────────────── */

/**
 * 解析单侧身份观测并区分来源：
 * - `host-evidence`：直接由 `isHostEvidence` 认证的 Host issuer 证据；
 * - `host-derived`：本模块 `buildStableIdResult` 签发并登记在私有 WeakSet/WeakMap 的冻结结果；
 * - `host-carrier`：普通外层记录嵌套真实 Host 证据（仅用于冲突校验，不构成可信上下文来源）；
 * - `plain`：调用方普通记录自报字段（只能做结构比较）；
 * - `string`：裸 stableDeviceId 字符串。
 *
 * `verifiedVidPid` / `verifiedInstance` 只从 Host 证据 payload 派生；`structureVidPid` /
 * `structureInstance` 汇总结构字段（含调用方自报），仅用于结构相等或明确冲突判定。
 */
function evidenceSideContext(item, label) {
  if (typeof item === 'string') {
    return {
      ok: true,
      stableDeviceId: item,
      parsed: null,
      provenance: 'string',
      contextEligible: false,
      verifiedVidPid: null,
      verifiedInstance: null,
      structureVidPid: null,
      structureInstance: null,
    };
  }
  if (!isCleanPlainObject(item)) {
    return {
      ok: false,
      failure: unstableIdentity(`${label} identity evidence must be an object or stableDeviceId string`, { label }, 'invalid-evidence'),
    };
  }
  // 私有登记表只认原对象（冻结 + WeakSet/WeakMap 成员）；spread 副本、JSON 恢复对象与 Proxy 都不在表内。
  let stableData = null;
  try {
    if (Object.isFrozen(item) && STABLE_ID_RESULTS.has(item)) {
      stableData = STABLE_ID_RESULT_DATA.get(item) ?? null;
    }
  } catch {
    stableData = null;
  }
  const itemSnap = snapshotTopFields(item, 'reject');
  if (!itemSnap.ok) {
    return {
      ok: false,
      failure: unstableIdentity(`${label} identity evidence cannot be read`, { label, field: itemSnap.field ?? null }, 'invalid-evidence'),
    };
  }
  const directHostEvidence = isHostEvidence(item);
  if (!directHostEvidence) item = itemSnap.value;
  const ownEvidence = readHostEvidence(item);
  let nestedEvidence = null;
  if (hasOwn(item, 'hostEvidence') && item.hostEvidence !== undefined && item.hostEvidence !== null) {
    nestedEvidence = readHostEvidence(item.hostEvidence);
    if (nestedEvidence === null) {
      return {
        ok: false,
        failure: unstableIdentity(`${label} hostEvidence must be issued by the Host issuer`, { label }, 'invalid-evidence'),
      };
    }
  }
  const hostEvidence = ownEvidence ?? nestedEvidence;
  let stableDeviceId = typeof item.stableDeviceId === 'string' ? item.stableDeviceId : null;
  if (stableDeviceId === null && ownEvidence !== null && typeof ownEvidence.role === 'string') {
    stableDeviceId = `${STABLE_DEVICE_ID_PREFIX}:${ownEvidence.role}:${ownEvidence.kind}:${ownEvidence.canonical}`;
  }
  if (stableDeviceId === null || stableDeviceId.length === 0) {
    return {
      ok: false,
      failure: unstableIdentity(`${label} identity evidence requires stableDeviceId`, { label }, 'stable-id-missing'),
    };
  }
  const parsed = parseStableDeviceId(stableDeviceId);
  if (!parsed.ok) return { ok: false, failure: parsed };
  // 混合输入（stableDeviceId + hostEvidence）必须指向同一身份；不得借 Host 证据的
  // VID/PID 与实例上下文为另一个 stableDeviceId 补足克隆判定证据。
  if (hostEvidence !== null) {
    const roleMismatch = hostEvidence.role !== null && parsed.role !== hostEvidence.role;
    if (parsed.kind !== hostEvidence.kind || parsed.canonical !== hostEvidence.canonical || roleMismatch) {
      return {
        ok: false,
        failure: benchFailure(
          BENCH_ERROR_CODES.IDENTITY_MISMATCH,
          `${label} stableDeviceId does not match the Host evidence identity`,
          {
            label,
            stableDeviceId,
            evidenceKind: hostEvidence.kind,
            evidenceCanonical: hostEvidence.canonical,
            evidenceRole: hostEvidence.role,
          },
          'stable-id-evidence-mismatch',
        ),
      };
    }
  }
  if (stableData !== null && stableData.stableDeviceId !== stableDeviceId) {
    return {
      ok: false,
      failure: unstableIdentity(`${label} stableDeviceId does not match its Host-derived result`, { label }, 'invalid-evidence'),
    };
  }
  // 结构 VID/PID 来源：顶层、auxiliary 与嵌套 Host 证据；declaredAuxiliary 不参与（未核实声明）。
  const vidSources = [
    item.auxiliary?.vidPid,
    item.vidPid,
    hostEvidence?.vidPid,
  ].filter((value) => value !== undefined && value !== null);
  for (const value of vidSources) {
    if (typeof value !== 'string' || !/^[0-9A-F]{4}:[0-9A-F]{4}$/u.test(value)) {
      return {
        ok: false,
        failure: unstableIdentity(`${label} VID/PID context is malformed`, { label }, 'invalid-vid-pid'),
      };
    }
  }
  const uniqueVidPids = [...new Set(vidSources)];
  if (uniqueVidPids.length > 1) {
    return {
      ok: false,
      failure: benchFailure(
        BENCH_ERROR_CODES.IDENTITY_MISMATCH,
        `${label} VID/PID context conflicts`,
        { label, vidPids: uniqueVidPids },
        'vid-pid-mismatch',
      ),
    };
  }
  const structureVidPid = uniqueVidPids.length === 1 ? uniqueVidPids[0] : null;

  const instanceKeys = [];
  const collectInstance = (source, sourceLabel) => {
    if (!isCleanPlainObject(source)) return null;
    const aux = source.auxiliary;
    if (isCleanPlainObject(aux) && typeof aux.instanceContext === 'string' && aux.instanceContext.length > 0) {
      instanceKeys.push(aux.instanceContext);
    }
    const fields = ['containerId', 'container', 'instanceToken', 'instanceId', 'enumerationInstance', 'enumerationToken', 'pnpInstance', 'pnpInstanceId'];
    if (fields.some((field) => hasOwn(source, field) && source[field] !== undefined && source[field] !== null)) {
      const normalized = normalizeHostInstanceContext(source);
      if (!normalized.ok) return normalized;
      if (normalized.instanceContext !== null) instanceKeys.push(normalized.instanceContext);
    }
    void sourceLabel;
    return null;
  };
  const itemInstanceFailure = collectInstance(item, `${label}.item`);
  if (itemInstanceFailure !== null) return { ok: false, failure: itemInstanceFailure };
  if (isCleanPlainObject(item.auxiliary)) {
    const auxFields = ['containerId', 'container', 'instanceToken', 'instanceId', 'enumerationInstance', 'pnpInstance'];
    if (auxFields.some((field) => hasOwn(item.auxiliary, field) && item.auxiliary[field] !== undefined && item.auxiliary[field] !== null)) {
      const auxInstance = normalizeHostInstanceContext(item.auxiliary);
      if (!auxInstance.ok) return { ok: false, failure: auxInstance };
      if (auxInstance.instanceContext !== null) instanceKeys.push(auxInstance.instanceContext);
    }
  }
  if (hostEvidence !== null) {
    const evidenceInstanceFailure = collectInstance(hostEvidence, `${label}.hostEvidence`);
    if (evidenceInstanceFailure !== null) return { ok: false, failure: evidenceInstanceFailure };
  }
  const uniqueInstances = [...new Set(instanceKeys)];
  if (uniqueInstances.length > 1) {
    return {
      ok: false,
      failure: benchFailure(
        BENCH_ERROR_CODES.IDENTITY_MISMATCH,
        `${label} instance context conflicts`,
        { label, instances: uniqueInstances },
        'instance-context-conflict',
      ),
    };
  }
  const structureInstance = uniqueInstances.length === 1 ? uniqueInstances[0] : null;

  let provenance = 'plain';
  if (stableData !== null) provenance = 'host-derived';
  else if (directHostEvidence) provenance = 'host-evidence';
  else if (hostEvidence !== null) provenance = 'host-carrier';
  const contextEligible = provenance === 'host-evidence' || provenance === 'host-derived';
  const verifiedVidPid = stableData !== null
    ? (typeof stableData.vidPid === 'string' ? stableData.vidPid : null)
    : (typeof hostEvidence?.vidPid === 'string' ? hostEvidence.vidPid : null);
  const verifiedInstance = stableData !== null
    ? (typeof stableData.instanceContext === 'string' ? stableData.instanceContext : null)
    : (typeof hostEvidence?.instanceContext === 'string' ? hostEvidence.instanceContext : null);
  return {
    ok: true,
    stableDeviceId,
    parsed,
    provenance,
    contextEligible,
    verifiedVidPid,
    verifiedInstance,
    structureVidPid,
    structureInstance,
  };
}

/** 失败分支统一补齐顶层与 details 的 contextVerified:false（不修改原冻结失败对象）。 */
function contextUnverifiedFailure(failure) {
  if (failure === null || typeof failure !== 'object' || failure.ok !== false) return failure;
  const source = failure.details !== null && typeof failure.details === 'object' ? failure.details : {};
  const details = {};
  for (const key of Object.getOwnPropertyNames(source)) {
    if (key === 'contextVerified') continue;
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    if (descriptor !== undefined && 'value' in descriptor) {
      Object.defineProperty(details, key, {
        value: descriptor.value,
        enumerable: true,
        writable: false,
        configurable: true,
      });
    }
  }
  Object.defineProperty(details, 'contextVerified', {
    value: false,
    enumerable: true,
    writable: false,
    configurable: true,
  });
  Object.freeze(details);
  return Object.freeze({
    ok: false,
    code: failure.code,
    reason: failure.reason ?? null,
    message: failure.message,
    details,
    contextVerified: false,
  });
}

/**
 * 同一 stableDeviceId 的身份证据一致性判定（克隆 serial 检测）。
 *
 * 只有稳定 ID、VID/PID 上下文、枚举实例上下文三者全部存在且一致时才确认同一物理设备：
 * - stableDeviceId 不同 → bench/identity-mismatch（stable-id-mismatch）；
 * - 任一方缺 VID/PID → bench/identity-mismatch（vid-pid-context-unverified，vidPidMatched:false）；
 * - VID/PID 不同 → bench/identity-mismatch（vid-pid-mismatch）；
 * - 任一方缺实例上下文 → bench/identity-mismatch（instance-context-unverified）；
 * - 同 serial 同 VID/PID 但实例上下文不同 → bench/identity-mismatch（instance-mismatch）。
 *
 * 可信结论（contextVerified:true）的唯一出口：结构完全一致，且两侧上下文均来自 Host issuer
 * 签发的证据（直接 isHostEvidence 认证）或本模块登记在私有 WeakSet/WeakMap 的 Host 派生稳定
 * ID 结果。普通记录结构相同、混合 Host 与普通记录或调用方补值只返回结构匹配结论
 * （ok:false、bench/unstable-device-id、reason:host-evidence-required、contextVerified:false）；
 * 所有失败分支的顶层与 details 均显式携带 contextVerified:false。
 */
function identityEvidenceVerdictCore(expected, observed) {
  const left = evidenceSideContext(expected, 'expected');
  if (!left.ok) return contextUnverifiedFailure(left.failure);
  const right = evidenceSideContext(observed, 'observed');
  if (!right.ok) return contextUnverifiedFailure(right.failure);
  if (left.stableDeviceId !== right.stableDeviceId) {
    return contextUnverifiedFailure(benchFailure(
      BENCH_ERROR_CODES.IDENTITY_MISMATCH,
      'observed stableDeviceId does not match the expected identity',
      { expected: left.stableDeviceId, observed: right.stableDeviceId, contextVerified: false },
      'stable-id-mismatch',
    ));
  }
  if (left.structureVidPid === null || right.structureVidPid === null) {
    return contextUnverifiedFailure(benchFailure(
      BENCH_ERROR_CODES.IDENTITY_MISMATCH,
      'VID/PID context is missing on one or both identity observations; cannot confirm the same physical device',
      {
        stableDeviceId: left.stableDeviceId,
        expectedVidPid: left.structureVidPid,
        observedVidPid: right.structureVidPid,
        vidPidMatched: false,
        contextVerified: false,
      },
      'vid-pid-context-unverified',
    ));
  }
  if (left.structureVidPid !== right.structureVidPid) {
    return contextUnverifiedFailure(benchFailure(
      BENCH_ERROR_CODES.IDENTITY_MISMATCH,
      'same serial appears under a different VID/PID context (possible cloned serial)',
      {
        stableDeviceId: left.stableDeviceId,
        expectedVidPid: left.structureVidPid,
        observedVidPid: right.structureVidPid,
        vidPidMatched: false,
        contextVerified: false,
      },
      'vid-pid-mismatch',
    ));
  }
  if (left.structureInstance === null || right.structureInstance === null) {
    return contextUnverifiedFailure(benchFailure(
      BENCH_ERROR_CODES.IDENTITY_MISMATCH,
      'enumeration instance context is missing on one or both observations; cannot confirm the same physical device',
      {
        stableDeviceId: left.stableDeviceId,
        vidPid: left.structureVidPid,
        expectedInstance: left.structureInstance,
        observedInstance: right.structureInstance,
        vidPidMatched: true,
        instanceMatched: false,
        contextVerified: false,
      },
      'instance-context-unverified',
    ));
  }
  if (left.structureInstance !== right.structureInstance) {
    return contextUnverifiedFailure(benchFailure(
      BENCH_ERROR_CODES.IDENTITY_MISMATCH,
      'same serial and VID/PID appear on different physical enumeration instances (possible cloned serial)',
      {
        stableDeviceId: left.stableDeviceId,
        vidPid: left.structureVidPid,
        expectedInstance: left.structureInstance,
        observedInstance: right.structureInstance,
        vidPidMatched: true,
        instanceMatched: false,
        contextVerified: false,
      },
      'instance-mismatch',
    ));
  }
  // 结构完全一致后，只有两侧上下文都来自 Host issuer 证据或其不可伪造派生快照才可信。
  // 普通记录（即使结构相同）、混合 Host 与普通记录、调用方补值一律最多得到结构匹配结论。
  const leftTrusted = left.contextEligible
    && left.verifiedVidPid !== null && left.verifiedInstance !== null
    && left.verifiedVidPid === left.structureVidPid && left.verifiedInstance === left.structureInstance;
  const rightTrusted = right.contextEligible
    && right.verifiedVidPid !== null && right.verifiedInstance !== null
    && right.verifiedVidPid === right.structureVidPid && right.verifiedInstance === right.structureInstance;
  if (!leftTrusted || !rightTrusted
    || left.verifiedVidPid !== right.verifiedVidPid
    || left.verifiedInstance !== right.verifiedInstance) {
    return contextUnverifiedFailure(benchFailure(
      BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
      'VID/PID and instance context match structurally but are not both verified by Host-issued evidence',
      {
        stableDeviceId: left.stableDeviceId,
        vidPid: left.structureVidPid,
        expectedVidPid: left.structureVidPid,
        observedVidPid: right.structureVidPid,
        expectedInstance: left.structureInstance,
        observedInstance: right.structureInstance,
        vidPidMatched: true,
        instanceMatched: true,
        structureMatched: true,
        expectedProvenance: left.provenance,
        observedProvenance: right.provenance,
        contextVerified: false,
      },
      'host-evidence-required',
    ));
  }
  return Object.freeze({
    ok: true,
    stableDeviceId: left.stableDeviceId,
    vidPid: left.verifiedVidPid,
    vidPidMatched: true,
    instanceMatched: true,
    structureMatched: true,
    contextVerified: true,
    instanceContext: left.verifiedInstance,
  });
}

export function identityEvidenceVerdict(...args) {
  try {
    return identityEvidenceVerdictCore(...args);
  } catch {
    return contextUnverifiedFailure(benchFailure(
      BENCH_ERROR_CODES.IDENTITY_MISMATCH,
      'identity evidence cannot be read',
      {},
      'identity-evidence-unreadable',
    ));
  }
}


/* ─────────────────────────── targetId / profileRef 解析 ─────────────────────────── */

function resolveTargetProfileCore(profileRef) {
  const failure = targetProfileFailure(profileRef);
  if (failure !== null) return failure;
  return Object.freeze({
    ok: true,
    profileRef,
    format: TARGET_PROFILE_FORMATS[profileRef],
  });
}

export function resolveTargetProfile(...args) {
  try {
    return resolveTargetProfileCore(...args);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.TARGET_PROFILE_UNSUPPORTED, 'target profile is not supported', {}, 'target-profile-unsupported');
  }
}


/* ─────────────────────────── 物理等价组与所有权键 ─────────────────────────── */

export const EQUIVALENCE_KEY_PREFIX = 'bench-equiv-v1';
export const OWNERSHIP_KEY_PREFIX = 'bench-owner-v1';
export const OWNERSHIP_KEY_DOMAIN = 'skylight-bench-owner-v1';
export const OWNERSHIP_KEY_HEX_LENGTH = 32;
export const REMOTE_SCOPE_DOMAIN = 'skylight-bench-remote-scope-v1';
export const EQUIVALENCE_ALIAS_TYPES = Object.freeze(['serial', 'mac', 'uid', 'container', 'ssh-host']);

const EQUIVALENCE_RESULT_BRAND = Symbol('skylight-bench-equivalence-result');
// 真实签发的等价结果身份只记在模块闭包 WeakSet/WeakMap 里；对象上的 Symbol 仅作说明标记，
// 验证永不信任 Symbol 属性本身（反射复制 Symbol 的普通对象不在 WeakSet 中，一律拒绝）。
const EQUIVALENCE_RESULTS = new WeakSet();
const EQUIVALENCE_RESULT_DATA = new WeakMap();
const REMOTE_SCOPE_PATTERN = /^ssh:[a-z][a-z0-9-]{0,63}:[0-9a-f]{32}$/u;

function aliasForIdentity(kind, canonical, vidPid) {
  switch (kind) {
    case 'usb-serial':
    case 'pnp-serial':
      // VID/PID 命名空间：缺失 VID/PID 的线索（no-vidpid）不会与已知 VID/PID 的同 serial 线索合并。
      return `serial:${vidPid ?? 'no-vidpid'}:${canonical}`;
    case 'usb-mac':
      return `mac:${canonical}`;
    case 'chip-uid24':
      return `uid:${canonical}`;
    case 'ssh-host':
      return `ssh-host:${canonical}`;
    default:
      return `${kind}:${canonical}`;
  }
}

function inferClueKind(clue) {
  if (typeof clue.kind === 'string' && clue.kind.length > 0) return clue.kind;
  if (typeof clue.identitySource === 'string' && hasOwn(SOURCE_TO_KIND, clue.identitySource)) {
    return SOURCE_TO_KIND[clue.identitySource];
  }
  if (hasOwn(clue, 'mac') || hasOwn(clue, 'rawMac')) return 'usb-mac';
  if (hasOwn(clue, 'uid') || hasOwn(clue, 'uid24')) return 'chip-uid24';
  if (hasOwn(clue, 'hostRef') || hasOwn(clue, 'fingerprint') || hasOwn(clue, 'hostKeyFingerprint')) return 'ssh-host';
  return null;
}

function normalizeScopeHost(value, label) {
  if (value === undefined || value === null || value === 'local') {
    return { ok: true, remote: false, hostRef: null };
  }
  if (typeof value !== 'string' || !HOST_REF_PATTERN.test(value)) {
    return benchFailure(
      BENCH_ERROR_CODES.IDENTITY_MISMATCH,
      `${label} must be "local" or a configured ssh hostRef`,
      { [label]: value },
      'invalid-host-scope',
    );
  }
  return { ok: true, remote: true, hostRef: value };
}

function normalizeScopeFingerprint(value, label) {
  if (value === undefined || value === null) return { ok: true, present: false, token: null };
  const token = normalizeSshFingerprintToken(value);
  if (token === null) {
    return benchFailure(
      BENCH_ERROR_CODES.IDENTITY_MISMATCH,
      `${label} must be a canonical SHA256:<43 base64> host key fingerprint`,
      { [label]: value },
      'invalid-host-key-fingerprint',
    );
  }
  return { ok: true, present: true, token };
}

function remoteScopeString(hostRef, fingerprintToken) {
  // 远端作用域同时绑定 hostRef 与规范化指纹摘要：同 hostRef 不同指纹不再共享所有权键。
  const digest = sha256Hex(`${REMOTE_SCOPE_DOMAIN}\n${hostRef}\n${fingerprintToken}`).slice(0, 32);
  return `ssh:${hostRef}:${digest}`;
}

function resolveEquivalenceScope(clues, options) {
  const optionHostRaw = options.executionHostRef ?? options.viaSshHostRef;
  const optionHost = normalizeScopeHost(optionHostRaw, 'executionHostRef');
  if (!optionHost.ok) return optionHost;
  const optionFingerprintRaw = options.hostKeyFingerprint ?? options.fingerprint;
  const optionFingerprint = normalizeScopeFingerprint(optionFingerprintRaw, 'hostKeyFingerprint');
  if (!optionFingerprint.ok) return optionFingerprint;

  const pairs = [];
  let sawLocal = false;
  for (const clue of clues) {
    if (!isCleanPlainObject(clue)) continue;
    const clueHasHost = (hasOwn(clue, 'executionHostRef') && clue.executionHostRef !== undefined && clue.executionHostRef !== null)
      || (hasOwn(clue, 'viaSshHostRef') && clue.viaSshHostRef !== undefined && clue.viaSshHostRef !== null);
    let clueHost;
    if (clueHasHost) {
      clueHost = normalizeScopeHost(clue.executionHostRef ?? clue.viaSshHostRef, 'executionHostRef');
    } else if (optionHost.remote) {
      clueHost = { ok: true, remote: true, hostRef: optionHost.hostRef };
    } else {
      clueHost = { ok: true, remote: false, hostRef: null };
    }
    if (!clueHost.ok) return clueHost;
    if (!clueHost.remote) {
      if (clueHasHost) {
        const clueFingerprintRaw = hasOwn(clue, 'hostKeyFingerprint') && clue.hostKeyFingerprint !== undefined && clue.hostKeyFingerprint !== null
          ? clue.hostKeyFingerprint
          : (hasOwn(clue, 'fingerprint') && clue.fingerprint !== undefined && clue.fingerprint !== null ? clue.fingerprint : undefined);
        const localFingerprint = normalizeScopeFingerprint(clueFingerprintRaw, 'hostKeyFingerprint');
        if (!localFingerprint.ok) return localFingerprint;
      }
      sawLocal = true;
      pairs.push({ local: true });
      continue;
    }
    const clueFingerprintRaw = hasOwn(clue, 'hostKeyFingerprint') && clue.hostKeyFingerprint !== undefined && clue.hostKeyFingerprint !== null
      ? clue.hostKeyFingerprint
      : (hasOwn(clue, 'fingerprint') && clue.fingerprint !== undefined && clue.fingerprint !== null ? clue.fingerprint : undefined);
    const clueFingerprint = normalizeScopeFingerprint(clueFingerprintRaw, 'hostKeyFingerprint');
    if (!clueFingerprint.ok) return clueFingerprint;
    let token = clueFingerprint.token;
    if (token === null && optionFingerprint.token !== null && optionHost.remote && optionHost.hostRef === clueHost.hostRef) {
      token = optionFingerprint.token;
    }
    if (token === null) {
      return benchFailure(
        BENCH_ERROR_CODES.IDENTITY_MISMATCH,
        'remote equivalence clues must carry the execution host key fingerprint',
        { hostRef: clueHost.hostRef },
        'remote-host-key-required',
      );
    }
    pairs.push({ local: false, hostRef: clueHost.hostRef, token });
  }
  if (optionHost.remote) {
    let token = optionFingerprint.token;
    if (token === null) {
      const tokens = [...new Set(
        pairs
          .filter((pair) => !pair.local && pair.hostRef === optionHost.hostRef)
          .map((pair) => pair.token),
      )];
      if (tokens.length === 1) token = tokens[0];
    }
    if (token === null) {
      return benchFailure(
        BENCH_ERROR_CODES.IDENTITY_MISMATCH,
        'remote execution host scope requires a host key fingerprint',
        { hostRef: optionHost.hostRef },
        'remote-host-key-required',
      );
    }
    pairs.push({ local: false, hostRef: optionHost.hostRef, token });
  }
  if (pairs.length === 0) return { ok: true, scope: 'local' };
  const remotePairs = pairs.filter((pair) => !pair.local);
  if (sawLocal && remotePairs.length > 0) {
    return benchFailure(
      BENCH_ERROR_CODES.IDENTITY_MISMATCH,
      'equivalent device clues mix local and remote host peripherals',
      { scopes: ['local', ...new Set(remotePairs.map((pair) => `ssh:${pair.hostRef}`))].sort() },
      'mixed-host-scope',
    );
  }
  if (remotePairs.length === 0) return { ok: true, scope: 'local' };
  const uniqueIdentities = [...new Set(remotePairs.map((pair) => `${pair.hostRef}|${pair.token}`))];
  if (uniqueIdentities.length > 1) {
    return benchFailure(
      BENCH_ERROR_CODES.IDENTITY_MISMATCH,
      'equivalent device clues mix execution host identities (hostRef + fingerprint must match)',
      {
        hostRefs: [...new Set(remotePairs.map((pair) => pair.hostRef))].sort(),
        fingerprintTokens: [...new Set(remotePairs.map((pair) => pair.token))].sort(),
      },
      'mixed-host-scope',
    );
  }
  const { hostRef, token } = remotePairs[0];
  return { ok: true, scope: remoteScopeString(hostRef, token) };
}

function extractClueIdentity(clue, index) {
  const identityFieldNames = ['stableDeviceId', 'serial', 'value', 'mac', 'rawMac', 'uid', 'uid24', 'hostRef', 'hostKeyFingerprint', 'fingerprint'];
  const hasIdentityFields = identityFieldNames.some((field) => hasOwn(clue, field) && clue[field] !== undefined);
  const directEvidence = readHostEvidence(clue) !== null;
  const hasEvidenceField = hasOwn(clue, 'hostEvidence') || directEvidence;
  if (!hasIdentityFields && !hasEvidenceField) {
    return { ok: true, identity: null };
  }
  if (!hasEvidenceField) {
    // 没有 Host 证据载体：保留既有具体失败原因，但可信自报来源一律 fail-closed。
    const rawFieldNames = identityFieldNames.filter((field) => field !== 'stableDeviceId');
    const hasRaw = rawFieldNames.some((field) => hasOwn(clue, field) && clue[field] !== undefined);
    if (!hasRaw) {
      return {
        ok: false,
        failure: unstableIdentity(
          'clue identity must come from a Host-issued evidence carrier (clue.hostEvidence)',
          { index },
          'identity-source-not-host-evidence',
        ),
      };
    }
    let kind = inferClueKind(clue);
    if (kind === null) {
      if (hasOwn(clue, 'serial') || hasOwn(clue, 'value')) kind = 'usb-serial';
      else {
        return {
          ok: false,
          failure: unstableIdentity('serial clues require an explicit kind/identitySource', { index }, 'clue-kind-required'),
        };
      }
    }
    if (!STABLE_ID_KINDS.includes(kind)) {
      return {
        ok: false,
        failure: unstableIdentity(`clue kind ${safeText(kind)} is not supported`, { index, kind }, 'stable-id-kind-unknown'),
      };
    }
    let source = clue.identitySource;
    if (source === undefined && kind === 'usb-mac') source = IDENTITY_SOURCE.USB_MAC;
    else if (source === undefined && kind === 'chip-uid24') source = IDENTITY_SOURCE.CHIP_UID24;
    else if (source === undefined && kind === 'ssh-host') source = IDENTITY_SOURCE.SSH_CONFIGURED_HOST_KEY;
    const sourceFailure = identitySourceFailure(kind, source);
    if (sourceFailure !== null) return { ok: false, failure: sourceFailure };
    const normalized = canonicalIdentityForKind(kind, clue);
    if (!normalized.ok) return { ok: false, failure: normalized };
    return {
      ok: false,
      failure: unstableIdentity(
        'clue identitySource is caller-asserted; clue identity must come from a Host-issued evidence carrier',
        { index, kind, identitySource: source, canonical: normalized.canonical },
        'identity-source-not-host-evidence',
      ),
    };
  }
  const evidence = readHostEvidence(directEvidence ? clue : clue.hostEvidence);
  if (evidence === null) {
    return {
      ok: false,
      failure: unstableIdentity(
        'clue.hostEvidence must be issued by the Host issuer (frozen + private registry)',
        { index },
        'identity-source-not-host-evidence',
      ),
    };
  }
  if (hasOwn(clue, 'kind') && clue.kind !== undefined && clue.kind !== evidence.kind) {
    return {
      ok: false,
      failure: benchFailure(
        BENCH_ERROR_CODES.IDENTITY_MISMATCH,
        'clue kind conflicts with Host evidence kind',
        { index, clueKind: clue.kind ?? null, evidenceKind: evidence.kind },
        'conflicting-clue-identifiers',
      ),
    };
  }
  if (hasOwn(clue, 'identitySource') && clue.identitySource !== undefined) {
    const sourceFailure = identitySourceFailure(evidence.kind, clue.identitySource);
    if (sourceFailure !== null) return { ok: false, failure: sourceFailure };
    if (clue.identitySource !== evidence.identitySource) {
      return {
        ok: false,
        failure: benchFailure(
          BENCH_ERROR_CODES.IDENTITY_MISMATCH,
          'clue identitySource conflicts with Host evidence source',
          { index, clueSource: clue.identitySource, evidenceSource: evidence.identitySource },
          'conflicting-clue-identifiers',
        ),
      };
    }
  }
  if (hasOwn(clue, 'stableDeviceId') && clue.stableDeviceId !== undefined && clue.stableDeviceId !== null) {
    const parsed = parseStableDeviceId(clue.stableDeviceId);
    if (!parsed.ok) return { ok: false, failure: parsed };
    const roleMismatch = evidence.role !== null && parsed.role !== evidence.role;
    if (parsed.kind !== evidence.kind || parsed.canonical !== evidence.canonical || roleMismatch) {
      return {
        ok: false,
        failure: benchFailure(
          BENCH_ERROR_CODES.IDENTITY_MISMATCH,
          'clue stableDeviceId conflicts with Host evidence identity',
          { index, stableDeviceId: clue.stableDeviceId, evidenceCanonical: evidence.canonical },
          'conflicting-clue-identifiers',
        ),
      };
    }
  }
  // 原始身份字段也必须与 Host 证据一致；同一线索里多个不同值视为冲突。
  const rawCanonicals = [];
  if (evidence.kind === 'usb-serial' || evidence.kind === 'pnp-serial') {
    for (const field of ['serial', 'value']) {
      if (!hasOwn(clue, field) || clue[field] === undefined) continue;
      const raw = clue[field];
      if (typeof raw !== 'string') {
        return {
          ok: false,
          failure: unstableIdentity('clue serial must be a stable string identity', { index, field }, 'locator-or-path'),
        };
      }
      const canonical = canonicalIdentityForKind(evidence.kind, { serial: raw });
      if (!canonical.ok) return { ok: false, failure: canonical };
      rawCanonicals.push(canonical.canonical);
    }
  } else if (evidence.kind === 'usb-mac') {
    for (const field of ['mac', 'rawMac', 'value']) {
      if (!hasOwn(clue, field) || clue[field] === undefined) continue;
      const canonical = canonicalIdentityForKind(evidence.kind, { mac: clue[field] });
      if (!canonical.ok) return { ok: false, failure: canonical };
      rawCanonicals.push(canonical.canonical);
    }
  } else if (evidence.kind === 'chip-uid24') {
    for (const field of ['uid24', 'uid', 'value']) {
      if (!hasOwn(clue, field) || clue[field] === undefined) continue;
      const canonical = canonicalIdentityForKind(evidence.kind, { uid24: clue[field] });
      if (!canonical.ok) return { ok: false, failure: canonical };
      rawCanonicals.push(canonical.canonical);
    }
  } else if (evidence.kind === 'ssh-host') {
    if (hasOwn(clue, 'hostRef') && clue.hostRef !== undefined) {
      if (typeof clue.hostRef !== 'string' || clue.hostRef !== evidence.hostRef) {
        return {
          ok: false,
          failure: benchFailure(
            BENCH_ERROR_CODES.IDENTITY_MISMATCH,
            'clue hostRef conflicts with Host evidence',
            { index, evidenceCanonical: evidence.canonical },
            'conflicting-clue-identifiers',
          ),
        };
      }
    }
    for (const field of ['hostKeyFingerprint', 'fingerprint']) {
      if (!hasOwn(clue, field) || clue[field] === undefined || clue[field] === null) continue;
      const token = normalizeSshFingerprintToken(clue[field]);
      if (token === null) {
        return {
          ok: false,
          failure: unstableIdentity('clue host key fingerprint must be canonical SHA256:<43 base64>', { index, field }, 'ssh-fingerprint-invalid'),
        };
      }
      if (token !== evidence.fingerprintToken) {
        return {
          ok: false,
          failure: benchFailure(
            BENCH_ERROR_CODES.IDENTITY_MISMATCH,
            'clue host key fingerprint conflicts with Host evidence',
            { index, field, evidenceCanonical: evidence.canonical },
            'conflicting-clue-identifiers',
          ),
        };
      }
    }
  }
  const uniqueRaw = [...new Set(rawCanonicals)];
  if (uniqueRaw.length > 1) {
    return {
      ok: false,
      failure: benchFailure(
        BENCH_ERROR_CODES.IDENTITY_MISMATCH,
        'clue carries conflicting raw identity identifiers',
        { index, candidates: uniqueRaw },
        'conflicting-clue-identifiers',
      ),
    };
  }
  if (uniqueRaw.length === 1 && uniqueRaw[0] !== evidence.canonical) {
    return {
      ok: false,
      failure: benchFailure(
        BENCH_ERROR_CODES.IDENTITY_MISMATCH,
        'clue raw identity conflicts with Host evidence identity',
        { index, clueCanonical: uniqueRaw[0], evidenceCanonical: evidence.canonical },
        'conflicting-clue-identifiers',
      ),
    };
  }
  // 线索上的 VID/PID 辅助证据（若提供）必须与 Host 证据一致；Host 证据缺失 VID/PID 时可补充。
  let effectiveVidPid = evidence.vidPid ?? null;
  if (hasOwn(clue, 'vendorId') || hasOwn(clue, 'productId') || hasOwn(clue, 'vid') || hasOwn(clue, 'pid')) {
    const clueAux = normalizeVidPidPair(clue.vendorId ?? clue.vid, clue.productId ?? clue.pid);
    if (!clueAux.ok) {
      return {
        ok: false,
        failure: unstableIdentity('vendorId/productId auxiliary evidence is malformed', { index, reason: clueAux.reason }, clueAux.reason),
      };
    }
    if (clueAux.vidPid !== null) {
      if (effectiveVidPid !== null && effectiveVidPid !== clueAux.vidPid) {
        return {
          ok: false,
          failure: benchFailure(
            BENCH_ERROR_CODES.IDENTITY_MISMATCH,
            'clue vendorId/productId conflicts with Host evidence VID/PID',
            { index, evidenceVidPid: effectiveVidPid, clueVidPid: clueAux.vidPid },
            'vid-pid-mismatch',
          ),
        };
      }
      effectiveVidPid = effectiveVidPid ?? clueAux.vidPid;
    }
  }
  return {
    ok: true,
    identity: {
      kind: evidence.kind,
      canonical: evidence.canonical,
      vidPid: effectiveVidPid,
      containerId: evidence.containerId ?? null,
    },
  };
}

function extractClueAliases(clue, index) {
  if (!isCleanPlainObject(clue)) {
    return unstableIdentity('equivalence clue must be a plain object', { index }, 'invalid-clue');
  }
  const secretFailure = forbiddenSecretFailure(clue, `clues[${index}]`);
  if (secretFailure !== null) return secretFailure;
  const aliases = [];
  const identityResult = extractClueIdentity(clue, index);
  if (!identityResult.ok) return identityResult.failure;
  let evidenceContainerId = null;
  let serialEntry = null;
  if (identityResult.identity !== null) {
    const { identity } = identityResult;
    aliases.push(aliasForIdentity(identity.kind, identity.canonical, identity.vidPid));
    evidenceContainerId = identity.containerId;
    if (identity.kind === 'usb-serial' || identity.kind === 'pnp-serial') {
      serialEntry = {
        kind: identity.kind,
        canonical: identity.canonical,
        vidPid: identity.vidPid,
        containerId: null,
      };
    }
  }

  // containerId：线索字段或 Host 证据中的容器 GUID 均可作为等价别名，但必须一致。
  const containerValues = [];
  if (evidenceContainerId !== null) containerValues.push(evidenceContainerId);
  for (const field of ['containerId', 'container']) {
    if (!hasOwn(clue, field) || clue[field] === undefined || clue[field] === null) continue;
    const container = normalizeContainerId(clue[field]);
    if (container === null) {
      return unstableIdentity('containerId must be a GUID (with or without braces)', { index }, 'invalid-container-id');
    }
    containerValues.push(container);
  }
  const uniqueContainers = [...new Set(containerValues)];
  if (uniqueContainers.length > 1) {
    return benchFailure(
      BENCH_ERROR_CODES.IDENTITY_MISMATCH,
      'clue containerId conflicts with Host evidence container',
      { index, containers: uniqueContainers },
      'conflicting-clue-identifiers',
    );
  }
  if (uniqueContainers.length === 1) aliases.push(`container:${uniqueContainers[0]}`);

  // pnpParent / 位置型父实例路径一律不得作为等价组共享键（忽略，不参与别名合并）。
  if (aliases.length === 0) {
    return unstableIdentity(
      'clue carries no equalizable Host alias (serial/mac/uid/containerId/ssh-host)',
      { index },
      'clue-has-no-alias',
    );
  }
  const serials = [];
  if (serialEntry !== null) {
    serials.push({ ...serialEntry, containerId: uniqueContainers.length === 1 ? uniqueContainers[0] : null });
  }
  return { ok: true, aliases, serials };
}

function brandEquivalenceResult(result, meta = null) {
  Object.defineProperty(result, EQUIVALENCE_RESULT_BRAND, {
    value: true,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  const frozen = Object.freeze(result);
  const serials = Array.isArray(meta?.serials)
    ? Object.freeze(meta.serials.map((entry) => Object.freeze({ ...entry })))
    : Object.freeze([]);
  EQUIVALENCE_RESULTS.add(frozen);
  EQUIVALENCE_RESULT_DATA.set(frozen, Object.freeze({
    scope: frozen.scope,
    keys: frozen.keys,
    ownershipKey: frozen.ownershipKey,
    meta: Object.freeze({ serials }),
  }));
  return frozen;
}

/**
 * 从一个物理单元的多个接口线索生成确定性等价键集合与主所有权键。
 *
 * 线索必须携带 Host 证据（clue.hostEvidence）提供身份；同一线索内冲突标识一律拒绝。
 * 等价键包含 VID/PID 命名空间；位置型 pnpParent 不参与共享键；远端作用域同时绑定
 * executionHostRef 与规范化主机密钥指纹摘要。真实签发的冻结结果对象会登记到模块私有
 * WeakSet/WeakMap（同时带不可枚举说明 Symbol）；只有登记表成员被接收侧信任。
 */
function equivalenceKeysCore(clues, options = {}) {
  const cluesSnap = snapshotArrayData(clues, { accessors: 'reject' });
  if (!cluesSnap.ok) {
    return unstableIdentity('equivalenceKeys clues cannot be read as plain array data', { field: cluesSnap.field ?? null }, 'invalid-clues');
  }
  if (cluesSnap.value.length === 0) {
    return unstableIdentity('equivalenceKeys requires at least one interface clue', {}, 'clues-required');
  }
  clues = cluesSnap.value.map((clue) => {
    if (!isCleanPlainObject(clue)) return clue;
    if (isHostEvidence(clue)) return clue;
    const clueSnap = snapshotTopFields(clue, 'reject');
    return clueSnap.ok ? clueSnap.value : null;
  });
  if (clues.some((clue) => clue === null)) {
    return unstableIdentity('equivalenceKeys clue fields cannot be read as plain data', {}, 'invalid-clue');
  }
  if (options === undefined || options === null) options = {};
  if (!isCleanPlainObject(options)) {
    return unstableIdentity('equivalenceKeys options must be a plain object', {}, 'invalid-options');
  }
  const optionsSnap = snapshotTopFields(options, 'reject');
  if (!optionsSnap.ok) {
    return unstableIdentity('equivalenceKeys options cannot be read as plain data', { field: optionsSnap.field ?? null }, 'invalid-options');
  }
  options = optionsSnap.value;
  const scopeResult = resolveEquivalenceScope(clues, options);
  if (!scopeResult.ok) return scopeResult;
  const aliasSet = new Set();
  const serialEntries = [];
  for (let index = 0; index < clues.length; index += 1) {
    const aliases = extractClueAliases(clues[index], index);
    if (!aliases.ok) return aliases;
    for (const alias of aliases.aliases) aliasSet.add(alias);
    for (const serial of aliases.serials ?? []) serialEntries.push(serial);
  }
  if (aliasSet.size === 0) {
    return unstableIdentity('no comparable alias was produced from clues', {}, 'clues-no-alias');
  }
  const scopedKeys = [...aliasSet]
    .map((alias) => `${EQUIVALENCE_KEY_PREFIX}:${scopeResult.scope}:${alias}`)
    .sort();
  const ownershipDigest = sha256Hex(`${OWNERSHIP_KEY_DOMAIN}\n${scopeResult.scope}\n${scopedKeys.join('\n')}`);
  const ownershipKey = `${OWNERSHIP_KEY_PREFIX}:${ownershipDigest.slice(0, OWNERSHIP_KEY_HEX_LENGTH)}`;
  return brandEquivalenceResult({
    ok: true,
    scope: scopeResult.scope,
    keys: Object.freeze(scopedKeys),
    canonicalKey: ownershipKey,
    ownershipKey,
  }, { serials: serialEntries });
}

export function equivalenceKeys(...args) {
  try {
    return equivalenceKeysCore(...args);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID, 'equivalence clues cannot be read', {}, 'equivalence-input-unreadable');
  }
}


/** 主所有权键（与 equivalenceKeys 同源、顺序无关）；失败返回结构化冲突。 */
function canonicalOwnershipKeyCore(clues, options = {}) {
  return equivalenceKeys(clues, options);
}

export function canonicalOwnershipKey(...args) {
  try {
    return canonicalOwnershipKeyCore(...args);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID, 'ownership clue input cannot be read', {}, 'equivalence-input-unreadable');
  }
}


function validateGenuineEquivalenceResult(value) {
  if (!isCleanPlainObject(value) || !EQUIVALENCE_RESULTS.has(value) || !Object.isFrozen(value)) {
    return {
      ok: false,
      failure: unstableIdentity(
        'precomputed equivalence results are not trusted; pass clues or a genuine host-computed result',
        { reason: 'equivalence-result-unverified' },
        'equivalence-result-invalid',
      ),
    };
  }
  const data = EQUIVALENCE_RESULT_DATA.get(value);
  if (data === undefined) {
    return {
      ok: false,
      failure: unstableIdentity(
        'precomputed equivalence results are not trusted; pass clues or a genuine host-computed result',
        { reason: 'equivalence-result-unverified' },
        'equivalence-result-invalid',
      ),
    };
  }
  const scope = data.scope;
  const scopeValid = scope === 'local' || (typeof scope === 'string' && REMOTE_SCOPE_PATTERN.test(scope));
  if (!scopeValid) {
    return {
      ok: false,
      failure: unstableIdentity('equivalence result has an invalid scope', { scope: scope ?? null }, 'equivalence-result-invalid'),
    };
  }
  if (!Array.isArray(data.keys) || data.keys.length === 0) {
    return {
      ok: false,
      failure: unstableIdentity('equivalence result must contain at least one key', { reason: 'empty-keys' }, 'equivalence-result-invalid'),
    };
  }
  const prefix = `${EQUIVALENCE_KEY_PREFIX}:${scope}:`;
  const keys = [];
  for (const key of data.keys) {
    if (typeof key !== 'string' || !key.startsWith(prefix) || key.length <= prefix.length || key.includes('\n')) {
      return {
        ok: false,
        failure: unstableIdentity('equivalence result contains a malformed key', { scope }, 'equivalence-result-invalid'),
      };
    }
    keys.push(key);
  }
  const uniqueKeys = [...new Set(keys)];
  if (uniqueKeys.length !== keys.length) {
    return {
      ok: false,
      failure: unstableIdentity('equivalence result contains duplicate keys', { scope }, 'equivalence-result-invalid'),
    };
  }
  const sorted = [...keys].sort();
  if (sorted.some((key, index) => key !== keys[index])) {
    return {
      ok: false,
      failure: unstableIdentity('equivalence result keys are not in canonical sorted order', { scope }, 'equivalence-result-invalid'),
    };
  }
  const digest = sha256Hex(`${OWNERSHIP_KEY_DOMAIN}\n${scope}\n${keys.join('\n')}`);
  const expectedOwnershipKey = `${OWNERSHIP_KEY_PREFIX}:${digest.slice(0, OWNERSHIP_KEY_HEX_LENGTH)}`;
  if (data.ownershipKey !== expectedOwnershipKey) {
    return {
      ok: false,
      failure: unstableIdentity('equivalence result ownership key does not match its keys', { scope }, 'equivalence-result-invalid'),
    };
  }
  return { ok: true, result: value };
}

function asEquivalenceSide(value, options) {
  let isArray = false;
  try {
    isArray = Array.isArray(value);
  } catch {
    return unstableIdentity('equivalence side must be clues or an equivalenceKeys result', {}, 'equivalence-side-invalid');
  }
  if (isArray) return equivalenceKeys(value, options);
  if (isCleanPlainObject(value)) {
    if (Array.isArray(value.clues)) {
      return equivalenceKeys(value.clues, value.options !== undefined ? value.options : options);
    }
    let branded = false;
    try {
      branded = value[EQUIVALENCE_RESULT_BRAND] === true;
    } catch {
      branded = false;
    }
    if (branded || EQUIVALENCE_RESULTS.has(value)) {
      const validated = validateGenuineEquivalenceResult(value);
      return validated.ok ? validated.result : validated.failure;
    }
    return unstableIdentity(
      'precomputed equivalence keys are not accepted without Host validation; pass clues instead',
      { reason: 'equivalence-result-unverified' },
      'equivalence-result-invalid',
    );
  }
  return unstableIdentity('equivalence side must be clues or an equivalenceKeys result', {}, 'equivalence-side-invalid');
}

function serialsRelated(a, b) {
  if (a.canonical === b.canonical) return true;
  // PnP serial 归一化为大写；usb-serial 大小写敏感，仅在与 PnP 比较时按大写折叠。
  if ((a.kind === 'pnp-serial' || b.kind === 'pnp-serial')
    && a.canonical.toUpperCase() === b.canonical.toUpperCase()) {
    return true;
  }
  return false;
}

function equivalenceSerialMeta(side) {
  const data = EQUIVALENCE_RESULT_DATA.get(side);
  if (data === undefined || data.meta === undefined || !Array.isArray(data.meta.serials)) return [];
  return data.meta.serials;
}

/**
 * 跨项目等价组冲突判定：任一等价别名重叠且项目不同 → bench/device-already-bound；
 * 同项目不同 bench 重叠 → bench/binding-conflict；不同执行主机作用域永不混同。
 *
 * `existing` / `candidate` 接受 clues 数组、`{ clues, options? }` 或本模块真实签发的
 * equivalenceKeys 结果（先校验私有 WeakSet 成员身份，再重新校验键格式、scope、空键与
 * 所有权摘要，伪造对象/反射 Symbol 副本一律拒绝）。
 *
 * 克隆 serial 保护：
 * - 同 serial 同 VID/PID 但两侧都给出不同 containerId → 明确是不同容器实例，不共享 serial 别名、不判已绑定；
 * - 同 serial 两侧都给出不同 VID/PID → 明确不同设备，不触发重叠；
 * - 同 serial 但 VID/PID 上下文不完整（至少一侧缺失）且别名未能命中 → 不可证明不同：
 *   跨项目 fail-closed 为 bench/identity-mismatch（serial-context-incomplete），同项目返回
 *   overlap:true（unverifiedContext:true）。
 */
export function ownershipConflictVerdict(input = {}) {
  try {
    return ownershipConflictVerdictCore(input);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BINDING, 'ownership conflict input cannot be read', {}, 'invalid-input');
  }
}

function ownershipConflictVerdictCore(input) {
  if (!isCleanPlainObject(input)) {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BINDING, 'ownership conflict input must be a plain object', {}, 'invalid-input');
  }
  let existing = null;
  let candidate = null;
  let existingProjectKey;
  let candidateProjectKey;
  let existingBenchId = null;
  let candidateBenchId = null;
  let options = {};
  try {
    existing = hasOwn(input, 'existing') ? input.existing : null;
    candidate = hasOwn(input, 'candidate') ? input.candidate : null;
    existingProjectKey = input.existingProjectKey;
    candidateProjectKey = input.candidateProjectKey;
    existingBenchId = hasOwn(input, 'existingBenchId') ? input.existingBenchId ?? null : null;
    candidateBenchId = hasOwn(input, 'candidateBenchId') ? input.candidateBenchId ?? null : null;
    options = hasOwn(input, 'options') && input.options !== undefined ? input.options : {};
  } catch {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BINDING, 'ownership conflict input cannot be read', {}, 'invalid-input');
  }
  const existingProjectFailure = benchProjectKeyFailure(existingProjectKey);
  if (existingProjectFailure !== null) return existingProjectFailure;
  const candidateProjectFailure = benchProjectKeyFailure(candidateProjectKey);
  if (candidateProjectFailure !== null) return candidateProjectFailure;
  const left = asEquivalenceSide(existing, options);
  if (!left.ok) return left;
  const right = asEquivalenceSide(candidate, options);
  if (!right.ok) return right;
  if (left.scope !== right.scope) {
    return Object.freeze({
      ok: true,
      overlap: false,
      sameScope: false,
      sharedKeys: Object.freeze([]),
      existingScope: left.scope,
      candidateScope: right.scope,
    });
  }

  const leftSerials = equivalenceSerialMeta(left);
  const rightSerials = equivalenceSerialMeta(right);
  const excludedSerialKeys = new Set();
  const uncertainSerials = [];
  for (const a of leftSerials) {
    for (const b of rightSerials) {
      if (!serialsRelated(a, b)) continue;
      // 两侧都有非空且不同的 VID/PID → 明确是不同命名空间下的设备，既不是别名也不是未闭合重叠。
      if (a.vidPid !== null && b.vidPid !== null && a.vidPid !== b.vidPid) continue;
      // 同 serial 同 VID/PID 但两侧都提供非空且不同的 containerId → 不同物理容器实例（克隆/不同板卡）。
      if (a.containerId !== null && b.containerId !== null && a.containerId !== b.containerId) {
        excludedSerialKeys.add(`${EQUIVALENCE_KEY_PREFIX}:${left.scope}:${aliasForIdentity(a.kind, a.canonical, a.vidPid)}`);
        excludedSerialKeys.add(`${EQUIVALENCE_KEY_PREFIX}:${left.scope}:${aliasForIdentity(b.kind, b.canonical, b.vidPid)}`);
        continue;
      }
      const aliasA = aliasForIdentity(a.kind, a.canonical, a.vidPid);
      const aliasB = aliasForIdentity(b.kind, b.canonical, b.vidPid);
      if (aliasA !== aliasB) {
        uncertainSerials.push({
          serial: a.canonical,
          leftVidPid: a.vidPid,
          rightVidPid: b.vidPid,
        });
      }
    }
  }

  const rightSet = new Set(right.keys);
  const sharedKeys = left.keys.filter((key) => rightSet.has(key) && !excludedSerialKeys.has(key));
  if (sharedKeys.length === 0) {
    if (uncertainSerials.length > 0) {
      if (existingProjectKey !== candidateProjectKey) {
        return benchFailure(
          BENCH_ERROR_CODES.IDENTITY_MISMATCH,
          'same serial appears with incomplete VID/PID context; ownership overlap cannot be ruled out',
          {
            existingProjectKey,
            candidateProjectKey,
            scope: left.scope,
            serials: uncertainSerials.map((entry) => entry.serial),
          },
          'serial-context-incomplete',
        );
      }
      return Object.freeze({
        ok: true,
        overlap: true,
        sameScope: true,
        unverifiedContext: true,
        sharedKeys: Object.freeze([]),
        existingProjectKey,
        candidateProjectKey,
        existingBenchId,
        candidateBenchId,
      });
    }
    return Object.freeze({
      ok: true,
      overlap: false,
      sameScope: true,
      sharedKeys: Object.freeze([]),
    });
  }
  if (existingProjectKey !== candidateProjectKey) {
    return benchFailure(
      BENCH_ERROR_CODES.DEVICE_ALREADY_BOUND,
      'an equivalent physical device alias is already bound to another project',
      {
        existingProjectKey,
        candidateProjectKey,
        existingBenchId,
        candidateBenchId,
        scope: left.scope,
        sharedKeys,
      },
      'device-already-bound',
    );
  }
  if (existingBenchId !== null && candidateBenchId !== null && existingBenchId !== candidateBenchId) {
    return benchFailure(
      BENCH_ERROR_CODES.BINDING_CONFLICT,
      'an equivalent physical device alias is already bound to another bench in this project',
      {
        projectKey: existingProjectKey,
        existingBenchId,
        candidateBenchId,
        scope: left.scope,
        sharedKeys,
      },
      'equivalent-device-bound-elsewhere',
    );
  }
  return Object.freeze({
    ok: true,
    overlap: true,
    sameScope: true,
    sharedKeys: Object.freeze(sharedKeys),
    existingProjectKey,
    candidateProjectKey,
    existingBenchId,
    candidateBenchId,
  });
}
