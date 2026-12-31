/**
 * STM32U5A5 原始安全证据绑定（L1，纯数据/摘要，不访问硬件）。
 *
 * 适配器在 open 时签发 `rawEvidence`（来自实际 OpenOCD `read_memory` 的 OPTR/DEV_ID/UID
 * 读数与探针序列号）及 `evidenceDigest`；Flash 后端不信任适配器自报的 securityState
 * 字段，而是重新计算摘要、核对 rawEvidence 与 identity/芯片标识读数，并从原始 OPTR
 * 重新推导 RDP/TZ，任何不一致都 fail-closed。
 */

import { createHash } from 'node:crypto';
import {
  STM32U5A5_DBGMCU_REGISTER,
  STM32U5A5_FLASH_OPTR_REGISTER,
  rdpLevelFromFlashOptr,
} from './target-profile-registry.js';

export const STM32U5_SECURITY_EVIDENCE_SOURCE = 'openocd-read-memory';

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const HEX_WORD = /^0x[0-9a-f]{8}$/;
const UID_PATTERN = /^[0-9A-F]{24}$/;

function canonicalWord(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim().toLowerCase();
  return HEX_WORD.test(text) ? text : null;
}

function textOf(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/** 规范化并冻结原始安全证据；任何字段缺失/畸形返回 null。 */
export function normalizeStm32U5SecurityEvidence(input) {
  if (!isPlainObject(input)) return null;
  if (input.source !== STM32U5_SECURITY_EVIDENCE_SOURCE) return null;
  const optrRegister = canonicalWord(input.optrRegister);
  const optr = canonicalWord(input.optr);
  const devIdRegister = canonicalWord(input.devIdRegister);
  const devIdRaw = canonicalWord(input.devIdRaw);
  const uid = typeof input.uid === 'string' ? input.uid.trim().toUpperCase() : null;
  const probeSerial = textOf(input.probeSerial);
  if (optrRegister !== STM32U5A5_FLASH_OPTR_REGISTER
    || optr === null
    || devIdRegister !== STM32U5A5_DBGMCU_REGISTER
    || devIdRaw === null
    || uid === null || !UID_PATTERN.test(uid)
    || probeSerial === null) {
    return null;
  }
  return Object.freeze({
    source: STM32U5_SECURITY_EVIDENCE_SOURCE,
    optrRegister,
    optr,
    devIdRegister,
    devIdRaw,
    uid,
    probeSerial,
  });
}

export function stm32U5SecurityEvidenceDigest(input) {
  const normalized = normalizeStm32U5SecurityEvidence(input);
  if (normalized === null) return null;
  return createHash('sha256').update(JSON.stringify([
    normalized.source,
    normalized.optrRegister,
    normalized.optr,
    normalized.devIdRegister,
    normalized.devIdRaw,
    normalized.uid,
    normalized.probeSerial,
  ])).digest('hex');
}

/** 从原始 OPTR 读数推导安全状态；OPTR 非法时返回 null。 */
export function deriveStm32U5SecurityFromEvidence(input) {
  const normalized = normalizeStm32U5SecurityEvidence(input);
  if (normalized === null) return null;
  const optr = Number.parseInt(normalized.optr.slice(2), 16) >>> 0;
  const rdpByte = optr & 0xff;
  const rdpLevel = rdpLevelFromFlashOptr(optr);
  if (rdpLevel === null) return null;
  return Object.freeze({
    rawEvidence: normalized,
    evidenceDigest: stm32U5SecurityEvidenceDigest(normalized),
    optr: normalized.optr,
    rdpByte: `0x${rdpByte.toString(16).padStart(2, '0')}`,
    rdpLevel,
    trustZone: ((optr >>> 31) & 1) === 1,
  });
}
