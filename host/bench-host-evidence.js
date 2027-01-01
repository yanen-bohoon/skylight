/**
 * 明窗目标板卡发现与四通道统一闭环 P1：Host 证据快照的私有登记表（L0 纯模块，无 I/O）。
 *
 * 真实 Host 证据只由 `host/bench-host-issuer.js`（Host 枚举层）通过
 * `registerHostEvidenceSnapshot` 登记：签发后的冻结快照对象本身进入模块闭包的
 * WeakSet/WeakMap。品牌身份不可复制、不可反射、不可经 Proxy 转发：
 * 任何 spread 副本、JSON 恢复对象或手工拷贝 Symbol 的普通对象都不在登记表里。
 * 对象上的 Symbol 仅作无信任价值的说明标记；判定只看私有登记表 + 冻结快照自洽。
 *
 * 依赖方向（无环）：`bench-contract.js` 只 import 读侧
 * `isHostEvidence` / `readHostEvidence`；`bench-host-issuer.js` import 登记侧。
 * 架构测试禁止其它生产模块导入 `bench-host-evidence.js` 或登记入口。
 */

const HOST_EVIDENCE_REGISTRY = new WeakSet();
const HOST_EVIDENCE_PAYLOAD = new WeakMap();

/** 是否为真实签发且冻结的 Host 证据快照（私有 WeakSet/WeakMap 成员身份 + 自洽校验）。 */
export function isHostEvidence(value) {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    if (!Object.isFrozen(value)) return false;
    if (!HOST_EVIDENCE_REGISTRY.has(value)) return false;
    const payload = HOST_EVIDENCE_PAYLOAD.get(value);
    if (payload === null || typeof payload !== 'object' || !Object.isFrozen(payload)) return false;
    for (const key of Object.keys(payload)) {
      if (value[key] !== payload[key]) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** 读取真实 Host 证据的私有不可变 payload；非真实证据返回 null。 */
export function readHostEvidence(value) {
  try {
    if (!isHostEvidence(value)) return null;
    return HOST_EVIDENCE_PAYLOAD.get(value) ?? null;
  } catch {
    return null;
  }
}

/**
 * 登记一份 Host 签发的冻结证据快照与私有 payload。
 * 仅 Host 枚举层（`host/bench-host-issuer.js`）应调用；其它生产模块导入会被架构测试拒绝。
 */
export function registerHostEvidenceSnapshot(evidence, payload) {
  try {
    if (evidence === null || typeof evidence !== 'object' || Array.isArray(evidence)) return false;
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return false;
    if (!Object.isFrozen(evidence) || !Object.isFrozen(payload)) return false;
    const payloadKeys = Object.keys(payload);
    const evidenceKeys = Object.keys(evidence);
    if (payloadKeys.length !== evidenceKeys.length) return false;
    for (const key of payloadKeys) {
      if (!evidenceKeys.includes(key) || evidence[key] !== payload[key]) return false;
    }
    if (HOST_EVIDENCE_REGISTRY.has(evidence)) return false;
    HOST_EVIDENCE_REGISTRY.add(evidence);
    HOST_EVIDENCE_PAYLOAD.set(evidence, payload);
    return true;
  } catch {
    return false;
  }
}
