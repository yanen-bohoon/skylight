/**
 * 明窗目标板卡发现与四通道统一闭环 P1：L0 纯契约（无 I/O、无适配器、无 Node 内建）。
 *
 * 这一份只定义可执行常量、封闭枚举、schema 校验与结构化冲突码：
 * - 可绑定通道角色（probe / serial / power / logic / ssh）与不可绑定通道（debug / rtt）；
 * - benchId / targetId / stableDeviceId 的形状规则与大小写语义；
 * - Host 枚举层签发的身份证据载体（签发入口在 bench-host-issuer.js；本契约只读校验）与绑定记录、bench 记录校验；
 * - 通道能力卡片纯模型、RTT 派生规则、SSH 在线状态派生规则；
 * - 自动发现清单项状态与「静态工具目录 / 动态设备清单」分离常量；
 * - revision 比较、benchId 碰撞与重试、重复 target 与占用判定。
 *
 * 该模块只依赖既有 L0 模块 `project-scope.js`；`bench-identity.js` 在其上实现
 * 稳定 ID 生成、等价组与所有权键。
 */

import { projectKeyProblem } from './project-scope.js';
import { isHostEvidence, readHostEvidence } from './bench-host-evidence.js';

export { isHostEvidence, readHostEvidence };

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** 原型干净的普通对象：只接受 Object.prototype 或 null 原型，拒绝类实例/继承链。 */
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
const hasControlChars = (value) => /[\u0000-\u001f\u007f]/u.test(value);
/** C0/DEL + C1（U+0080–U+009F）+ 双向控制符（U+202A–U+202E、U+2066–U+2069）。 */
const hasAliasUnsafeControlChars = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;

function safeString(value, fallback = '[unprintable]') {
  try {
    if (typeof value === 'string') return value;
    if (value === null || typeof value !== 'object') return String(value);
    if (Array.isArray(value)) {
      const length = safeArrayLength(value, BENCH_SNAPSHOT_MAX_LENGTH);
      return length === null ? fallback : `[Array(${length})]`;
    }
    return String(value);
  } catch {
    return fallback;
  }
}

export const BENCH_CONTRACT_VERSION = 1;
export const BENCH_STATE_VERSION = 1;

/* ─────────────────────────── 稳定冲突码 ─────────────────────────── */

/**
 * 结构化冲突码（封闭集合）。
 *
 * 前 13 项是 P1 验收矩阵要求的主冲突码；其后是 item345 补充（SSH / RTT / 凭据引用）
 * 与纯 schema 校验需要的稳定补充码。码值一经发布不得改写。
 */
export const BENCH_ERROR_CODES = Object.freeze({
  UNSTABLE_DEVICE_ID: 'bench/unstable-device-id',
  DUPLICATE_TARGET: 'bench/duplicate-target',
  DUPLICATE_BINDING: 'bench/duplicate-binding',
  BINDING_CONFLICT: 'bench/binding-conflict',
  DEVICE_ALREADY_BOUND: 'bench/device-already-bound',
  DEVICE_AMBIGUOUS: 'bench/device-ambiguous',
  IDENTITY_MISMATCH: 'bench/identity-mismatch',
  DEVICE_IN_USE: 'bench/device-in-use',
  TARGET_UNVERIFIED: 'bench/target-unverified',
  SCOPE_REQUIRED: 'bench/scope-required',
  TARGET_PROFILE_UNSUPPORTED: 'bench/target-profile-unsupported',
  ID_COLLISION: 'bench/id-collision',
  REVISION_CONFLICT: 'bench/revision-conflict',
  // item345 补充：SSH 与派生 RTT 能力、私钥/口令拒绝、schema 补充码。
  UNSUPPORTED_BINDING_ROLE: 'bench/unsupported-binding-role',
  RTT_NOT_BINDABLE: 'bench/rtt-not-bindable',
  SECRET_FIELD_FORBIDDEN: 'bench/secret-field-forbidden',
  INVALID_BINDING: 'bench/invalid-binding',
  INVALID_BENCH: 'bench/invalid-bench',
  INVALID_CREDENTIAL_REF: 'bench/invalid-credential-ref',
  // 通道卡片一致性校验（结构化失败）。
  INVALID_CARD: 'bench/invalid-card',
});

export const BENCH_CONFLICT_CODES = Object.freeze(Object.values(BENCH_ERROR_CODES));

/* ─────────────────────────── 失败对象与 JSON 安全净化 ─────────────────────────── */

const SANITIZE_MAX_DEPTH = 8;
const SANITIZE_MAX_KEYS = 64;
const SANITIZE_MAX_ARRAY = 64;
const SANITIZE_MAX_STRING = 4096;
const OMIT_DETAIL = Symbol('omit-detail');

function defineDataProperty(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function sanitizeDetailValue(value, depth, seen) {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string') {
    return value.length > SANITIZE_MAX_STRING ? value.slice(0, SANITIZE_MAX_STRING) : value;
  }
  if (type === 'boolean') return value;
  if (type === 'number') {
    if (Number.isFinite(value)) return value;
    return String(value);
  }
  if (type === 'bigint') return value.toString();
  if (type === 'undefined' || type === 'function' || type === 'symbol') return OMIT_DETAIL;
  if (type !== 'object') return OMIT_DETAIL;
  if (depth >= SANITIZE_MAX_DEPTH) return '[MaxDepth]';
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    let isArray = false;
    try {
      isArray = Array.isArray(value);
    } catch {
      return '[Unreadable]';
    }
    if (isArray) {
      let length;
      try {
        length = value.length;
      } catch {
        return '[Unreadable]';
      }
      if (typeof length !== 'number' || !Number.isFinite(length) || length < 0) length = 0;
      const out = [];
      const limit = Math.min(length, SANITIZE_MAX_ARRAY);
      for (let index = 0; index < limit; index += 1) {
        let item;
        try {
          item = value[index];
        } catch {
          item = '[Unreadable]';
        }
        const sanitized = sanitizeDetailValue(item, depth + 1, seen);
        out.push(sanitized === OMIT_DETAIL ? null : sanitized);
      }
      if (length > SANITIZE_MAX_ARRAY) out.push('[Truncated]');
      return Object.freeze(out);
    }
    let clean = false;
    try {
      clean = isCleanPlainObject(value);
    } catch {
      clean = false;
    }
    if (clean) {
      const out = {};
      let names;
      try {
        names = Object.getOwnPropertyNames(value);
      } catch {
        return Object.freeze({});
      }
      let count = 0;
      for (const key of names) {
        if (count >= SANITIZE_MAX_KEYS) break;
        let item;
        try {
          item = value[key];
        } catch {
          item = '[Unreadable]';
        }
        const sanitized = sanitizeDetailValue(item, depth + 1, seen);
        if (sanitized === OMIT_DETAIL) continue;
        const safeKey = key.length > 128 ? key.slice(0, 128) : key;
        // 用自有数据属性写入：`__proto__` 等特殊键不得改写结果原型。
        defineDataProperty(out, safeKey, sanitized);
        count += 1;
      }
      return Object.freeze(out);
    }
    let text;
    try {
      text = String(value);
    } catch {
      text = '[Unserializable]';
    }
    return text.length > SANITIZE_MAX_STRING ? text.slice(0, SANITIZE_MAX_STRING) : text;
  } finally {
    seen.delete(value);
  }
}

function sanitizeDetails(details) {
  if (!isCleanPlainObject(details)) return Object.freeze({});
  const sanitized = sanitizeDetailValue(details, 0, new WeakSet());
  if (sanitized === OMIT_DETAIL || sanitized === null || typeof sanitized !== 'object' || Array.isArray(sanitized)) {
    return Object.freeze({});
  }
  return sanitized;
}

function safeCodeText(code) {
  const text = safeString(code, '[unprintable-code]');
  return text.length > 128 ? text.slice(0, 128) : text;
}

/**
 * 结构化失败结果：所有校验/判定函数失败时返回同一形状。
 *
 * 冲突码在构造器处封闭：枚举外码回退到 bench/invalid-binding，并把净化后的原码写入
 * details.originalCode；details 递归净化为 JSON 安全、有界、可冻结的纯数据，保证
 * `JSON.stringify(benchFailure(...))` 对任意输入都不抛错。
 */
function benchFailureCore(code, message, details = {}, reason = null) {
  const closed = typeof code === 'string' && BENCH_CONFLICT_CODES.includes(code);
  const resolvedCode = closed ? code : BENCH_ERROR_CODES.INVALID_BINDING;
  const sanitized = sanitizeDetails(details);
  const detailsReason = hasOwn(sanitized, 'reason') && typeof sanitized.reason === 'string'
    ? sanitized.reason
    : null;
  const resolvedReason = typeof reason === 'string' ? reason : detailsReason;
  // 逐键 defineProperty 构造最终 details：保留自有 `__proto__` 数据键且不触碰原型；
  // 显式 reason 同步为自有数据字段，details.reason 的读取永不落到继承原型。
  const finalDetails = {};
  for (const key of Object.getOwnPropertyNames(sanitized)) {
    defineDataProperty(finalDetails, key, sanitized[key]);
  }
  if (!closed) {
    defineDataProperty(finalDetails, 'originalCode', safeCodeText(code));
  }
  if (resolvedReason !== null) {
    defineDataProperty(finalDetails, 'reason', resolvedReason);
  }
  Object.freeze(finalDetails);
  return Object.freeze({
    ok: false,
    code: resolvedCode,
    reason: resolvedReason,
    message: safeString(message, 'bench failure'),
    details: finalDetails,
  });
}

export function benchFailure(...args) {
  try {
    return benchFailureCore(...args);
  } catch {
    return Object.freeze({ ok: false, code: 'bench/invalid-binding', reason: 'invalid-input', message: 'bench failure', details: Object.freeze({}) });
  }
}

function unstableIdentity(message, details = {}, reason = 'unstable-device-id') {
  return benchFailure(BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID, message, details, reason);
}

/* ─────────────────────────── 浅/深拷贝与冻结辅助 ─────────────────────────── */

/**
 * 从一次自有属性描述符读取建立私有纯数据快照（不重复读原输入）。
 *
 * - 数据描述符直接取 `descriptor.value`，不触发 Proxy `get` trap（时间可变 getter/Proxy 无法让
 *   校验与冻结快照缺字段）；
 * - 访问器描述符：`evaluateAccessors=false`（校验入口）一律拒绝、不执行 getter；
 *   `evaluateAccessors=true`（纯派生入口）在 try 中安全求值，抛错则返回结构化失败；
 * - 循环引用、过深嵌套、不可读 Proxy/撤销 Proxy 都返回结构化失败，绝不泄漏原生异常。
 */
function snapshotPlainInput(input, options = {}) {
  const evaluateAccessors = options.evaluateAccessors === true;
  const maxDepth = Number.isSafeInteger(options.maxDepth) && options.maxDepth >= 0 ? options.maxDepth : 16;
  const active = new Set();
  const fail = (message, field = null) => ({ ok: false, message, field });
  const walk = (item, depth) => {
    if (item === null) return { ok: true, value: null };
    const type = typeof item;
    if (type === 'string' || type === 'number' || type === 'boolean' || type === 'bigint'
      || type === 'undefined' || type === 'function' || type === 'symbol') {
      return { ok: true, value: item };
    }
    if (type !== 'object') return fail('input contains an unsupported value');
    if (depth > maxDepth) return fail('input nesting is too deep');
    if (active.has(item)) return fail('input contains a circular reference');
    let isArray = false;
    try {
      isArray = Array.isArray(item);
    } catch {
      return fail('input is unreadable');
    }
    if (!isArray) {
      let clean = false;
      try {
        clean = isCleanPlainObject(item);
      } catch {
        clean = false;
      }
      if (!clean) return fail('input must contain plain data objects only');
    }
    active.add(item);
    try {
      if (isArray) {
        let length;
        try {
          const lengthDescriptor = Object.getOwnPropertyDescriptor(item, 'length');
          length = lengthDescriptor !== undefined && 'value' in lengthDescriptor ? lengthDescriptor.value : undefined;
        } catch {
          return fail('input array is unreadable');
        }
        if (!Number.isInteger(length) || length < 0 || length > BENCH_SNAPSHOT_MAX_LENGTH) return fail('input array length is invalid');
        try {
          if (Reflect.get(item, 'length') !== length) return fail('input array length is invalid');
        } catch {
          return fail('input array is unreadable');
        }
        const out = [];
        for (let index = 0; index < length; index += 1) {
          let descriptor;
          try {
            descriptor = Object.getOwnPropertyDescriptor(item, String(index));
          } catch {
            return fail('input array is unreadable', String(index));
          }
          if (descriptor === undefined) {
            out.push(undefined);
            continue;
          }
          let raw;
          if ('value' in descriptor) {
            raw = descriptor.value;
          } else if (evaluateAccessors) {
            try {
              raw = Reflect.get(item, String(index), item);
            } catch {
              return fail('input array item is unreadable', String(index));
            }
          } else {
            return fail('input array item is an accessor', String(index));
          }
          const child = walk(raw, depth + 1);
          if (!child.ok) return child;
          out.push(child.value);
        }
        return { ok: true, value: out };
      }
      let names;
      try {
        names = Object.getOwnPropertyNames(item);
      } catch {
        return fail('input properties cannot be inspected');
      }
      const out = {};
      for (const key of names) {
        let descriptor;
        try {
          descriptor = Object.getOwnPropertyDescriptor(item, key);
        } catch {
          return fail('input property cannot be inspected', key);
        }
        if (descriptor === undefined) continue;
        let raw;
        if ('value' in descriptor) {
          raw = descriptor.value;
        } else if (evaluateAccessors) {
          try {
            raw = Reflect.get(item, key, item);
          } catch {
            return fail('input property cannot be read', key);
          }
        } else {
          return fail('input property is an accessor', key);
        }
        const child = walk(raw, depth + 1);
        if (!child.ok) return child;
        Object.defineProperty(out, key, {
          value: child.value,
          enumerable: descriptor.enumerable !== false,
          writable: true,
          configurable: true,
        });
      }
      return { ok: true, value: out };
    } finally {
      active.delete(item);
    }
  };
  return walk(input, 0);
}

export const BENCH_SNAPSHOT_MAX_LENGTH = 4096;

export function safeArrayLength(value, maxLength = BENCH_SNAPSHOT_MAX_LENGTH) {
  try {
    if (!Array.isArray(value)) return null;
    const descriptor = Object.getOwnPropertyDescriptor(value, 'length');
    const length = descriptor !== undefined && 'value' in descriptor ? descriptor.value : undefined;
    if (!Number.isInteger(length) || length < 0 || length > maxLength) return null;
    if (Reflect.get(value, 'length') !== length) return null;
    if (!Array.isArray(Reflect.ownKeys(value))) return null;
    return length;
  } catch {
    return null;
  }
}

/**
 * 安全读取 `options` 上的快照配置项：只认自有数据描述符，绝不执行 getter / Proxy get trap。
 * 任何访问器或不可读 options 一律标记为 poisoned，由调用方回落到严格 `'reject'` 语义。
 */
function readSnapshotOptions(options) {
  const result = { maxLength: undefined, accessors: undefined, maxDepth: undefined, poisoned: false };
  if (options === null || options === undefined) return result;
  if (typeof options !== 'object' && typeof options !== 'function') {
    result.poisoned = true;
    return result;
  }
  for (const key of ['maxLength', 'accessors', 'maxDepth']) {
    let descriptor;
    try {
      descriptor = Object.getOwnPropertyDescriptor(options, key);
    } catch {
      result.poisoned = true;
      return result;
    }
    if (descriptor === undefined) continue;
    if (!('value' in descriptor)) {
      result.poisoned = true;
      return result;
    }
    result[key] = descriptor.value;
  }
  return result;
}

export function snapshotArrayData(value, options = {}) {
  try {
    const optionSnapshot = readSnapshotOptions(options);
    const maxLength = !optionSnapshot.poisoned && Number.isSafeInteger(optionSnapshot.maxLength) && optionSnapshot.maxLength >= 0
      ? optionSnapshot.maxLength
      : BENCH_SNAPSHOT_MAX_LENGTH;
    const accessors = optionSnapshot.poisoned ? 'reject' : (optionSnapshot.accessors ?? 'reject');
    const length = safeArrayLength(value, maxLength);
    if (length === null) return { ok: false, field: 'length' };
    const out = [];
    for (let index = 0; index < length; index += 1) {
      let descriptor;
      try {
        descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      } catch {
        return { ok: false, field: String(index) };
      }
      if (descriptor === undefined) {
        out.push(undefined);
        continue;
      }
      let raw;
      if ('value' in descriptor) {
        raw = descriptor.value;
      } else if (accessors === 'skip') {
        out.push(undefined);
        continue;
      } else if (accessors === 'reject') {
        return { ok: false, field: String(index) };
      } else {
        try {
          raw = Reflect.get(value, String(index), value);
        } catch {
          return { ok: false, field: String(index) };
        }
      }
      out.push(raw);
    }
    return { ok: true, value: out };
  } catch {
    return { ok: false, field: 'input' };
  }
}

export function snapshotRecordData(input, options = {}) {
  try {
    const optionSnapshot = readSnapshotOptions(options);
    const maxLength = !optionSnapshot.poisoned && Number.isSafeInteger(optionSnapshot.maxLength) && optionSnapshot.maxLength >= 0
      ? optionSnapshot.maxLength
      : BENCH_SNAPSHOT_MAX_LENGTH;
    const accessors = optionSnapshot.poisoned ? 'reject' : (optionSnapshot.accessors ?? 'reject');
    const maxDepth = !optionSnapshot.poisoned && Number.isSafeInteger(optionSnapshot.maxDepth) && optionSnapshot.maxDepth >= 0
      ? optionSnapshot.maxDepth
      : 8;
    const active = new Set();
    const fail = (field = null) => ({ ok: false, field });
    const walk = (item, depth, keyHint) => {
      if (item === null || typeof item !== 'object') return { ok: true, value: item };
      if (keyHint === 'hostEvidence') return { ok: true, value: item };
      if (depth > maxDepth) return fail(keyHint);
      if (active.has(item)) return fail(keyHint);
      let isArray = false;
      try {
        isArray = Array.isArray(item);
      } catch {
        return fail(keyHint);
      }
      active.add(item);
      try {
        if (isArray) {
          const length = safeArrayLength(item, maxLength);
          if (length === null) return fail('length');
          const out = [];
          for (let index = 0; index < length; index += 1) {
            let descriptor;
            try {
              descriptor = Object.getOwnPropertyDescriptor(item, String(index));
            } catch {
              return fail(String(index));
            }
            if (descriptor === undefined) {
              out.push(undefined);
              continue;
            }
            let raw;
            if ('value' in descriptor) {
              raw = descriptor.value;
            } else if (accessors === 'skip') {
              out.push(undefined);
              continue;
            } else if (accessors === 'reject') {
              return fail(String(index));
            } else {
              try {
                raw = Reflect.get(item, String(index), item);
              } catch {
                return fail(String(index));
              }
            }
            const child = walk(raw, depth + 1, null);
            if (!child.ok) return child;
            out.push(child.value);
          }
          return { ok: true, value: out };
        }
        let clean = false;
        try {
          clean = isCleanPlainObject(item);
        } catch {
          clean = false;
        }
        if (!clean) return fail(keyHint);
        let names;
        try {
          names = Object.getOwnPropertyNames(item);
        } catch {
          return fail(keyHint);
        }
        const out = {};
        for (const key of names) {
          let descriptor;
          try {
            descriptor = Object.getOwnPropertyDescriptor(item, key);
          } catch {
            return fail(key);
          }
          if (descriptor === undefined) continue;
          let raw;
          if ('value' in descriptor) {
            raw = descriptor.value;
          } else {
            if (accessors === 'skip') continue;
            if (accessors === 'reject') return fail(key);
            try {
              raw = Reflect.get(item, key, item);
            } catch {
              return fail(key);
            }
          }
          const child = walk(raw, depth + 1, key);
          if (!child.ok) return child;
          defineDataProperty(out, key, child.value);
        }
        return { ok: true, value: out };
      } finally {
        active.delete(item);
      }
    };
    return walk(input, 0, null);
  } catch {
    return { ok: false, field: null };
  }
}

export function snapshotTopFields(input, accessors = 'reject') {
  try {
    if (!isCleanPlainObject(input)) return { ok: false, field: null };
    const names = Object.getOwnPropertyNames(input);
    const out = {};
    for (const key of names) {
      let descriptor;
      try {
        descriptor = Object.getOwnPropertyDescriptor(input, key);
      } catch {
        return { ok: false, field: key };
      }
      if (descriptor === undefined) continue;
      let raw;
      if ('value' in descriptor) {
        raw = descriptor.value;
      } else {
        try {
          if (accessors === 'reject') return { ok: false, field: key };
          if (accessors === 'skip') continue;
          raw = Reflect.get(input, key, input);
        } catch {
          return { ok: false, field: key };
        }
      }
      defineDataProperty(out, key, raw);
    }
    return { ok: true, value: out };
  } catch {
    return { ok: false, field: null };
  }
}

export function snapshotRecordList(records, options = {}) {
  try {
    const optionSnapshot = readSnapshotOptions(options);
    const accessors = optionSnapshot.poisoned ? 'reject' : (optionSnapshot.accessors ?? 'reject');
    if (records === undefined || records === null) return { ok: true, list: [] };
    let isArr = false;
    try {
      isArr = Array.isArray(records);
    } catch {
      return { ok: false };
    }
    if (!isArr) {
      if (isCleanPlainObject(records)) {
        const recordSnap = snapshotRecordData(records, { accessors, maxDepth: 6 });
        if (!recordSnap.ok) return { ok: false };
        return { ok: true, list: [recordSnap.value] };
      }
      return { ok: true, list: [records] };
    }
    const snap = snapshotArrayData(records, { accessors });
    if (!snap.ok) return { ok: false };
    const out = [];
    for (const item of snap.value) {
      if (isCleanPlainObject(item)) {
        const recordSnap = snapshotRecordData(item, { accessors, maxDepth: 6 });
        if (!recordSnap.ok) return { ok: false };
        out.push(recordSnap.value);
      } else {
        out.push(item);
      }
    }
    return { ok: true, list: out };
  } catch {
    return { ok: false };
  }
}

function clonePlainData(value, seen = new Map()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const out = [];
    seen.set(value, out);
    for (const item of value) out.push(clonePlainData(item, seen));
    return out;
  }
  if (isCleanPlainObject(value)) {
    const out = {};
    seen.set(value, out);
    let names;
    try {
      names = Object.getOwnPropertyNames(value);
    } catch {
      names = Object.keys(value);
    }
    for (const key of names) {
      let item;
      try {
        item = value[key];
      } catch {
        continue;
      }
      if (item === undefined) continue;
      out[key] = clonePlainData(item, seen);
    }
    return out;
  }
  return value;
}

function freezeDeep(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) freezeDeep(item, seen);
  } else if (isCleanPlainObject(value)) {
    for (const key of Object.keys(value)) freezeDeep(value[key], seen);
  }
  return Object.freeze(value);
}

/* ─────────────────────────── 纯 JS SHA-256 ─────────────────────────── */

const SHA256_K = Object.freeze([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_H0 = Object.freeze([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

const rotr = (value, bits) => ((value >>> bits) | (value << (32 - bits))) >>> 0;

/** 纯 JS UTF-8 编码，不依赖 Buffer / TextEncoder，保持 L0 无内建依赖。 */
function utf8Bytes(text) {
  const bytes = [];
  for (let index = 0; index < text.length; index += 1) {
    let codePoint = text.charCodeAt(index);
    if (codePoint >= 0xd800 && codePoint <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        codePoint = 0x10000 + ((codePoint - 0xd800) << 10) + (next - 0xdc00);
        index += 1;
      } else {
        codePoint = 0xfffd;
      }
    } else if (codePoint >= 0xdc00 && codePoint <= 0xdfff) {
      codePoint = 0xfffd;
    }
    if (codePoint <= 0x7f) {
      bytes.push(codePoint);
    } else if (codePoint <= 0x7ff) {
      bytes.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f));
    } else if (codePoint <= 0xffff) {
      bytes.push(0xe0 | (codePoint >> 12), 0x80 | ((codePoint >> 6) & 0x3f), 0x80 | (codePoint & 0x3f));
    } else {
      bytes.push(
        0xf0 | (codePoint >> 18),
        0x80 | ((codePoint >> 12) & 0x3f),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    }
  }
  return bytes;
}

/** 纯 JS SHA-256（返回 64 位小写十六进制）；L0 禁止 import node:crypto。 */
function sha256HexCore(text) {
  const bytes = utf8Bytes(safeString(text));
  const bitLength = bytes.length * 8;
  const padded = bytes.slice();
  padded.push(0x80);
  while (padded.length % 64 !== 56) padded.push(0);
  const bitLengthHi = Math.floor(bitLength / 0x100000000) >>> 0;
  const bitLengthLo = bitLength >>> 0;
  padded.push(
    (bitLengthHi >>> 24) & 0xff, (bitLengthHi >>> 16) & 0xff, (bitLengthHi >>> 8) & 0xff, bitLengthHi & 0xff,
    (bitLengthLo >>> 24) & 0xff, (bitLengthLo >>> 16) & 0xff, (bitLengthLo >>> 8) & 0xff, bitLengthLo & 0xff,
  );

  const hash = SHA256_H0.slice();
  const w = new Array(64).fill(0);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      const base = offset + i * 4;
      w[i] = (
        ((padded[base] << 24) >>> 0)
        | ((padded[base + 1] << 16) >>> 0)
        | ((padded[base + 2] << 8) >>> 0)
        | (padded[base + 3] >>> 0)
      ) >>> 0;
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = (rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)) >>> 0;
      const s1 = (rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)) >>> 0;
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = hash;
    for (let i = 0; i < 64; i += 1) {
      const s1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    hash[0] = (hash[0] + a) >>> 0;
    hash[1] = (hash[1] + b) >>> 0;
    hash[2] = (hash[2] + c) >>> 0;
    hash[3] = (hash[3] + d) >>> 0;
    hash[4] = (hash[4] + e) >>> 0;
    hash[5] = (hash[5] + f) >>> 0;
    hash[6] = (hash[6] + g) >>> 0;
    hash[7] = (hash[7] + h) >>> 0;
  }
  return hash.map((word) => word.toString(16).padStart(8, '0')).join('');
}

export function sha256Hex(...args) {
  try {
    return sha256HexCore(...args);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BENCH, 'hash input cannot be read', {}, 'invalid-input');
  }
}


/* ─────────────────────────── 通道与角色 ─────────────────────────── */

/** 通道键（bench_list / 通道卡片视图）：RTT 是 debug 的派生能力，不是 bindable 角色。 */
export const CHANNEL_KEYS = Object.freeze(['serial', 'debug', 'rtt', 'ssh', 'logic', 'power']);

/** 可持久绑定到台架的物理/远程通道角色。 */
export const BINDABLE_CHANNEL_ROLES = Object.freeze(['probe', 'serial', 'power', 'logic', 'ssh']);

/** 只作为派生能力存在、不得出现在 bindings 里的角色。 */
export const NON_BINDABLE_CHANNEL_ROLES = Object.freeze(['debug', 'rtt']);

/** 稳定设备 ID 中允许出现的角色（target 仅用于目标物理等价，不是 bindable role）。 */
export const STABLE_ID_ROLES = Object.freeze([...BINDABLE_CHANNEL_ROLES, 'target']);

export const STABLE_DEVICE_ID_PREFIX = 'bench-v1';

/**
 * 类型化稳定设备 ID 的 kind 与大小写规则。
 *
 * - `usb-serial`：USB 描述符序列号，大小写敏感，保留原始大小写；
 * - `pnp-serial`：经 Host 校验的 PnP 序列号，PnP 实例大小写不敏感，统一大写；
 * - `usb-mac`：MAC 大小写不敏感，统一为大写冒号六段；
 * - `chip-uid24`：96-bit 芯片 UID 十六进制大小写不敏感，统一小写；
 * - `ssh-host`：hostRef 小写 + 主机密钥指纹 base64url（指纹载荷大小写敏感）。
 */
export const STABLE_ID_KINDS = Object.freeze([
  'usb-serial',
  'pnp-serial',
  'usb-mac',
  'chip-uid24',
  'ssh-host',
]);

export const STABLE_ID_CASE_RULES = Object.freeze({
  'usb-serial': 'case-sensitive',
  'pnp-serial': 'case-insensitive-uppercase',
  'usb-mac': 'case-insensitive-uppercase',
  'chip-uid24': 'case-insensitive-lowercase',
  'ssh-host': 'host-ref-lowercase-fingerprint-preserved',
});

export const ROLE_ALLOWED_STABLE_ID_KINDS = Object.freeze({
  probe: Object.freeze(['usb-serial', 'pnp-serial', 'usb-mac']),
  serial: Object.freeze(['usb-serial', 'pnp-serial', 'usb-mac']),
  power: Object.freeze(['usb-serial', 'pnp-serial', 'usb-mac']),
  logic: Object.freeze(['usb-serial', 'pnp-serial', 'usb-mac']),
  ssh: Object.freeze(['ssh-host']),
  target: Object.freeze(['usb-mac', 'chip-uid24', 'usb-serial', 'pnp-serial']),
});

/**
 * 角色校验：
 * - binding.role === 'rtt' 一律返回 bench/rtt-not-bindable（不生成独立稳定 ID）；
 * - debug 或未知角色返回 bench/unsupported-binding-role。
 */
function bindableRoleProblemCore(role) {
  if (role === 'rtt') {
    return benchFailure(
      BENCH_ERROR_CODES.RTT_NOT_BINDABLE,
      'RTT is a derived debug capability and cannot be bound as a physical channel',
      { role },
      'rtt-not-bindable',
    );
  }
  if (typeof role !== 'string' || !BINDABLE_CHANNEL_ROLES.includes(role)) {
    return benchFailure(
      BENCH_ERROR_CODES.UNSUPPORTED_BINDING_ROLE,
      `role ${safeString(role)} is not a bindable bench channel`,
      { role: role === undefined ? null : role, allowed: BINDABLE_CHANNEL_ROLES },
      'unsupported-binding-role',
    );
  }
  return null;
}

export function bindableRoleProblem(...args) {
  try {
    return bindableRoleProblemCore(...args);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.UNSUPPORTED_BINDING_ROLE, 'role cannot be read', {}, 'unsupported-binding-role');
  }
}


/* ─────────────────────────── 身份来源枚举 ─────────────────────────── */

export const IDENTITY_SOURCE = Object.freeze({
  USB_DESCRIPTOR_SERIAL: 'usb-descriptor-serial',
  PNP_SERIAL_VERIFIED: 'pnp-serial-verified',
  USB_MAC: 'usb-mac',
  CHIP_UID24: 'chip-uid24',
  EMK_PNP_SERIAL: 'emk-pnp-serial',
  SSH_CONFIGURED_HOST_KEY: 'ssh-configured-host-key',
});

/** 只允许 Host 枚举层写入的可信来源（接收方只接受此封闭集合）。 */
export const TRUSTED_IDENTITY_SOURCES = Object.freeze(Object.values(IDENTITY_SOURCE));

/** mDNS / DNS / 局域网扫描候选：不可信，只能标 candidate/unverified。 */
export const CANDIDATE_ONLY_IDENTITY_SOURCES = Object.freeze([
  'mdns-discovery',
  'dns-discovery',
  'lan-scan',
]);

/** 位置型、路径型、标签型回退：一律禁止进入稳定 ID / 绑定。 */
export const FORBIDDEN_IDENTITY_SOURCES = Object.freeze([
  'pnp-instance',
  'path',
  'label',
  'adapter-fallback',
  'emk-path-fallback',
  'emk850-path-fallback',
  'com-path',
  'device-path',
  'interface-path',
]);

export const KIND_ALLOWED_IDENTITY_SOURCES = Object.freeze({
  'usb-serial': Object.freeze(['usb-descriptor-serial']),
  'pnp-serial': Object.freeze(['pnp-serial-verified', 'emk-pnp-serial']),
  'usb-mac': Object.freeze(['usb-mac']),
  'chip-uid24': Object.freeze(['chip-uid24']),
  'ssh-host': Object.freeze(['ssh-configured-host-key']),
});

export const isTrustedIdentitySource = (source) => { try { return TRUSTED_IDENTITY_SOURCES.includes(source);; } catch { return false; } };
export const isCandidateOnlyIdentitySource = (source) => { try { return CANDIDATE_ONLY_IDENTITY_SOURCES.includes(source);; } catch { return false; } };
export const isForbiddenIdentitySource = (source) => { try { return FORBIDDEN_IDENTITY_SOURCES.includes(source);; } catch { return false; } };

/**
 * 校验 identitySource 是否在允许集合内且与 kind 匹配。
 * 这只是来源枚举校验；来源值本身由调用方给出，必须由 Host 枚举层 issuer 签发的证据载体
 * 背书才会被稳定 ID / 绑定 / 线索入口接受。
 */
function identitySourceFailureCore(kind, source) {
  if (source === null || source === undefined || source === '') {
    return benchFailure(
      BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
      'stable device identity requires a host-recorded identitySource',
      { kind, source: null },
      'identity-source-required',
    );
  }
  if (typeof source !== 'string') {
    return benchFailure(
      BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
      'identitySource must be a string from the closed host enum',
      { kind, source },
      'identity-source-invalid',
    );
  }
  if (FORBIDDEN_IDENTITY_SOURCES.includes(source)) {
    return benchFailure(
      BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
      `identitySource ${source} is positional/fallback and cannot prove device identity`,
      { kind, source },
      'identity-source-forbidden',
    );
  }
  if (CANDIDATE_ONLY_IDENTITY_SOURCES.includes(source)) {
    return benchFailure(
      BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
      `identitySource ${source} is discovery-only and is untrusted for binding`,
      { kind, source },
      'identity-source-untrusted-candidate',
    );
  }
  if (!TRUSTED_IDENTITY_SOURCES.includes(source)) {
    return benchFailure(
      BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
      `identitySource ${source} is not in the closed host enum`,
      { kind, source },
      'identity-source-unknown',
    );
  }
  if (!STABLE_ID_KINDS.includes(kind)) {
    return benchFailure(
      BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
      `stable device kind ${safeString(kind)} is not supported`,
      { kind: kind === undefined ? null : kind, source },
      'stable-id-kind-unknown',
    );
  }
  if (!KIND_ALLOWED_IDENTITY_SOURCES[kind].includes(source)) {
    return benchFailure(
      BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
      `identitySource ${source} does not match stable device kind ${kind}`,
      { kind, source, allowed: KIND_ALLOWED_IDENTITY_SOURCES[kind] },
      'identity-source-kind-mismatch',
    );
  }
  return null;
}

export function identitySourceFailure(...args) {
  try {
    return identitySourceFailureCore(...args);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID, 'identitySource cannot be read', {}, 'identity-source-invalid');
  }
}


/* ─────────────────────────── 稳定 ID 形状与归一化辅助 ─────────────────────────── */

export const STABLE_DEVICE_ID_PATTERN = /^bench-v1:([a-z0-9-]+):([a-z0-9-]+):(.+)$/;
export const USB_SERIAL_CANONICAL_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
export const PNP_SERIAL_CANONICAL_PATTERN = /^[A-Z0-9._:-]{1,128}$/;
export const USB_MAC_CANONICAL_PATTERN = /^[0-9A-F]{2}(?::[0-9A-F]{2}){5}$/;
export const CHIP_UID24_CANONICAL_PATTERN = /^[0-9a-f]{24}$/;
export const SSH_HOST_CANONICAL_PATTERN = /^[a-z][a-z0-9-]{0,63}:sha256-[A-Za-z0-9_-]{43}$/;
export const HOST_REF_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
export const FINGERPRINT_INPUT_PATTERN = /^SHA256:([A-Za-z0-9+/_-]{43})(?:={0,2})$/iu;

const LOCATOR_OR_PATH_PATTERNS = Object.freeze([
  /^COM\d+$/i,
  /^\\\\[.?]\\/,
  /^\\\\/,
  /\/dev\//i,
  /(?:^|[\\/])COM\d+(?:\.|$|[\\/])/i,
  /usb[#\\/]/i,
  /(?:^|[#\\])vid_[0-9a-f]{4}&pid_[0-9a-f]{4}/i,
  /^emk850[\\/]/i,
]);

/** 拒绝 COM 号/路径、设备或接口路径、位置型 PnP 实例与 EMK850 路径回退。 */
function isLocatorOrPathLikeCore(value) {
  if (typeof value !== 'string') return true;
  if (value.length === 0) return true;
  if (value !== value.trim()) return true;
  if (hasControlChars(value)) return true;
  if (value.includes('/') || value.includes('\\')) return true;
  return LOCATOR_OR_PATH_PATTERNS.some((pattern) => pattern.test(value));
}

export function isLocatorOrPathLike(...args) {
  try {
    return isLocatorOrPathLikeCore(...args);
  } catch {
    return true;
  }
}


/** 归一化 MAC：接受冒号/连字符/12 位连续十六进制，输出大写冒号六段；非法返回 null。 */
function normalizeMacAddressCore(value) {
  if (typeof value !== 'string' || value !== value.trim() || hasControlChars(value)) return null;
  if (isLocatorOrPathLike(value)) return null;
  const compact = value.replace(/[:-]/gu, '');
  if (!/^[0-9A-Fa-f]{12}$/u.test(compact)) return null;
  const upper = compact.toUpperCase();
  return upper.match(/../gu).join(':');
}

export function normalizeMacAddress(...args) {
  try {
    return normalizeMacAddressCore(...args);
  } catch {
    return null;
  }
}


/** 归一化 24-hex UID（小写）；可选前缀 `stm32u5a5:` / `chip-uid24:`。 */
function normalizeChipUid24Core(value) {
  if (typeof value !== 'string' || value !== value.trim() || hasControlChars(value)) return null;
  if (isLocatorOrPathLike(value)) return null;
  const lowered = value.toLowerCase();
  const token = lowered.startsWith('stm32u5a5:')
    ? lowered.slice('stm32u5a5:'.length)
    : lowered.startsWith('chip-uid24:')
      ? lowered.slice('chip-uid24:'.length)
      : lowered;
  return /^[0-9a-f]{24}$/u.test(token) ? token : null;
}

export function normalizeChipUid24(...args) {
  try {
    return normalizeChipUid24Core(...args);
  } catch {
    return null;
  }
}


const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function base64CharValue(char) {
  if (char === '+' || char === '-') return 62;
  if (char === '/' || char === '_') return 63;
  const index = B64_ALPHABET.indexOf(char);
  return index;
}

function decodeBase64FingerprintToBytes(token) {
  if (typeof token !== 'string' || token.length !== 43) return null;
  const values = new Array(43);
  for (let index = 0; index < 43; index += 1) {
    const value = base64CharValue(token[index]);
    if (value < 0) return null;
    values[index] = value;
  }
  // 43 个字符携带 258 bit：32 字节 = 256 bit，最后一个字符的低 2 位必须为 0（规范编码）。
  if ((values[42] & 0x03) !== 0) return null;
  const bytes = [];
  let accumulator = 0;
  let bits = 0;
  for (const value of values) {
    accumulator = (accumulator << 6) | value;
    bits += 6;
    while (bits >= 8) {
      bits -= 8;
      bytes.push((accumulator >> bits) & 0xff);
    }
  }
  if (bits !== 2 || bytes.length !== 32) return null;
  return bytes;
}

function encodeBase64Url(bytes) {
  let out = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const b0 = bytes[index];
    const b1 = index + 1 < bytes.length ? bytes[index + 1] : 0;
    const b2 = index + 2 < bytes.length ? bytes[index + 2] : 0;
    const chunk = (b0 << 16) | (b1 << 8) | b2;
    out += B64URL_ALPHABET[(chunk >> 18) & 0x3f];
    out += B64URL_ALPHABET[(chunk >> 12) & 0x3f];
    const remaining = bytes.length - index;
    if (remaining > 1) out += B64URL_ALPHABET[(chunk >> 6) & 0x3f];
    if (remaining > 2) out += B64URL_ALPHABET[chunk & 0x3f];
  }
  return out;
}

/**
 * 归一化 SSH 主机密钥指纹为稳定 token：`sha256-<43 base64url>`。
 * 输入接受 `SHA256:<43 base64/base64url>`（前缀大小写不敏感）；载荷大小写敏感。
 * 必须解码为 32 字节且最后一个字符的低 2 位为 0（规范编码），否则返回 null。
 */
function normalizeSshFingerprintTokenCore(value) {
  if (typeof value !== 'string') return null;
  const match = FINGERPRINT_INPUT_PATTERN.exec(value);
  if (match === null) return null;
  const base64 = match[1];
  const bytes = decodeBase64FingerprintToBytes(base64);
  if (bytes === null) return null;
  const canonical = encodeBase64Url(bytes);
  const normalizedInput = base64.replace(/\+/gu, '-').replace(/\//gu, '_');
  if (canonical !== normalizedInput) return null;
  return `sha256-${canonical}`;
}

export function normalizeSshFingerprintToken(...args) {
  try {
    return normalizeSshFingerprintTokenCore(...args);
  } catch {
    return null;
  }
}


/** 校验已规范化的 stableDeviceId canonical 段；不合法返回原因字符串。 */
function stableCanonicalProblemCore(kind, canonical) {
  if (typeof canonical !== 'string' || canonical.length === 0) return 'canonical-required';
  switch (kind) {
    case 'usb-serial':
      if (isLocatorOrPathLike(canonical)) return 'locator-or-path';
      return USB_SERIAL_CANONICAL_PATTERN.test(canonical) ? null : 'invalid-usb-serial';
    case 'pnp-serial':
      if (isLocatorOrPathLike(canonical)) return 'locator-or-path';
      return PNP_SERIAL_CANONICAL_PATTERN.test(canonical) ? null : 'invalid-pnp-serial';
    case 'usb-mac':
      return USB_MAC_CANONICAL_PATTERN.test(canonical) ? null : 'invalid-mac';
    case 'chip-uid24':
      return CHIP_UID24_CANONICAL_PATTERN.test(canonical) ? null : 'invalid-uid24';
    case 'ssh-host':
      return SSH_HOST_CANONICAL_PATTERN.test(canonical) ? null : 'invalid-ssh-host';
    default:
      return 'unknown-kind';
  }
}

export function stableCanonicalProblem(...args) {
  try {
    return stableCanonicalProblemCore(...args);
  } catch {
    return 'invalid-canonical';
  }
}


/** 解析类型化 v1 稳定设备 ID；非法返回 bench/unstable-device-id。 */
function parseStableDeviceIdCore(value) {
  if (typeof value !== 'string' || value.length === 0 || isLocatorOrPathLike(value)) {
    return benchFailure(
      BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
      'stableDeviceId must be a typed bench-v1 identity',
      { value },
      'stable-id-malformed',
    );
  }
  const match = STABLE_DEVICE_ID_PATTERN.exec(value);
  if (match === null) {
    return benchFailure(
      BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
      'stableDeviceId must match bench-v1:<role>:<kind>:<canonical>',
      { value },
      'stable-id-malformed',
    );
  }
  const [, role, kind, canonical] = match;
  if (!STABLE_ID_ROLES.includes(role)) {
    if (role === 'rtt') {
      return benchFailure(
        BENCH_ERROR_CODES.RTT_NOT_BINDABLE,
        'RTT cannot have a stable device identity',
        { value, role },
        'rtt-not-bindable',
      );
    }
    return benchFailure(
      BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
      `stableDeviceId role ${role} is not allowed`,
      { value, role },
      'stable-id-role-unknown',
    );
  }
  if (!STABLE_ID_KINDS.includes(kind)) {
    return benchFailure(
      BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
      `stableDeviceId kind ${kind} is not allowed`,
      { value, kind },
      'stable-id-kind-unknown',
    );
  }
  const canonicalProblem = stableCanonicalProblem(kind, canonical);
  if (canonicalProblem !== null) {
    return benchFailure(
      BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
      `stableDeviceId canonical segment is invalid (${canonicalProblem})`,
      { value, kind, canonical, canonicalProblem },
      canonicalProblem,
    );
  }
  return {
    ok: true,
    stableDeviceId: value,
    role,
    kind,
    canonical,
    caseRule: STABLE_ID_CASE_RULES[kind],
  };
}

export function parseStableDeviceId(...args) {
  try {
    return parseStableDeviceIdCore(...args);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID, 'stableDeviceId cannot be parsed', {}, 'stable-id-malformed');
  }
}


/* ─────────────────────────── 身份规范值与 Host 证据载体 ─────────────────────────── */

/** 归一化 vendorId/productId 辅助证据；只有一对都缺失时返回 null。 */
function normalizeVidPidPairCore(vendorValue, productValue) {
  const vendorMissing = vendorValue === undefined || vendorValue === null;
  const productMissing = productValue === undefined || productValue === null;
  if (vendorMissing && productMissing) return { ok: true, vidPid: null };
  if (vendorMissing || productMissing) return { ok: false, reason: 'vid-pid-pair-required' };
  if (typeof vendorValue !== 'string' || typeof productValue !== 'string') {
    return { ok: false, reason: 'vid-pid-string-required' };
  }
  const vendor = vendorValue.trim().toUpperCase().replace(/^0X/u, '');
  const product = productValue.trim().toUpperCase().replace(/^0X/u, '');
  if (!/^[0-9A-F]{4}$/u.test(vendor) || !/^[0-9A-F]{4}$/u.test(product)) {
    return { ok: false, reason: 'vid-pid-invalid' };
  }
  return { ok: true, vidPid: `${vendor}:${product}` };
}

export function normalizeVidPidPair(...args) {
  try {
    return normalizeVidPidPairCore(...args);
  } catch {
    return { ok: false, reason: 'vid-pid-invalid' };
  }
}


/** 按 kind 规范化身份值（不检查来源枚举；来源检查在 identitySourceFailure）。 */
function canonicalIdentityForKindCore(kind, input) {
  if (!isCleanPlainObject(input)) {
    return unstableIdentity('identity input must be a plain object', {}, 'invalid-identity-input');
  }
  const inputSnap = snapshotTopFields(input, 'reject');
  if (!inputSnap.ok) {
    return unstableIdentity('identity input cannot be read as plain data', { field: inputSnap.field ?? null }, 'invalid-identity-input');
  }
  input = inputSnap.value;
  if (!STABLE_ID_KINDS.includes(kind)) {
    return unstableIdentity(`unsupported stable identity kind ${safeString(kind)}`, { kind: kind === undefined ? null : kind }, 'stable-id-kind-unknown');
  }
  switch (kind) {
    case 'usb-serial': {
      const raw = input.serial ?? input.value;
      if (typeof raw !== 'string' || isLocatorOrPathLike(raw)) {
        return unstableIdentity('USB serial must be a stable descriptor serial, not a COM/path/PnP locator', {
          kind,
          value: raw ?? null,
        }, 'locator-or-path');
      }
      if (!USB_SERIAL_CANONICAL_PATTERN.test(raw)) {
        return unstableIdentity('USB serial contains characters outside the canonical alphabet', { kind, value: raw }, 'invalid-usb-serial');
      }
      return { ok: true, canonical: raw };
    }
    case 'pnp-serial': {
      const raw = input.serial ?? input.value;
      if (typeof raw !== 'string' || isLocatorOrPathLike(raw)) {
        return unstableIdentity('PnP serial must be a verified serial token, not a positional PnP instance or path', {
          kind,
          value: raw ?? null,
        }, 'locator-or-path');
      }
      const canonical = raw.toUpperCase();
      if (!PNP_SERIAL_CANONICAL_PATTERN.test(canonical)) {
        return unstableIdentity('PnP serial contains characters outside the canonical alphabet', { kind, value: raw }, 'invalid-pnp-serial');
      }
      return { ok: true, canonical };
    }
    case 'usb-mac': {
      const raw = input.mac ?? input.rawMac ?? input.value;
      const mac = normalizeMacAddress(raw);
      if (mac === null) {
        return unstableIdentity('usb-mac identity requires a full 6-byte MAC address', { kind, value: raw ?? null }, 'invalid-usb-mac');
      }
      return { ok: true, canonical: mac };
    }
    case 'chip-uid24': {
      const raw = input.uid24 ?? input.uid ?? input.value;
      const uid = normalizeChipUid24(raw);
      if (uid === null) {
        return unstableIdentity('chip-uid24 identity requires a 24-hex 96-bit UID', { kind, value: raw ?? null }, 'invalid-chip-uid24');
      }
      return { ok: true, canonical: uid };
    }
    case 'ssh-host': {
      const hostRef = input.hostRef;
      if (typeof hostRef !== 'string' || !HOST_REF_PATTERN.test(hostRef)) {
        return unstableIdentity('ssh-host identity requires a configured hostRef identifier', {
          kind,
          hostRef: hostRef ?? null,
        }, 'ssh-host-ref-required');
      }
      const hasFirst = input.hostKeyFingerprint !== undefined && input.hostKeyFingerprint !== null && input.hostKeyFingerprint !== '';
      const hasSecond = input.fingerprint !== undefined && input.fingerprint !== null && input.fingerprint !== '';
      if (!hasFirst && !hasSecond) {
        return unstableIdentity('ssh-host identity requires a verified host key fingerprint', {
          kind,
          hostRef,
        }, 'ssh-fingerprint-required');
      }
      const tokenFirst = hasFirst ? normalizeSshFingerprintToken(input.hostKeyFingerprint) : null;
      const tokenSecond = hasSecond ? normalizeSshFingerprintToken(input.fingerprint) : null;
      if ((hasFirst && tokenFirst === null) || (hasSecond && tokenSecond === null)) {
        return unstableIdentity('ssh host key fingerprint must be a canonical SHA256:<43 base64> fingerprint', {
          kind,
          hostRef,
        }, 'ssh-fingerprint-invalid');
      }
      if (hasFirst && hasSecond && tokenFirst !== tokenSecond) {
        return benchFailure(
          BENCH_ERROR_CODES.IDENTITY_MISMATCH,
          'hostKeyFingerprint and fingerprint disagree',
          { kind, hostRef },
          'ssh-fingerprint-mismatch',
        );
      }
      const token = tokenFirst ?? tokenSecond;
      const canonical = `${hostRef}:${token}`;
      if (!SSH_HOST_CANONICAL_PATTERN.test(canonical)) {
        return unstableIdentity('ssh-host canonical segment is malformed', { kind, canonical }, 'invalid-ssh-host');
      }
      return { ok: true, canonical, hostRef, fingerprintToken: token };
    }
    default:
      return unstableIdentity(`unsupported stable identity kind ${safeString(kind)}`, { kind }, 'stable-id-kind-unknown');
  }
}

export function canonicalIdentityForKind(...args) {
  try {
    return canonicalIdentityForKindCore(...args);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID, 'identity input cannot be read', {}, 'invalid-identity-input');
  }
}


/* ─────────────────────────── 实例上下文与容器标识 ─────────────────────────── */

export const CONTAINER_ID_PATTERN = /^(?:[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}|\{[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\})$/u;
const UUID_BARE_PATTERN = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/u;
const POSITIONAL_INSTANCE_SEGMENT = /^\d+&[0-9A-Fa-f]+&\d+&\d+$/u;

/** 归一化容器 GUID（可带花括号）为大写裸 GUID；非法返回 null。 */
function normalizeContainerIdCore(raw) {
  if (typeof raw !== 'string' || raw !== raw.trim() || hasControlChars(raw)) return null;
  const bare = raw.startsWith('{') && raw.endsWith('}') ? raw.slice(1, -1) : raw;
  if (!CONTAINER_ID_PATTERN.test(raw) || !UUID_BARE_PATTERN.test(bare)) return null;
  return bare.toUpperCase();
}

export function normalizeContainerId(...args) {
  try {
    return normalizeContainerIdCore(...args);
  } catch {
    return null;
  }
}


/** 非位置型枚举实例 token；拒绝路径/根集线器/位置段。 */
function normalizeEnumerationTokenCore(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 256 || raw !== raw.trim() || hasControlChars(raw)) {
    return null;
  }
  if (/ROOT_HUB/iu.test(raw)) return null;
  if (isLocatorOrPathLike(raw)) return null;
  const upper = raw.toUpperCase();
  if (POSITIONAL_INSTANCE_SEGMENT.test(upper)) return null;
  return upper;
}

export function normalizeEnumerationToken(...args) {
  try {
    return normalizeEnumerationTokenCore(...args);
  } catch {
    return null;
  }
}


/** 非位置型 PnP 设备实例（如 USB\VID_303A&PID_1001\SERIAL123）；位置型/根集线器路径返回 null。 */
function normalizePnpInstanceCore(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 512 || raw !== raw.trim() || hasControlChars(raw)) {
    return null;
  }
  if (/ROOT_HUB/iu.test(raw)) return null;
  if (/^\\\\/u.test(raw) || /\/dev\//iu.test(raw)) return null;
  if (/(?:^|[\\/])COM\d+(?:\.|$|[\\/])/iu.test(raw)) return null;
  if (!/^[A-Za-z0-9._:#&\\/-]+$/u.test(raw)) return null;
  const segments = raw.split('\\');
  const last = segments[segments.length - 1];
  if (last.length === 0 || POSITIONAL_INSTANCE_SEGMENT.test(last)) return null;
  return raw.toUpperCase();
}

export function normalizePnpInstance(...args) {
  try {
    return normalizePnpInstanceCore(...args);
  } catch {
    return null;
  }
}


/**
 * 归一化一组实例上下文（containerId / 非位置 PnP instance / 枚举实例 token）。
 * 多个字段同时提供时必须指向同一个实例，否则返回 bench/identity-mismatch。
 */
function normalizeHostInstanceContextCore(input) {
  if (!isCleanPlainObject(input)) {
    return unstableIdentity('instance context input must be a plain object', {}, 'invalid-instance-context');
  }
  const inputSnap = snapshotRecordData(input, { accessors: 'reject' });
  if (!inputSnap.ok) {
    return unstableIdentity('instance context input cannot be read as plain data', { field: inputSnap.field ?? null }, 'invalid-instance-context');
  }
  input = inputSnap.value;
  const entries = [];
  const containerRaw = hasOwn(input, 'containerId') && input.containerId !== undefined && input.containerId !== null
    ? input.containerId
    : hasOwn(input, 'container') && input.container !== undefined && input.container !== null
      ? input.container
      : undefined;
  if (containerRaw !== undefined) {
    const container = normalizeContainerId(containerRaw);
    if (container === null) {
      return unstableIdentity('containerId must be a GUID (with or without braces)', { containerId: containerRaw }, 'invalid-container-id');
    }
    entries.push({ type: 'container', key: `container:${container}`, value: container });
  }
  const tokenRaw = input.instanceToken
    ?? input.instanceId
    ?? input.enumerationInstance
    ?? input.enumerationToken
    ?? input.enumerationInstanceToken;
  if (tokenRaw !== undefined && tokenRaw !== null) {
    const token = normalizeEnumerationToken(tokenRaw);
    if (token === null) {
      return unstableIdentity('instanceToken must be a non-positional enumeration token', { instanceToken: tokenRaw }, 'invalid-instance-token');
    }
    entries.push({ type: 'instance', key: `instance:${token}`, value: token });
  }
  const pnpRaw = input.pnpInstance ?? input.pnpInstanceId;
  if (pnpRaw !== undefined && pnpRaw !== null) {
    const pnp = normalizePnpInstance(pnpRaw);
    if (pnp === null) {
      return unstableIdentity('pnpInstance must be a non-positional PnP device instance id', { pnpInstance: pnpRaw }, 'invalid-pnp-instance');
    }
    entries.push({ type: 'pnp', key: `pnp:${pnp}`, value: pnp });
  }
  const keys = [...new Set(entries.map((entry) => entry.key))];
  if (keys.length > 1) {
    return benchFailure(
      BENCH_ERROR_CODES.IDENTITY_MISMATCH,
      'instance context fields disagree',
      { instanceKeys: keys },
      'instance-context-conflict',
    );
  }
  return {
    ok: true,
    count: entries.length,
    instanceContext: keys[0] ?? null,
    containerId: entries.find((entry) => entry.type === 'container')?.value ?? null,
    instanceToken: entries.find((entry) => entry.type === 'instance')?.value ?? null,
    pnpInstance: entries.find((entry) => entry.type === 'pnp')?.value ?? null,
  };
}

export function normalizeHostInstanceContext(...args) {
  try {
    return normalizeHostInstanceContextCore(...args);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID, 'instance context cannot be read', {}, 'invalid-instance-context');
  }
}


/* ─────────────────────────── Host 证据读取侧（签发在 bench-host-issuer.js） ─────────────────────────── */

/**
 * 兼容导出：契约为纯接收侧，不能铸造 Host 证据。
 *
 * 真实 Host 证据只由 Host 枚举层 `host/bench-host-issuer.js` 的 `createHostEvidence` 签发
 * （私有 WeakSet/WeakMap 登记 + 冻结快照）。本入口忽略全部参数（包括任何调用方传入的
 * capability），一律返回结构化失败 `bench/host-issuer-required`，绝不返回可被 isHostEvidence
 * 接受的对象。`isHostEvidence` / `readHostEvidence` 从 bench-host-evidence.js 重导出。
 */
export const HOST_ISSUER_REQUIRED_CODE = 'bench/host-issuer-required';

export function createHostEvidence() {
  return Object.freeze({
    ok: false,
    code: HOST_ISSUER_REQUIRED_CODE,
    reason: 'host-issuer-required',
    message: 'Host evidence can only be minted by the Host enumeration issuer (host/bench-host-issuer.js); the contract module never mints evidence',
    details: Object.freeze({ reason: 'host-issuer-required' }),
  });
}

/* ─────────────────────────── targetId / profileRef ─────────────────────────── */

/** P1 只允许两个具名目标 profile；arm-cortex-m 等通用 profile 禁止进入 bench 绑定/resolve。 */
export const TARGET_PROFILES = Object.freeze(['esp32s3', 'stm32u5a5']);
export const UNSUPPORTED_TARGET_PROFILES = Object.freeze(['arm-cortex-m']);
export const TARGET_PROFILE_FORMATS = Object.freeze({
  esp32s3: Object.freeze({
    profileRef: 'esp32s3',
    idKind: 'mac',
    caseRule: 'uppercase-colon',
    pattern: '^esp32s3:[0-9A-F]{2}(?::[0-9A-F]{2}){5}$',
  }),
  stm32u5a5: Object.freeze({
    profileRef: 'stm32u5a5',
    idKind: 'uid24',
    caseRule: 'lowercase-hex',
    pattern: '^stm32u5a5:[0-9a-f]{24}$',
  }),
});
export const TARGET_ID_PATTERN = /^(esp32s3|stm32u5a5):(.+)$/;

function targetProfileFailureCore(profileRef) {
  if (typeof profileRef !== 'string' || !TARGET_PROFILES.includes(profileRef)) {
    return benchFailure(
      BENCH_ERROR_CODES.TARGET_PROFILE_UNSUPPORTED,
      `target profile ${safeString(profileRef)} is not supported for bench binding`,
      { profileRef: profileRef ?? null, supported: TARGET_PROFILES },
      'target-profile-unsupported',
    );
  }
  return null;
}

export function targetProfileFailure(...args) {
  try {
    return targetProfileFailureCore(...args);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.TARGET_PROFILE_UNSUPPORTED, 'target profile is not supported', {}, 'target-profile-unsupported');
  }
}


/**
 * 归一化 targetId（复用既有 deviceRef 形态）：
 * - `esp32s3:<大写 MAC>`；
 * - `stm32u5a5:<24-hex 小写>`。
 * 未确认/非法身份返回 bench/target-unverified；通用/未知 profile 前缀返回 bench/target-profile-unsupported。
 */
function normalizeTargetIdCore(value) {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim() || hasControlChars(value)) {
    return benchFailure(
      BENCH_ERROR_CODES.TARGET_UNVERIFIED,
      'targetId must be a confirmed non-empty string',
      { targetId: value ?? null },
      'target-id-required',
    );
  }
  if (value.includes('/') || value.includes('\\') || isLocatorOrPathLike(value)) {
    return benchFailure(
      BENCH_ERROR_CODES.TARGET_UNVERIFIED,
      'targetId must be a logical identity, not a transport locator',
      { targetId: value },
      'target-id-locator-like',
    );
  }
  const colon = value.indexOf(':');
  if (colon <= 0) {
    return benchFailure(
      BENCH_ERROR_CODES.TARGET_UNVERIFIED,
      'targetId must be <profileRef>:<identity>',
      { targetId: value },
      'target-id-malformed',
    );
  }
  const prefix = value.slice(0, colon).toLowerCase();
  const token = value.slice(colon + 1);
  if (!TARGET_PROFILES.includes(prefix)) {
    return benchFailure(
      BENCH_ERROR_CODES.TARGET_PROFILE_UNSUPPORTED,
      `target profile ${prefix} is not supported for bench binding`,
      { targetId: value, profileRef: prefix, supported: TARGET_PROFILES },
      'target-profile-unsupported',
    );
  }
  if (prefix === 'esp32s3') {
    const mac = normalizeMacAddress(token);
    if (mac === null) {
      return benchFailure(
        BENCH_ERROR_CODES.TARGET_UNVERIFIED,
        'esp32s3 targetId requires a full MAC address',
        { targetId: value },
        'invalid-target-mac',
      );
    }
    return Object.freeze({
      ok: true,
      profileRef: 'esp32s3',
      idKind: 'mac',
      targetId: `esp32s3:${mac}`,
      canonical: `esp32s3:${mac}`,
    });
  }
  const uid = token.toLowerCase();
  if (!/^[0-9a-f]{24}$/u.test(uid)) {
    return benchFailure(
      BENCH_ERROR_CODES.TARGET_UNVERIFIED,
      'stm32u5a5 targetId requires a 24-hex UID',
      { targetId: value },
      'invalid-target-uid24',
    );
  }
  return Object.freeze({
    ok: true,
    profileRef: 'stm32u5a5',
    idKind: 'uid24',
    targetId: `stm32u5a5:${uid}`,
    canonical: `stm32u5a5:${uid}`,
  });
}

export function normalizeTargetId(...args) {
  try {
    return normalizeTargetIdCore(...args);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.TARGET_UNVERIFIED, 'targetId cannot be read', {}, 'target-id-required');
  }
}

function confirmationFailure(details = {}) {
  return benchFailure(
    BENCH_ERROR_CODES.TARGET_UNVERIFIED,
    'target identity is not confirmed by the Host (verified/identityVerified/confirmed must be strictly true)',
    details,
    'target-unverified',
  );
}

/**
 * 解析并规范化目标身份。
 *
 * 必须由 Host 明确确认：`verified` / `identityVerified` / `confirmed` 任一存在时必须严格为
 * 布尔 `true`（缺失、null、"false"、1 等一律拒绝 bench/target-unverified）；同时传入多个
 * 标识（targetId/deviceRef/mac/uid24…）时必须规范化后完全一致，冲突返回
 * bench/identity-mismatch。
 */
function resolveTargetIdCore(input = {}) {
  let source;
  if (typeof input === 'string') {
    source = { targetId: input };
  } else if (isCleanPlainObject(input)) {
    const inputSnapshot = snapshotRecordData(input, { accessors: 'reject' });
    if (!inputSnapshot.ok) return benchmarkTargetInputFailure('target identity input cannot be read as plain data');
    source = inputSnapshot.value;
  } else {
    return benchmarkTargetInputFailure('target identity input must be an object or targetId string');
  }

  // 1) 显式 profileRef 与 targetId/deviceRef 的 profile 前缀先做支持性校验。
  let profileRef = null;
  if (hasOwn(source, 'profileRef') && source.profileRef !== undefined && source.profileRef !== null) {
    const profileFailure = targetProfileFailure(source.profileRef);
    if (profileFailure !== null) return profileFailure;
    profileRef = source.profileRef;
  }
  for (const field of ['targetId', 'deviceRef']) {
    if (!hasOwn(source, field) || source[field] === undefined || source[field] === null) continue;
    if (typeof source[field] !== 'string') continue;
    const colon = source[field].indexOf(':');
    if (colon > 0) {
      const prefix = source[field].slice(0, colon).toLowerCase();
      if (!TARGET_PROFILES.includes(prefix)) {
        const profileFailure = targetProfileFailure(prefix);
        if (profileFailure !== null) return profileFailure;
      }
    }
  }

  // 2) 严格目标确认证据。
  let confirmed = false;
  for (const field of ['verified', 'identityVerified', 'confirmed']) {
    if (!hasOwn(source, field) || source[field] === undefined) continue;
    const value = source[field];
    if (typeof value !== 'boolean') {
      return benchFailure(
        BENCH_ERROR_CODES.TARGET_UNVERIFIED,
        `target confirmation field ${field} must be strictly boolean`,
        { field, value },
        'target-confirmation-invalid',
      );
    }
    if (value === false) {
      return benchFailure(
        BENCH_ERROR_CODES.TARGET_UNVERIFIED,
        'target identity is not confirmed',
        { field, targetId: hasOwn(source, 'targetId') ? source.targetId ?? null : source.deviceRef ?? null },
        'target-unverified',
      );
    }
    confirmed = true;
  }
  if (!confirmed) {
    return confirmationFailure({
      targetId: hasOwn(source, 'targetId') ? source.targetId ?? null : hasOwn(source, 'deviceRef') ? source.deviceRef ?? null : null,
    });
  }

  // 3) 收集全部标识选择器并规范化。
  const selectors = [];
  const pushParsed = (label, raw) => {
    if (raw === undefined || raw === null) return null;
    if (typeof raw !== 'string') {
      return benchFailure(
        BENCH_ERROR_CODES.TARGET_UNVERIFIED,
        `${label} must be a string`,
        { field: label, value: raw },
        'target-id-required',
      );
    }
    const parsed = normalizeTargetId(raw);
    if (!parsed.ok) return parsed;
    selectors.push({ label, parsed });
    return null;
  };
  const pushPrefixed = (label, prefix, raw) => {
    if (raw === undefined || raw === null) return null;
    if (typeof raw !== 'string') {
      return benchFailure(
        BENCH_ERROR_CODES.TARGET_UNVERIFIED,
        `${label} must be a string`,
        { field: label, value: raw },
        'target-id-required',
      );
    }
    return pushParsed(label, `${prefix}:${raw}`);
  };

  for (const field of ['targetId', 'deviceRef']) {
    if (!hasOwn(source, field) || source[field] === undefined || source[field] === null) continue;
    const failure = pushParsed(field, source[field]);
    if (failure !== null) return failure;
  }
  for (const field of ['mac', 'rawMac']) {
    if (!hasOwn(source, field) || source[field] === undefined || source[field] === null) continue;
    const failure = pushPrefixed(field, 'esp32s3', source[field]);
    if (failure !== null) return failure;
  }
  for (const field of ['uid24', 'uid', 'value']) {
    if (!hasOwn(source, field) || source[field] === undefined || source[field] === null) continue;
    const failure = pushPrefixed(field, 'stm32u5a5', source[field]);
    if (failure !== null) return failure;
  }

  if (selectors.length === 0) {
    return benchFailure(
      BENCH_ERROR_CODES.TARGET_UNVERIFIED,
      'a verified targetId/mac/uid24 is required before generating a benchId',
      { profileRef },
      'target-unverified',
    );
  }
  for (const selector of selectors) {
    if (profileRef !== null && selector.parsed.profileRef !== profileRef) {
      return benchFailure(
        BENCH_ERROR_CODES.IDENTITY_MISMATCH,
        `target ${selector.label} profile ${selector.parsed.profileRef} does not match profileRef ${profileRef}`,
        { profileRef, targetProfileRef: selector.parsed.profileRef, targetId: selector.parsed.targetId },
        'target-profile-mismatch',
      );
    }
  }
  const unique = [...new Set(selectors.map((selector) => selector.parsed.canonical))];
  if (unique.length > 1) {
    return benchFailure(
      BENCH_ERROR_CODES.IDENTITY_MISMATCH,
      'conflicting target identity evidence was provided',
      {
        candidateTargetIds: unique,
        selectors: selectors.map((selector) => ({ field: selector.label, targetId: selector.parsed.targetId })),
      },
      'conflicting-target-evidence',
    );
  }
  const parsed = selectors[0].parsed;
  return Object.freeze({
    ok: true,
    profileRef: parsed.profileRef,
    targetId: parsed.targetId,
    idKind: parsed.idKind,
    canonical: parsed.canonical,
  });
}

export function resolveTargetId(...args) {
  try {
    return resolveTargetIdCore(...args);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.TARGET_UNVERIFIED, 'target identity input cannot be read', {}, 'target-unverified');
  }
}

function benchmarkTargetInputFailure(message) {
  return benchFailure(
    BENCH_ERROR_CODES.TARGET_UNVERIFIED,
    message,
    {},
    'target-id-required',
  );
}

/* ─────────────────────────── benchId 常量与派生 ─────────────────────────── */

export const BENCH_ID_DOMAIN = 'skylight-bench-v1';
export const BENCH_ID_INPUT_VERSION = 1;
export const BENCH_ID_PATTERN = /^bench-[0-9a-f]{32}$/;
export const BENCH_ID_HEX_LENGTH = 32;
export const BENCH_ID_MIN_BITS = 128;
export const COLLISION_SALT_HEX_PATTERN = /^[0-9a-fA-F]{1,32}$/u;

export const BENCH_ID_FIELDS = Object.freeze([
  'domain',
  'version',
  'projectKey',
  'targetId',
  'roleSet',
]);

/** 归一化碰撞 salt：undefined/null → 0；非负安全整数 → 整数；短 hex → 去前导零小写。 */
function normalizeCollisionSaltCore(value) {
  if (value === undefined || value === null) {
    return { ok: true, kind: 'zero', salt: 0, canonical: 0, isZero: true };
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0 || Object.is(value, -0)) {
      return { ok: false, reason: 'collision-salt-invalid' };
    }
    if (value === 0) return { ok: true, kind: 'zero', salt: 0, canonical: 0, isZero: true };
    return { ok: true, kind: 'int', salt: value, canonical: value, isZero: false };
  }
  if (typeof value === 'string') {
    if (!COLLISION_SALT_HEX_PATTERN.test(value)) return { ok: false, reason: 'collision-salt-invalid' };
    const lowered = value.toLowerCase().replace(/^0+/u, '');
    if (lowered === '') return { ok: true, kind: 'zero', salt: 0, canonical: 0, isZero: true };
    return { ok: true, kind: 'hex', salt: lowered, canonical: lowered, isZero: false };
  }
  return { ok: false, reason: 'collision-salt-invalid' };
}

export function normalizeCollisionSalt(...args) {
  try {
    return normalizeCollisionSaltCore(...args);
  } catch {
    return { ok: false, reason: 'collision-salt-invalid' };
  }
}


/**
 * 计算域分隔、版本化的 benchId 与完整输入指纹。
 * salt 为零时 canonical 输入保持原始五项结构 `[domain, version, projectKey, targetId, roles]`，
 * 因而默认向量（salt=0）与既有独立复算保持完全一致。
 */
function canonicalBenchIdFromPartsCore(parts) {
  const partsSnap = snapshotTopFields(parts, 'reject');
  if (!partsSnap.ok) return benchFailure(BENCH_ERROR_CODES.INVALID_BENCH, 'benchId parts cannot be read', {}, 'invalid-bench');
  const { projectKey, targetId, profileRef } = partsSnap.value;
  let roles = partsSnap.value.roles;
  let saltResult = partsSnap.value.saltResult;
  if (!Array.isArray(roles) || safeArrayLength(roles, 64) === null) {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BENCH, 'benchId roles must be a small array', {}, 'roles-not-array');
  }
  const rolesSnap = snapshotArrayData(roles, { accessors: 'reject' });
  if (!rolesSnap.ok || saltResult === null || typeof saltResult !== 'object') {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BENCH, 'benchId parts are invalid', {}, 'invalid-bench');
  }
  const saltSnap = snapshotTopFields(saltResult, 'reject');
  if (!saltSnap.ok || typeof saltSnap.value.isZero !== 'boolean') {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BENCH, 'saltResult cannot be read', {}, 'invalid-bench');
  }
  saltResult = saltSnap.value;
  roles = rolesSnap.value;
  const sortedRoles = [...new Set(roles)].sort();
  const material = [BENCH_ID_DOMAIN, BENCH_ID_INPUT_VERSION, projectKey, targetId, sortedRoles];
  if (!saltResult.isZero) material.push(saltResult.canonical);
  const canonicalInput = JSON.stringify(material);
  const digest = sha256Hex(`${BENCH_ID_DOMAIN}\n${canonicalInput}`);
  const benchId = `bench-${digest.slice(0, BENCH_ID_HEX_LENGTH)}`;
  const salt = saltResult.isZero ? 0 : saltResult.canonical;
  const fingerprint = JSON.stringify([
    BENCH_ID_INPUT_VERSION,
    projectKey,
    targetId,
    profileRef,
    sortedRoles,
    salt,
  ]);
  return {
    benchId,
    canonicalInput,
    fingerprint,
    fingerprintSummary: {
      version: BENCH_ID_INPUT_VERSION,
      projectKey,
      targetId,
      profileRef,
      roles: sortedRoles,
      salt,
    },
    roles: sortedRoles,
    salt,
  };
}

export function canonicalBenchIdFromParts(...args) {
  try {
    return canonicalBenchIdFromPartsCore(...args);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BENCH, 'benchId parts cannot be read', {}, 'invalid-bench');
  }
}

function collectRecordRoles(record) {
  let rolesInput;
  if (Array.isArray(record.roles)) {
    rolesInput = record.roles;
  } else if (Array.isArray(record.bindings)) {
    rolesInput = record.bindings.map((binding) => (isCleanPlainObject(binding) ? binding.role : undefined));
  } else if (hasOwn(record, 'roles') || hasOwn(record, 'bindings')) {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BENCH, 'bench record binaries/roles must be arrays', {}, 'roles-not-array');
  } else {
    rolesInput = [];
  }
  return { ok: true, rolesInput };
}

function resolveRecordSalt(record) {
  let saltResult = normalizeCollisionSalt(0);
  let seen = false;
  for (const field of ['collisionNonce', 'salt']) {
    if (!hasOwn(record, field) || record[field] === undefined) continue;
    const normalized = normalizeCollisionSalt(record[field]);
    if (!normalized.ok) {
      return { ok: false, failure: benchFailure(BENCH_ERROR_CODES.INVALID_BENCH, 'collisionNonce/salt must be a non-negative safe integer or short hex string', { field, reason: normalized.reason }, 'collision-salt-invalid') };
    }
    if (seen && normalized.canonical !== saltResult.canonical) {
      return { ok: false, failure: benchFailure(BENCH_ERROR_CODES.INVALID_BENCH, 'collisionNonce and salt disagree', { field }, 'collision-salt-conflict') };
    }
    saltResult = normalized;
    seen = true;
  }
  return { ok: true, saltResult };
}

/**
 * 从持久记录 / 候选记录字段重新派生 benchId（不要求 live 目标确认证据）。
 * 用于 verifyBenchId / checkBenchIdCollision 对存储 benchId 的反向校验。
 */
function deriveBenchIdFromRecordFieldsCore(record, options = {}) {
  if (!isCleanPlainObject(record)) {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BENCH, 'bench record must be a plain object', {}, 'invalid-bench');
  }
  const snapshot = snapshotPlainInput(record, { evaluateAccessors: true });
  if (!snapshot.ok) {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BENCH, 'bench record cannot be read', { field: snapshot.field ?? null }, 'invalid-bench');
  }
  record = snapshot.value;
  let allowProfileMismatch = false;
  if (isCleanPlainObject(options)) {
    const optionSnap = snapshotTopFields(options, 'reject');
    if (!optionSnap.ok) {
      return benchFailure(BENCH_ERROR_CODES.INVALID_BENCH, 'bench record options cannot be read', {}, 'invalid-bench');
    }
    allowProfileMismatch = optionSnap.value.allowProfileMismatch === true;
  }
  const secretFailure = forbiddenSecretFailure(record, 'benchRecord');
  if (secretFailure !== null) return secretFailure;
  const projectFailure = benchProjectKeyFailure(record.projectKey);
  if (projectFailure !== null) return projectFailure;
  if (typeof record.targetId !== 'string') {
    return benchFailure(BENCH_ERROR_CODES.TARGET_UNVERIFIED, 'bench targetId must be a confirmed string identity', { targetId: record.targetId ?? null }, 'target-unverified');
  }
  const target = normalizeTargetId(record.targetId);
  if (!target.ok) return target;
  let profileRef = record.profileRef;
  if (profileRef === undefined || profileRef === null) {
    profileRef = target.profileRef;
  } else {
    const profileFailure = targetProfileFailure(profileRef);
    if (profileFailure !== null) return profileFailure;
  }
  if (profileRef !== target.profileRef && !allowProfileMismatch) {
    return benchFailure(
      BENCH_ERROR_CODES.IDENTITY_MISMATCH,
      `targetId profile ${target.profileRef} does not match bench profileRef ${profileRef}`,
      { profileRef, targetProfileRef: target.profileRef },
      'target-profile-mismatch',
    );
  }
  const rolesCollected = collectRecordRoles(record);
  if (!rolesCollected.ok) return rolesCollected;
  const roleSet = new Set();
  if (Array.isArray(rolesCollected.rolesInput)) {
    for (const prop of Object.getOwnPropertyNames(rolesCollected.rolesInput)) {
      if (prop === 'length') continue;
      const numeric = Number(prop);
      if (!(Number.isInteger(numeric) && numeric >= 0 && numeric < rolesCollected.rolesInput.length && String(numeric) === prop)) {
        return benchFailure(BENCH_ERROR_CODES.UNSUPPORTED_BINDING_ROLE, 'roles array carries non-index properties', { field: prop }, 'roles-not-array');
      }
    }
  }
  for (const role of rolesCollected.rolesInput) {
    const roleFailure = bindableRoleProblem(role);
    if (roleFailure !== null) return roleFailure;
    roleSet.add(role);
  }
  const roles = [...roleSet].sort();
  const saltResolved = resolveRecordSalt(record);
  if (!saltResolved.ok) return saltResolved.failure;
  const material = canonicalBenchIdFromParts({
    projectKey: record.projectKey,
    targetId: target.targetId,
    profileRef,
    roles,
    saltResult: saltResolved.saltResult,
  });
  return Object.freeze({
    ok: true,
    benchId: material.benchId,
    domain: BENCH_ID_DOMAIN,
    version: BENCH_ID_INPUT_VERSION,
    projectKey: record.projectKey,
    targetId: target.targetId,
    profileRef,
    roles: Object.freeze(material.roles),
    salt: material.salt,
    fingerprint: material.fingerprint,
    fingerprintSummary: Object.freeze(material.fingerprintSummary),
    hashBits: BENCH_ID_HEX_LENGTH * 4,
    minBits: BENCH_ID_MIN_BITS,
  });
}

export function deriveBenchIdFromRecordFields(...args) {
  try {
    return deriveBenchIdFromRecordFieldsCore(...args);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BENCH, 'bench record cannot be read', {}, 'invalid-bench');
  }
}


/**
 * 派生 benchId：`bench-<32-hex>`（128 bit）。
 *
 * 域分隔 `skylight-bench-v1` + 输入版本 + 规范编码的 projectKey / targetId / 排序去重 role-set。
 * 目标确认证据必须严格为 true；可选 salt/collisionNonce 纳入 canonical 输入（默认 0）。
 */
function deriveBenchIdCore(input = {}) {
  if (!isCleanPlainObject(input)) {
    return benchFailure(BENCH_ERROR_CODES.SCOPE_REQUIRED, 'benchId input must be an object with projectKey/targetId/roles', {}, 'scope-required');
  }
  const snapshot = snapshotPlainInput(input, { evaluateAccessors: true });
  if (!snapshot.ok) {
    return benchFailure(
      BENCH_ERROR_CODES.INVALID_BINDING,
      'benchId input property cannot be read',
      { field: snapshot.field ?? null },
      'unreadable-input',
    );
  }
  input = snapshot.value;
  const secretFailure = forbiddenSecretFailure(input, 'benchIdInput');
  if (secretFailure !== null) return secretFailure;
  const projectFailure = benchProjectKeyFailure(input.projectKey);
  if (projectFailure !== null) return projectFailure;
  const target = resolveTargetId({
    profileRef: input.profileRef,
    targetId: input.targetId,
    deviceRef: input.deviceRef,
    mac: input.mac,
    rawMac: input.rawMac,
    uid: input.uid,
    uid24: input.uid24,
    value: input.value,
    verified: input.verified,
    identityVerified: input.identityVerified,
    confirmed: input.confirmed,
  });
  if (!target.ok) return target;

  let rolesInput = input.roles;
  if (rolesInput === undefined && Array.isArray(input.bindings)) {
    rolesInput = input.bindings.map((binding) => (isCleanPlainObject(binding) ? binding.role : undefined));
  }
  if (rolesInput === undefined) rolesInput = [];
  if (!Array.isArray(rolesInput)) {
    return benchFailure(BENCH_ERROR_CODES.UNSUPPORTED_BINDING_ROLE, 'benchId roles must be an array', {}, 'roles-not-array');
  }
  if (Array.isArray(rolesInput)) {
    for (const prop of Object.getOwnPropertyNames(rolesInput)) {
      if (prop === 'length') continue;
      const numeric = Number(prop);
      if (!(Number.isInteger(numeric) && numeric >= 0 && numeric < rolesInput.length && String(numeric) === prop)) {
        return benchFailure(BENCH_ERROR_CODES.UNSUPPORTED_BINDING_ROLE, 'roles array carries non-index properties', { field: prop }, 'roles-not-array');
      }
    }
  }
  const roleSet = new Set();
  for (const role of rolesInput) {
    const roleFailure = bindableRoleProblem(role);
    if (roleFailure !== null) return roleFailure;
    roleSet.add(role);
  }
  const roles = [...roleSet].sort();
  const saltResolved = resolveRecordSalt(input);
  if (!saltResolved.ok) return saltResolved.failure;
  const material = canonicalBenchIdFromParts({
    projectKey: input.projectKey,
    targetId: target.targetId,
    profileRef: target.profileRef,
    roles,
    saltResult: saltResolved.saltResult,
  });
  return Object.freeze({
    ok: true,
    benchId: material.benchId,
    domain: BENCH_ID_DOMAIN,
    version: BENCH_ID_INPUT_VERSION,
    projectKey: input.projectKey,
    targetId: target.targetId,
    profileRef: target.profileRef,
    roles: Object.freeze(material.roles),
    salt: material.salt,
    hashBits: BENCH_ID_HEX_LENGTH * 4,
    minBits: BENCH_ID_MIN_BITS,
  });
}

export function deriveBenchId(...args) {
  try {
    return deriveBenchIdCore(...args);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BENCH, 'benchId input cannot be read', {}, 'invalid-bench');
  }
}


/** 显式带 salt 的 benchId 派生入口；salt 覆盖输入中的 collisionNonce/salt。 */
function deriveBenchIdWithSaltCore(input, salt) {
  if (!isCleanPlainObject(input)) {
    return benchFailure(BENCH_ERROR_CODES.SCOPE_REQUIRED, 'benchId input must be an object with projectKey/targetId/roles', {}, 'scope-required');
  }
  const snapshot = snapshotPlainInput(input, { evaluateAccessors: true });
  if (!snapshot.ok) {
    return benchFailure(
      BENCH_ERROR_CODES.INVALID_BINDING,
      'benchId input property cannot be read',
      { field: snapshot.field ?? null },
      'unreadable-input',
    );
  }
  const copy = { ...snapshot.value };
  delete copy.collisionNonce;
  copy.salt = salt;
  return deriveBenchId(copy);
}

export function deriveBenchIdWithSalt(...args) {
  try {
    return deriveBenchIdWithSaltCore(...args);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BENCH, 'benchId input cannot be read', {}, 'invalid-bench');
  }
}


/** 校验记录里的 benchId 是否确实由记录内容派生（防止静默换身份或伪造存储 ID）。 */
function verifyBenchIdCore(record) {
  if (!isCleanPlainObject(record)) {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BENCH, 'bench record must be a plain object', {}, 'invalid-bench');
  }
  const snapshot = snapshotPlainInput(record);
  if (!snapshot.ok) {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BENCH, 'bench record cannot be read', { field: snapshot.field ?? null }, 'invalid-bench');
  }
  const data = snapshot.value;
  const derived = deriveBenchIdFromRecordFields(data);
  if (!derived.ok) return derived;
  if (data.benchId !== derived.benchId) {
    return benchFailure(
      BENCH_ERROR_CODES.ID_COLLISION,
      'benchId does not match the canonical derivation from projectKey/targetId/profileRef/role-set/salt',
      { recorded: data.benchId ?? null, expected: derived.benchId },
      'bench-id-derivation-mismatch',
    );
  }
  return Object.freeze({ ok: true, benchId: derived.benchId, salt: derived.salt });
}

export function verifyBenchId(...args) {
  try {
    return verifyBenchIdCore(...args);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BENCH, 'bench record cannot be read', {}, 'invalid-bench');
  }
}


/* ─────────────────────────── 绑定记录 schema ─────────────────────────── */

export const BINDING_FIELDS = Object.freeze([
  'role',
  'stableDeviceId',
  'identitySource',
  'deviceRef',
  'probeRef',
  'credentialRef',
  'hostRef',
  'hostKeyFingerprint',
  'fingerprint',
  'vendorId',
  'productId',
]);

export const BINDING_REQUIRED_FIELDS = Object.freeze(['role', 'stableDeviceId', 'identitySource']);
export const FORBIDDEN_SECRET_FIELDS = Object.freeze([
  'privateKey',
  'privateKeyPem',
  'password',
  'passphrase',
]);
export const CREDENTIAL_REF_PATTERN = /^credref:v1:[A-Za-z0-9_-]{8,128}$/;
export const OPAQUE_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const FORBIDDEN_SECRET_KEYS = new Set(
  FORBIDDEN_SECRET_FIELDS.map((field) => field.toLowerCase().replace(/[-_]/gu, '')),
);

/**
 * 递归拒绝私钥/口令字段与私钥块值；SSH 绑定只允许 credentialRef 字符串引用。
 * 递归检查所有自有键（含非可枚举属性与嵌套数组/对象）。
 */
function forbiddenSecretFailureCore(value, path = 'record', seen = new Set()) {
  if (typeof path !== 'string') path = safeString(path, 'record').slice(0, 128);
  if (!(seen instanceof Set)) seen = new Set();
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    if (value.includes('PRIVATE KEY-----') && value.includes('-----BEGIN')) {
      return benchFailure(
        BENCH_ERROR_CODES.SECRET_FIELD_FORBIDDEN,
        'binding/bench records must not contain private key material',
        { path },
        'secret-field-forbidden',
      );
    }
    return null;
  }
  if (typeof value !== 'object') return null;
  if (seen.has(value)) return null;
  seen.add(value);
  if (Array.isArray(value)) {
    const length = safeArrayLength(value, 1024);
    if (length === null) {
      return benchFailure(
        BENCH_ERROR_CODES.SECRET_FIELD_FORBIDDEN,
        'array length cannot be read reliably',
        { path },
        'secret-field-forbidden',
      );
    }
    for (let index = 0; index < length; index += 1) {
      let item;
      try {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (descriptor === undefined) continue;
        if (!('value' in descriptor)) {
          return benchFailure(
            BENCH_ERROR_CODES.SECRET_FIELD_FORBIDDEN,
            `array item at ${path}[${index}] is an accessor`,
            { path: `${path}[${index}]` },
            'secret-field-forbidden',
          );
        }
        item = descriptor.value;
      } catch {
        return benchFailure(
          BENCH_ERROR_CODES.SECRET_FIELD_FORBIDDEN,
          `array item at ${path}[${index}] cannot be read`,
          { path: `${path}[${index}]` },
          'secret-field-forbidden',
        );
      }
      const nested = forbiddenSecretFailure(item, `${path}[${index}]`, seen);
      if (nested !== null) return nested;
    }
    return null;
  }
  let names;
  try {
    names = Object.getOwnPropertyNames(value);
  } catch {
    return benchFailure(
      BENCH_ERROR_CODES.SECRET_FIELD_FORBIDDEN,
      'record properties cannot be inspected',
      { path },
      'secret-field-forbidden',
    );
  }
  for (const key of names) {
    const normalizedKey = key.toLowerCase().replace(/[-_]/gu, '');
    if (FORBIDDEN_SECRET_KEYS.has(normalizedKey)) {
      return benchFailure(
        BENCH_ERROR_CODES.SECRET_FIELD_FORBIDDEN,
        `field ${key} is forbidden; persist only credentialRef string references`,
        { path: `${path}.${key}`, field: key },
        'secret-field-forbidden',
      );
    }
    let item;
    try {
      item = value[key];
    } catch {
      return benchFailure(
        BENCH_ERROR_CODES.SECRET_FIELD_FORBIDDEN,
        `field ${key} cannot be read`,
        { path: `${path}.${key}`, field: key },
        'secret-field-forbidden',
      );
    }
    const nested = forbiddenSecretFailure(item, `${path}.${key}`, seen);
    if (nested !== null) return nested;
  }
  return null;
}

export function forbiddenSecretFailure(...args) {
  try {
    return forbiddenSecretFailureCore(...args);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.SECRET_FIELD_FORBIDDEN, 'record secret fields cannot be inspected', {}, 'secret-field-forbidden');
  }
}

function parseSshCanonical(canonical) {
  const colon = canonical.indexOf(':');
  if (colon <= 0) return null;
  return { hostRef: canonical.slice(0, colon), fingerprintToken: canonical.slice(colon + 1) };
}

function collectHostEvidenceList(hostEvidence) {
  if (hostEvidence === undefined || hostEvidence === null) {
    return { ok: true, list: [] };
  }
  let isArray = false;
  try {
    isArray = Array.isArray(hostEvidence);
  } catch {
    isArray = false;
  }
  if (isArray) {
    let length;
    try {
      const lengthDescriptor = Object.getOwnPropertyDescriptor(hostEvidence, 'length');
      length = lengthDescriptor !== undefined && 'value' in lengthDescriptor ? lengthDescriptor.value : undefined;
    } catch {
      length = undefined;
    }
    if (!Number.isInteger(length) || length < 0) {
      return {
        ok: false,
        failure: unstableIdentity(
          'hostEvidence entries must be issued by the Host issuer and frozen',
          { reason: 'host-evidence-invalid' },
          'identity-source-not-host-evidence',
        ),
      };
    }
    const list = [];
    for (let index = 0; index < length; index += 1) {
      let entry;
      try {
        const descriptor = Object.getOwnPropertyDescriptor(hostEvidence, String(index));
        if (descriptor === undefined) {
          entry = undefined;
        } else if (!('value' in descriptor)) {
          // 访问器索引一律拒绝且不执行 getter。
          return {
            ok: false,
            failure: unstableIdentity(
              'hostEvidence entries must be issued by the Host issuer and frozen',
              { reason: 'host-evidence-invalid' },
              'identity-source-not-host-evidence',
            ),
          };
        } else {
          entry = descriptor.value;
        }
      } catch {
        entry = undefined;
      }
      if (!isHostEvidence(entry)) {
        return {
          ok: false,
          failure: unstableIdentity(
            'hostEvidence entries must be issued by the Host issuer and frozen',
            { reason: 'host-evidence-invalid' },
            'identity-source-not-host-evidence',
          ),
        };
      }
      list.push(entry);
    }
    return { ok: true, list };
  }
  if (isHostEvidence(hostEvidence)) return { ok: true, list: [hostEvidence] };
  return {
    ok: false,
    failure: unstableIdentity(
      'hostEvidence must be issued by the Host issuer (Host enumeration layer); caller-asserted sources are not accepted',
      { reason: 'host-evidence-invalid' },
      'identity-source-not-host-evidence',
    ),
  };
}

function bindingEvidenceFailure(record, parsed, hostEvidence) {
  const collected = collectHostEvidenceList(hostEvidence);
  if (!collected.ok) return collected.failure;
  if (collected.list.length === 0) {
    return unstableIdentity(
      'binding identitySource is caller-asserted; binding validation requires Host-issued evidence',
      { role: record.role, stableDeviceId: record.stableDeviceId, kind: parsed.kind },
      'identity-source-not-host-evidence',
    );
  }
  const match = collected.list.find((entry) => {
    const evidence = readHostEvidence(entry);
    if (evidence === null) return false;
    return (
      evidence.kind === parsed.kind
      && evidence.canonical === parsed.canonical
      && evidence.identitySource === record.identitySource
      && (evidence.role === null || evidence.role === record.role)
    );
  });
  if (match === undefined) {
    return benchFailure(
      BENCH_ERROR_CODES.IDENTITY_MISMATCH,
      'Host evidence does not match the binding identity (kind/canonical/source/role)',
      {
        role: record.role,
        stableDeviceId: record.stableDeviceId,
        kind: parsed.kind,
        canonical: parsed.canonical,
        identitySource: record.identitySource,
      },
      'host-evidence-mismatch',
    );
  }
  return null;
}

/**
 * 校验一条 Binding 记录（持久记录字段冻结规范化；需要 Host 证据背书）。
 *
 * 角色/字段一致性：
 * - rtt 角色一律 bench/rtt-not-bindable；debug/未知角色 bench/unsupported-binding-role；
 * - serial 等非 probe 角色带 probeRef → bench/binding-conflict；
 * - role 与 stableDeviceId 内嵌角色/kind 不匹配 → bench/identity-mismatch；
 * - SSH 角色要求 hostRef 与主机密钥指纹证据且与 stableDeviceId 一致，禁止私钥/口令字段，
 *   并要求命名空间格式的 credentialRef；
 * - 输入必须是原型干净的普通对象；继承属性不参与字段检查；返回深拷贝冻结快照。
 */
function validateBindingCore(record, hostEvidence = undefined, requireHostEvidence = true) {
  if (!isCleanPlainObject(record)) {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BINDING, 'binding must be a plain object', {}, 'invalid-binding');
  }
  const snapshot = snapshotPlainInput(record);
  if (!snapshot.ok) {
    return benchFailure(
      BENCH_ERROR_CODES.INVALID_BINDING,
      'binding cannot be read as plain data',
      { field: snapshot.field ?? null },
      'binding-unreadable',
    );
  }
  record = snapshot.value;
  const secretFailure = forbiddenSecretFailure(record, 'binding');
  if (secretFailure !== null) return secretFailure;
  if (!hasOwn(record, 'role')) {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BINDING, 'binding.role is required', {}, 'role-required');
  }
  const roleFailure = bindableRoleProblem(record.role);
  if (roleFailure !== null) return roleFailure;
  for (const key of Object.getOwnPropertyNames(record)) {
    if (!BINDING_FIELDS.includes(key)) {
      return benchFailure(
        BENCH_ERROR_CODES.INVALID_BINDING,
        `binding has unknown field ${key}`,
        { field: key },
        'unknown-binding-field',
      );
    }
  }
  for (const field of BINDING_REQUIRED_FIELDS) {
    if (field === 'identitySource') continue; // 缺失由 identitySourceFailure 统一返回 bench/unstable-device-id
    if (!hasOwn(record, field)) {
      return benchFailure(
        BENCH_ERROR_CODES.INVALID_BINDING,
        `binding is missing ${field}`,
        { field },
        'binding-field-required',
      );
    }
  }
  if (typeof record.stableDeviceId !== 'string') {
    return benchFailure(
      BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
      'binding.stableDeviceId must be a string',
      { field: 'stableDeviceId' },
      'stable-id-malformed',
    );
  }
  const parsed = parseStableDeviceId(record.stableDeviceId);
  if (!parsed.ok) return parsed;
  if (parsed.role !== record.role) {
    return benchFailure(
      BENCH_ERROR_CODES.IDENTITY_MISMATCH,
      `binding role ${record.role} does not match stableDeviceId role ${parsed.role}`,
      { role: record.role, stableRole: parsed.role, stableDeviceId: record.stableDeviceId },
      'stable-id-role-mismatch',
    );
  }
  if (!ROLE_ALLOWED_STABLE_ID_KINDS[record.role].includes(parsed.kind)) {
    return benchFailure(
      BENCH_ERROR_CODES.IDENTITY_MISMATCH,
      `role ${record.role} cannot bind stable device kind ${parsed.kind}`,
      { role: record.role, kind: parsed.kind, allowed: ROLE_ALLOWED_STABLE_ID_KINDS[record.role] },
      'role-kind-mismatch',
    );
  }
  const sourceFailure = identitySourceFailure(parsed.kind, record.identitySource);
  if (sourceFailure !== null) {
    return sourceFailure;
  }

  if (hasOwn(record, 'probeRef')) {
    if (record.role !== 'probe') {
      return benchFailure(
        BENCH_ERROR_CODES.BINDING_CONFLICT,
        `role ${record.role} must not carry probeRef`,
        { role: record.role, field: 'probeRef' },
        'probe-ref-not-allowed-for-role',
      );
    }
    if (typeof record.probeRef !== 'string' || !OPAQUE_REF_PATTERN.test(record.probeRef)) {
      return benchFailure(
        BENCH_ERROR_CODES.INVALID_BINDING,
        'probeRef must be an opaque identifier',
        { field: 'probeRef' },
        'probe-ref-invalid',
      );
    }
  }

  if (hasOwn(record, 'deviceRef')) {
    const target = normalizeTargetId(record.deviceRef);
    if (!target.ok) return target;
  }

  if (hasOwn(record, 'vendorId') || hasOwn(record, 'productId')) {
    const aux = normalizeVidPidPair(record.vendorId, record.productId);
    if (!aux.ok) {
      return benchFailure(
        BENCH_ERROR_CODES.INVALID_BINDING,
        'vendorId/productId must be 4-hex strings in pairs (auxiliary evidence only)',
        { field: 'vendorId/productId', reason: aux.reason },
        aux.reason,
      );
    }
  }

  if (hasOwn(record, 'credentialRef')) {
    const credentialProblem = credentialRefProblem(record.credentialRef);
    if (credentialProblem !== null) {
      return benchFailure(
        BENCH_ERROR_CODES.INVALID_CREDENTIAL_REF,
        'credentialRef must use the Host credential reference namespace (credref:v1:...)',
        { field: 'credentialRef', reason: credentialProblem },
        credentialProblem,
      );
    }
  }

  if (record.role === 'ssh') {
    if (!hasOwn(record, 'credentialRef')) {
      return benchFailure(
        BENCH_ERROR_CODES.INVALID_CREDENTIAL_REF,
        'ssh binding requires a credentialRef in the Host credential reference namespace',
        { field: 'credentialRef' },
        'credential-ref-required',
      );
    }
    if (parsed.kind !== 'ssh-host') {
      return benchFailure(
        BENCH_ERROR_CODES.IDENTITY_MISMATCH,
        'ssh role requires an ssh-host stableDeviceId',
        { role: record.role, kind: parsed.kind },
        'role-kind-mismatch',
      );
    }
    const canonical = parseSshCanonical(parsed.canonical);
    if (canonical === null) {
      return benchFailure(
        BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
        'ssh-host stableDeviceId canonical segment is malformed',
        { stableDeviceId: record.stableDeviceId },
        'invalid-ssh-host',
      );
    }
    if (typeof record.hostRef !== 'string' || !HOST_REF_PATTERN.test(record.hostRef)) {
      return benchFailure(
        BENCH_ERROR_CODES.TARGET_UNVERIFIED,
        'ssh binding requires a configured hostRef (+ host key fingerprint evidence)',
        { field: 'hostRef' },
        'ssh-host-ref-required',
      );
    }
    if (record.hostRef !== canonical.hostRef) {
      return benchFailure(
        BENCH_ERROR_CODES.IDENTITY_MISMATCH,
        'ssh binding hostRef does not match stableDeviceId',
        { expected: canonical.hostRef, actual: record.hostRef },
        'ssh-host-ref-mismatch',
      );
    }
    const hasHostKeyFingerprint = hasOwn(record, 'hostKeyFingerprint')
      && record.hostKeyFingerprint !== null && record.hostKeyFingerprint !== undefined;
    const hasFingerprint = hasOwn(record, 'fingerprint')
      && record.fingerprint !== null && record.fingerprint !== undefined;
    if (!hasHostKeyFingerprint && !hasFingerprint) {
      return benchFailure(
        BENCH_ERROR_CODES.TARGET_UNVERIFIED,
        'ssh binding requires a verified host key fingerprint',
        { field: 'hostKeyFingerprint' },
        'ssh-fingerprint-required',
      );
    }
    const tokens = [];
    for (const field of ['hostKeyFingerprint', 'fingerprint']) {
      if (!hasOwn(record, field) || record[field] === undefined || record[field] === null) continue;
      const token = normalizeSshFingerprintToken(record[field]);
      if (token === null) {
        return benchFailure(
          BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
          'ssh host key fingerprint must be a canonical SHA256:<43 base64> fingerprint',
          { field },
          'ssh-fingerprint-invalid',
        );
      }
      tokens.push(token);
    }
    if (tokens.some((token) => token !== tokens[0])) {
      return benchFailure(
        BENCH_ERROR_CODES.IDENTITY_MISMATCH,
        'hostKeyFingerprint and fingerprint disagree',
        { field: 'fingerprint' },
        'ssh-fingerprint-mismatch',
      );
    }
    if (tokens[0] !== canonical.fingerprintToken) {
      return benchFailure(
        BENCH_ERROR_CODES.IDENTITY_MISMATCH,
        'ssh host key fingerprint does not match stableDeviceId',
        { expected: canonical.fingerprintToken, actual: tokens[0] },
        'ssh-fingerprint-mismatch',
      );
    }
  } else {
    for (const field of ['hostRef', 'hostKeyFingerprint', 'fingerprint']) {
      if (hasOwn(record, field)) {
        return benchFailure(
          BENCH_ERROR_CODES.BINDING_CONFLICT,
          `role ${record.role} must not carry ${field}`,
          { role: record.role, field },
          'field-not-allowed-for-role',
        );
      }
    }
  }

  if (requireHostEvidence !== false) {
    const evidenceFailure = bindingEvidenceFailure(record, parsed, hostEvidence);
    if (evidenceFailure !== null) return evidenceFailure;
  }

  // 冻结规范化快照（深拷贝，不保留输入别名）。
  const clone = clonePlainData(record);
  if (hasOwn(clone, 'deviceRef')) {
    const target = normalizeTargetId(clone.deviceRef);
    if (target.ok) clone.deviceRef = target.targetId;
  }
  if (hasOwn(clone, 'vendorId') || hasOwn(clone, 'productId')) {
    const aux = normalizeVidPidPair(clone.vendorId, clone.productId);
    if (aux.ok && aux.vidPid !== null) {
      const [vendor, product] = aux.vidPid.split(':');
      clone.vendorId = vendor;
      clone.productId = product;
    }
  }
  if (clone.role === 'ssh') {
    for (const field of ['hostKeyFingerprint', 'fingerprint']) {
      if (hasOwn(clone, field) && typeof clone[field] === 'string') {
        const token = normalizeSshFingerprintToken(clone[field]);
        if (token !== null) clone[field] = token;
      }
    }
  }
  const frozenBinding = freezeDeep(clone);
  const frozenParsed = freezeDeep({ ...parsed });
  return Object.freeze({ ok: true, binding: frozenBinding, parsedStableId: frozenParsed });
}

export function validateBinding(...args) {
  try {
    return validateBindingCore(...args);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BINDING, 'binding cannot be read', {}, 'binding-unreadable');
  }
}


/** 校验 bindings 数组：每项合法，且 role 唯一、stableDeviceId 不重复。 */
function validateBindingsCore(bindings, hostEvidence = undefined, requireHostEvidence = true) {
  let isArray = false;
  try {
    isArray = Array.isArray(bindings);
  } catch {
    isArray = false;
  }
  if (!isArray) {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BINDING, 'bindings must be an array', {}, 'bindings-not-array');
  }
  const snapshot = snapshotPlainInput(bindings);
  if (!snapshot.ok) {
    return benchFailure(
      BENCH_ERROR_CODES.INVALID_BINDING,
      'bindings cannot be read as plain data',
      { field: snapshot.field ?? null },
      'binding-unreadable',
    );
  }
  bindings = snapshot.value;
  if (hostEvidence !== undefined && hostEvidence !== null) {
    const collected = collectHostEvidenceList(hostEvidence);
    if (!collected.ok) return collected.failure;
  }
  // 重复 role / stableDeviceId 先做结构检查，保持与逐项 schema 校验一致的稳定冲突码。
  const rawRoles = new Set();
  const rawIds = new Set();
  for (const binding of bindings) {
    if (!isCleanPlainObject(binding)) continue;
    if (hasOwn(binding, 'role') && typeof binding.role === 'string') {
      if (rawRoles.has(binding.role)) {
        return benchFailure(
          BENCH_ERROR_CODES.DUPLICATE_BINDING,
          `binding role ${binding.role} appears more than once`,
          { role: binding.role },
          'duplicate-binding-role',
        );
      }
      rawRoles.add(binding.role);
    }
    if (hasOwn(binding, 'stableDeviceId') && typeof binding.stableDeviceId === 'string') {
      if (rawIds.has(binding.stableDeviceId)) {
        return benchFailure(
          BENCH_ERROR_CODES.DUPLICATE_BINDING,
          `stableDeviceId ${binding.stableDeviceId} appears more than once`,
          { stableDeviceId: binding.stableDeviceId },
          'duplicate-stable-device-id',
        );
      }
      rawIds.add(binding.stableDeviceId);
    }
  }
  const cloned = [];
  for (const binding of bindings) {
    const result = validateBindingCore(binding, hostEvidence, requireHostEvidence);
    if (!result.ok) return result;
    cloned.push(result.binding);
  }
  return Object.freeze({ ok: true, bindings: Object.freeze(cloned) });
}

export function validateBindings(...args) {
  try {
    return validateBindingsCore(...args);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BINDING, 'bindings cannot be read', {}, 'binding-unreadable');
  }
}


/* ─────────────────────────── bench 记录 schema ─────────────────────────── */

export const BENCH_RECORD_FIELDS = Object.freeze([
  'benchId',
  'projectKey',
  'targetId',
  'alias',
  'profileRef',
  'bindings',
  'bindingRevision',
]);

export const BENCH_RECORD_OPTIONAL_FIELDS = Object.freeze(['collisionNonce', 'salt']);

function benchProjectKeyFailureCore(projectKey) {
  if (typeof projectKey !== 'string') {
    return benchFailure(BENCH_ERROR_CODES.SCOPE_REQUIRED, 'projectKey is required for bench records', {}, 'project-key-required');
  }
  if (projectKey !== projectKey.trim() || hasControlChars(projectKey)) {
    return benchFailure(
      BENCH_ERROR_CODES.SCOPE_REQUIRED,
      'projectKey must be a trimmed string without control characters',
      { projectKey },
      'project-key-invalid',
    );
  }
  // 项目键规则唯一来源：host/project-scope.js（保留名/空串/长度都在那里）。
  const problem = projectKeyProblem(projectKey);
  if (problem !== null) {
    return benchFailure(
      BENCH_ERROR_CODES.SCOPE_REQUIRED,
      problem,
      { projectKey },
      'project-key-invalid',
    );
  }
  return null;
}

export function benchProjectKeyFailure(...args) {
  try {
    return benchProjectKeyFailureCore(...args);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.SCOPE_REQUIRED, 'projectKey cannot be read', {}, 'project-key-required');
  }
}

function benchAliasProblemCore(alias) {
  if (typeof alias !== 'string' || alias.trim().length === 0 || alias !== alias.trim()) return 'alias-invalid';
  if (alias.length > 128 || hasAliasUnsafeControlChars.test(alias)) return 'alias-invalid';
  return null;
}

export function benchAliasProblem(...args) {
  try {
    return benchAliasProblemCore(...args);
  } catch {
    return 'alias-invalid';
  }
}

function isSafeNonNegativeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
}

/**
 * 校验 bench 记录 schema。
 * 注意 bindings 每个 role 唯一、stableDeviceId 不重复；bindingRevision 必须为非负安全整数
 * （拒绝 -0）；返回深拷贝冻结快照。
 */
function validateBenchRecordCore(record, hostEvidence = undefined, requireHostEvidence = true) {
  if (!isCleanPlainObject(record)) {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BENCH, 'bench record must be a plain object', {}, 'invalid-bench');
  }
  const snapshot = snapshotPlainInput(record);
  if (!snapshot.ok) {
    return benchFailure(
      BENCH_ERROR_CODES.INVALID_BENCH,
      'bench record cannot be read as plain data',
      { field: snapshot.field ?? null },
      'bench-unreadable',
    );
  }
  record = snapshot.value;
  const secretFailure = forbiddenSecretFailure(record, 'bench');
  if (secretFailure !== null) return secretFailure;
  const allowedFields = [...BENCH_RECORD_FIELDS, ...BENCH_RECORD_OPTIONAL_FIELDS];
  for (const key of Object.getOwnPropertyNames(record)) {
    if (!allowedFields.includes(key)) {
      return benchFailure(
        BENCH_ERROR_CODES.INVALID_BENCH,
        `bench record has unknown field ${key}`,
        { field: key },
        'unknown-bench-field',
      );
    }
  }
  for (const field of BENCH_RECORD_FIELDS) {
    if (!hasOwn(record, field)) {
      return benchFailure(
        BENCH_ERROR_CODES.INVALID_BENCH,
        `bench record is missing ${field}`,
        { field },
        'bench-field-required',
      );
    }
  }
  const projectFailure = benchProjectKeyFailure(record.projectKey);
  if (projectFailure !== null) return projectFailure;
  const profileFailure = targetProfileFailure(record.profileRef);
  if (profileFailure !== null) return profileFailure;
  if (typeof record.targetId !== 'string') {
    return benchFailure(
      BENCH_ERROR_CODES.TARGET_UNVERIFIED,
      'bench targetId must be a confirmed string identity',
      { targetId: record.targetId ?? null },
      'target-unverified',
    );
  }
  const target = normalizeTargetId(record.targetId);
  if (!target.ok) return target;
  if (target.profileRef !== record.profileRef) {
    return benchFailure(
      BENCH_ERROR_CODES.IDENTITY_MISMATCH,
      `targetId profile ${target.profileRef} does not match bench profileRef ${record.profileRef}`,
      { profileRef: record.profileRef, targetProfileRef: target.profileRef },
      'target-profile-mismatch',
    );
  }
  if (typeof record.benchId !== 'string' || !BENCH_ID_PATTERN.test(record.benchId)) {
    return benchFailure(
      BENCH_ERROR_CODES.INVALID_BENCH,
      'benchId must match bench-<32 lowercase hex>',
      { field: 'benchId' },
      'bench-id-invalid',
    );
  }
  const aliasProblem = benchAliasProblem(record.alias);
  if (aliasProblem !== null) {
    return benchFailure(
      BENCH_ERROR_CODES.INVALID_BENCH,
      'bench alias must be a trimmed non-empty string of at most 128 chars without control/bidi characters',
      { field: 'alias' },
      aliasProblem,
    );
  }
  const saltResolved = resolveRecordSalt(record);
  if (!saltResolved.ok) return saltResolved.failure;
  const bindingsResult = validateBindingsCore(record.bindings, hostEvidence, requireHostEvidence);
  if (!bindingsResult.ok) return bindingsResult;
  if (!isSafeNonNegativeInteger(record.bindingRevision)) {
    return benchFailure(
      BENCH_ERROR_CODES.INVALID_BENCH,
      'bindingRevision must be a non-negative safe integer (not -0)',
      { field: 'bindingRevision' },
      'binding-revision-invalid',
    );
  }
  const clone = clonePlainData(record);
  clone.bindings = bindingsResult.bindings;
  return Object.freeze({ ok: true, bench: freezeDeep(clone), target: freezeDeep({ ...target }) });
}

export function validateBenchRecord(...args) {
  try {
    return validateBenchRecordCore(...args);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BENCH, 'bench record cannot be read', {}, 'bench-unreadable');
  }
}

/**
 * 持久化 bench 记录离线校验（P2 存储重载用）：复用 validateBenchRecordCore 的全部 schema、
 * 字段白名单、秘密字段拒绝、角色/稳定 ID/指纹归一化规则，但跳过 live Host 证据匹配。
 *
 * Host 证据载体不落盘，Host 重启后无法重新签发；持久记录只需要结构自洽。这不是绑定准入
 * 判定：新增/修改绑定的准入仍必须调用 validateBenchRecord(record, hostEvidence)，不得用
 * 本函数替代。返回形状与 validateBenchRecord 相同（{ ok, bench, target } 或结构化失败）。
 */
function validatePersistedBenchRecordCore(record) {
  return validateBenchRecordCore(record, undefined, false);
}

export function validatePersistedBenchRecord(...args) {
  try {
    return validatePersistedBenchRecordCore(...args);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BENCH, 'persisted bench record cannot be read', {}, 'bench-unreadable');
  }
}


/* ─────────────────────────── 修订比较与递增 ─────────────────────────── */

function revisionFieldFailure(details, reason) {
  return benchFailure(
    BENCH_ERROR_CODES.REVISION_CONFLICT,
    'revision must be a non-negative safe integer and must not be -0',
    details,
    reason,
  );
}

/**
 * 写事务 / 门禁使用的强制 revision 比较：expectedRevision 必须存在且为安全非负整数；
 * 缺失、undefined、null 一律返回 bench/revision-conflict，绝不关闭保护。
 */
function compareExpectedRevisionCore(expectedRevision, actualRevision) {
  if (!isSafeNonNegativeInteger(actualRevision)) {
    return revisionFieldFailure({ expectedRevision, actualRevision, field: 'actualRevision' }, 'invalid-revision');
  }
  if (expectedRevision === undefined || expectedRevision === null) {
    return benchFailure(
      BENCH_ERROR_CODES.REVISION_CONFLICT,
      'expectedRevision is required for write transactions',
      { expectedRevision: expectedRevision ?? null, actualRevision },
      'revision-required',
    );
  }
  if (!isSafeNonNegativeInteger(expectedRevision)) {
    return revisionFieldFailure({ expectedRevision, actualRevision, field: 'expectedRevision' }, 'invalid-revision');
  }
  if (expectedRevision !== actualRevision) {
    return benchFailure(
      BENCH_ERROR_CODES.REVISION_CONFLICT,
      `revision conflict: expected ${expectedRevision}, actual ${actualRevision}`,
      { expectedRevision, actualRevision },
      'revision-mismatch',
    );
  }
  return Object.freeze({ ok: true, enforced: true, revision: actualRevision });
}

export function compareExpectedRevision(...args) {
  try {
    return compareExpectedRevisionCore(...args);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.REVISION_CONFLICT, 'revision input cannot be read', {}, 'invalid-revision');
  }
}


/**
 * 读路径可选比较：expectedRevision 为 undefined/null 时显式返回 enforced:false，
 * 但仍严格校验 actualRevision 为安全非负整数（拒绝 -0）。
 */
function compareOptionalRevisionCore(expectedRevision, actualRevision) {
  if (!isSafeNonNegativeInteger(actualRevision)) {
    return revisionFieldFailure({ expectedRevision, actualRevision, field: 'actualRevision' }, 'invalid-actual-revision');
  }
  if (expectedRevision === undefined || expectedRevision === null) {
    return Object.freeze({ ok: true, enforced: false });
  }
  if (!isSafeNonNegativeInteger(expectedRevision)) {
    return revisionFieldFailure({ expectedRevision, actualRevision, field: 'expectedRevision' }, 'invalid-revision');
  }
  if (expectedRevision !== actualRevision) {
    return benchFailure(
      BENCH_ERROR_CODES.REVISION_CONFLICT,
      `revision conflict: expected ${expectedRevision}, actual ${actualRevision}`,
      { expectedRevision, actualRevision },
      'revision-mismatch',
    );
  }
  return Object.freeze({ ok: true, enforced: true, revision: actualRevision });
}

export function compareOptionalRevision(...args) {
  try {
    return compareOptionalRevisionCore(...args);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.REVISION_CONFLICT, 'revision input cannot be read', {}, 'invalid-revision');
  }
}


/** 安全递增 revision；超过 MAX_SAFE_INTEGER 返回溢出错误。 */
function nextRevisionCore(actualRevision) {
  if (!isSafeNonNegativeInteger(actualRevision)) {
    return revisionFieldFailure({ actualRevision }, 'invalid-revision');
  }
  if (actualRevision >= Number.MAX_SAFE_INTEGER) {
    return benchFailure(
      BENCH_ERROR_CODES.REVISION_CONFLICT,
      'revision overflow: cannot increment beyond MAX_SAFE_INTEGER',
      { actualRevision, max: Number.MAX_SAFE_INTEGER },
      'revision-overflow',
    );
  }
  return Object.freeze({ ok: true, revision: actualRevision + 1 });
}

export function nextRevision(...args) {
  try {
    return nextRevisionCore(...args);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.REVISION_CONFLICT, 'revision input cannot be read', {}, 'invalid-revision');
  }
}


/* ─────────────────────────── benchId 碰撞与重试 ─────────────────────────── */

/**
 * benchId 碰撞检测：
 * - 候选 benchId 必须严格匹配 `^bench-[0-9a-f]{32}$` 且由其记录内容重新派生一致；
 * - 现有记录的 benchId 必须能由记录内容重新派生一致（拒绝未验证的存储 ID）；
 * - 同 benchId 但 projectKey / targetId / profileRef / 排序 role-set / 版本 / salt 任一不同
 *   都视为截断碰撞 → bench/id-collision，绝不静默覆盖。
 */
function checkBenchIdCollisionCore(existingRecords, candidate) {
  if (!isCleanPlainObject(candidate)) {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BENCH, 'candidate bench record is required', {}, 'invalid-candidate');
  }
  const candidateSnap = snapshotTopFields(candidate, 'reject');
  if (!candidateSnap.ok) {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BENCH, 'candidate bench record cannot be read', {}, 'invalid-candidate');
  }
  candidate = candidateSnap.value;
  const existingSnap = snapshotRecordList(existingRecords, { accessors: 'reject' });
  if (!existingSnap.ok) {
    return benchFailure(BENCH_ERROR_CODES.ID_COLLISION, 'existing bench records cannot be read reliably', {}, 'existing-bench-id-unverified');
  }
  existingRecords = existingSnap.list;
  if (typeof candidate.benchId !== 'string' || !BENCH_ID_PATTERN.test(candidate.benchId)) {
    return benchFailure(
      BENCH_ERROR_CODES.INVALID_BENCH,
      'candidate benchId must match bench-<32 lowercase hex>',
      { benchId: candidate.benchId ?? null },
      'bench-id-invalid',
    );
  }
  const candidateDerived = deriveBenchIdFromRecordFields(candidate, { allowProfileMismatch: true });
  if (!candidateDerived.ok) return candidateDerived;
  if (candidateDerived.benchId !== candidate.benchId) {
    return benchFailure(
      BENCH_ERROR_CODES.ID_COLLISION,
      'candidate benchId does not match the canonical derivation from its record content',
      {
        recorded: candidate.benchId,
        expected: candidateDerived.benchId,
        candidate: candidateDerived.fingerprintSummary,
      },
      'candidate-bench-id-derivation-mismatch',
    );
  }
  const existingList = Array.isArray(existingRecords)
    ? existingRecords
    : existingRecords === null || existingRecords === undefined
      ? []
      : [existingRecords];
  for (let index = 0; index < existingList.length; index += 1) {
    const existing = existingList[index];
    if (!isCleanPlainObject(existing)
      || typeof existing.benchId !== 'string'
      || !BENCH_ID_PATTERN.test(existing.benchId)) {
      return benchFailure(
        BENCH_ERROR_CODES.ID_COLLISION,
        'existing bench record must carry a valid benchId that can be re-derived',
        { index, benchId: isPlainObject(existing) && typeof existing.benchId === 'string' ? existing.benchId : null },
        'existing-bench-id-unverified',
      );
    }
    const existingDerived = deriveBenchIdFromRecordFields(existing);
    if (!existingDerived.ok) {
      return benchFailure(
        BENCH_ERROR_CODES.ID_COLLISION,
        'existing benchId cannot be re-derived from its record content',
        { index, benchId: existing.benchId, cause: existingDerived.reason ?? existingDerived.code ?? null },
        'existing-bench-id-unverified',
      );
    }
    if (existingDerived.benchId !== existing.benchId) {
      return benchFailure(
        BENCH_ERROR_CODES.ID_COLLISION,
        'existing benchId does not match its record content',
        { index, benchId: existing.benchId, expected: existingDerived.benchId },
        'existing-bench-id-unverified',
      );
    }
    if (existing.benchId === candidate.benchId && existingDerived.fingerprint !== candidateDerived.fingerprint) {
      return benchFailure(
        BENCH_ERROR_CODES.ID_COLLISION,
        `benchId ${candidate.benchId} collides with a different logical bench input`,
        {
          benchId: candidate.benchId,
          existing: existingDerived.fingerprintSummary,
          candidate: candidateDerived.fingerprintSummary,
        },
        'bench-id-collision',
      );
    }
  }
  return Object.freeze({ ok: true });
}

export function checkBenchIdCollision(...args) {
  try {
    return checkBenchIdCollisionCore(...args);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.ID_COLLISION, 'benchId collision check input cannot be read', {}, 'existing-bench-id-unverified');
  }
}


/**
 * 解决 benchId 截断碰撞：从 salt=0 开始，若与现有不同逻辑条目撞 benchId 则递增 salt 重试；
 * 若同一 salt 仍撞不同身份（或现有记录不可验证）在 maxAttempts 后/立即 fail-closed。
 */
function resolveBenchIdCollisionCore(deriveInput, existingRecords, maxAttempts = 32) {
  if (!isCleanPlainObject(deriveInput)) {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BENCH, 'derive input must be a plain object', {}, 'invalid-candidate');
  }
  const deriveInputSnap = snapshotRecordData(deriveInput, { accessors: 'reject' });
  if (!deriveInputSnap.ok) {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BENCH, 'derive input cannot be read as plain data', {}, 'invalid-candidate');
  }
  deriveInput = deriveInputSnap.value;
  const existingSnap = snapshotRecordList(existingRecords, { accessors: 'reject' });
  if (!existingSnap.ok) {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BENCH, 'existing bench records cannot be read reliably', {}, 'existing-records-unreadable');
  }
  existingRecords = existingSnap.list;
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 1024) {
    return benchFailure(
      BENCH_ERROR_CODES.INVALID_BENCH,
      'maxAttempts must be a positive safe integer up to 1024',
      { maxAttempts },
      'invalid-max-attempts',
    );
  }
  const initialResolved = resolveRecordSalt(deriveInput);
  if (!initialResolved.ok) return initialResolved.failure;
  const initial = initialResolved.saltResult;
  const existingList = Array.isArray(existingRecords)
    ? existingRecords
    : existingRecords === null || existingRecords === undefined
      ? []
      : [existingRecords];
  let lastFailure = null;
  let lastBenchId = null;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    let saltValue;
    if (attempt === 0) {
      saltValue = initial.isZero ? 0 : initial.canonical;
    } else if (initial.kind === 'hex') {
      saltValue = attempt - 1;
    } else {
      saltValue = initial.salt + attempt;
    }
    if (typeof saltValue === 'number' && (!Number.isSafeInteger(saltValue) || saltValue < 0 || Object.is(saltValue, -0))) {
      return benchFailure(BENCH_ERROR_CODES.INVALID_BENCH, 'collision salt overflowed safe integer range', { attempt }, 'collision-salt-invalid');
    }
    const copy = { ...deriveInput };
    delete copy.collisionNonce;
    delete copy.salt;
    if (saltValue !== 0) copy.salt = saltValue;
    const derived = deriveBenchId(copy);
    if (!derived.ok) return derived;
    lastBenchId = derived.benchId;
    const candidateRecord = {
      benchId: derived.benchId,
      projectKey: derived.projectKey,
      targetId: derived.targetId,
      profileRef: derived.profileRef,
      bindings: derived.roles.map((role) => ({ role })),
    };
    if (derived.salt !== 0) candidateRecord.collisionNonce = derived.salt;
    const collision = checkBenchIdCollision(existingList, candidateRecord);
    if (collision.ok) {
      return Object.freeze({
        ...derived,
        salt: derived.salt,
        attempts: attempt + 1,
        retries: attempt,
      });
    }
    lastFailure = collision;
    if (collision.code !== BENCH_ERROR_CODES.ID_COLLISION || collision.reason !== 'bench-id-collision') {
      return collision;
    }
  }
  return benchFailure(
    BENCH_ERROR_CODES.ID_COLLISION,
    `could not resolve benchId collision within ${maxAttempts} attempts`,
    {
      maxAttempts,
      lastBenchId,
      lastReason: lastFailure === null ? null : lastFailure.reason,
    },
    'bench-id-collision-exhausted',
  );
}

export function resolveBenchIdCollision(...args) {
  try {
    return resolveBenchIdCollisionCore(...args);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BENCH, 'collision resolution input cannot be read', {}, 'invalid-candidate');
  }
}


/**
 * targetId 在项目内唯一：同项目同 targetId 绑定到不同 benchId → bench/duplicate-target。
 * 同一 benchId 的更新不算重复；不同项目的物理冲突由等价组准入（device-already-bound）判定。
 */
function checkDuplicateTargetCore(existingRecords, candidate) {
  if (isCleanPlainObject(candidate)) {
    try {
      for (const key of ['projectKey', 'targetId', 'benchId']) {
        if (!Object.hasOwn(candidate, key)) continue;
        const descriptor = Object.getOwnPropertyDescriptor(candidate, key);
        if (descriptor === undefined) continue;
        if (!('value' in descriptor)) {
          // 访问器字段一律拒绝且不执行 getter（与 snapshotTopFields('reject') 语义一致）。
          return benchFailure(BENCH_ERROR_CODES.DUPLICATE_TARGET, 'candidate target fields cannot be read reliably', { field: key }, 'duplicate-target-unverified');
        }
        if (Reflect.get(candidate, key) !== descriptor.value) {
          return benchFailure(BENCH_ERROR_CODES.DUPLICATE_TARGET, 'candidate target fields cannot be read reliably', { field: key }, 'duplicate-target-unverified');
        }
      }
    } catch {
      return benchFailure(BENCH_ERROR_CODES.DUPLICATE_TARGET, 'candidate target fields cannot be read reliably', {}, 'duplicate-target-unverified');
    }
  }
  const candidateSnap = isCleanPlainObject(candidate) ? snapshotTopFields(candidate, 'reject') : { ok: false };
  if (!candidateSnap.ok || typeof candidateSnap.value.targetId !== 'string' || typeof candidateSnap.value.projectKey !== 'string') {
    return benchFailure(BENCH_ERROR_CODES.TARGET_UNVERIFIED, 'candidate bench target is required', {}, 'invalid-candidate');
  }
  candidate = candidateSnap.value;
  if (existingRecords !== undefined && existingRecords !== null) {
    let isArr = false;
    try { isArr = Array.isArray(existingRecords); } catch { isArr = true; }
    if (!isArr && !isCleanPlainObject(existingRecords)) {
      return benchFailure(BENCH_ERROR_CODES.DUPLICATE_TARGET, 'existingRecords must be an array of records or a record', {}, 'duplicate-target-unverified');
    }
  }
  const existingSnap = snapshotRecordList(existingRecords, { accessors: 'reject' });
  if (!existingSnap.ok) {
    return benchFailure(BENCH_ERROR_CODES.DUPLICATE_TARGET, 'existing records cannot be read reliably', {}, 'duplicate-target-unverified');
  }
  for (const existing of existingSnap.list) {
    if (!isCleanPlainObject(existing)) {
      return benchFailure(BENCH_ERROR_CODES.DUPLICATE_TARGET, 'an existing record cannot be read reliably', {}, 'duplicate-target-unverified');
    }
    if (existing.projectKey !== candidate.projectKey) continue;
    if (existing.targetId !== candidate.targetId) continue;
    if (existing.benchId !== candidate.benchId) {
      return benchFailure(
        BENCH_ERROR_CODES.DUPLICATE_TARGET,
        `targetId ${candidate.targetId} is already bound in project ${candidate.projectKey}`,
        { projectKey: candidate.projectKey, targetId: candidate.targetId, existingBenchId: existing.benchId ?? null },
        'duplicate-target',
      );
    }
  }
  return Object.freeze({ ok: true });
}

export function checkDuplicateTarget(...args) {
  try {
    return checkDuplicateTargetCore(...args);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.DUPLICATE_TARGET, 'duplicate target check input cannot be read', {}, 'duplicate-target-unverified');
  }
}


/** 占用判定：被其他占用者持有 → bench/device-in-use；非法输入返回结构化失败（不抛错）。 */
function deviceUseVerdictCore(input = {}) {
  if (!isCleanPlainObject(input)) {
    return benchFailure(BENCH_ERROR_CODES.INVALID_BINDING, 'device use input must be a plain object', {}, 'invalid-input');
  }
  const inputSnap = snapshotRecordData(input, { accessors: 'reject' });
  if (!inputSnap.ok) {
    return benchFailure(BENCH_ERROR_CODES.DEVICE_IN_USE, 'device use input cannot be read reliably', {}, 'device-in-use-unverified');
  }
  input = inputSnap.value;
  const occupant = hasOwn(input, 'occupant') ? input.occupant : null;
  const requester = hasOwn(input, 'requester') ? input.requester : null;
  if (occupant === null || occupant === undefined) {
    return Object.freeze({ ok: true, available: true, occupant: null });
  }
  if (requester !== null && requester !== undefined && occupant === requester) {
    return Object.freeze({ ok: true, available: true, occupant, sameRequester: true });
  }
  return benchFailure(
    BENCH_ERROR_CODES.DEVICE_IN_USE,
    'device is currently occupied by another session',
    { occupant, requester },
    'device-in-use',
  );
}

export function deviceUseVerdict(...args) {
  try {
    return deviceUseVerdictCore(...args);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.DEVICE_IN_USE, 'device use input cannot be read', {}, 'device-in-use-unverified');
  }
}


/**
 * 候选歧义判定：多个不同候选 / 多个未证明同一实例的对象候选 → bench/device-ambiguous。
 * 任何损坏候选都会使整次判定失败关闭（绝不丢弃坏项后宣称唯一）。
 * 支持字符串候选与 `{ candidateId, instanceToken/containerId/pnpInstance }` 对象候选。
 */
function candidateAmbiguityVerdictCore(candidates) {
  if (!Array.isArray(candidates)) {
    return benchFailure(
      BENCH_ERROR_CODES.INVALID_BINDING,
      'candidates must be an array',
      { reason: 'candidates-not-array' },
      'candidates-not-array',
    );
  }
  const arraySnap = snapshotArrayData(candidates, { accessors: 'reject' });
  if (!arraySnap.ok) {
    return benchFailure(
      BENCH_ERROR_CODES.DEVICE_AMBIGUOUS,
      'candidates cannot be read reliably',
      { field: arraySnap.field ?? null },
      'device-ambiguous-unverified',
    );
  }
  const rawProps = Object.getOwnPropertyNames(candidates);
  for (const prop of rawProps) {
    if (prop === 'length') continue;
    const numeric = Number(prop);
    if (Number.isInteger(numeric) && numeric >= 0 && numeric < arraySnap.value.length && String(numeric) === prop) continue;
    return benchFailure(BENCH_ERROR_CODES.DEVICE_AMBIGUOUS, 'candidates array carries non-index properties', { field: prop }, 'candidates-non-index-property');
  }
  candidates = arraySnap.value;
  const normalized = [];
  for (let index = 0; index < candidates.length; index += 1) {
    let item = candidates[index];
    if (typeof item === 'string') {
      if (item.length === 0 || item !== item.trim() || hasControlChars(item)) {
        return benchFailure(
          BENCH_ERROR_CODES.INVALID_BINDING,
          `candidate at index ${index} must be a non-empty trimmed string without control characters`,
          { index },
          'candidate-invalid',
        );
      }
      normalized.push({ kind: 'string', candidateId: item, instanceContext: null, index });
      continue;
    }
    if (!isCleanPlainObject(item)) {
      return benchFailure(
        BENCH_ERROR_CODES.INVALID_BINDING,
        `candidate at index ${index} is not a valid candidate descriptor`,
        { index },
        'candidate-invalid',
      );
    }
    const itemSnap = snapshotTopFields(item, 'reject');
    if (!itemSnap.ok) {
      return benchFailure(
        BENCH_ERROR_CODES.INVALID_BINDING,
        `candidate at index ${index} cannot be read`,
        { index },
        'candidate-unreadable',
      );
    }
    item = itemSnap.value;
    const candidateId = typeof item.candidateId === 'string'
      ? item.candidateId
      : typeof item.stableDeviceId === 'string'
        ? item.stableDeviceId
        : null;
    if (candidateId === null || candidateId.length === 0 || candidateId !== candidateId.trim() || hasControlChars(candidateId)) {
      return benchFailure(
        BENCH_ERROR_CODES.INVALID_BINDING,
        `candidate at index ${index} requires a non-empty candidateId`,
        { index },
        'candidate-invalid',
      );
    }
    const instance = normalizeHostInstanceContext(item);
    if (!instance.ok) {
      return benchFailure(
        BENCH_ERROR_CODES.INVALID_BINDING,
        `candidate at index ${index} has an invalid instance context`,
        { index, cause: instance.reason ?? instance.code ?? null },
        'candidate-invalid',
      );
    }
    normalized.push({ kind: 'object', candidateId, instanceContext: instance.instanceContext, index });
  }
  if (normalized.length === 0) {
    return Object.freeze({ ok: true, ambiguous: false, candidate: null });
  }
  const usesObjects = normalized.some((entry) => entry.kind === 'object');
  if (!usesObjects) {
    const unique = [...new Set(normalized.map((entry) => entry.candidateId))];
    // 纯字符串候选没有实例上下文：长度 >= 2 时无法证明多次观察来自同一物理实例，
    // 即便字符串完全相同也按克隆歧义 fail-closed（绝不按字符串集合去重折叠）。
    if (normalized.length > 1) {
      return benchFailure(
        BENCH_ERROR_CODES.DEVICE_AMBIGUOUS,
        'more than one physical device matches the alias clues',
        { candidates: unique, distinctCount: normalized.length },
        'device-ambiguous',
      );
    }
    return Object.freeze({ ok: true, ambiguous: false, candidate: unique[0] });
  }
  const groups = new Map();
  for (const entry of normalized) {
    let key;
    if (entry.kind === 'string') {
      // 字符串候选没有实例上下文，每个出现位置各自成组，不与任何对象候选合并。
      key = `string-anon:${entry.index}`;
    } else if (entry.instanceContext !== null) {
      key = `object:${entry.candidateId}:${entry.instanceContext}`;
    } else {
      key = `object-anon:${entry.index}`;
    }
    if (!groups.has(key)) groups.set(key, entry);
  }
  if (groups.size > 1) {
    const descriptors = [...groups.values()].map((entry) => ({
      candidateId: entry.candidateId,
      instanceContext: entry.instanceContext,
    }));
    return benchFailure(
      BENCH_ERROR_CODES.DEVICE_AMBIGUOUS,
      'more than one physical device/candidate instance matches the alias clues',
      { candidates: descriptors, distinctCount: groups.size },
      'device-ambiguous',
    );
  }
  const winner = [...groups.values()][0];
  if (winner.kind === 'string') {
    return Object.freeze({ ok: true, ambiguous: false, candidate: winner.candidateId });
  }
  return Object.freeze({
    ok: true,
    ambiguous: false,
    candidate: Object.freeze({
      candidateId: winner.candidateId,
      instanceContext: winner.instanceContext,
    }),
  });
}

export function candidateAmbiguityVerdict(...args) {
  try {
    return candidateAmbiguityVerdictCore(...args);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.DEVICE_AMBIGUOUS, 'candidates cannot be read reliably', {}, 'device-ambiguous-unverified');
  }
}


/* ─────────────────────────── 通道卡片纯模型 ─────────────────────────── */

/** 通道身份状态。 */
export const IDENTITY_STATUSES = Object.freeze(['unbound', 'candidate-unverified', 'bound']);

/**
 * 通道实时状态（封闭集合）：
 * offline / host-interface-seen / candidate / reachable / host-key-verified /
 * auth-ready / verified-online / occupied / ambiguous / disconnected / unverified。
 */
export const CHANNEL_LIVE_STATES = Object.freeze([
  'offline',
  'host-interface-seen',
  'candidate',
  'reachable',
  'host-key-verified',
  'auth-ready',
  'verified-online',
  'occupied',
  'ambiguous',
  'disconnected',
  'unverified',
]);

export const CHANNEL_CARD_STATUSES = Object.freeze(['online', 'offline', 'unverified']);

export const CHANNEL_CARD_FIELDS = Object.freeze([
  'channel',
  'bound',
  'identityStatus',
  'liveState',
  'verifiedCapabilities',
  'unverifiedCapabilities',
  'availableActions',
  'preconditions',
  'reason',
]);

export const CHANNEL_CARD_OPTIONAL_FIELDS = Object.freeze([
  'dependsOn',
  'occupiedReason',
  'derived',
  'bindable',
  'status',
  'available',
  'configured',
  'controllable',
  'occupied',
  // SSH 派生的身份摘要字段（deriveSshStatus 的实际输出）。
  'trustedDiscovery',
  'identity',
  'hostRef',
  'hostKeyFingerprint',
  'stableDeviceId',
  'credentialRef',
]);

export const CHANNEL_CARD_OPTIONAL_BOOLEANS = Object.freeze([
  'bindable',
  'derived',
  'available',
  'configured',
  'controllable',
  'occupied',
  'trustedDiscovery',
]);

/**
 * 按通道封闭的能力/动作词表：卡片不得把一个通道与另一通道的能力或任意 token 混搭
 * （例如 SSH 卡片携带 rtt/rtt-read，或未知 token 'bogus'）。在线卡片的能力与动作
 * 必须落在该通道词表内。
 */
export const CHANNEL_CAPABILITY_ALLOWLIST = Object.freeze({
  serial: Object.freeze(['serial', 'uart', 'stream', 'serial-open', 'serial-read', 'serial-write', 'control']),
  debug: Object.freeze(['debug', 'control', 'halt', 'reset', 'flash']),
  rtt: Object.freeze(['rtt']),
  ssh: Object.freeze(['ssh', 'shell', 'control']),
  logic: Object.freeze(['logic', 'capture', 'stream', 'control']),
  power: Object.freeze(['power', 'control', 'measure', 'stream']),
});

export const CHANNEL_ACTION_ALLOWLIST = Object.freeze({
  serial: Object.freeze(['open', 'close', 'read', 'write', 'serial-open', 'serial-close', 'serial-read', 'serial-write']),
  debug: Object.freeze(['debug-open', 'debug-close', 'halt', 'run', 'reset', 'flash']),
  rtt: Object.freeze(['rtt-read', 'rtt-write']),
  ssh: Object.freeze(['ssh-open', 'ssh-control']),
  logic: Object.freeze(['logic-capture', 'logic-read', 'logic-start', 'logic-stop']),
  power: Object.freeze(['power-read', 'power-start', 'power-stop']),
});

/** 自动发现清单项状态枚举（供 P3 bench_list / 发现卡片复用）。 */
export const DISCOVERY_STATUSES = Object.freeze({
  HOST_INTERFACE_SEEN: 'host-interface-seen',
  CANDIDATE: 'candidate',
  IDENTITY_VERIFIED: 'identity-verified',
  BOUND_ONLINE: 'bound-online',
  BOUND_OFFLINE: 'bound-offline',
  OCCUPIED: 'occupied',
  AMBIGUOUS: 'ambiguous',
  UNVERIFIED: 'unverified',
});

export const DISCOVERY_STATUS_VALUES = Object.freeze(Object.values(DISCOVERY_STATUSES));

export const DISCOVERY_STATUS_TRUST = Object.freeze({
  'host-interface-seen': 'untrusted',
  candidate: 'untrusted',
  unverified: 'untrusted',
  ambiguous: 'untrusted',
  'identity-verified': 'verified',
  'bound-online': 'bound',
  'bound-offline': 'bound',
  occupied: 'bound',
});

/** 工具静态目录与动态设备清单分离：静态目录不枚举、不可变；动态清单按状态枚举设备。 */
export const INVENTORY_MODEL = Object.freeze({
  staticToolCatalog: Object.freeze({
    kind: 'static-tool-catalog',
    mutable: false,
    enumeratesDevices: false,
    itemStatuses: Object.freeze([]),
  }),
  dynamicDeviceManifest: Object.freeze({
    kind: 'dynamic-device-manifest',
    mutable: true,
    enumeratesDevices: true,
    itemStatuses: DISCOVERY_STATUS_VALUES,
  }),
  separationFields: Object.freeze(['kind', 'mutable', 'enumeratesDevices', 'itemStatuses']),
});

function cardFailure(message, reason, extra = {}) {
  return benchFailure(
    BENCH_ERROR_CODES.INVALID_CARD,
    message,
    { reason, ...extra },
    reason,
  );
}

/**
 * 卡片字段与一致性校验：通过返回 null；失败返回结构化 bench/invalid-card 失败对象。
 * 校验 available/status/liveState/verifiedCapabilities/availableActions/preconditions 互相一致，
 * 并检查可选布尔字段与 dependsOn 形态。
 */
function channelCardProblemCore(card) {
  try {
    if (!isCleanPlainObject(card)) {
      return cardFailure('channel card must be a plain object', 'invalid-card');
    }
    for (const field of CHANNEL_CARD_FIELDS) {
      if (!hasOwn(card, field)) {
        return cardFailure(`channel card is missing ${field}`, 'missing-field', { field });
      }
    }
    // 封闭 schema：除必填字段与已登记可选字段外，任何未知自有字段一律拒绝。
    const allowedFields = [...CHANNEL_CARD_FIELDS, ...CHANNEL_CARD_OPTIONAL_FIELDS];
    for (const key of Object.getOwnPropertyNames(card)) {
      if (!allowedFields.includes(key)) {
        return cardFailure(`channel card has unknown field ${key}`, 'unknown-card-field', { field: key });
      }
    }
    if (!CHANNEL_KEYS.includes(card.channel)) {
      return cardFailure('channel card has unknown channel', 'invalid-channel', { field: 'channel' });
    }
    if (typeof card.bound !== 'boolean') {
      return cardFailure('channel card bound must be boolean', 'invalid-bound', { field: 'bound' });
    }
    if (!IDENTITY_STATUSES.includes(card.identityStatus)) {
      return cardFailure('channel card has invalid identityStatus', 'invalid-identity-status', { field: 'identityStatus' });
    }
    if (!CHANNEL_LIVE_STATES.includes(card.liveState)) {
      return cardFailure('channel card has invalid liveState', 'invalid-live-state', { field: 'liveState' });
    }
    for (const field of ['verifiedCapabilities', 'unverifiedCapabilities', 'availableActions', 'preconditions']) {
      // 保留直接 `.some` 调用但由最外层 try/catch 兜底：数组方法被覆盖时返回结构化 INVALID_CARD。
      if (!Array.isArray(card[field]) || card[field].some((item) => typeof item !== 'string')) {
        return cardFailure(`channel card ${field} must be a string array`, `${field}-invalid`, { field });
      }
    }
    if (card.reason !== null && typeof card.reason !== 'string') {
      return cardFailure('channel card reason must be a string or null', 'invalid-reason', { field: 'reason' });
    }
    for (const field of CHANNEL_CARD_OPTIONAL_BOOLEANS) {
      if (hasOwn(card, field) && typeof card[field] !== 'boolean') {
        return cardFailure(`channel card ${field} must be boolean`, 'invalid-optional-boolean', { field });
      }
    }
    if (hasOwn(card, 'status') && (typeof card.status !== 'string' || !CHANNEL_CARD_STATUSES.includes(card.status))) {
      return cardFailure('channel card status must be one of online/offline/unverified', 'invalid-status', { field: 'status' });
    }
    if (hasOwn(card, 'occupiedReason') && card.occupiedReason !== null && typeof card.occupiedReason !== 'string') {
      return cardFailure('channel card occupiedReason must be a string or null', 'invalid-occupied-reason', { field: 'occupiedReason' });
    }
    if (hasOwn(card, 'identity')) {
      if (card.identity !== null && !isCleanPlainObject(card.identity)) {
        return cardFailure('channel card identity must be a plain object or null', 'invalid-identity', { field: 'identity' });
      }
      if (isCleanPlainObject(card.identity)) {
        for (const key of ['hostRef', 'hostKeyFingerprint', 'stableDeviceId', 'credentialRef']) {
          if (hasOwn(card.identity, key) && card.identity[key] !== null && typeof card.identity[key] !== 'string') {
            return cardFailure(`channel card identity.${key} must be a string or null`, 'invalid-identity', { field: `identity.${key}` });
          }
        }
        if (hasOwn(card.identity, 'complete') && typeof card.identity.complete !== 'boolean') {
          return cardFailure('channel card identity complete flag must be boolean', 'invalid-identity', { field: ['identity', 'complete'].join('.') });
        }
      }
    }
    for (const field of ['hostRef', 'hostKeyFingerprint', 'stableDeviceId', 'credentialRef']) {
      if (hasOwn(card, field) && card[field] !== null && typeof card[field] !== 'string') {
        return cardFailure(`channel card ${field} must be a string or null`, 'invalid-identity-field', { field });
      }
    }
    if (hasOwn(card, 'dependsOn')) {
      if (!isCleanPlainObject(card.dependsOn)) {
        return cardFailure('channel card dependsOn must be a plain object', 'invalid-depends-on', { field: 'dependsOn' });
      }
      for (const key of ['debugSessionRef', 'targetRef']) {
        if (hasOwn(card.dependsOn, key) && card.dependsOn[key] !== null && typeof card.dependsOn[key] !== 'string') {
          return cardFailure(`channel card dependsOn.${key} must be a string or null`, 'invalid-depends-on', { field: `dependsOn.${key}` });
        }
      }
    }

    // 通道能力/动作封闭词表：不得把另一通道的能力或未知 token 挂在当前通道上。
    const capabilityAllowlist = CHANNEL_CAPABILITY_ALLOWLIST[card.channel];
    const actionAllowlist = CHANNEL_ACTION_ALLOWLIST[card.channel];
    for (const field of ['verifiedCapabilities', 'unverifiedCapabilities']) {
      const items = card[field];
      for (let index = 0; index < items.length; index += 1) {
        const capability = items[index];
        if (!capabilityAllowlist.includes(capability)) {
          return cardFailure(
            `channel card ${field} contains capability ${capability} not allowed for channel ${card.channel}`,
            'inconsistent-capabilities',
            { field, channel: card.channel, capability },
          );
        }
      }
    }
    for (let index = 0; index < card.availableActions.length; index += 1) {
      const action = card.availableActions[index];
      if (!actionAllowlist.includes(action)) {
        return cardFailure(
          `channel card availableActions contains action ${action} not allowed for channel ${card.channel}`,
          'inconsistent-actions',
          { field: 'availableActions', channel: card.channel, action },
        );
      }
    }

    const hasAvailable = hasOwn(card, 'available');
    const available = hasAvailable ? card.available : undefined;
    const status = hasOwn(card, 'status') ? card.status : null;
    if (available === true) {
      if (status !== 'online') {
        return cardFailure('channel card available=true requires status=online', 'inconsistent-availability', { status });
      }
      if (card.liveState !== 'verified-online') {
        return cardFailure('channel card available=true requires liveState=verified-online', 'inconsistent-availability', { liveState: card.liveState });
      }
      if (card.verifiedCapabilities.length === 0) {
        return cardFailure('channel card available=true requires verified capabilities', 'inconsistent-capabilities');
      }
      if (card.preconditions.length > 0) {
        return cardFailure('channel card available=true must not have unmet preconditions', 'inconsistent-preconditions');
      }
      if (card.channel === 'rtt') {
        if (!card.verifiedCapabilities.includes('rtt')) {
          return cardFailure('rtt channel card available=true requires verified capability rtt', 'inconsistent-capabilities');
        }
        if (card.availableActions.length === 0) {
          return cardFailure('rtt channel card available=true requires available actions', 'inconsistent-actions');
        }
        const deps = card.dependsOn;
        const nonEmptyRef = (value) => typeof value === 'string' && value.trim().length > 0;
        if (!isCleanPlainObject(deps) || !nonEmptyRef(deps.debugSessionRef) || !nonEmptyRef(deps.targetRef)) {
          return cardFailure(
            'rtt channel card available=true requires non-empty debugSessionRef and targetRef',
            'inconsistent-dependencies',
          );
        }
      }
      if (card.channel === 'ssh') {
        if (!card.verifiedCapabilities.includes('ssh')) {
          return cardFailure('ssh channel card available=true requires verified capability ssh', 'inconsistent-capabilities');
        }
        if (card.availableActions.length === 0) {
          return cardFailure('ssh channel card available=true requires available actions', 'inconsistent-actions');
        }
      }
    } else if (available === false) {
      if (status === 'online') {
        return cardFailure('channel card available=false must not report status=online', 'contradictory-card', { status });
      }
      if (card.liveState === 'verified-online') {
        return cardFailure('channel card available=false must not report liveState=verified-online', 'contradictory-card', { liveState: card.liveState });
      }
      if (card.verifiedCapabilities.length > 0) {
        return cardFailure('channel card available=false must not claim verified capabilities', 'contradictory-card');
      }
      if (card.availableActions.length > 0) {
        return cardFailure('channel card available=false must not expose available actions', 'contradictory-card');
      }
    } else if (available === undefined) {
      if (status === 'online') {
        return cardFailure('channel card claiming online must set available=true', 'inconsistent-availability');
      }
      if (card.liveState === 'verified-online') {
        return cardFailure('channel card claiming verified-online must set available=true', 'inconsistent-availability');
      }
    }
    return null;
  } catch {
    return cardFailure('channel card is unreadable', 'unreadable-card');
  }
}

export function channelCardProblem(...args) {
  try {
    return channelCardProblemCore(...args);
  } catch {
    return benchFailure(BENCH_ERROR_CODES.INVALID_CARD, 'channel card cannot be read', {}, 'unreadable-card');
  }
}


const RTT_DERIVE_DEFAULT_DEPENDS_ON = Object.freeze({
  debugSessionRef: null,
  targetRef: null,
});

/**
 * RTT 派生规则：RTT 是 debug 通道的派生能力，不是可绑定物理通道。
 * 仅当 probeProtocolSupportsRtt && debugSessionActive && targetVerified && controlBlockFound
 * 全为严格 true，debugSessionRef/targetRef 为非空字符串，且没有 targetReset/控制块冲突/
 * 调试会话冲突时才 online/available；其余一律 fail-closed 回落。
 */
function deriveRttChannelCore(input = {}) {
  const preconditionsAll = Object.freeze([
    'probe-protocol-rtt',
    'debug-session-active',
    'target-verified',
    'control-block-found',
    'debug-session-ref',
    'target-ref',
  ]);
  const invalidCard = (reason) => Object.freeze({
    channel: 'rtt',
    bound: false,
    bindable: false,
    derived: true,
    identityStatus: 'unbound',
    liveState: 'offline',
    status: 'offline',
    available: false,
    verifiedCapabilities: Object.freeze([]),
    unverifiedCapabilities: Object.freeze(['rtt']),
    availableActions: Object.freeze([]),
    preconditions: preconditionsAll,
    reason,
    dependsOn: RTT_DERIVE_DEFAULT_DEPENDS_ON,
  });
  if (!isCleanPlainObject(input)) return invalidCard('invalid-input');
  const snapshot = snapshotPlainInput(input, { evaluateAccessors: true });
  if (!snapshot.ok) return invalidCard('unreadable-input');
  input = snapshot.value;
  for (const field of [
    'probeProtocolSupportsRtt',
    'debugSessionActive',
    'targetVerified',
    'controlBlockFound',
    'targetReset',
    'controlBlockConflict',
    'debugSessionConflict',
  ]) {
    if (hasOwn(input, field) && input[field] !== undefined && typeof input[field] !== 'boolean') {
      return invalidCard('invalid-boolean-input');
    }
  }
  const probeProtocolSupportsRtt = hasOwn(input, 'probeProtocolSupportsRtt') && input.probeProtocolSupportsRtt === true;
  const debugSessionActive = hasOwn(input, 'debugSessionActive') && input.debugSessionActive === true;
  const targetVerified = hasOwn(input, 'targetVerified') && input.targetVerified === true;
  const controlBlockFound = hasOwn(input, 'controlBlockFound') && input.controlBlockFound === true;
  const targetReset = hasOwn(input, 'targetReset') && input.targetReset === true;
  const controlBlockConflict = hasOwn(input, 'controlBlockConflict') && input.controlBlockConflict === true;
  const debugSessionConflict = hasOwn(input, 'debugSessionConflict') && input.debugSessionConflict === true;

  const debugSessionRefRaw = hasOwn(input, 'debugSessionRef') ? input.debugSessionRef : null;
  const targetRefRaw = hasOwn(input, 'targetRef') ? input.targetRef : null;
  const debugSessionRef = typeof debugSessionRefRaw === 'string' ? debugSessionRefRaw : RTT_DERIVE_DEFAULT_DEPENDS_ON.debugSessionRef;
  const targetRef = typeof targetRefRaw === 'string' ? targetRefRaw : RTT_DERIVE_DEFAULT_DEPENDS_ON.targetRef;
  const dependsOn = Object.freeze({ debugSessionRef, targetRef });
  const nonEmptyRef = (value) => typeof value === 'string' && value.trim().length > 0;

  let status;
  let liveState;
  let reason;
  let preconditions;
  if (targetReset) {
    status = 'unverified';
    liveState = 'unverified';
    reason = 'target-reset';
    preconditions = ['target-reset-cleared', 'debug-session-active', 'target-verified', 'control-block-found', 'debug-session-ref', 'target-ref'];
  } else if (debugSessionConflict) {
    status = 'unverified';
    liveState = 'unverified';
    reason = 'debug-session-conflict';
    preconditions = ['debug-session-conflict-cleared', 'debug-session-active', 'target-verified', 'control-block-found', 'debug-session-ref', 'target-ref'];
  } else if (controlBlockConflict) {
    status = 'unverified';
    liveState = 'unverified';
    reason = 'control-block-conflict';
    preconditions = ['control-block-conflict-cleared', 'debug-session-active', 'target-verified', 'control-block-found', 'debug-session-ref', 'target-ref'];
  } else if (!probeProtocolSupportsRtt) {
    status = 'offline';
    liveState = 'offline';
    reason = 'probe-capability-missing';
    preconditions = ['probe-protocol-rtt', 'debug-session-active', 'target-verified', 'control-block-found'];
  } else if (!debugSessionActive) {
    status = 'offline';
    liveState = 'offline';
    reason = 'probe-capability-only';
    preconditions = ['debug-session-active', 'target-verified', 'control-block-found'];
  } else if (!targetVerified) {
    status = 'unverified';
    liveState = 'unverified';
    reason = 'target-unverified';
    preconditions = ['target-verified', 'control-block-found'];
  } else if (!controlBlockFound) {
    status = 'unverified';
    liveState = 'unverified';
    reason = 'control-block-not-found';
    preconditions = ['control-block-found'];
  } else if (!nonEmptyRef(debugSessionRef)) {
    status = 'unverified';
    liveState = 'unverified';
    reason = 'debug-session-ref-required';
    preconditions = ['debug-session-ref', 'target-ref'];
  } else if (!nonEmptyRef(targetRef)) {
    status = 'unverified';
    liveState = 'unverified';
    reason = 'target-ref-required';
    preconditions = ['target-ref'];
  } else {
    status = 'online';
    liveState = 'verified-online';
    reason = 'rtt-online';
    preconditions = [];
  }

  const available = status === 'online' && liveState === 'verified-online';
  return Object.freeze({
    channel: 'rtt',
    bound: false,
    bindable: false,
    derived: true,
    identityStatus: 'unbound',
    liveState,
    status,
    available,
    verifiedCapabilities: available ? Object.freeze(['rtt']) : Object.freeze([]),
    unverifiedCapabilities: available ? Object.freeze([]) : Object.freeze(['rtt']),
    availableActions: available ? Object.freeze(['rtt-read', 'rtt-write']) : Object.freeze([]),
    preconditions: Object.freeze(preconditions),
    reason,
    dependsOn,
  });
}

export function deriveRttChannel(...args) {
  try {
    return deriveRttChannelCore(...args);
  } catch {
    return deriveRttChannelCore({});
  }
}


/**
 * SSH 在线状态纯函数。
 *
 * - 全部布尔入参必须严格布尔（非布尔按 false/不可信处理，绝不真值通过）；
 * - 必须带完整 Host 身份（hostRef + 规范化主机密钥指纹 + credentialRef，可选 stableDeviceId
 *   必须与 hostRef+指纹 派生一致）才可能 bound/controllable；
 * - controllable 仅当 身份完整 + configured===true + trustedDiscovery===true + reachable===true
 *   + hostKeyVerified===true + authReady===true + 未占用；
 * - reachable===false 优先于残留占用标记（返回不可达离线状态并提示清理残留占用）。
 */
function deriveSshStatusCore(input = {}) {
  const defaultIdentity = Object.freeze({
    hostRef: null,
    hostKeyFingerprint: null,
    stableDeviceId: null,
    credentialRef: null,
    complete: false,
  });
  const safeCard = ({
    reason,
    identityStatus = 'unbound',
    bound = false,
    configured = false,
    liveState = 'offline',
    status = 'offline',
    controllable = false,
    occupied = false,
    occupiedReason = null,
    verifiedCapabilities = [],
    unverifiedCapabilities = ['control'],
    availableActions = [],
    preconditions = ['valid-input'],
    identity = defaultIdentity,
    trustedDiscovery = false,
  }) => Object.freeze({
    channel: 'ssh',
    bound,
    configured,
    identityStatus,
    liveState,
    status,
    available: controllable,
    controllable,
    occupied,
    occupiedReason,
    verifiedCapabilities: Object.freeze(verifiedCapabilities),
    unverifiedCapabilities: Object.freeze(unverifiedCapabilities),
    availableActions: Object.freeze(availableActions),
    preconditions: Object.freeze(preconditions),
    reason,
    trustedDiscovery,
    identity: Object.freeze(identity),
    hostRef: identity.hostRef ?? null,
    hostKeyFingerprint: identity.hostKeyFingerprint ?? null,
    stableDeviceId: identity.stableDeviceId ?? null,
    credentialRef: identity.credentialRef ?? null,
  });
  if (!isCleanPlainObject(input)) {
    return safeCard({
      reason: 'invalid-input',
      preconditions: ['valid-input', 'trusted-identity', 'host-key-verified', 'auth-ready'],
    });
  }
  const snapshot = snapshotPlainInput(input, { evaluateAccessors: true });
  if (!snapshot.ok) {
    return safeCard({
      reason: 'unreadable-input',
      preconditions: ['valid-input', 'trusted-identity', 'host-key-verified', 'auth-ready'],
    });
  }
  input = snapshot.value;
  for (const field of ['configured', 'reachable', 'hostKeyVerified', 'authReady', 'sessionOccupied', 'trustedDiscovery']) {
    if (hasOwn(input, field) && input[field] !== undefined && typeof input[field] !== 'boolean') {
      return safeCard({
        reason: 'invalid-boolean-input',
        preconditions: ['valid-boolean-inputs', 'trusted-identity', 'host-key-verified', 'auth-ready'],
      });
    }
  }
  const configured = hasOwn(input, 'configured') && input.configured === true;
  const reachable = hasOwn(input, 'reachable') && input.reachable === true;
  const hostKeyVerified = hasOwn(input, 'hostKeyVerified') && input.hostKeyVerified === true;
  const authReady = hasOwn(input, 'authReady') && input.authReady === true;
  const sessionOccupied = hasOwn(input, 'sessionOccupied') && input.sessionOccupied === true;
  const trustedDiscovery = hasOwn(input, 'trustedDiscovery') && input.trustedDiscovery === true;

  // 身份字段校验
  const hostRefRaw = hasOwn(input, 'hostRef') ? input.hostRef : undefined;
  const hostRef = typeof hostRefRaw === 'string' && HOST_REF_PATTERN.test(hostRefRaw) ? hostRefRaw : null;

  const processFingerprint = (raw) => {
    if (raw === undefined || raw === null || raw === '') return { present: false, token: null, invalid: false };
    const token = normalizeSshFingerprintToken(raw);
    return { present: true, token, invalid: token === null };
  };
  const fpFirst = processFingerprint(hasOwn(input, 'hostKeyFingerprint') ? input.hostKeyFingerprint : undefined);
  const fpSecond = processFingerprint(hasOwn(input, 'fingerprint') ? input.fingerprint : undefined);
  let fingerprintProblem = null;
  let fingerprintToken = fpFirst.token ?? fpSecond.token ?? null;
  if (fpFirst.invalid || fpSecond.invalid) {
    fingerprintProblem = 'ssh-fingerprint-invalid';
    fingerprintToken = null;
  } else if (fpFirst.present && fpSecond.present && fpFirst.token !== fpSecond.token) {
    fingerprintProblem = 'ssh-fingerprint-mismatch';
    fingerprintToken = null;
  }

  const credentialRaw = hasOwn(input, 'credentialRef') ? input.credentialRef : undefined;
  const credentialValid = typeof credentialRaw === 'string' && CREDENTIAL_REF_PATTERN.test(credentialRaw);
  const derivedStableId = hostRef !== null && fingerprintToken !== null
    ? `${STABLE_DEVICE_ID_PREFIX}:ssh:ssh-host:${hostRef}:${fingerprintToken}`
    : null;
  let stableProblem = null;
  let providedStable = undefined;
  if (hasOwn(input, 'stableDeviceId') && input.stableDeviceId !== undefined && input.stableDeviceId !== null) {
    providedStable = input.stableDeviceId;
    if (typeof providedStable !== 'string') {
      stableProblem = 'ssh-stable-id-invalid';
    } else {
      const parsed = parseStableDeviceId(providedStable);
      if (!parsed.ok || parsed.role !== 'ssh' || parsed.kind !== 'ssh-host') {
        stableProblem = 'ssh-stable-id-invalid';
      } else if (derivedStableId === null || providedStable !== derivedStableId) {
        stableProblem = 'ssh-stable-id-mismatch';
      }
    }
  }

  let identityReason = null;
  if (hostRef === null) identityReason = 'ssh-host-ref-required';
  else if (fingerprintProblem !== null) identityReason = fingerprintProblem;
  else if (fingerprintToken === null) identityReason = 'ssh-fingerprint-required';
  else if (!credentialValid) {
    identityReason = typeof credentialRaw === 'string' && credentialRaw.length > 0
      ? 'ssh-credential-ref-invalid'
      : 'ssh-credential-ref-required';
  } else if (stableProblem !== null) identityReason = stableProblem;
  const identityComplete = identityReason === null;
  const identitySummary = {
    hostRef,
    hostKeyFingerprint: fingerprintToken,
    stableDeviceId: identityComplete ? (providedStable ?? derivedStableId) : null,
    credentialRef: credentialValid ? credentialRaw : null,
    complete: identityComplete,
  };

  const occupied = sessionOccupied;
  const occupiedReason = occupied
    ? (typeof input.occupiedReason === 'string' && input.occupiedReason.length > 0 ? input.occupiedReason : 'session-occupied')
    : null;

  if (!configured) {
    if (trustedDiscovery) {
      return safeCard({
        reason: 'ssh-discovery-not-configured',
        identityStatus: 'candidate-unverified',
        configured: false,
        liveState: 'candidate',
        status: 'unverified',
        occupied,
        occupiedReason,
        identity: identitySummary,
        trustedDiscovery: true,
        preconditions: ['configured', 'trusted-identity', 'host-key-verified', 'auth-ready'],
      });
    }
    return safeCard({
      reason: 'ssh-discovery-untrusted',
      identityStatus: 'candidate-unverified',
      configured: false,
      liveState: 'candidate',
      status: 'unverified',
      occupied,
      occupiedReason,
      identity: identitySummary,
      trustedDiscovery: false,
      preconditions: ['trusted-discovery', 'configured', 'trusted-identity', 'host-key-verified', 'auth-ready'],
    });
  }
  if (!trustedDiscovery) {
    return safeCard({
      reason: 'ssh-discovery-untrusted',
      identityStatus: 'candidate-unverified',
      configured: true,
      liveState: 'candidate',
      status: 'unverified',
      occupied,
      occupiedReason,
      identity: identitySummary,
      trustedDiscovery: false,
      preconditions: ['trusted-discovery', 'trusted-identity', 'host-key-verified', 'auth-ready'],
    });
  }
  if (!identityComplete) {
    return safeCard({
      reason: identityReason,
      identityStatus: 'candidate-unverified',
      configured: true,
      liveState: 'unverified',
      status: 'unverified',
      occupied,
      occupiedReason,
      identity: identitySummary,
      trustedDiscovery: true,
      preconditions: ['trusted-identity', 'host-key-verified', 'auth-ready'],
    });
  }

  const boundArgs = {
    identityStatus: 'bound',
    bound: true,
    configured: true,
    identity: identitySummary,
    trustedDiscovery: true,
    occupied,
    occupiedReason,
  };
  if (!reachable) {
    if (occupied) {
      return safeCard({
        ...boundArgs,
        reason: 'ssh-unreachable-session-occupied',
        liveState: 'offline',
        status: 'offline',
        controllable: false,
        occupied: true,
        occupiedReason,
        preconditions: ['reachable', 'session-release', 'host-key-verified', 'auth-ready'],
      });
    }
    return safeCard({
      ...boundArgs,
      reason: 'ssh-unreachable',
      liveState: 'offline',
      status: 'offline',
      controllable: false,
      occupied: false,
      occupiedReason: null,
      preconditions: ['reachable', 'host-key-verified', 'auth-ready'],
    });
  }
  if (!hostKeyVerified) {
    return safeCard({
      ...boundArgs,
      reason: 'ssh-host-key-unverified',
      liveState: 'reachable',
      status: 'unverified',
      controllable: false,
      preconditions: ['host-key-verified', 'auth-ready'],
    });
  }
  if (!authReady) {
    return safeCard({
      ...boundArgs,
      reason: 'ssh-auth-not-ready',
      liveState: 'host-key-verified',
      status: 'unverified',
      controllable: false,
      preconditions: ['auth-ready'],
    });
  }
  if (occupied) {
    return safeCard({
      ...boundArgs,
      reason: 'ssh-session-occupied',
      liveState: 'occupied',
      status: 'unverified',
      controllable: false,
      occupied: true,
      occupiedReason,
      preconditions: ['session-release'],
    });
  }
  return safeCard({
    ...boundArgs,
    reason: 'ssh-controllable',
    liveState: 'verified-online',
    status: 'online',
    controllable: true,
    occupied: false,
    occupiedReason: null,
    verifiedCapabilities: ['ssh', 'shell', 'control'],
    unverifiedCapabilities: [],
    availableActions: ['ssh-open', 'ssh-control'],
    preconditions: [],
  });
}

export function deriveSshStatus(...args) {
  try {
    return deriveSshStatusCore(...args);
  } catch {
    return deriveSshStatusCore({});
  }
}


/** 绑定输入里允许的 credentialRef 形态；专用 Host 引用命名空间，仅引用不承载密钥/口令。 */
function credentialRefProblemCore(value) {
  if (value === undefined || value === null || value === '') return 'credential-ref-required';
  if (typeof value !== 'string' || !CREDENTIAL_REF_PATTERN.test(value)) return 'credential-ref-invalid';
  return null;
}

export function credentialRefProblem(...args) {
  try {
    return credentialRefProblemCore(...args);
  } catch {
    return 'credential-ref-invalid';
  }
}


/** 供外部做常量一致性检查：确保任务要求的稳定冲突码全部在枚举内。 */
export const REQUIRED_CONFLICT_CODES = Object.freeze([
  'bench/unstable-device-id',
  'bench/duplicate-target',
  'bench/duplicate-binding',
  'bench/binding-conflict',
  'bench/device-already-bound',
  'bench/device-ambiguous',
  'bench/identity-mismatch',
  'bench/device-in-use',
  'bench/target-unverified',
  'bench/scope-required',
  'bench/target-profile-unsupported',
  'bench/id-collision',
  'bench/revision-conflict',
]);

/** 仅用于内部常量集合的确定性校验辅助。 */
function hasRequiredConflictCodesCore() {
  return REQUIRED_CONFLICT_CODES.every((code) => BENCH_CONFLICT_CODES.includes(code));
}

export function hasRequiredConflictCodes(...args) {
  try {
    return hasRequiredConflictCodesCore(...args);
  } catch {
    return false;
  }
}


/** 供 bench-identity 的 deriveBenchId/stabilize 使用；避免重复导入内部常量。 */
export const BENCH_INTERNAL_TARGET_CONFIRMATION_FIELDS = Object.freeze(['verified', 'identityVerified', 'confirmed']);
