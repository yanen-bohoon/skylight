/**
 * item 199：烧录属性测试（CI 快速层，`test/*.test.mjs` 自动发现）。
 *
 * 范围：PR #12（main f6c30657）的烧录容量探测、CSV/BIN 分区表解析、写入保护。
 * - 全部离线：in-memory fake fs / fake service / fake processRunner，不接实机、不烧录。
 * - 每个性质使用确定性 PRNG + 固定种子列表（共 10 性质 280 种子）；失败信息打印
 *   seed/caseIndex 与完整 replay 环境变量：
 *     FLASH_PROPERTY_ID=<propertyId> FLASH_PROPERTY_SEED=<seed> FLASH_PROPERTY_CASE_INDEX=<caseIndex> \
 *       node --test --test-isolation=none test/flash-property.test.mjs
 *   重放按原 caseIndex 执行同一场景；若只给 FLASH_PROPERTY_SEED（省略 ID/caseIndex），则从全部
 *   性质固定种子表确定唯一性质与原索引（无匹配或有歧义明确拒绝），仅执行该性质该索引场景。
 *   显式 ID 时 seed 不在该性质固定种子表内、索引越界或索引与 seed 不匹配时在加载期（测试筛选前）
 *   明确报错；重放目标被 --test-name-pattern 等筛选排除而 0 场景执行时，after 守卫明确报错并非 0
 *   退出。--test-name-pattern 与 --test-skip-pattern 的 Node 字符串正则形式（如 /^P7/i）按同一
 *   语法解析：名称模式匹配目标时正常执行一次；skip 模式命中目标时在加载期明确报错并非 0 退出。
 *   P1 真实样本先验分支绑定 caseIndex=0：默认首种子与 caseIndex=0 重放会执行；其他
 *   caseIndex 重放与默认运行一致地跳过。
 * - 真实样本（REAL_RS_TABLE_HEX / REAL_C_TABLE_HEX）复用自 test/flash-capacity-probe.test.mjs
 *   已入库的脱敏样本（原 deliverables/evidence/debug-d0/s3，仓库瘦身时内联）；不接硬件。
 *   ADV-004 真实 chip_id/flash_id 与换板样本待硬件验收采集，本文件的随机身份/容量输出均为
 *   合成替身，不当真实样本使用。
 *
 * 性质与种子计数：10 个性质，共 280 个种子用例
 *   P1/P2/P3/P4/P9 各 32 seeds；P5/P6/P7/P8/P10 各 24 seeds。
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  parseBinaryPartitionTable,
  parseCsvPartitionTable,
  parseFlashCapacityBytes,
  resolveElfTarget,
} from '../host/firmware-image.js';
import { createSerialFlashTool } from './flash-tool-live-auth.mjs';

const SCOPE = Object.freeze({ level: 'project', projectKey: 'proj-item199-flash-property' });
const KIB = 1024;
const MIB = 1024 * 1024;
const MASK32 = 0xffffffff;
const SEED_ENV = 'FLASH_PROPERTY_SEED';
const CASE_INDEX_ENV = 'FLASH_PROPERTY_CASE_INDEX';
const PROPERTY_ID_ENV = 'FLASH_PROPERTY_ID';
const TRACE_ENV = 'FLASH_PROPERTY_TRACE';
const SEED_COUNTS = Object.freeze({
  P1: 32,
  P2: 32,
  P3: 32,
  P4: 32,
  P5: 24,
  P6: 24,
  P7: 24,
  P8: 24,
  P9: 32,
  P10: 24,
});
const PROPERTY_IDS = Object.freeze(Object.keys(SEED_COUNTS));

/* ---- 已入库脱敏真实样本（与 test/flash-capacity-probe.test.mjs 同源） ---- */
const REAL_RS_TABLE_HEX = 'aa50010200900000006000006e76730000000000000000000000000000000000'
  + 'aa50010100f00000001000007068795f696e6974000000000000000000000000'
  + 'aa5000000000010000003e00666163746f727900000000000000000000000000'
  + 'aa50010600003f0000600000746865726d616c5f626173650000000000000000'
  + 'ebebffffffffffffffffffffffffffffdd727d847b9c66f0eff734ac13270ab4';
const REAL_C_TABLE_HEX = 'aa50010200900000006000006e76730000000000000000000000000000000000'
  + 'aa50010100f00000001000007068795f696e6974000000000000000000000000'
  + 'aa5000000000010000001000666163746f727900000000000000000000000000'
  + 'ebebfffffffffffffffffffffffffffff4ad4f4538564b5d7435b62c75b69524';

/* ---- 确定性生成器 / 种子重放 ---- */
function fnv1a32(text) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function mix32(value) {
  let x = value >>> 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x7feb352d) >>> 0;
  x ^= x >>> 15;
  x = Math.imul(x, 0x846ca68b) >>> 0;
  x ^= x >>> 16;
  return x >>> 0;
}

function readSeedOverride() {
  const raw = process.env[SEED_ENV];
  if (raw === undefined || raw.trim() === '') return null;
  const text = raw.trim();
  const parsed = /^0x[0-9a-f]+$/i.test(text)
    ? Number.parseInt(text.slice(2), 16)
    : /^[0-9]+$/.test(text) ? Number.parseInt(text, 10) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MASK32) {
    throw new Error(`${SEED_ENV} 必须是 0..0xFFFFFFFF 的整数，收到 ${JSON.stringify(raw)}`);
  }
  return parsed >>> 0;
}

function readCaseIndexOverride() {
  const raw = process.env[CASE_INDEX_ENV];
  if (raw === undefined || raw.trim() === '') return null;
  const text = raw.trim();
  if (!/^[0-9]+$/.test(text)) {
    throw new Error(`${CASE_INDEX_ENV} 必须是非负整数 caseIndex，收到 ${JSON.stringify(raw)}`);
  }
  const parsed = Number.parseInt(text, 10);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`${CASE_INDEX_ENV} 超出安全整数范围，收到 ${JSON.stringify(raw)}`);
  }
  return parsed;
}

function readPropertyIdOverride() {
  const raw = process.env[PROPERTY_ID_ENV];
  if (raw === undefined || raw.trim() === '') return null;
  const text = raw.trim();
  if (!Object.prototype.hasOwnProperty.call(SEED_COUNTS, text)) {
    throw new Error(`${PROPERTY_ID_ENV} 必须是 ${Object.keys(SEED_COUNTS).join('/')} 之一，收到 ${JSON.stringify(raw)}`);
  }
  return text;
}

const SEED_OVERRIDE = readSeedOverride();
const CASE_INDEX_OVERRIDE = readCaseIndexOverride();
const PROPERTY_ID_OVERRIDE = readPropertyIdOverride();
if (SEED_OVERRIDE === null && (CASE_INDEX_OVERRIDE !== null || PROPERTY_ID_OVERRIDE !== null)) {
  throw new Error(`${SEED_ENV} 必须与 ${CASE_INDEX_ENV}/${PROPERTY_ID_ENV} 一起使用`);
}

function fixedSeedsFor(propertyId) {
  const count = SEED_COUNTS[propertyId];
  assert.ok(Number.isInteger(count) && count > 0, `missing seed count for ${propertyId}`);
  const base = fnv1a32(propertyId);
  return Array.from({ length: count }, (_, index) => mix32((base ^ Math.imul(index + 1, 0x9e3779b1)) >>> 0));
}

function resolveReplayCase(propertyId, seed, requestedCaseIndex) {
  const fixedSeeds = fixedSeedsFor(propertyId);
  const maxIndex = fixedSeeds.length - 1;
  if (requestedCaseIndex !== null) {
    if (!Number.isSafeInteger(requestedCaseIndex) || requestedCaseIndex < 0 || requestedCaseIndex > maxIndex) {
      throw new Error(
        `[${propertyId}] ${CASE_INDEX_ENV}=${requestedCaseIndex} 超出固定种子表范围 0..${maxIndex}；`
        + `拒绝静默换场景 (${PROPERTY_ID_ENV}=${propertyId} ${SEED_ENV}=${seed} ${CASE_INDEX_ENV}=${requestedCaseIndex})`,
      );
    }
    const expectedSeed = fixedSeeds[requestedCaseIndex];
    if (expectedSeed !== seed) {
      throw new Error(
        `[${propertyId}] seed=${seed} 不在该性质固定种子表内 `
        + `(not in fixed seed table at ${CASE_INDEX_ENV}=${requestedCaseIndex}; expected ${expectedSeed})；`
        + `拒绝静默换场景 (${PROPERTY_ID_ENV}=${propertyId} ${SEED_ENV}=${seed} ${CASE_INDEX_ENV}=${requestedCaseIndex})`,
      );
    }
    return { seed, caseIndex: requestedCaseIndex };
  }
  const caseIndex = fixedSeeds.indexOf(seed);
  if (caseIndex < 0) {
    throw new Error(
      `[${propertyId}] seed=${seed} 不在该性质固定种子表内 (not in fixed seed table)；`
      + `拒绝静默换场景 (${PROPERTY_ID_ENV}=${propertyId} ${SEED_ENV}=${seed})`,
    );
  }
  return { seed, caseIndex };
}

function findUniqueSeedReplay(seed, entries) {
  const tables = entries ?? PROPERTY_IDS.map((propertyId) => ({ propertyId, seeds: fixedSeedsFor(propertyId) }));
  const matches = [];
  for (const { propertyId, seeds } of tables) {
    for (let caseIndex = 0; caseIndex < seeds.length; caseIndex += 1) {
      if (seeds[caseIndex] === seed) matches.push({ propertyId, seed, caseIndex });
    }
  }
  if (matches.length === 0) {
    throw new Error(
      `[replay] ${SEED_ENV}=${seed} 不在任何性质的固定种子表内 (no matching fixed seed table entry)；`
      + '拒绝静默换场景',
    );
  }
  if (matches.length > 1) {
    const details = matches.map((match) => `${match.propertyId}[${match.caseIndex}]`).join(', ');
    throw new Error(
      `[replay] ${SEED_ENV}=${seed} 在固定种子表中不唯一 (ambiguous fixed seed table matches: ${details})；`
      + '拒绝静默换场景',
    );
  }
  return matches[0];
}

function buildReplayPlan() {
  if (SEED_OVERRIDE === null) return null;
  if (PROPERTY_ID_OVERRIDE !== null) {
    const resolved = resolveReplayCase(PROPERTY_ID_OVERRIDE, SEED_OVERRIDE, CASE_INDEX_OVERRIDE);
    return { propertyId: PROPERTY_ID_OVERRIDE, seed: SEED_OVERRIDE, caseIndex: resolved.caseIndex };
  }
  const unique = findUniqueSeedReplay(SEED_OVERRIDE);
  if (CASE_INDEX_OVERRIDE === null) return unique;
  const resolved = resolveReplayCase(unique.propertyId, SEED_OVERRIDE, CASE_INDEX_OVERRIDE);
  return { propertyId: unique.propertyId, seed: unique.seed, caseIndex: resolved.caseIndex };
}

const PROPERTY_TEST_TITLES = Object.freeze({
  P1: 'P1 属性：随机合法 BIN 分区表往返（偏移/类型/标签/标志/MD5 表长）',
  P2: 'P2 属性：随机损坏 BIN 分区表全部拒绝（MD5/截断/非法项/超限）',
  P3: 'P3 属性：随机 CSV 分区表空偏移按当前行类型对齐并拒绝非法行',
  P4: 'P4 属性：随机分区布局与保留区边界（CSV/BIN 同一 oracle）',
  P5: 'P5 属性：随机 ELF 映像布局、应用分区边界与单一写入计划',
  P6: 'P6 属性：随机 BIN 写入范围/物理容量边界（精确末尾允许、越界/未知拒绝）',
  P7: 'P7 属性：随机探测身份冲突、缺失与超时均拒绝写入（零 write_flash）',
  P8: 'P8 属性：换板时机拒绝零写入与同板正例（含 EUI64/BASE MAC 与容量回退）',
  P9: 'P9 属性：容量文本解析按二进制单位换算，未知/非法返回 null 不猜容量',
  P10: 'P10 属性：ELF 声明容量与探测物理容量冲突拒绝、一致允许',
});

function readTestFilterOptions(execArgv = process.execArgv) {
  const namePatterns = [];
  const skipPatterns = [];
  for (let index = 0; index < execArgv.length; index += 1) {
    const arg = execArgv[index];
    if (arg === '--test-name-pattern' || arg === '--test-skip-pattern') {
      if (index + 1 < execArgv.length) {
        const value = execArgv[++index];
        if (arg === '--test-name-pattern') namePatterns.push(value);
        else skipPatterns.push(value);
      }
    } else if (arg.startsWith('--test-name-pattern=')) {
      namePatterns.push(arg.slice('--test-name-pattern='.length));
    } else if (arg.startsWith('--test-skip-pattern=')) {
      skipPatterns.push(arg.slice('--test-skip-pattern='.length));
    }
  }
  return { namePatterns, skipPatterns };
}

function compileNodeTestPattern(pattern) {
  if (typeof pattern !== 'string') return null;
  try {
    if (pattern.startsWith('/')) {
      const lastSlash = pattern.lastIndexOf('/');
      if (lastSlash > 0) {
        const body = pattern.slice(1, lastSlash);
        const flags = pattern.slice(lastSlash + 1);
        if (/^[dgimsuvy]*$/.test(flags)) return new RegExp(body, flags);
      }
    }
    return new RegExp(pattern);
  } catch {
    return null;
  }
}

function patternMatchesTitle(pattern, title) {
  const compiled = compileNodeTestPattern(pattern);
  return compiled === null ? null : compiled.test(title);
}

function validateReplayTestFilter(plan, execArgv = process.execArgv) {
  const { namePatterns, skipPatterns } = readTestFilterOptions(execArgv);
  const title = PROPERTY_TEST_TITLES[plan.propertyId];
  if (typeof title !== 'string') return;
  const skippedBy = skipPatterns.filter((pattern) => patternMatchesTitle(pattern, title) === true);
  if (skippedBy.length > 0) {
    throw new Error(
      `[replay] 显式重放目标被 --test-skip-pattern 跳过 (target replay case skipped by --test-skip-pattern): `
      + `${PROPERTY_ID_ENV}=${plan.propertyId} ${SEED_ENV}=${plan.seed} ${CASE_INDEX_ENV}=${plan.caseIndex}；`
      + `匹配 --test-skip-pattern=${skippedBy.join(' / ')}，拒绝以 0 场景通过`,
    );
  }
  if (namePatterns.length === 0) return;
  const matched = namePatterns.some((pattern) => {
    const result = patternMatchesTitle(pattern, title);
    return result === null ? true : result;
  });
  if (matched) return;
  throw new Error(
    `[replay] 显式重放目标未执行 (target replay case did not run): `
    + `${PROPERTY_ID_ENV}=${plan.propertyId} ${SEED_ENV}=${plan.seed} ${CASE_INDEX_ENV}=${plan.caseIndex}；`
    + `被 --test-name-pattern=${namePatterns.join(' / ')} 排除，拒绝以 0 场景通过`,
  );
}

const REPLAY_PLAN = buildReplayPlan();
if (REPLAY_PLAN !== null) validateReplayTestFilter(REPLAY_PLAN);
let replayTargetExecutedCount = 0;

function seededCasesFor(propertyId) {
  if (REPLAY_PLAN === null) {
    return fixedSeedsFor(propertyId).map((seed, caseIndex) => ({ seed, caseIndex }));
  }
  if (REPLAY_PLAN.propertyId !== propertyId) return [];
  return [{ seed: REPLAY_PLAN.seed, caseIndex: REPLAY_PLAN.caseIndex }];
}

const CASE_KINDS = Object.freeze({
  P6: Object.freeze(['exact-end', 'in-bounds-fallback', 'overflow', 'unknown-capacity']),
  P7: Object.freeze([
    'mac6-conflict', 'eui64-tail-conflict', 'base-mac-conflict', 'chip-conflict',
    'missing-second-identity', 'missing-second-base-mac', 'flash-id-timeout', 'missing-first-chip',
  ]),
  P8: Object.freeze(['same-board-positive', 'swap-during-chip-id', 'swap-during-flash-id']),
  P10: Object.freeze(['capacity-conflict', 'capacity-match']),
});

function scenarioForCase(propertyId, caseIndex) {
  if (propertyId === 'P1') return caseIndex === 0 ? 'real-sample-precheck+random' : 'random';
  const kinds = CASE_KINDS[propertyId];
  return kinds === undefined ? 'default' : kinds[caseIndex % kinds.length];
}

function traceCase(propertyId, seed, caseIndex, scenario) {
  if (process.env[TRACE_ENV] !== '1') return;
  process.stdout.write(
    `FLASH_PROPERTY_TRACE property=${propertyId} seed=${seed} caseIndex=${caseIndex} scenario=${scenario}\n`,
  );
}

function createRng(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min, max) => {
    assert.ok(Number.isSafeInteger(min) && Number.isSafeInteger(max) && max >= min, `bad rng range ${min}..${max}`);
    return min + Math.floor(next() * (max - min + 1));
  };
  const chance = (probability) => next() < probability;
  const pick = (list) => list[int(0, list.length - 1)];
  const bytes = (length) => {
    const buffer = Buffer.allocUnsafe(length);
    for (let index = 0; index < length; index += 1) buffer[index] = int(0, 255);
    return buffer;
  };
  const shuffle = (list) => {
    const copy = [...list];
    for (let index = copy.length - 1; index > 0; index -= 1) {
      const swapIndex = int(0, index);
      [copy[index], copy[swapIndex]] = [copy[swapIndex], copy[index]];
    }
    return copy;
  };
  return { next, int, chance, pick, bytes, shuffle };
}

function formatReplayFailure(propertyId, seed, caseIndex, caseCount, message) {
  return `[${propertyId}] seed=${seed} caseIndex=${caseIndex} (${caseCount} case(s) in this run) `
    + `replay: ${PROPERTY_ID_ENV}=${propertyId} ${SEED_ENV}=${seed} ${CASE_INDEX_ENV}=${caseIndex} `
    + `node --test --test-isolation=none test/flash-property.test.mjs :: ${message}`;
}

async function runProperty(propertyId, body) {
  const cases = seededCasesFor(propertyId);
  for (const { seed, caseIndex } of cases) {
    if (
      REPLAY_PLAN !== null
      && REPLAY_PLAN.propertyId === propertyId
      && REPLAY_PLAN.seed === seed
      && REPLAY_PLAN.caseIndex === caseIndex
    ) {
      replayTargetExecutedCount += 1;
    }
    const rng = createRng(seed);
    traceCase(propertyId, seed, caseIndex, scenarioForCase(propertyId, caseIndex));
    try {
      await body(rng, seed, caseIndex);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const wrapped = new Error(
        formatReplayFailure(propertyId, seed, caseIndex, cases.length, message),
        { cause: error },
      );
      wrapped.seed = seed;
      wrapped.caseIndex = caseIndex;
      wrapped.propertyId = propertyId;
      throw wrapped;
    }
  }
}

after(() => {
  if (REPLAY_PLAN === null || replayTargetExecutedCount > 0) return;
  process.stderr.write(
    `[replay] 显式重放目标未执行 (target replay case did not run): `
    + `${PROPERTY_ID_ENV}=${REPLAY_PLAN.propertyId} ${SEED_ENV}=${REPLAY_PLAN.seed} `
    + `${CASE_INDEX_ENV}=${REPLAY_PLAN.caseIndex}；可能被 --test-name-pattern/--test-skip-pattern/测试文件筛选排除，拒绝以 0 场景通过\n`,
  );
  process.exitCode = 1;
});

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/* ---- 离线替身：fake fs / service / runner ---- */
function createFakeFs(initialFiles = {}, initialDirs = {}) {
  const files = new Map();
  for (const [key, value] of Object.entries(initialFiles)) {
    files.set(key, Buffer.isBuffer(value) ? value : Buffer.from(value));
  }
  const dirs = new Map(Object.entries(initialDirs).map(([key, value]) => [key, [...value]]));
  const enoent = () => Object.assign(new Error('not found'), { code: 'ENOENT' });
  return {
    files,
    dirs,
    async stat(target) {
      if (!files.has(target)) throw enoent();
      return { isFile: () => true, size: files.get(target).length };
    },
    async readFile(target) {
      if (!files.has(target)) throw enoent();
      return files.get(target);
    },
    async readdir(target) { return dirs.get(target) ?? []; },
    async mkdir(target) { if (!dirs.has(target)) dirs.set(target, []); },
  };
}

function createService() {
  const events = [];
  let active = true;
  let suspended = false;
  const state = { id: 'session-1', path: 'COM7', stableId: 'USB\\VID_303A&PID_1001\\CAP1', generation: 1, state: 'connected' };
  const binding = { targetDeviceId: 'board-test', channelId: 'session-1:serial', generation: 1 };
  const session = {
    getInfo: () => ({ id: state.id, path: state.path, baudRate: 115200, state: state.state, generation: state.generation }),
    getIdentity: () => ({ ...state }),
  };
  const service = {
    findSerialSession: ({ sessionId, scope } = {}) => {
      if (!active || sessionId !== 'session-1') return null;
      if (scope && scope.level !== 'project') return null;
      return session;
    },
    operationBindingOf: (id, { scope } = {}) => {
      if (!active || id !== 'session-1') return null;
      if (scope && scope.level !== 'project') return null;
      return { ...binding };
    },
    isSuspended: () => suspended,
    async close(id) {
      events.push(`close:${id}`);
      active = false;
      return true;
    },
    appendWorkflowEvent(text, kind) { events.push(`workflow:${kind}:${text}`); },
    async withFlashSuspended(_label, work, { sessionId, identity } = {}) {
      if (sessionId !== 'session-1' || identity?.id !== 'session-1') {
        throw Object.assign(new Error('session/not-found'), { code: 'session/not-found' });
      }
      events.push('suspend');
      suspended = true;
      const windowGeneration = state.generation;
      try {
        return await work({
          identity: async () => ({ ...session.getIdentity() }),
          generation: windowGeneration,
          output: (text) => events.push(`flash-output:${text}`),
          event: (text, kind) => events.push(`workflow:${kind}:${text}`),
          markDeviceLost: (reason) => events.push(`device-lost:${reason}`),
        });
      } finally {
        suspended = false;
        active = true;
        events.push('resume');
      }
    },
  };
  const swapDevice = ({
    path = state.path,
    stableId = `device-board-${state.generation + 1}`,
    targetDeviceId = `board-${state.generation + 1}`,
    generation = state.generation + 1,
  } = {}) => {
    state.path = path;
    state.stableId = stableId;
    state.generation = generation;
    binding.targetDeviceId = targetDeviceId;
    binding.generation = generation;
  };
  return { events, service, swapDevice };
}

function createRunner({ calls = [], fs = null, handlers = {} } = {}) {
  return async (command, args) => {
    const sub = ['chip_id', 'flash_id', 'elf2image', 'write_flash', 'erase_flash']
      .find((name) => args.includes(name)) ?? 'other';
    calls.push({ command, args: [...args], sub });
    const handler = handlers[sub];
    if (typeof handler === 'function') return await handler({ command, args, fs });
    if (handler !== undefined) return handler;
    if (sub === 'write_flash') return { exitCode: 0, stdout: 'Wrote\nHash of data verified.\n', stderr: '' };
    return { exitCode: 1, stdout: '', stderr: `unexpected esptool subcommand ${sub}` };
  };
}

function createToolFor({ fs, runner, serviceBundle = createService(), resolveEsptool }) {
  const tool = createSerialFlashTool({
    service: serviceBundle.service,
    processRunner: runner,
    fileSystem: fs,
    resolveEsptool: resolveEsptool ?? (async () => ({ command: 'python', args: ['-m', 'esptool'] })),
    now: () => 1000,
  });
  return { tool, events: serviceBundle.events, serviceBundle };
}

/* ---- ELF / 分区表构造 ---- */
function buildElf({ machine = 94, segments } = {}) {
  const actualSegments = segments ?? [
    { vaddr: 0x3c000000, paddr: 0x3c000000, offset: 0x100, filesz: 0x200 },
    { vaddr: 0x42000000, paddr: 0x42000000, offset: 0x1000, filesz: 0x400 },
  ];
  const buffer = Buffer.alloc(0x4000, 0x22);
  buffer[0] = 0x7f; buffer[1] = 0x45; buffer[2] = 0x4c; buffer[3] = 0x46;
  buffer[4] = 1; buffer[5] = 1; buffer[6] = 1;
  buffer.writeUInt16LE(2, 16);
  buffer.writeUInt16LE(machine, 18);
  buffer.writeUInt32LE(1, 20);
  buffer.writeUInt32LE(0x40380000, 24);
  buffer.writeUInt32LE(52, 28);
  buffer.writeUInt16LE(52, 40);
  buffer.writeUInt16LE(32, 42);
  buffer.writeUInt16LE(actualSegments.length + 1, 44);
  actualSegments.forEach((segment, index) => {
    const start = 52 + index * 32;
    buffer.writeUInt32LE(1, start);
    buffer.writeUInt32LE(segment.offset, start + 4);
    buffer.writeUInt32LE(segment.vaddr, start + 8);
    buffer.writeUInt32LE(segment.paddr, start + 12);
    buffer.writeUInt32LE(segment.filesz, start + 16);
    buffer.writeUInt32LE(segment.filesz, start + 20);
    buffer.writeUInt32LE(5, start + 24);
    buffer.writeUInt32LE(0x100, start + 28);
  });
  const stack = 52 + actualSegments.length * 32;
  buffer.writeUInt32LE(0x6474e551, stack);
  buffer.writeUInt32LE(6, stack + 4);
  buffer.writeUInt32LE(0, stack + 8);
  buffer.writeUInt32LE(0, stack + 12);
  buffer.writeUInt32LE(0, stack + 16);
  buffer.writeUInt32LE(0, stack + 20);
  buffer.writeUInt32LE(0, stack + 24);
  buffer.writeUInt32LE(0x10, stack + 28);
  return buffer;
}

function buildRandomElf(rng) {
  const segmentCount = rng.int(1, 3);
  const segments = [];
  let cursor = 0x200;
  for (let index = 0; index < segmentCount; index += 1) {
    const filesz = rng.int(0x20, 0x180);
    const base = rng.pick([0x3c000000, 0x42000000, 0x40370000]);
    segments.push({
      vaddr: base + rng.int(0, 0x1000),
      paddr: base + rng.int(0, 0x1000),
      offset: cursor,
      filesz,
    });
    cursor += Math.ceil((filesz + 0x40) / 16) * 16;
  }
  return { buffer: buildElf({ segments }), segmentCount };
}

const BINARY_DATA_SUBTYPES = Object.freeze([
  ['ota', 0x00], ['phy', 0x01], ['nvs', 0x02], ['coredump', 0x03], ['nvs_keys', 0x04],
  ['efuse', 0x05], ['undefined', 0x06], ['esphttpd', 0x80], ['fat', 0x81],
  ['spiffs', 0x82], ['littlefs', 0x83],
]);
const BINARY_APP_SUBTYPES = Object.freeze([
  ['factory', 0x00], ['ota_0', 0x10], ['ota_1', 0x11], ['test', 0x20],
]);

function typeSubtypeFromBytes(typeByte, subtypeByte) {
  let type;
  if (typeByte === 0) type = 'app';
  else if (typeByte === 1) type = 'data';
  else type = `type-${typeByte}`;
  let subtype;
  if (typeByte === 0) {
    subtype = subtypeByte === 0 ? 'factory'
      : subtypeByte >= 0x10 && subtypeByte <= 0x1f ? `ota_${subtypeByte - 0x10}`
        : subtypeByte === 0x20 ? 'test'
          : `app-${subtypeByte}`;
  } else if (typeByte === 1) {
    subtype = BINARY_DATA_SUBTYPES.find(([, byte]) => byte === subtypeByte)?.[0] ?? `data-${subtypeByte}`;
  } else {
    subtype = String(subtypeByte);
  }
  return { type, subtype };
}

function encodeBinaryEntry(entry) {
  const chunk = Buffer.alloc(32, 0);
  const label = Buffer.from(entry.name, 'utf8');
  assert.ok(label.length >= 1 && label.length <= 16, `binary label must be 1..16 bytes: ${entry.name}`);
  chunk[0] = 0xaa;
  chunk[1] = 0x50;
  chunk[2] = entry.typeByte;
  chunk[3] = entry.subtypeByte;
  chunk.writeUInt32LE(entry.offset >>> 0, 4);
  chunk.writeUInt32LE(entry.size >>> 0, 8);
  label.copy(chunk, 12);
  chunk.writeUInt32LE(entry.flags >>> 0, 28);
  return chunk;
}

function buildBinaryTable(entries, { leadingZeros = 0, trailingFF = 0, md5Placement = 'canonical' } = {}) {
  const chunks = [];
  for (let index = 0; index < leadingZeros; index += 1) chunks.push(Buffer.alloc(32, 0));
  for (const entry of entries) chunks.push(encodeBinaryEntry(entry));
  const body = Buffer.concat(chunks);
  const md5 = createHash('md5').update(body).digest();
  let tail;
  if (md5Placement === 'canonical') {
    const marker = Buffer.alloc(32, 0xff);
    marker[0] = 0xeb; marker[1] = 0xeb;
    md5.copy(marker, 16);
    tail = marker;
  } else if (md5Placement === 'after-entry') {
    const marker = Buffer.alloc(32, 0xff);
    marker[0] = 0xeb; marker[1] = 0xeb;
    tail = Buffer.concat([marker, md5]);
  } else if (md5Placement === 'close') {
    const marker = Buffer.alloc(32, 0xff);
    marker[0] = 0xeb; marker[1] = 0xeb;
    md5.copy(marker, 2);
    tail = marker;
  } else {
    throw new Error(`unknown md5 placement ${md5Placement}`);
  }
  const trailing = trailingFF > 0 ? Buffer.alloc(trailingFF * 32, 0xff) : Buffer.alloc(0);
  const buffer = Buffer.concat([body, tail, trailing]);
  const md5Offset = body.length;
  const tableSize = md5Placement === 'after-entry' ? md5Offset + 48
    : md5Placement === 'close' ? md5Offset + 18 : md5Offset + 32;
  return { buffer, tableSize, md5Offset, bodyLength: body.length };
}

function logicalToBinaryEntry(partition) {
  if (partition.type === 'app') {
    const match = BINARY_APP_SUBTYPES.find(([name]) => name === partition.subtype) ?? BINARY_APP_SUBTYPES[0];
    return {
      name: partition.name, typeByte: 0, subtypeByte: match[1],
      offset: partition.offset, size: partition.size, flags: 0,
    };
  }
  if (partition.type === 'data') {
    const match = BINARY_DATA_SUBTYPES.find(([name]) => name === partition.subtype) ?? BINARY_DATA_SUBTYPES[0];
    return {
      name: partition.name, typeByte: 1, subtypeByte: match[1],
      offset: partition.offset, size: partition.size, flags: 0,
    };
  }
  throw new Error(`unsupported logical partition type ${partition.type}`);
}

function tableToCsv(partitions) {
  const lines = ['Name,Type,SubType,Offset,Size,Flags'];
  for (const partition of partitions) {
    lines.push([
      partition.name,
      partition.type,
      partition.subtype,
      `0x${partition.offset.toString(16)}`,
      `0x${partition.size.toString(16)}`,
      partition.flags ?? '',
    ].join(','));
  }
  return lines.join('\n') + '\n';
}

function createEspflashFixture({
  tag, flashSizeBytes, tableOffset, partitions, tableFormat = 'csv', elfBuffer = null,
}) {
  const prefix = `C:/item199/${tag}`;
  const elfPath = `${prefix}/receiver.elf`;
  const flashSizeLabel = flashSizeBytes % MIB === 0 ? `${flashSizeBytes / MIB}MB` : `${flashSizeBytes / KIB}KB`;
  const tableName = tableFormat === 'csv' ? 'partitions.csv' : 'partition-table.bin';
  const tableContent = tableFormat === 'csv'
    ? Buffer.from(tableToCsv(partitions))
    : buildBinaryTable(partitions.map(logicalToBinaryEntry)).buffer;
  const toml = `[target.xtensa-esp32s3-none-elf]\n`
    + `runner = "espflash flash --monitor --chip esp32s3 --flash-size ${flashSizeLabel} `
    + `--partition-table ${tableName} --partition-table-offset 0x${tableOffset.toString(16)}"\n\n`
    + `[build]\ntarget = "xtensa-esp32s3-none-elf"\n`;
  const firmware = elfBuffer ?? buildElf();
  const files = {
    [elfPath]: firmware,
    [`${prefix}/cargo-config.toml`]: Buffer.from(toml),
    [`${prefix}/${tableName}`]: tableContent,
  };
  return {
    fs: createFakeFs(files, { [prefix]: ['receiver.elf', 'cargo-config.toml', tableName] }),
    prefix,
    elfPath,
    firmware,
    tableName,
  };
}

/**
 * 独立 oracle：按实现契约（不是复制内部调用）判断 ELF 分区布局是否应被接受。
 * 与 resolveElfTarget 的 CSV/BIN 分区表解析 + validatePartitions + resolveAppPartition 对齐。
 */
function oracleForLayout({ partitions, tableOffset, flashSizeBytes, tableSize }) {
  if (tableOffset % 0x1000 !== 0) return { ok: false, code: 'flash/partition-invalid', reason: 'table-offset-alignment' };
  const reserved = Math.max(0x1000, Math.ceil(tableSize / 0x1000) * 0x1000);
  const reservedEnd = tableOffset + reserved;
  if (tableOffset < 0 || reservedEnd > flashSizeBytes) {
    return { ok: false, code: 'flash/partition-invalid', reason: 'table-outside-flash' };
  }
  for (const partition of partitions) {
    if (!partition.name) return { ok: false, code: 'flash/partition-invalid', reason: 'empty-name' };
    if (!Number.isSafeInteger(partition.offset) || partition.offset < 0) {
      return { ok: false, code: 'flash/partition-invalid', reason: 'offset' };
    }
    if (!Number.isSafeInteger(partition.size) || partition.size <= 0) {
      return { ok: false, code: 'flash/partition-invalid', reason: 'size' };
    }
    if (partition.offset + partition.size > flashSizeBytes) {
      return { ok: false, code: 'flash/partition-invalid', reason: 'exceeds-flash' };
    }
    if (partition.type === 'app' && partition.offset % 0x10000 !== 0) {
      return { ok: false, code: 'flash/partition-invalid', reason: 'app-alignment' };
    }
  }
  const sorted = [...partitions].sort((left, right) => left.offset - right.offset);
  for (let index = 1; index < sorted.length; index += 1) {
    if (sorted[index - 1].offset + sorted[index - 1].size > sorted[index].offset) {
      return { ok: false, code: 'flash/partition-invalid', reason: 'overlap' };
    }
  }
  for (const partition of partitions) {
    if (partition.offset < reservedEnd) {
      return { ok: false, code: 'flash/partition-invalid', reason: 'reserved-region' };
    }
  }
  const apps = partitions.filter((partition) => partition.type === 'app');
  if (apps.length === 0) return { ok: false, code: 'flash/partition-invalid', reason: 'no-app' };
  if (apps.length !== 1) return { ok: false, code: 'flash/partition-ambiguous', reason: 'multiple-app' };
  const app = apps[0];
  const previous = sorted.filter((partition) => partition.offset < app.offset).at(-1);
  const expectedOffset = previous === undefined
    ? app.offset
    : Math.ceil((previous.offset + previous.size) / 0x10000) * 0x10000;
  if (app.offset !== expectedOffset) {
    return { ok: false, code: 'flash/partition-invalid', reason: 'app-not-aligned-to-previous-end' };
  }
  return { ok: true, offset: app.offset, appLabel: app.name };
}

async function resolveLayout(fixture) {
  return resolveElfTarget({
    fileSystem: fixture.fs,
    firmwarePath: fixture.elfPath,
    firmwareBuffer: fixture.firmware,
    firmwareSha256: sha256Hex(fixture.firmware),
    scope: SCOPE,
  });
}

function appSizeWindow(flashSizeBytes, appOffset) {
  return Math.min(0x20000, flashSizeBytes - appOffset);
}

function chooseAlignedAppOffset(rng, flashSizeBytes, minimumOffset) {
  const lowest = Math.ceil(minimumOffset / 0x10000) * 0x10000;
  const highest = Math.floor((flashSizeBytes - 0x1000) / 0x10000) * 0x10000;
  assert.ok(highest >= lowest, `no aligned app offset window: flash=${flashSizeBytes} min=${minimumOffset}`);
  const slots = Math.floor((highest - lowest) / 0x10000) + 1;
  return lowest + rng.int(0, slots - 1) * 0x10000;
}

/* ---- 探测输出替身（合成，不伪装真实样本） ---- */
const CHIPS = Object.freeze(['ESP32', 'ESP32-S2', 'ESP32-S3', 'ESP32-C3', 'ESP32-C6']);
const CAPACITY_SIZES = Object.freeze([512 * KIB, 1 * MIB, 2 * MIB, 4 * MIB, 8 * MIB, 16 * MIB]);

function randomMac(rng, byteCount = 6) {
  return Array.from({ length: byteCount }, () => rng.int(0, 255).toString(16).padStart(2, '0')).join(':');
}

function withCase(mac, upper) {
  return upper ? mac.toUpperCase() : mac.toLowerCase();
}

function noiseLines(rng) {
  return rng.shuffle([
    'esptool.py v4.14.0',
    'Serial port COM7',
    'Connecting....',
    'Uploading stub...',
    'Running stub...',
    'Hard resetting via RTS pin...',
  ]).slice(0, rng.int(0, 3));
}

function chipLine(rng, chip, variant = null) {
  const style = variant ?? rng.pick(['is', 'is-rev', 'type', 'detecting']);
  if (style === 'type') return `Chip type: ${chip}`;
  if (style === 'detecting') return `Detecting chip type... ${chip}`;
  if (style === 'is-rev') return `Chip is ${chip} (QFN56) (revision v0.2)`;
  return `Chip is ${chip}`;
}

function formatCapacityToken(rng, bytes) {
  if (bytes % MIB === 0) return `${bytes / MIB}${rng.pick(['MB', 'MiB', 'M'])}`;
  return `${bytes / KIB}${rng.pick(['KB', 'KiB', 'K'])}`;
}

function capacityLine(rng, bytes, { unknown = false } = {}) {
  const prefix = rng.pick(['Detected flash size:', 'Flash size:', 'Flash memory size:']);
  if (unknown) return `${prefix} ${rng.pick(['unknown', 'detect', 'none'])}`;
  const token = formatCapacityToken(rng, bytes);
  const spaced = rng.chance(0.4) ? token.replace(/([0-9])([A-Za-z])/, '$1 $2') : token;
  const suffix = rng.chance(0.3) ? ' (64 Mbit)' : '';
  return `${prefix} ${spaced}${suffix}`;
}

function macLine(rng, label, mac, upper) {
  return `${label}: ${withCase(mac, upper)}`;
}

/* =====================================================================
 * P1：BIN 分区表规范/兼容 MD5 放置的往返性质（合法随机表必被接受）
 * ===================================================================== */
test('P1 属性：随机合法 BIN 分区表往返（偏移/类型/标签/标志/MD5 表长）', async () => {
  await runProperty('P1', async (rng, seed, caseIndex) => {
    if (caseIndex === 0) {
      traceCase('P1', seed, caseIndex, 'real-sample-precheck');
      // 已入库真实脱敏样本先验（RS 4 项 160 字节；C 3 项 128 字节）；仅绑定 caseIndex=0。
      const realRs = parseBinaryPartitionTable(Buffer.from(REAL_RS_TABLE_HEX, 'hex'));
      assert.equal(realRs.ok, true, realRs.message);
      assert.equal(realRs.tableSize, 160);
      assert.equal(realRs.partitions.length, 4);
      const realC = parseBinaryPartitionTable(Buffer.from(REAL_C_TABLE_HEX, 'hex'));
      assert.equal(realC.ok, true, realC.message);
      assert.equal(realC.tableSize, 128);
      assert.equal(realC.partitions.length, 3);
    }
    const entryCount = rng.chance(0.15) ? 95 : rng.int(1, 8);
    const entries = [];
    for (let index = 0; index < entryCount; index += 1) {
      const nameLength = rng.int(1, 16);
      const name = Array.from({ length: nameLength }, () => rng.pick('abcdefghijklmnopqrstuvwxyz0123456789_'.split(''))).join('');
      const typeByte = rng.pick([0, 1, 2, 3, 0x55, 0xff]);
      const subtypeByte = rng.int(0, 255);
      const offset = rng.chance(0.2) ? rng.int(0, 0xffff) : rng.int(0, 0x7fffffff);
      const size = rng.int(1, 0x200000);
      const flags = rng.chance(0.3) ? (rng.int(0, 0x7fffffff) | 1) : rng.int(0, 0x7fffffff);
      entries.push({ name, typeByte, subtypeByte, offset, size, flags });
    }
    const expected = entries.map((entry) => {
      const { type, subtype } = typeSubtypeFromBytes(entry.typeByte, entry.subtypeByte);
      return {
        name: entry.name,
        type,
        subtype,
        offset: entry.offset,
        size: entry.size,
        flags: entry.flags,
        encrypted: (entry.flags & 1) === 1,
      };
    });
    for (const placement of ['canonical', 'after-entry', 'close']) {
      // 解析器的总项数上限按物理 buffer 长度计算；最大 95 项表只用最小合法缓冲。
      const leadingZeros = entryCount >= 95 ? 0 : rng.int(0, 2);
      const trailingFF = entryCount >= 95 ? 0 : rng.int(0, 2);
      const built = buildBinaryTable(entries, { leadingZeros, trailingFF, md5Placement: placement });
      assert.ok(built.buffer.length >= built.tableSize, 'fixture tableSize must fit buffer');
      const parsed = parseBinaryPartitionTable(built.buffer);
      assert.equal(parsed.ok, true, `${placement}: ${parsed.message}`);
      assert.equal(parsed.tableSize, built.tableSize, `${placement}: tableSize`);
      assert.ok(parsed.tableSize <= built.buffer.length, `${placement}: tableSize bound`);
      assert.deepEqual(parsed.partitions, expected, `${placement}: partitions`);
    }
  });
});

/* =====================================================================
 * P2：BIN 分区表损坏/越界/超限必拒（随机 MD5 篡改、截断、非法表项）
 * ===================================================================== */
test('P2 属性：随机损坏 BIN 分区表全部拒绝（MD5/截断/非法项/超限）', async () => {
  await runProperty('P2', async (rng) => {
    const entryCount = rng.int(1, 6);
    const entries = Array.from({ length: entryCount }, (_, index) => ({
      name: `part${index}`,
      typeByte: rng.pick([0, 1, 2]),
      subtypeByte: rng.int(0, 60),
      offset: rng.int(0x1000, 0x100000),
      size: rng.int(0x100, 0x10000),
      flags: rng.int(0, 3),
    }));
    const base = buildBinaryTable(entries);
    assert.equal(parseBinaryPartitionTable(base.buffer).ok, true, 'base fixture must parse');

    // 1) MD5 摘要被篡改。
    const corruptedMd5 = Buffer.from(base.buffer);
    const md5ByteIndex = base.md5Offset + 16 + rng.int(0, 15);
    corruptedMd5[md5ByteIndex] ^= (1 << rng.int(0, 7));
    assert.equal(parseBinaryPartitionTable(corruptedMd5).ok, false, 'corrupted MD5 must be rejected');

    // 2) 截断到 MD5 表项之前。
    const truncated = base.buffer.subarray(0, base.md5Offset + rng.int(0, 20));
    assert.equal(parseBinaryPartitionTable(truncated).ok, false, 'truncated table must be rejected');

    // 3) 缺少 0xEBEB MD5 标记。
    const missingMd5 = base.buffer.subarray(0, base.md5Offset);
    assert.equal(parseBinaryPartitionTable(missingMd5).ok, false, 'missing MD5 marker must be rejected');

    // 4) 表项内容非法（非 0xAA50 且非 0x00/0xFF 填充）。
    const invalidEntry = Buffer.from(base.buffer);
    const targetChunk = rng.int(0, entryCount - 1);
    invalidEntry[targetChunk * 32 + rng.int(0, 31)] = rng.pick([0x12, 0x34, 0x42, 0x99]);
    assert.equal(parseBinaryPartitionTable(invalidEntry).ok, false, 'invalid entry must be rejected');

    // 5) 超过最大表项数（96 项 + MD5 = 97 项 > 96）。
    const tooManyPartitions = Array.from({ length: 96 }, (_, index) => ({
      name: `p${index}`,
      typeByte: 1,
      subtypeByte: 0x02,
      offset: 0x1000 + index * 0x1000,
      size: 0x1000,
      flags: 0,
    }));
    const tooMany = buildBinaryTable(tooManyPartitions);
    assert.equal(parseBinaryPartitionTable(tooMany.buffer).ok, false, 'over max entries must be rejected');

    // 6) 没有任何 0xAA50 表项，只有 MD5 标记。
    const noTable = Buffer.concat([Buffer.alloc(32, 0), buildBinaryTable([], { md5Placement: 'canonical' }).buffer]);
    assert.equal(parseBinaryPartitionTable(noTable).ok, false, 'table without entries/magic must be rejected');

    // 7) 过短/纯随机垃圾。
    const garbage = Buffer.concat([Buffer.from([0xaa, 0x50]), rng.bytes(rng.int(0, 60))]);
    assert.equal(parseBinaryPartitionTable(garbage).ok, false, 'short/garbage table must be rejected');
  });
});

/* =====================================================================
 * P3：CSV 分区表空/显式偏移对齐、起始偏移与非法行拒绝
 * ===================================================================== */
function encodeCsvSize(rng, bytes) {
  const style = rng.pick(['hex', 'dec', 'k', 'm']);
  if (style === 'hex') return `0x${bytes.toString(16)}`;
  if (style === 'dec') return String(bytes);
  if (style === 'k') return `${bytes / KIB}K`;
  return `${bytes / MIB}M`;
}

function parseCsvSizeOracle(text) {
  if (/^0x[0-9a-f]+$/i.test(text)) return Number.parseInt(text.slice(2), 16);
  const match = /^([0-9]+(?:\.[0-9]+)?)\s*(K|KB|M|MB|G|GB)?$/i.exec(text);
  if (match === null) return null;
  const unit = (match[2] ?? '').toUpperCase();
  const factor = unit === 'G' || unit === 'GB' ? 1024 ** 3
    : unit === 'M' || unit === 'MB' ? 1024 ** 2
      : unit === 'K' || unit === 'KB' ? 1024 : 1;
  return Math.round(Number.parseFloat(match[1]) * factor);
}

test('P3 属性：随机 CSV 分区表空偏移按当前行类型对齐并拒绝非法行', async () => {
  await runProperty('P3', async (rng) => {
    const mode = rng.pick(['start', 'table', 'table-reserved']);
    const tableOffset = rng.pick([0, 0x1000, 0x8000, 0x9000, 0x30000]);
    const reserved = rng.pick([0x1000, 0x2000, 0x3000]);
    let options;
    let resolvedStart;
    if (mode === 'start') {
      resolvedStart = rng.pick([0x1000, 0x8000, 0x9000, 0x9234, 0x40000]);
      options = { startOffset: resolvedStart };
    } else if (mode === 'table') {
      resolvedStart = tableOffset + 0x1000;
      options = { tableOffset };
    } else {
      resolvedStart = tableOffset + reserved;
      options = { tableOffset, tableReservedBytes: reserved };
    }

    const rowCount = rng.int(1, 6);
    const rows = [];
    const expected = [];
    let nextOffset = resolvedStart;
    for (let index = 0; index < rowCount; index += 1) {
      const type = rng.pick(['app', 'data']);
      const subtype = type === 'app'
        ? rng.pick(['factory', 'ota_0', 'test'])
        : rng.pick(['nvs', 'phy', 'spiffs', 'fat', 'undefined']);
      const name = `row${index}`;
      const align = type === 'app' ? 0x10000 : 0x1000;
      const blankOffset = rng.chance(0.55);
      let offset;
      let offsetField;
      if (blankOffset) {
        offset = Math.ceil(nextOffset / align) * align;
        offsetField = '';
      } else {
        offset = rng.pick([nextOffset, rng.int(0, 0x60000)]);
        offsetField = rng.chance(0.5) ? `0x${offset.toString(16)}` : String(offset);
      }
      const size = type === 'app'
        ? rng.int(1, 8) * 0x10000
        : rng.int(1, 64) * KIB;
      const sizeField = encodeCsvSize(rng, size);
      const flags = rng.chance(0.2) ? 'encrypted' : '';
      rows.push({
        name, type, subtype, offsetField, sizeField, flags,
      });
      expected.push({
        name,
        type,
        subtype,
        offset,
        size: parseCsvSizeOracle(sizeField),
        flags,
        encrypted: flags === 'encrypted',
      });
      nextOffset = offset + expected.at(-1).size;
    }

    const newline = rng.chance(0.3) ? '\r\n' : '\n';
    const header = rng.chance(0.7) ? 'Name, Type, SubType, Offset, Size, Flags' : null;
    const rawLines = [];
    if (rng.chance(0.5)) rawLines.push('# generated by item199 property');
    if (header !== null) rawLines.push(header);
    for (const row of rows) {
      if (rng.chance(0.2)) rawLines.push('');
      const joinComma = rng.chance(0.3) ? ', ' : ',';
      rawLines.push([
        row.name, row.type, row.subtype, row.offsetField, row.sizeField, row.flags,
      ].join(joinComma));
    }
    const csv = `${rng.chance(0.2) ? '\uFEFF' : ''}${rawLines.join(newline)}${newline}`;
    const parsed = parseCsvPartitionTable(csv, options);
    assert.equal(parsed.ok, true, `valid CSV rejected: ${parsed.message}`);
    assert.deepEqual(parsed.partitions, expected, `CSV offset/size mismatch mode=${mode}`);

    // 非法行必拒（每次随机挑选构造值）。
    const badCases = [
      'short,data,nvs,0x1000',
      `badtype,${rng.pick(['boot', 'other'])},x,0x1000,0x1000,`,
      `badoffset,data,nvs,${rng.pick(['zzz', '0x', '1.5K'])},0x1000,`,
      `zerosize,data,nvs,0x1000,${rng.pick(['0', '0x0', '0M'])},`,
      `,data,nvs,0x${rng.int(0x1000, 0x9000).toString(16)},0x1000,`,
      'Name,Type,SubType,Offset,Size,Flags',
    ];
    for (const bad of badCases) {
      const rejected = parseCsvPartitionTable(bad + '\n');
      assert.equal(rejected.ok, false, `malformed CSV must be rejected: ${bad}`);
    }
  });
});

/* =====================================================================
 * P4：随机映像布局的分区表边界（CSV/BIN 偏移、保留区、对齐、重叠、容量）
 * ===================================================================== */
test('P4 属性：随机分区布局与保留区边界（CSV/BIN 同一 oracle）', async () => {
  await runProperty('P4', async (rng, seed) => {
    const flashSizeBytes = rng.pick(CAPACITY_SIZES.filter((size) => size >= 1 * MIB));
    const tableFormat = rng.chance(0.5) ? 'csv' : 'bin';
    const tableSizeOf = (partitions) => (partitions.length + 1) * 32;
    const maxTableOffset = flashSizeBytes - 0x30000;
    const baseOffsets = [0, 0x1000, 0x8000, 0x9000, 0x10000, 0x20000, 0x30000]
      .filter((offset) => offset <= maxTableOffset);
    const tableOffset = rng.chance(0.5)
      ? rng.pick(baseOffsets)
      : Math.floor(rng.int(0, maxTableOffset / 0x1000)) * 0x1000;
    const reservedEnd = tableOffset + 0x1000;
    const tagBase = `p4-${seed}-${tableFormat}`;

    const checkCase = async ({ name, partitions, flashSize = flashSizeBytes, offset = tableOffset, format = tableFormat }) => {
      const fixture = createEspflashFixture({
        tag: `${tagBase}-${name}`,
        flashSizeBytes: flashSize,
        tableOffset: offset,
        partitions,
        tableFormat: format,
      });
      const result = await resolveLayout(fixture);
      const oracle = oracleForLayout({
        partitions,
        tableOffset: offset,
        flashSizeBytes: flashSize,
        tableSize: tableSizeOf(partitions),
      });
      const failureBody = result.ok ? null : result.result;
      assert.equal(result.ok, oracle.ok, `${name}: ok mismatch ${JSON.stringify({ oracle, error: failureBody?.error })}`);
      if (oracle.ok) {
        assert.equal(result.value.appPartition.offset, oracle.offset, `${name}: app offset`);
        assert.equal(result.value.partitionTable.partitions.length, partitions.length, `${name}: partition count`);
        assert.equal(result.value.partitionTable.tableFormat, format, `${name}: format`);
      } else {
        assert.equal(failureBody.error.code, oracle.code, `${name}: error code ${JSON.stringify(failureBody)}`);
      }
    };

    // 1) 合法随机布局（可有 app 前置 data，验证按前项结束对齐的正例）。
    const appOffset = chooseAlignedAppOffset(rng, flashSizeBytes, reservedEnd);
    const appSize = rng.int(0x1000, appSizeWindow(flashSizeBytes, appOffset));
    const validPartitions = [{ name: 'factory', type: 'app', subtype: 'factory', offset: appOffset, size: appSize }];
    const lowerBound = Math.max(reservedEnd + 1, appOffset - 0x10000 + 1);
    if (lowerBound <= appOffset && rng.chance(0.6)) {
      const dataEnd = rng.int(lowerBound, appOffset);
      const dataOffset = reservedEnd;
      if (dataEnd > dataOffset) {
        validPartitions.unshift({
          name: 'storage', type: 'data', subtype: rng.pick(['spiffs', 'fat', 'nvs']),
          offset: dataOffset, size: dataEnd - dataOffset,
        });
      }
    }
    await checkCase({ name: 'valid', partitions: validPartitions });

    // 2) 保留区前一字节：即使其他约束都满足也必须拒绝。
    {
      const dataOffset = reservedEnd - 1;
      const dataSize = rng.int(1, 0x1000);
      const minApp = Math.ceil((dataOffset + dataSize) / 0x10000) * 0x10000;
      const appOff = Math.max(minApp, chooseAlignedAppOffset(rng, flashSizeBytes, minApp));
      const size = rng.int(0x1000, appSizeWindow(flashSizeBytes, appOff));
      const partitions = [
        { name: 'edge', type: 'data', subtype: 'nvs', offset: dataOffset, size: dataSize },
        { name: 'factory', type: 'app', subtype: 'factory', offset: appOff, size },
      ];
      await checkCase({ name: 'reserved-minus-one', partitions });
    }

    // 3) 保留区终点（reservedEnd）恰好开始：data 正例必须允许（捕捉 < 写成 <=）。
    {
      const dataOffset = reservedEnd;
      const dataSize = rng.int(1, 0x1000);
      const appOff = Math.ceil((dataOffset + dataSize) / 0x10000) * 0x10000;
      const size = rng.int(0x1000, appSizeWindow(flashSizeBytes, appOff));
      const partitions = [
        { name: 'edge', type: 'data', subtype: 'nvs', offset: dataOffset, size: dataSize },
        { name: 'factory', type: 'app', subtype: 'factory', offset: appOff, size },
      ];
      await checkCase({ name: 'reserved-exact-allowed', partitions });
    }

    // 4) 超出物理容量 1 字节：拒绝。
    {
      const appOff = chooseAlignedAppOffset(rng, flashSizeBytes, reservedEnd);
      const partitions = [{
        name: 'factory', type: 'app', subtype: 'factory', offset: appOff,
        size: flashSizeBytes - appOff + rng.int(1, 0x1000),
      }];
      await checkCase({ name: 'beyond-flash', partitions });
    }

    // 5) 重叠分区：拒绝。
    {
      const baseOff = Math.max(reservedEnd, rng.pick([0x10000, 0x20000, 0x40000, 0x80000]));
      const safeBase = baseOff + 0x10000 <= flashSizeBytes ? baseOff : reservedEnd;
      const firstSize = rng.int(0x2000, 0x4000);
      const secondOffset = safeBase + rng.int(1, firstSize - 1);
      const maxEnd = Math.max(safeBase + firstSize, secondOffset + 0x1000);
      const appOff = Math.ceil(maxEnd / 0x10000) * 0x10000;
      if (appSizeWindow(flashSizeBytes, appOff) >= 0x1000) {
        const partitions = [
          { name: 'd1', type: 'data', subtype: 'nvs', offset: safeBase, size: firstSize },
          { name: 'd2', type: 'data', subtype: 'phy', offset: secondOffset, size: 0x1000 },
          { name: 'factory', type: 'app', subtype: 'factory', offset: appOff, size: 0x1000 },
        ];
        await checkCase({ name: 'overlap', partitions });
      }
    }

    // 6) app 未按 64 KiB 对齐：拒绝。
    {
      const aligned = chooseAlignedAppOffset(rng, flashSizeBytes, reservedEnd);
      const offset = aligned + rng.int(1, 0xfff);
      const size = rng.int(0x100, Math.max(0x100, Math.min(0x1000, flashSizeBytes - offset)));
      const partitions = [{ name: 'factory', type: 'app', subtype: 'factory', offset, size }];
      await checkCase({ name: 'app-unaligned', partitions });
    }

    // 7) 没有 app 分区：拒绝。
    {
      const size = rng.int(1, 0x1000);
      const partitions = [{ name: 'only', type: 'data', subtype: 'spiffs', offset: reservedEnd, size }];
      await checkCase({ name: 'no-app', partitions });
    }

    // 8) 多个 app（espflash 必须唯一）：拒绝且为 ambiguous。
    {
      const firstApp = chooseAlignedAppOffset(rng, flashSizeBytes, reservedEnd);
      const firstSize = rng.int(0x100, 0x1000);
      const secondApp = Math.ceil((firstApp + firstSize) / 0x10000) * 0x10000;
      if (appSizeWindow(flashSizeBytes, secondApp) >= 0x1000) {
        const partitions = [
          { name: 'app0', type: 'app', subtype: 'factory', offset: firstApp, size: firstSize },
          { name: 'app1', type: 'app', subtype: 'ota_0', offset: secondApp, size: 0x1000 },
        ];
        await checkCase({ name: 'multi-app', partitions });
      }
    }

    // 9) 分区表自身落在 flash 之外：拒绝。
    {
      const outsideOffset = flashSizeBytes;
      const partitions = [{ name: 'factory', type: 'app', subtype: 'factory', offset: 0x10000, size: 0x1000 }];
      await checkCase({
        name: 'table-outside', partitions, offset: outsideOffset,
      });
    }
  });
});

/* =====================================================================
 * P5：随机 ELF 映像布局（多段只生成一个镜像；<= 应用分区允许、= 边界允许、+1 拒绝）
 * ===================================================================== */
test('P5 属性：随机 ELF 映像布局、应用分区边界与单一写入计划', async () => {
  await runProperty('P5', async (rng, seed) => {
    const flashSizeBytes = rng.pick([1 * MIB, 2 * MIB, 4 * MIB, 8 * MIB, 16 * MIB]);
    const tableOffset = rng.pick([0x1000, 0x8000, 0x9000, 0x20000]);
    const reservedEnd = tableOffset + 0x1000;
    const appOffset = chooseAlignedAppOffset(rng, flashSizeBytes, Math.max(reservedEnd, 0x10000));
    const partitionSize = rng.int(0x4000, Math.min(0x20000, appSizeWindow(flashSizeBytes, appOffset)));
    const tableFormat = rng.chance(0.5) ? 'csv' : 'bin';
    const elf = buildRandomElf(rng);
    const partitions = [{ name: 'factory', type: 'app', subtype: 'factory', offset: appOffset, size: partitionSize }];

    const runPlan = async ({ name, image }) => {
      const fixture = createEspflashFixture({
        tag: `p5-${seed}-${name}`,
        flashSizeBytes,
        tableOffset,
        partitions,
        tableFormat,
        elfBuffer: elf.buffer,
      });
      const calls = [];
      const runner = createRunner({
        calls,
        fs: fixture.fs,
        handlers: {
          elf2image: ({ args, fs }) => {
            const output = args[args.indexOf('--output') + 1];
            fs.files.set(output, image);
            return { exitCode: 0, stdout: 'elf2image ok\n', stderr: '' };
          },
        },
      });
      const { tool } = createToolFor({ fs: fixture.fs, runner, serviceBundle: createService() });
      const result = await tool.execute({
        action: 'plan', dryRun: true, firmwarePath: fixture.elfPath, timeoutMs: 5000,
      }, { scope: SCOPE });
      return { result, calls };
    };

    // 随机变长镜像 <= 分区大小：允许，且只产生单一完整应用镜像写入项。
    const fitSize = rng.int(1, partitionSize);
    const fitImage = Buffer.concat([Buffer.from([0xe9]), rng.bytes(fitSize - 1)]);
    {
      const { result, calls } = await runPlan({ name: 'fit', image: fitImage });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.format, 'elf');
      assert.equal(result.imageSize, fitSize);
      assert.equal(result.offset, `0x${appOffset.toString(16)}`);
      assert.equal(result.writes.length, 1, 'multi-segment ELF must still plan one full app image write');
      assert.equal(result.writes[0].offset, `0x${appOffset.toString(16)}`);
      assert.equal(result.writes[0].size, fitSize);
      assert.equal(result.writes[0].sha256, sha256Hex(fitImage));
      assert.equal(calls.filter((entry) => entry.sub === 'elf2image').length, 1);
      assert.equal(calls.some((entry) => entry.sub === 'write_flash'), false);
    }

    // 恰好等于应用分区大小：边界允许（捕捉 > 写成 >=）。
    {
      const exactImage = Buffer.concat([Buffer.from([0xe9]), rng.bytes(partitionSize - 1)]);
      const { result } = await runPlan({ name: 'exact-fit', image: exactImage });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.imageSize, partitionSize);
      assert.equal(result.writes[0].size, partitionSize);
    }

    // 应用分区大小 + 1..N：拒绝 image-too-large。
    {
      const oversized = Buffer.concat([
        Buffer.from([0xe9]),
        rng.bytes(partitionSize + rng.int(1, 0x1000) - 1),
      ]);
      const { result, calls } = await runPlan({ name: 'oversized', image: oversized });
      assert.equal(result.ok, false, JSON.stringify(result));
      assert.equal(result.error.code, 'flash/image-too-large');
      assert.equal(result.executed, false);
      assert.equal(calls.some((entry) => entry.sub === 'write_flash'), false);
    }
  });
});

/* =====================================================================
 * P6：BIN 写入范围与物理容量边界（精确末尾允许、+1 拒绝、容量未知/回退拒绝）
 * ===================================================================== */
function createBinTool({ image, handlers }) {
  const calls = [];
  const runner = createRunner({ calls, handlers });
  const fs = createFakeFs({ 'C:/fw/app.bin': image });
  const serviceBundle = createService();
  const { tool } = createToolFor({ fs, runner, serviceBundle });
  return { tool, calls };
}

async function flashBin(tool, offsetText) {
  return tool.execute({
    action: 'flash',
    devSessionId: 'session-1',
    firmwarePath: 'C:/fw/app.bin',
    offset: offsetText,
    timeoutMs: 5000,
  }, { scope: SCOPE });
}

test('P6 属性：随机 BIN 写入范围/物理容量边界（精确末尾允许、越界/未知拒绝）', async () => {
  await runProperty('P6', async (rng, seed, caseIndex) => {
    const kind = scenarioForCase('P6', caseIndex);
    const capacity = rng.pick(CAPACITY_SIZES);

    if (kind === 'exact-end' || kind === 'in-bounds-fallback') {
      const imageSize = rng.int(1, 4096);
      const offset = kind === 'exact-end'
        ? capacity - imageSize
        : rng.int(0, capacity - imageSize);
      const offsetText = `0x${offset.toString(16)}`;
      const image = rng.bytes(imageSize);
      const mac = randomMac(rng, 6);
      const upper = rng.chance(0.5);
      const chip = rng.pick(CHIPS);
      const direct = kind === 'exact-end' ? rng.chance(0.5) : false;
      const handlers = direct
        ? {
          chip_id: {
            exitCode: 0,
            stdout: [...noiseLines(rng), chipLine(rng, chip), macLine(rng, 'MAC', mac, upper), capacityLine(rng, capacity)].join('\n') + '\n',
            stderr: '',
          },
        }
        : {
          chip_id: {
            exitCode: 0,
            stdout: [...noiseLines(rng), chipLine(rng, chip), macLine(rng, 'MAC', mac, upper)].join('\n') + '\n',
            stderr: '',
          },
          flash_id: {
            exitCode: 0,
            stdout: [...noiseLines(rng), chipLine(rng, chip), macLine(rng, 'MAC', mac, upper), capacityLine(rng, capacity)].join('\n') + '\n',
            stderr: '',
          },
        };
      const { tool, calls } = createBinTool({ image, handlers });
      const result = await flashBin(tool, offsetText);
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.executed, true);
      assert.equal(result.verification, 'passed');
      const expectedSubs = direct ? ['chip_id', 'write_flash'] : ['chip_id', 'flash_id', 'write_flash'];
      assert.deepEqual(calls.map((entry) => entry.sub), expectedSubs);
      const write = calls.find((entry) => entry.sub === 'write_flash');
      assert.ok(write, 'write_flash must run for in-range image');
      assert.equal(write.args[write.args.indexOf('write_flash') + 1], offsetText);
      return;
    }

    if (kind === 'overflow') {
      const imageSize = rng.int(1, 4096);
      const delta = rng.int(1, 0x1000);
      const offset = capacity - imageSize + delta;
      assert.ok(offset + imageSize > capacity);
      const offsetText = `0x${offset.toString(16)}`;
      const image = rng.bytes(imageSize);
      const mac = randomMac(rng, 6);
      const chip = rng.pick(CHIPS);
      const handlers = {
        chip_id: {
          exitCode: 0,
          stdout: [...noiseLines(rng), chipLine(rng, chip), macLine(rng, 'MAC', mac, false), capacityLine(rng, capacity)].join('\n') + '\n',
          stderr: '',
        },
        write_flash: { exitCode: 0, stdout: 'Wrote\nHash of data verified.\n', stderr: '' },
      };
      const { tool, calls } = createBinTool({ image, handlers });
      const result = await flashBin(tool, offsetText);
      assert.equal(result.ok, false, JSON.stringify(result));
      assert.equal(result.error.code, 'flash/image-too-large');
      assert.equal(result.error.details.reason, 'write-range-exceeds-detected-capacity');
      assert.equal(result.error.details.offset, offsetText);
      assert.equal(result.error.details.offsetBytes, offset);
      assert.equal(result.error.details.size, imageSize);
      assert.equal(result.error.details.flashSizeBytes, capacity);
      assert.equal(result.executed, false);
      assert.equal(result.outcome, 'not-executed');
      assert.equal(calls.some((entry) => entry.sub === 'write_flash'), false);
      assert.deepEqual(calls.map((entry) => entry.sub), ['chip_id']);
      return;
    }

    // unknown-capacity：chip_id 无容量 -> flash_id 返回 unknown 或也没有容量；必须 capacity-unknown。
    {
      const imageSize = rng.int(1, 2048);
      const offset = rng.int(0, 0x10000);
      const offsetText = `0x${offset.toString(16)}`;
      const image = rng.bytes(imageSize);
      const mac = randomMac(rng, 6);
      const chip = rng.pick(CHIPS);
      const flashIdOutput = rng.chance(0.5)
        ? [...noiseLines(rng), chipLine(rng, chip), macLine(rng, 'MAC', mac, false), capacityLine(rng, 0, { unknown: true })].join('\n') + '\n'
        : [...noiseLines(rng), chipLine(rng, chip), macLine(rng, 'MAC', mac, false)].join('\n') + '\n';
      const handlers = {
        chip_id: {
          exitCode: 0,
          stdout: [...noiseLines(rng), chipLine(rng, chip), macLine(rng, 'MAC', mac, false)].join('\n') + '\n',
          stderr: '',
        },
        flash_id: { exitCode: 0, stdout: flashIdOutput, stderr: '' },
        write_flash: { exitCode: 0, stdout: 'Wrote\nHash of data verified.\n', stderr: '' },
      };
      const { tool, calls } = createBinTool({ image, handlers });
      const result = await flashBin(tool, offsetText);
      assert.equal(result.ok, false, JSON.stringify(result));
      assert.equal(result.error.code, 'flash/capacity-unknown', JSON.stringify(result));
      assert.equal(result.error.details.reason, 'flash-capacity-not-reported');
      assert.equal(result.error.details.probe.flashSize, null);
      assert.equal(result.executed, false);
      assert.equal(result.outcome, 'not-executed');
      assert.equal(calls.some((entry) => entry.sub === 'write_flash'), false);
      assert.deepEqual(calls.map((entry) => entry.sub), ['chip_id', 'flash_id']);
    }
  });
});

/* =====================================================================
 * P7：容量/身份探测失败模式（冲突/MAC 末字节/EUI64 截断/缺字段/超时）
 * ===================================================================== */
test('P7 属性：随机探测身份冲突、缺失与超时均拒绝写入（零 write_flash）', async () => {
  await runProperty('P7', async (rng, seed, caseIndex) => {
    const kind = scenarioForCase('P7', caseIndex);
    const imageSize = rng.int(1, 2048);
    const offset = rng.int(0, 0x10000);
    const offsetText = `0x${offset.toString(16)}`;
    const image = rng.bytes(imageSize);
    const chip = rng.pick(CHIPS);
    const otherChip = rng.pick(CHIPS.filter((name) => name !== chip));
    const mac = randomMac(rng, 6);
    const eui64 = randomMac(rng, 8);
    const baseMac = randomMac(rng, 6);
    const upper = rng.chance(0.5);
    const handlers = {};
    let expectedCode = null;
    let expectedReason = null;
    let expectedConflicts = null;

    if (kind === 'mac6-conflict') {
      const swapped = mac.split(':');
      swapped[rng.int(0, 5)] = rng.int(0, 255).toString(16).padStart(2, '0');
      handlers.chip_id = {
        exitCode: 0,
        stdout: [...noiseLines(rng), chipLine(rng, chip), macLine(rng, 'MAC', mac, upper)].join('\n') + '\n',
        stderr: '',
      };
      handlers.flash_id = {
        exitCode: 0,
        stdout: [...noiseLines(rng), chipLine(rng, chip), macLine(rng, 'MAC', swapped.join(':'), upper), capacityLine(rng, 4 * MIB)].join('\n') + '\n',
        stderr: '',
      };
      expectedCode = 'flash/probe-identity-conflict';
      expectedReason = 'probe-target-identity-conflict';
      expectedConflicts = ['mac'];
    } else if (kind === 'eui64-tail-conflict') {
      // 仅末字节不同：前 6 字节相同。截短前 6 字节的实现会误放行，这里必须拒绝。
      const prefix = eui64.split(':').slice(0, 7).join(':');
      const swappedTail = `${prefix}:${rng.int(0, 255).toString(16).padStart(2, '0')}`;
      assert.notEqual(swappedTail, eui64);
      handlers.chip_id = {
        exitCode: 0,
        stdout: [...noiseLines(rng), chipLine(rng, chip), macLine(rng, 'MAC', eui64, upper)].join('\n') + '\n',
        stderr: '',
      };
      handlers.flash_id = {
        exitCode: 0,
        stdout: [...noiseLines(rng), chipLine(rng, chip), macLine(rng, 'MAC', swappedTail, upper), capacityLine(rng, 8 * MIB)].join('\n') + '\n',
        stderr: '',
      };
      expectedCode = 'flash/probe-identity-conflict';
      expectedReason = 'probe-target-identity-conflict';
      expectedConflicts = ['mac'];
    } else if (kind === 'base-mac-conflict') {
      const swappedBase = baseMac.split(':');
      swappedBase[5] = rng.int(0, 255).toString(16).padStart(2, '0');
      handlers.chip_id = {
        exitCode: 0,
        stdout: [...noiseLines(rng), chipLine(rng, chip), macLine(rng, 'MAC', mac, upper), macLine(rng, 'BASE MAC', baseMac, upper)].join('\n') + '\n',
        stderr: '',
      };
      handlers.flash_id = {
        exitCode: 0,
        stdout: [...noiseLines(rng), chipLine(rng, chip), macLine(rng, 'MAC', mac, upper), macLine(rng, 'BASE MAC', swappedBase.join(':'), upper), capacityLine(rng, 4 * MIB)].join('\n') + '\n',
        stderr: '',
      };
      expectedCode = 'flash/probe-identity-conflict';
      expectedReason = 'probe-target-identity-conflict';
      expectedConflicts = ['base-mac'];
    } else if (kind === 'chip-conflict') {
      handlers.chip_id = {
        exitCode: 0,
        stdout: [...noiseLines(rng), chipLine(rng, chip), macLine(rng, 'MAC', mac, upper)].join('\n') + '\n',
        stderr: '',
      };
      handlers.flash_id = {
        exitCode: 0,
        stdout: [...noiseLines(rng), chipLine(rng, otherChip), macLine(rng, 'MAC', mac, upper), capacityLine(rng, 4 * MIB)].join('\n') + '\n',
        stderr: '',
      };
      expectedCode = 'flash/probe-identity-conflict';
      expectedReason = 'probe-target-identity-conflict';
      expectedConflicts = ['chip'];
    } else if (kind === 'missing-second-identity') {
      handlers.chip_id = {
        exitCode: 0,
        stdout: [...noiseLines(rng), chipLine(rng, chip), macLine(rng, 'MAC', mac, upper)].join('\n') + '\n',
        stderr: '',
      };
      handlers.flash_id = {
        exitCode: 0,
        stdout: `${capacityLine(rng, 4 * MIB)}\n`,
        stderr: '',
      };
      expectedCode = 'flash/capacity-unverified';
      expectedReason = 'flash-capacity-identity-unverified';
    } else if (kind === 'missing-second-base-mac') {
      handlers.chip_id = {
        exitCode: 0,
        stdout: [...noiseLines(rng), chipLine(rng, chip), macLine(rng, 'MAC', mac, upper), macLine(rng, 'BASE MAC', baseMac, upper)].join('\n') + '\n',
        stderr: '',
      };
      handlers.flash_id = {
        exitCode: 0,
        stdout: [...noiseLines(rng), chipLine(rng, chip), macLine(rng, 'MAC', mac, upper), capacityLine(rng, 4 * MIB)].join('\n') + '\n',
        stderr: '',
      };
      expectedCode = 'flash/capacity-unverified';
      expectedReason = 'flash-capacity-identity-unverified';
    } else if (kind === 'flash-id-timeout') {
      handlers.chip_id = {
        exitCode: 0,
        stdout: [...noiseLines(rng), chipLine(rng, chip), macLine(rng, 'MAC', mac, upper)].join('\n') + '\n',
        stderr: '',
      };
      handlers.flash_id = {
        exitCode: null,
        timedOut: true,
        stdout: [...noiseLines(rng), chipLine(rng, chip), macLine(rng, 'MAC', mac, upper), capacityLine(rng, 8 * MIB)].join('\n') + '\n',
        stderr: '',
      };
      expectedCode = 'flash/capacity-unverified';
      expectedReason = 'flash-capacity-probe-incomplete';
    } else if (kind === 'missing-first-chip') {
      handlers.chip_id = {
        exitCode: 0,
        stdout: [...noiseLines(rng), macLine(rng, 'MAC', mac, upper)].join('\n') + '\n',
        stderr: '',
      };
      handlers.flash_id = {
        exitCode: 0,
        stdout: [...noiseLines(rng), chipLine(rng, chip), macLine(rng, 'MAC', mac, upper), capacityLine(rng, 4 * MIB)].join('\n') + '\n',
        stderr: '',
      };
      expectedCode = 'flash/capacity-unverified';
      expectedReason = 'flash-capacity-identity-unverified';
    }
    handlers.write_flash = { exitCode: 0, stdout: 'Wrote\nHash of data verified.\n', stderr: '' };

    const { tool, calls } = createBinTool({ image, handlers });
    const result = await flashBin(tool, offsetText);
    assert.equal(result.ok, false, `${kind}: ${JSON.stringify(result)}`);
    assert.equal(result.error.code, expectedCode, `${kind}: ${JSON.stringify(result)}`);
    if (expectedReason !== null) {
      assert.equal(result.error.details.reason, expectedReason, `${kind}: reason`);
    }
    if (expectedConflicts !== null) {
      assert.deepEqual(result.error.details.conflicts, expectedConflicts, `${kind}: conflicts`);
    }
    assert.equal(result.executed, false, `${kind}: executed`);
    assert.equal(result.outcome, 'not-executed', `${kind}: outcome`);
    assert.equal(calls.some((entry) => entry.sub === 'write_flash'), false, `${kind}: write_flash must not start`);
    assert.deepEqual(calls.map((entry) => entry.sub), ['chip_id', 'flash_id'], `${kind}: calls`);
    if (kind === 'flash-id-timeout') {
      assert.equal(result.error.details.probe.timedOut, true);
      assert.equal(result.error.details.probe.partial, true);
      assert.equal(result.error.details.probe.capacityVerified, false);
      // 单独 probe 可展示 partial 证据，但必须标明不可写入。
      const probeRunner = createRunner({ handlers });
      const probeFs = createFakeFs();
      const probeService = createService();
      const { tool: probeTool } = createToolFor({ fs: probeFs, runner: probeRunner, serviceBundle: probeService });
      const probe = await probeTool.execute({
        action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
      }, { scope: SCOPE });
      assert.equal(probe.ok, true, JSON.stringify(probe));
      assert.equal(probe.partial, true);
      assert.equal(probe.timedOut, true);
      assert.equal(probe.capacityVerified, false);
      assert.equal(probe.usableForWrite, false);
    }
  });
});

/* =====================================================================
 * P8：换板身份与同板正例（服务绑定/代次变化零写入；同板随机身份允许）
 * ===================================================================== */
test('P8 属性：换板时机拒绝零写入与同板正例（含 EUI64/BASE MAC 与容量回退）', async () => {
  await runProperty('P8', async (rng, seed, caseIndex) => {
    const kind = scenarioForCase('P8', caseIndex);
    const capacity = rng.pick(CAPACITY_SIZES.slice(1));
    const imageSize = rng.int(1, 2048);
    const offset = rng.int(0, Math.max(0, capacity - imageSize));
    const offsetText = `0x${offset.toString(16)}`;
    const image = rng.bytes(imageSize);
    const chip = rng.pick(CHIPS);
    const useEui64 = rng.chance(0.5) || chip === 'ESP32-C6';
    const mac = useEui64 ? randomMac(rng, 8) : randomMac(rng, 6);
    const baseMac = useEui64 ? mac : randomMac(rng, 6);
    const upperFirst = rng.chance(0.5);
    const upperSecond = rng.chance(0.5);
    const serviceBundle = createService();
    const calls = [];
    const chipIdOutput = [
      ...noiseLines(rng),
      chipLine(rng, chip),
      macLine(rng, 'MAC', mac, upperFirst),
      ...(useEui64 ? [macLine(rng, 'BASE MAC', baseMac, upperFirst)] : []),
    ].join('\n') + '\n';
    const flashIdOutput = [
      ...noiseLines(rng),
      chipLine(rng, chip, 'is'),
      macLine(rng, 'MAC', mac, upperSecond),
      ...(useEui64 ? [macLine(rng, 'BASE MAC', baseMac, upperSecond)] : []),
      capacityLine(rng, capacity),
    ].join('\n') + '\n';
    const handlers = {
      chip_id: () => {
        if (kind === 'swap-during-chip-id') serviceBundle.swapDevice({
          stableId: `swapped-${seed}-a`,
          targetDeviceId: `swapped-board-${seed}-a`,
          generation: serviceBundle.service.operationBindingOf('session-1', { scope: SCOPE })?.generation + 1 ?? 2,
        });
        return { exitCode: 0, stdout: chipIdOutput, stderr: '' };
      },
      flash_id: () => {
        if (kind === 'swap-during-flash-id') serviceBundle.swapDevice({
          stableId: `swapped-${seed}-b`,
          targetDeviceId: `swapped-board-${seed}-b`,
          generation: serviceBundle.service.operationBindingOf('session-1', { scope: SCOPE })?.generation + 1 ?? 2,
        });
        return { exitCode: 0, stdout: flashIdOutput, stderr: '' };
      },
      write_flash: { exitCode: 0, stdout: 'Wrote\nHash of data verified.\n', stderr: '' },
    };
    const runner = createRunner({ calls, handlers });
    const fs = createFakeFs({ 'C:/fw/app.bin': image });
    const { tool } = createToolFor({ fs, runner, serviceBundle });
    const result = await flashBin(tool, offsetText);

    if (kind === 'same-board-positive') {
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.executed, true);
      assert.equal(result.verification, 'passed');
      assert.deepEqual(calls.map((entry) => entry.sub), ['chip_id', 'flash_id', 'write_flash']);
      const write = calls.find((entry) => entry.sub === 'write_flash');
      assert.equal(write.args[write.args.indexOf('write_flash') + 1], offsetText);
      return;
    }
    assert.equal(result.ok, false, `${kind}: ${JSON.stringify(result)}`);
    assert.equal(calls.some((entry) => entry.sub === 'write_flash'), false, `${kind}: zero write_flash`);
    if (kind === 'swap-during-chip-id') {
      assert.equal(result.error.code, 'device/stale', JSON.stringify(result));
      assert.equal(result.error.details.reason, 'target-mismatch');
      assert.equal(result.executed, false);
      assert.deepEqual(calls.map((entry) => entry.sub), ['chip_id'], '换板后不得继续发 flash_id');
    } else {
      // flash_id 前复核通过后换板：两个只读探测已执行，但写入前锁/身份重验必须拦下。
      assert.equal(result.error.code, 'outcome_unknown', JSON.stringify(result));
      assert.deepEqual(calls.map((entry) => entry.sub), ['chip_id', 'flash_id']);
    }
  });
});

/* =====================================================================
 * P9：容量解析性质（单位/小数/空格/前缀合法；未知与非法绝不猜测）
 * ===================================================================== */
test('P9 属性：容量文本解析按二进制单位换算，未知/非法返回 null 不猜容量', async () => {
  await runProperty('P9', async (rng) => {
    const units = [
      ['KiB', KIB], ['KB', KIB], ['K', KIB],
      ['MiB', MIB], ['MB', MIB], ['M', MIB],
      ['GiB', 1024 ** 3], ['GB', 1024 ** 3], ['G', 1024 ** 3],
    ];
    for (const [unit, factor] of units) {
      const integer = rng.int(1, rng.chance(0.3) ? 32 : 8);
      const useDecimal = rng.chance(0.25);
      const value = useDecimal ? `${integer}.${rng.int(1, 9)}` : String(integer);
      const cased = rng.chance(0.5) ? unit.toUpperCase() : unit.toLowerCase();
      const spaced = rng.chance(0.5) ? `${value} ${cased}` : `${value}${cased}`;
      const prefixed = rng.pick([
        spaced,
        `Detected flash size: ${spaced}`,
        `Flash memory size: ${spaced} (64 Mbit)`,
        `noise prefix ${spaced} trailing noise`,
      ]);
      const expected = Math.round(Number.parseFloat(value) * factor);
      const parsed = parseFlashCapacityBytes(prefixed);
      assert.equal(parsed, expected, `capacity text ${JSON.stringify(prefixed)}`);
    }
    const invalidInputs = [
      '', '   ', 'unknown', 'detect', 'none', 'n/a', 'N/A', '0MB', '0 KB', '0GiB',
      'MB', 'KB', '4', '4XB', 'four MB', '0x400000', 'InfinityMB', 'NaN MiB',
      null, undefined, 4 * MIB, {},
    ];
    for (const invalid of invalidInputs) {
      assert.equal(parseFlashCapacityBytes(invalid), null, `must not guess capacity for ${JSON.stringify(invalid)}`);
    }
  });
});

/* =====================================================================
 * P10：ELF 声明容量与探测物理容量（冲突拒绝、一致允许）
 * ===================================================================== */
test('P10 属性：ELF 声明容量与探测物理容量冲突拒绝、一致允许', async () => {
  await runProperty('P10', async (rng, seed, caseIndex) => {
    const declared = rng.pick([1 * MIB, 2 * MIB, 4 * MIB, 8 * MIB, 16 * MIB]);
    const conflict = scenarioForCase('P10', caseIndex) === 'capacity-conflict';
    const detected = conflict
      ? rng.pick(CAPACITY_SIZES.filter((size) => size !== declared))
      : declared;
    if (conflict) assert.notEqual(detected, declared);
    const tableOffset = rng.pick([0x1000, 0x8000, 0x9000, 0x20000]);
    const reservedEnd = tableOffset + 0x1000;
    const appOffset = chooseAlignedAppOffset(rng, declared, Math.max(reservedEnd, 0x10000));
    const partitionSize = rng.int(0x1000, Math.min(0x10000, appSizeWindow(declared, appOffset)));
    const imageSize = rng.int(1, partitionSize);
    const image = Buffer.concat([Buffer.from([0xe9]), rng.bytes(imageSize - 1)]);
    const fixture = createEspflashFixture({
      tag: `p10-${seed}`,
      flashSizeBytes: declared,
      tableOffset,
      partitions: [{ name: 'factory', type: 'app', subtype: 'factory', offset: appOffset, size: partitionSize }],
      tableFormat: rng.chance(0.5) ? 'csv' : 'bin',
      elfBuffer: buildRandomElf(rng).buffer,
    });
    const calls = [];
    const mac = randomMac(rng, 6);
    const upper = rng.chance(0.5);
    const runner = createRunner({
      calls,
      fs: fixture.fs,
      handlers: {
        chip_id: {
          exitCode: 0,
          stdout: [...noiseLines(rng), chipLine(rng, 'ESP32-S3'), macLine(rng, 'MAC', mac, upper), capacityLine(rng, detected)].join('\n') + '\n',
          stderr: '',
        },
        elf2image: ({ args, fs }) => {
          const output = args[args.indexOf('--output') + 1];
          fs.files.set(output, image);
          return { exitCode: 0, stdout: 'elf2image ok\n', stderr: '' };
        },
        write_flash: { exitCode: 0, stdout: 'Wrote\nHash of data verified.\n', stderr: '' },
      },
    });
    const { tool } = createToolFor({ fs: fixture.fs, runner, serviceBundle: createService() });
    const result = await tool.execute({
      action: 'flash',
      devSessionId: 'session-1',
      firmwarePath: fixture.elfPath,
      timeoutMs: 5000,
    }, { scope: SCOPE });

    if (conflict) {
      assert.equal(result.ok, false, JSON.stringify(result));
      assert.equal(result.error.code, 'flash/capacity-conflict', JSON.stringify(result));
      assert.equal(result.error.details.reason, 'declared-flash-size-conflicts-with-detected');
      assert.equal(result.error.details.declaredFlashSizeBytes, declared);
      assert.equal(result.error.details.detectedFlashSizeBytes, detected);
      assert.equal(result.executed, false);
      assert.equal(result.outcome, 'not-executed');
      assert.equal(calls.some((entry) => entry.sub === 'write_flash'), false);
      assert.deepEqual(calls.map((entry) => entry.sub), ['elf2image', 'chip_id']);
      return;
    }
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.executed, true);
    assert.equal(result.verification, 'passed');
    assert.equal(result.offset, `0x${appOffset.toString(16)}`);
    assert.equal(result.fingerprint.imageSize, imageSize);
    assert.deepEqual(calls.map((entry) => entry.sub), ['elf2image', 'chip_id', 'write_flash']);
    const write = calls.find((entry) => entry.sub === 'write_flash');
    assert.equal(write.args[write.args.indexOf('write_flash') + 1], `0x${appOffset.toString(16)}`);
  });
});

/* =====================================================================
 * Replay 元测试：使用子进程按失败信息中的环境变量重放，断言执行同一场景
 * ===================================================================== */
const TEST_FILE = fileURLToPath(import.meta.url);
const RUN_REPLAY_META_TESTS = SEED_OVERRIDE === null && CASE_INDEX_OVERRIDE === null && PROPERTY_ID_OVERRIDE === null;

function registerReplayMetaTest(name, body) {
  if (RUN_REPLAY_META_TESTS) test(name, body);
}

function runReplaySubprocess(envOverrides, testPattern = null, testSkipPattern = null) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.toUpperCase().startsWith('FLASH_PROPERTY_')) env[key] = value;
  }
  Object.assign(env, envOverrides);
  const args = ['--test', '--test-isolation=none'];
  if (testPattern !== null) args.push(`--test-name-pattern=${testPattern}`);
  if (testSkipPattern !== null) args.push(`--test-skip-pattern=${testSkipPattern}`);
  args.push(TEST_FILE);
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', env, timeout: 120000 });
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  return { result, output };
}

function traceLines(output) {
  return output.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('FLASH_PROPERTY_TRACE '));
}

function hasTraceLine(output, expected) {
  return traceLines(output).includes(expected);
}

registerReplayMetaTest('M1 replay 元测试：P7 index=1 seed=1749384221 重放保持 eui64-tail-conflict', () => {
  const fixedSeeds = fixedSeedsFor('P7');
  assert.equal(fixedSeeds[1], 1749384221);
  const replayFailure = formatReplayFailure('P7', 1749384221, 1, 24, 'boom');
  assert.match(replayFailure, /\[P7\] seed=1749384221 caseIndex=1/);
  assert.match(
    replayFailure,
    /replay: FLASH_PROPERTY_ID=P7 FLASH_PROPERTY_SEED=1749384221 FLASH_PROPERTY_CASE_INDEX=1 node --test --test-isolation=none test\/flash-property\.test\.mjs/,
  );

  const explicit = runReplaySubprocess({
    [PROPERTY_ID_ENV]: 'P7',
    [SEED_ENV]: '1749384221',
    [CASE_INDEX_ENV]: '1',
    [TRACE_ENV]: '1',
  }, '^P7[^0-9]');
  assert.equal(explicit.result.status, 0, explicit.output);
  const expected = 'FLASH_PROPERTY_TRACE property=P7 seed=1749384221 caseIndex=1 scenario=eui64-tail-conflict';
  assert.ok(hasTraceLine(explicit.output, expected), `missing trace: ${expected}\n${explicit.output}`);
  assert.equal(
    hasTraceLine(explicit.output, 'FLASH_PROPERTY_TRACE property=P7 seed=1749384221 caseIndex=0 scenario=mac6-conflict'),
    false,
    explicit.output,
  );

  const lookedUp = runReplaySubprocess({
    [PROPERTY_ID_ENV]: 'P7',
    [SEED_ENV]: '1749384221',
    [TRACE_ENV]: '1',
  }, '^P7[^0-9]');
  assert.equal(lookedUp.result.status, 0, lookedUp.output);
  assert.ok(hasTraceLine(lookedUp.output, expected), `missing derived-index trace: ${expected}\n${lookedUp.output}`);
});

registerReplayMetaTest('M2 replay 元测试：P10 index 奇偶与种子绑定（index=1 重放保持 capacity-match）', () => {
  const fixedSeeds = fixedSeedsFor('P10');
  assert.equal(fixedSeeds[0], 3152512220);
  assert.equal(fixedSeeds[1], 2540824003);
  assert.equal(scenarioForCase('P10', 0), 'capacity-conflict');
  assert.equal(scenarioForCase('P10', 1), 'capacity-match');

  const even = runReplaySubprocess({
    [PROPERTY_ID_ENV]: 'P10',
    [SEED_ENV]: '3152512220',
    [CASE_INDEX_ENV]: '0',
    [TRACE_ENV]: '1',
  }, '^P10[^0-9]');
  assert.equal(even.result.status, 0, even.output);
  const evenExpected = 'FLASH_PROPERTY_TRACE property=P10 seed=3152512220 caseIndex=0 scenario=capacity-conflict';
  assert.ok(hasTraceLine(even.output, evenExpected), `missing trace: ${evenExpected}\n${even.output}`);

  const odd = runReplaySubprocess({
    [PROPERTY_ID_ENV]: 'P10',
    [SEED_ENV]: '2540824003',
    [CASE_INDEX_ENV]: '1',
    [TRACE_ENV]: '1',
  }, '^P10[^0-9]');
  assert.equal(odd.result.status, 0, odd.output);
  const oddExpected = 'FLASH_PROPERTY_TRACE property=P10 seed=2540824003 caseIndex=1 scenario=capacity-match';
  assert.ok(hasTraceLine(odd.output, oddExpected), `missing trace: ${oddExpected}\n${odd.output}`);
  assert.equal(
    hasTraceLine(odd.output, 'FLASH_PROPERTY_TRACE property=P10 seed=2540824003 caseIndex=0 scenario=capacity-conflict'),
    false,
    odd.output,
  );
});

registerReplayMetaTest('M3 replay 元测试：P1 真实样本先验仅绑定 caseIndex=0，重放语义与默认一致', () => {
  const fixedSeeds = fixedSeedsFor('P1');
  assert.equal(fixedSeeds[0], 3199544134);
  assert.equal(fixedSeeds[1], 567716011);

  const zero = runReplaySubprocess({
    [PROPERTY_ID_ENV]: 'P1',
    [SEED_ENV]: '3199544134',
    [CASE_INDEX_ENV]: '0',
    [TRACE_ENV]: '1',
  }, '^P1[^0-9]');
  assert.equal(zero.result.status, 0, zero.output);
  assert.ok(
    hasTraceLine(zero.output, 'FLASH_PROPERTY_TRACE property=P1 seed=3199544134 caseIndex=0 scenario=real-sample-precheck'),
    zero.output,
  );

  const one = runReplaySubprocess({
    [PROPERTY_ID_ENV]: 'P1',
    [SEED_ENV]: '567716011',
    [CASE_INDEX_ENV]: '1',
    [TRACE_ENV]: '1',
  }, '^P1[^0-9]');
  assert.equal(one.result.status, 0, one.output);
  assert.ok(
    hasTraceLine(one.output, 'FLASH_PROPERTY_TRACE property=P1 seed=567716011 caseIndex=1 scenario=random'),
    one.output,
  );
  assert.equal(
    hasTraceLine(one.output, 'FLASH_PROPERTY_TRACE property=P1 seed=567716011 caseIndex=1 scenario=real-sample-precheck'),
    false,
    one.output,
  );
  assert.equal(
    hasTraceLine(one.output, 'FLASH_PROPERTY_TRACE property=P1 seed=567716011 caseIndex=0 scenario=real-sample-precheck'),
    false,
    one.output,
  );
});

registerReplayMetaTest('M4 replay 元测试：seed 不在该性质固定种子表内时明确报错而非静默换场景', () => {
  const mismatch = runReplaySubprocess({
    [PROPERTY_ID_ENV]: 'P7',
    [SEED_ENV]: '2540824003',
    [CASE_INDEX_ENV]: '1',
    [TRACE_ENV]: '1',
  }, '^P7[^0-9]');
  assert.notEqual(mismatch.result.status, 0, mismatch.output);
  assert.match(mismatch.output, /not in .*fixed seed table|不在该性质固定种子表/);
  assert.match(mismatch.output, /FLASH_PROPERTY_SEED=2540824003/);
  assert.match(mismatch.output, /FLASH_PROPERTY_CASE_INDEX=1/);
  assert.throws(() => resolveReplayCase('P7', 2540824003, null), /not in .*fixed seed table/);
  assert.throws(() => resolveReplayCase('P7', 1749384221, 24), /超出固定种子表范围/);
  assert.deepEqual(resolveReplayCase('P7', 1749384221, null), { seed: 1749384221, caseIndex: 1 });
  assert.throws(() => findUniqueSeedReplay(123456), /不在任何性质|no matching/);
  assert.throws(
    () => findUniqueSeedReplay(7, [
      { propertyId: 'P7', seeds: [1, 7] },
      { propertyId: 'P10', seeds: [7] },
    ]),
    /不唯一|ambiguous/,
  );
  assert.deepEqual(findUniqueSeedReplay(1749384221), { propertyId: 'P7', seed: 1749384221, caseIndex: 1 });
});

registerReplayMetaTest('M5 replay 元测试：旧单 seed 命令唯一分发 P7 index=1 且只执行该场景', () => {
  const legacy = runReplaySubprocess({
    [SEED_ENV]: '1749384221',
    [TRACE_ENV]: '1',
  });
  assert.equal(legacy.result.status, 0, legacy.output);
  assert.deepEqual(
    traceLines(legacy.output),
    ['FLASH_PROPERTY_TRACE property=P7 seed=1749384221 caseIndex=1 scenario=eui64-tail-conflict'],
    legacy.output,
  );
  assert.equal(
    hasTraceLine(legacy.output, 'FLASH_PROPERTY_TRACE property=P7 seed=1749384221 caseIndex=0 scenario=mac6-conflict'),
    false,
    legacy.output,
  );
});

registerReplayMetaTest('M6 replay 元测试：显式重放被 --test-name-pattern 排除时明确失败（0 场景不得通过）', () => {
  const conflict = runReplaySubprocess({
    [PROPERTY_ID_ENV]: 'P7',
    [SEED_ENV]: '1749384221',
    [CASE_INDEX_ENV]: '1',
    [TRACE_ENV]: '1',
  }, '^P6');
  assert.notEqual(conflict.result.status, 0, conflict.output);
  assert.deepEqual(traceLines(conflict.output), [], conflict.output);
  assert.match(conflict.output, /显式重放目标未执行|target replay case did not run/);
  assert.match(conflict.output, /FLASH_PROPERTY_ID=P7/);
  assert.match(conflict.output, /FLASH_PROPERTY_SEED=1749384221/);
  assert.match(conflict.output, /FLASH_PROPERTY_CASE_INDEX=1/);
});

registerReplayMetaTest('M7 replay 元测试：越界 caseIndex 在测试筛选前明确失败', () => {
  const outOfRange = runReplaySubprocess({
    [PROPERTY_ID_ENV]: 'P7',
    [SEED_ENV]: '1749384221',
    [CASE_INDEX_ENV]: '24',
    [TRACE_ENV]: '1',
  }, '^P6');
  assert.notEqual(outOfRange.result.status, 0, outOfRange.output);
  assert.deepEqual(traceLines(outOfRange.output), [], outOfRange.output);
  assert.match(outOfRange.output, /FLASH_PROPERTY_CASE_INDEX=24/);
  assert.match(outOfRange.output, /超出固定种子表范围|out of range/);
  assert.match(outOfRange.output, /FLASH_PROPERTY_ID=P7/);
  assert.match(outOfRange.output, /FLASH_PROPERTY_SEED=1749384221/);
});

registerReplayMetaTest('M8 replay 元测试：正常匹配 --test-name-pattern 正例执行目标场景', () => {
  const matched = runReplaySubprocess({
    [PROPERTY_ID_ENV]: 'P7',
    [SEED_ENV]: '1749384221',
    [CASE_INDEX_ENV]: '1',
    [TRACE_ENV]: '1',
  }, '^P7[^0-9]');
  assert.equal(matched.result.status, 0, matched.output);
  assert.deepEqual(
    traceLines(matched.output),
    ['FLASH_PROPERTY_TRACE property=P7 seed=1749384221 caseIndex=1 scenario=eui64-tail-conflict'],
    matched.output,
  );
});

registerReplayMetaTest('M9 replay 元测试：--test-name-pattern=/^P7/i 字符串正则匹配重放执行一次', () => {
  const matched = runReplaySubprocess({
    [PROPERTY_ID_ENV]: 'P7',
    [SEED_ENV]: '1749384221',
    [CASE_INDEX_ENV]: '1',
    [TRACE_ENV]: '1',
  }, '/^P7/i');
  assert.equal(matched.result.status, 0, matched.output);
  assert.deepEqual(
    traceLines(matched.output),
    ['FLASH_PROPERTY_TRACE property=P7 seed=1749384221 caseIndex=1 scenario=eui64-tail-conflict'],
    matched.output,
  );
});

registerReplayMetaTest('M10 replay 元测试：--test-skip-pattern=/^P7/i 跳过目标时明确非零失败', () => {
  const skipped = runReplaySubprocess({
    [PROPERTY_ID_ENV]: 'P7',
    [SEED_ENV]: '1749384221',
    [CASE_INDEX_ENV]: '1',
    [TRACE_ENV]: '1',
  }, null, '/^P7/i');
  assert.notEqual(skipped.result.status, 0, skipped.output);
  assert.deepEqual(traceLines(skipped.output), [], skipped.output);
  assert.match(skipped.output, /目标被 --test-skip-pattern 跳过|target replay case skipped by --test-skip-pattern/);
  assert.match(skipped.output, /--test-skip-pattern=\/\^P7\/i/);
  assert.match(skipped.output, /FLASH_PROPERTY_ID=P7/);
  assert.match(skipped.output, /FLASH_PROPERTY_SEED=1749384221/);
  assert.match(skipped.output, /FLASH_PROPERTY_CASE_INDEX=1/);
});
