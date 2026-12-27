/**
 * 明窗持久会话与连接轮次（PR-1 核心竖切）端到端契约测试。
 *
 * 产品定案 B、A（多主题会话 + 摘要永久 / 日志滚动裁剪标缺口）已并入本套用例：
 *  - 「项目 + 可信对象」唯一的是对象归属与默认会话，不限制主题会话数量；
 *  - 已有连接归属在建立时固定；无主题新连接只续默认会话；可显式指定已有主题会话；
 *  - 跨主题仍受同一物理资源互斥约束；侧栏浏览/切换不改路由与归属；
 *  - 会话/轮次摘要永久保留，原始日志裁剪只标 gap，不级联删除摘要；
 *  - 重启把未结束轮标 interrupted、历史摘要与缺口可读、不恢复控制权。
 *
 * 全部走隔离临时目录、假串口传输与假 SSH 会话，不接真机、不开窗口、不走人工审批。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SerialLogService } from '../host/serial-service.js';
import { ChannelArchiveWriter } from '../host/log-archive.js';
import {
  PersistentSessionStore,
  persistentSerialIdentity,
  persistentSshIdentity,
  persistentSessionFilePath,
} from '../host/persistent-session-store.js';
import {
  GLOBAL_SCOPE as GLOBAL,
  resolveScope,
} from '../host/project-scope.js';
import { actionHarness } from './action-harness.mjs';
import { TOOLS, TOOL_NAMES } from '../host/mcp-face.js';

const PROJECT_A = 'persistent-proj-a';
const PROJECT_B = 'persistent-proj-b';
const scopeOf = (projectKey) => resolveScope({ level: 'project', projectKey });

class FakeTransport {
  constructor() {
    this.opened = false;
    this.closed = false;
    this.dataListener = null;
    this.errorListener = null;
    this.closeListener = null;
    this.writes = [];
  }

  async open() { this.opened = true; }
  async close() { this.closed = true; this.closeListener?.(); }
  onData(listener) { this.dataListener = listener; return () => { this.dataListener = null; }; }
  onError(listener) { this.errorListener = listener; return () => { this.errorListener = null; }; }
  onClose(listener) { this.closeListener = listener; return () => { this.closeListener = null; }; }
  async setSignals() {}
  async write(data) { this.writes.push(data); return { bytesWritten: data.length }; }
  emitData(chunk) { this.dataListener?.(chunk); }
  emitError(error) { this.errorListener?.(error); }
  emitClose() { this.closeListener?.(); }
}

class FakeSshSession {
  constructor(options) {
    this.options = options;
    this.state = 'disconnected';
    this.closed = false;
    this.opened = false;
    this.listener = null;
  }

  async open() {
    this.opened = true;
    this.state = 'connected';
    return this;
  }

  async close() {
    this.closed = true;
    this.state = 'disconnected';
  }

  getState() { return this.state; }
  getGeneration() { return 0; }

  getInfo() {
    return {
      id: this.options.id,
      host: this.options.host,
      user: this.options.user,
      port: this.options.port ?? 22,
      label: `${this.options.user}@${this.options.host}`,
    };
  }

  subscribe(listener) {
    this.listener = listener;
    return () => { this.listener = null; };
  }
}

function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'skylight-persistent-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function createHarness({ root = null, store = undefined, now, ports = [], withArchive = root !== null } = {}) {
  const state = { ports };
  const transports = [];
  const clock = typeof now === 'function' ? now : (() => { let value = 1_700_000_000_000; return () => (value += 10); })();
  const persistent = store ?? new PersistentSessionStore({
    filePath: root === null ? null : persistentSessionFilePath({ logsDir: join(root, 'logs') }),
    now: clock,
  });
  const service = new SerialLogService({
    now: clock,
    persistentSessions: persistent,
    catalog: { list: async () => state.ports, discover: async () => state.ports, verify: async () => state.ports },
    transportFactory: () => {
      const transport = new FakeTransport();
      transports.push(transport);
      return transport;
    },
    createSshTerminalSession: (options) => new FakeSshSession(options),
  });
  const archive = withArchive
    ? new ChannelArchiveWriter({
      directory: join(root, 'logs'),
      compressOnClose: false,
      pruneIntervalMs: 86_400_000,
      now: clock,
    })
    : null;
  if (archive !== null) service.setLogArchive(archive);
  return { service, store: persistent, archive, transports, state, clock, root };
}

function waitFor(predicate, timeoutMs = 1500) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      let value;
      try {
        value = predicate();
      } catch (error) {
        reject(error);
        return;
      }
      if (value) {
        resolve(value);
        return;
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error('timed out waiting for condition'));
        return;
      }
      setTimeout(tick, 5);
    };
    tick();
  });
}

const archiveText = (page) => Buffer.from(page?.bytes ?? '', 'base64').toString('utf8');

async function pollArchiveText(service, { projectKey, sessionId, needle }) {
  let last = '';
  const started = Date.now();
  while (Date.now() - started < 2000) {
    try {
      const page = await service.logArchive.read({
        projectKey,
        sessionId,
        offsetBytes: 0,
        maxBytes: 64 * 1024,
      });
      last = archiveText(page);
      if (last.includes(needle)) return page;
    } catch {
      // 归档目录/文件还没建出来，再等一拍。
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`archive for ${sessionId} never contained ${JSON.stringify(needle)}; last=${JSON.stringify(last)}`);
}

const BOARD_A = 'USB\\VID_303A&PID_1001\\A';
const BOARD_B = 'USB\\VID_303A&PID_1001\\B';

function openSerial(service, overrides = {}) {
  return service.open({
    path: 'COM18',
    baudRate: 115200,
    projectKey: PROJECT_A,
    waitForDeviceMs: 0,
    reconnectDelaysMs: [2000],
    ...overrides,
  });
}

function sshOpen(service, overrides = {}) {
  return service.openSshTerminal({
    host: 'build.local',
    user: 'dev',
    port: 22,
    projectKey: PROJECT_A,
    channel: 'tool',
    agent: 'codex',
    ...overrides,
  });
}

function createTopic(service, baseDevSessionId, name, extra = {}) {
  return service.createPersistentTopicSession({
    scope: GLOBAL,
    projectKey: PROJECT_A,
    baseDevSessionId,
    name,
    actor: 'human',
    kind: 'shell',
    ...extra,
  });
}

test('100 次开合同一强身份：1 张默认持久卡、100 个连接轮次、轮次可懒加载分页', async (t) => {
  const { service } = createHarness({
    ports: [{ path: 'COM18', pnpId: BOARD_A }],
  });
  t.after(() => service.dispose());

  let firstDevSessionId = null;
  const roundIds = [];
  for (let index = 0; index < 100; index += 1) {
    const session = await openSerial(service, {
      channel: 'tool',
      agent: index % 2 === 0 ? 'codex' : 'claude',
    });
    const runtimeId = session.getInfo().id;
    const live = service.listPersistentSessions({ scope: GLOBAL });
    assert.equal(live.length, 1, `第 ${index + 1} 次打开后始终只有一张持久卡`);
    const card = live[0];
    if (firstDevSessionId === null) firstDevSessionId = card.devSessionId;
    assert.equal(card.devSessionId, firstDevSessionId, '持久会话 id 稳定，不随轮次/runtime 变化');
    assert.equal(card.isDefault, true);
    assert.equal(card.live, true);
    assert.equal(card.state, 'open');
    assert.equal(card.presence, 'online');
    assert.equal(card.liveSessionId, runtimeId);
    assert.equal(card.roundCount, index + 1);
    assert.equal(card.latestRoundNumber, index + 1, '卡片暴露最近轮次号（第 N 轮视图分组）');
    assert.equal(card.objectTopicCount, 1, '仅一条默认会话的对象可据此直接打开对象行');
    assert.equal(card.objectName.includes('COM18'), true, '对象层展示名来自快照');
    assert.equal(card.runIds.length, index + 1);
    roundIds.push(card.activeRoundId);

    // 旧行为：公开会话列表仍是运行期实时会话，不被持久卡替换。
    assert.equal(service.listSessions({ scope: GLOBAL }).length, 1);

    await service.close(runtimeId, { scope: GLOBAL, actor: 'agent', agent: 'codex' });
  }

  const cards = service.listPersistentSessions({ scope: GLOBAL });
  assert.equal(cards.length, 1, '100 次开合后卡片数量不增长');
  const card = cards[0];
  assert.equal(card.devSessionId, firstDevSessionId);
  assert.equal(card.roundCount, 100);
  assert.equal(card.runIds.length, 100);
  assert.equal(new Set(roundIds).size, 100, '每次打开都有独立稳定 roundId');
  assert.equal(card.live, false);
  assert.equal(card.state, 'closed');
  assert.equal(card.presence, 'offline');
  assert.equal(card.liveSessionId, null);
  assert.equal(card.activeRoundId, null);
  assert.equal(card.latestRoundId, roundIds.at(-1));

  const roundsPage = service.listPersistentSessionRounds(card.devSessionId, { scope: GLOBAL, offset: 0, limit: 5 });
  const secondPage = service.listPersistentSessionRounds(card.devSessionId, { scope: GLOBAL, offset: 5, limit: 5 });
  assert.equal(roundsPage.total, 100);
  assert.equal(roundsPage.rounds.length, 5);
  assert.equal(roundsPage.rounds[0].roundId, roundIds.at(-1), '最近轮次排在最前');
  assert.equal(roundsPage.rounds[0].roundNumber, 100, '轮次号随轮次永久保留（最新第 100 轮）');
  assert.equal(secondPage.rounds[0].roundNumber, 95);
  assert.equal(roundsPage.rounds[0].state, 'closed');
  assert.equal(roundsPage.rounds[0].reconnects, 0);
  assert.ok(roundsPage.rounds[0].closedAt >= roundsPage.rounds[0].openedAt);
  assert.equal(Array.isArray(roundsPage.rounds[0].gaps), true);
  assert.ok(roundsPage.rounds[0].archive === null || typeof roundsPage.rounds[0].archive.sessionId === 'string');
  assert.equal(new Set([...roundsPage.rounds, ...secondPage.rounds].map((round) => round.roundId)).size, 10);
  const lastPage = service.listPersistentSessionRounds(card.devSessionId, { scope: GLOBAL, offset: 95, limit: 10 });
  assert.equal(lastPage.rounds.length, 5);
  assert.equal(lastPage.rounds.at(-1).roundId, roundIds[0]);

  // 项目作用域隔离：其他项目看不到这张卡；对应读取接口同样拒绝。
  assert.equal(service.listPersistentSessions({ scope: scopeOf(PROJECT_B) }).length, 0);
  assert.equal(service.persistentSession(card.devSessionId, { scope: scopeOf(PROJECT_A) }).devSessionId, card.devSessionId);
  assert.equal(service.persistentSession(card.devSessionId, { scope: scopeOf(PROJECT_B) }), null);
  assert.equal(service.listPersistentSessionRounds(card.devSessionId, { scope: scopeOf(PROJECT_B) }), null);
});

test('重复 open 与窗口 attach 不新增轮次；并发多 Agent open 原子去重并标注 operator', async (t) => {
  const { service, transports } = createHarness({
    ports: [{ path: 'COM18', pnpId: BOARD_A }],
  });
  t.after(() => service.dispose());

  const [first, second, third, fourth] = await Promise.all([
    openSerial(service, { channel: 'tool', agent: 'codex' }),
    openSerial(service, { channel: 'tool', agent: 'claude' }),
    openSerial(service, { channel: 'tool', agent: 'dsh' }),
    openSerial(service, { channel: 'tool', agent: 'codex' }),
  ]);
  assert.equal(new Set([first, second, third, fourth].map((session) => session.getInfo().id)).size, 1, '并发打开只产出一个运行期会话');
  assert.equal(transports.length, 1, '并发打开只动一次传输层');
  let cards = service.listPersistentSessions({ scope: GLOBAL });
  assert.equal(cards.length, 1);
  assert.equal(cards[0].isDefault, true, '并发无主题 open 只产生一个默认会话');
  const card = cards[0];
  assert.equal(card.roundCount, 1, '并发重复请求不新增轮次');
  let timeline = await service.readPersistentRoundTimeline(card.devSessionId, card.activeRoundId, { scope: GLOBAL });
  const operatorAgents = new Set(timeline.round.operators.map((operator) => operator.agent).filter(Boolean));
  assert.deepEqual([...operatorAgents].sort(), ['claude', 'codex', 'dsh'], '同一轮的多个 Agent 操作者都被标注');
  assert.equal(timeline.round.operators.some((operator) => operator.actor === 'agent'), true);

  // 已在线时再次 open（复用同一 runtime 会话）仍不新增轮次。
  const again = await openSerial(service, { channel: 'tool', agent: 'extra-agent' });
  assert.equal(again.getInfo().id, first.getInfo().id);
  assert.equal(service.listPersistentSessions({ scope: GLOBAL })[0].roundCount, 1);

  // 窗口 attach 零审批：重复 attach 不新增轮次，operator 去重。
  for (let index = 0; index < 3; index += 1) {
    const attached = service.attachPersistentSession(card.devSessionId, {
      scope: GLOBAL,
      actor: 'human',
      kind: 'shell',
      agent: null,
    });
    assert.equal(attached.created, false);
    assert.equal(attached.roundId, card.activeRoundId);
  }
  cards = service.listPersistentSessions({ scope: GLOBAL });
  assert.equal(cards.length, 1);
  assert.equal(cards[0].roundCount, 1);
  assert.equal(Object.hasOwn(cards[0], 'approval'), false);
  assert.equal(Object.hasOwn(cards[0], 'pending'), false);
  timeline = await service.readPersistentRoundTimeline(card.devSessionId, card.activeRoundId, { scope: GLOBAL });
  assert.equal(timeline.round.operators.filter((operator) => operator.actor === 'human').length, 1, '同一人窗口 attach 只记一次操作者');
  assert.equal(timeline.events.items.filter((event) => event.kind === 'attached').length, 3);

  await service.close(first.getInfo().id, { scope: GLOBAL });
  assert.equal(service.attachPersistentSession(card.devSessionId, { scope: GLOBAL, actor: 'human' }), null, '离线卡没有活跃轮次可挂接');
});

test('close 不删卡且只封对应轮次；显式重开新轮；迟到旧 close / 旧代次事件不污染新轮', async (t) => {
  const { service, store } = createHarness({
    ports: [{ path: 'COM18', pnpId: BOARD_A }],
  });
  t.after(() => service.dispose());

  const first = await openSerial(service, { channel: 'tool', agent: 'codex' });
  const runtime1 = first.getInfo().id;
  const card1 = service.listPersistentSessions({ scope: GLOBAL })[0];
  const devSessionId = card1.devSessionId;
  const round1 = card1.activeRoundId;
  await service.close(runtime1, { scope: GLOBAL, actor: 'agent', agent: 'codex' });

  const closedCard = service.persistentSession(devSessionId, { scope: GLOBAL });
  assert.ok(closedCard !== null, 'close 之后持久卡仍在');
  assert.equal(closedCard.live, false);
  assert.equal(closedCard.state, 'closed');
  assert.equal(closedCard.roundCount, 1);
  assert.equal(closedCard.latestRoundId, round1);

  const second = await openSerial(service, { channel: 'tool', agent: 'claude' });
  const runtime2 = second.getInfo().id;
  assert.notEqual(runtime2, runtime1);
  const liveCard = service.persistentSession(devSessionId, { scope: GLOBAL });
  assert.equal(liveCard.roundCount, 2, '显式重开追加第 2 轮');
  assert.equal(liveCard.activeRoundId !== round1, true);
  assert.equal(liveCard.liveSessionId, runtime2);
  const round2 = liveCard.activeRoundId;

  // 迟到的旧 runtime close：服务侧已无此会话，返回 false，不得碰新轮。
  assert.equal(await service.close(runtime1, { scope: GLOBAL }), false);
  // 旧 runtime 的存储级 close 也不能封新轮。
  const lateOldClose = store.endRound({
    runtimeSessionId: runtime1,
    roundId: round1,
    reason: 'late-close',
  });
  assert.equal(lateOldClose.ok, false, '已封轮的旧 close 被拒绝');
  // 即使拿旧 roundId 配新 runtime 也不能误封新轮（必须匹配 roundId/runtime）。
  const mismatchedClose = store.endRound({
    runtimeSessionId: runtime2,
    roundId: round1,
    reason: 'late-close',
  });
  assert.equal(mismatchedClose.ok, false, 'roundId 不匹配的 close 被拒绝');
  const afterLate = service.persistentSession(devSessionId, { scope: GLOBAL });
  assert.equal(afterLate.activeRoundId, round2, '新轮仍是当前活跃轮');
  assert.equal(afterLate.liveSessionId, runtime2);
  const round2Snapshot = store.get(devSessionId, { scope: GLOBAL }).rounds.find((round) => round.roundId === round2);
  assert.equal(round2Snapshot.state, 'active');

  // 旧代次事件直接进存储也被丢弃，不改 generation / reconnects / events。
  const before = JSON.parse(JSON.stringify(round2Snapshot));
  const staleEvent = store.onRuntimeState({
    runtimeSessionId: runtime2,
    state: 'connected',
    generation: Math.max(0, before.generation - 1),
    at: before.openedAt + 5,
  });
  assert.equal(staleEvent.accepted, false);
  assert.equal(staleEvent.stale, true);
  const afterStale = store.get(devSessionId, { scope: GLOBAL }).rounds.find((round) => round.roundId === round2);
  assert.equal(afterStale.generation, before.generation);
  assert.equal(afterStale.reconnects, before.reconnects);
  assert.deepEqual(afterStale.events, before.events);

  // 旧轮历史仍可读，新轮事件里没有旧 close 的污染。
  const oldTimeline = await service.readPersistentRoundTimeline(devSessionId, round1, { scope: GLOBAL });
  assert.equal(oldTimeline.round.state, 'closed');
  const newTimeline = await service.readPersistentRoundTimeline(devSessionId, round2, { scope: GLOBAL });
  assert.equal(newTimeline.round.state, 'active');
  assert.equal(newTimeline.events.items.some((event) => event.kind === 'closed'), false);
  assert.equal(newTimeline.events.items.some((event) => event.detail === 'late-close'), false);

  await service.close(runtime2, { scope: GLOBAL });
  assert.equal(service.persistentSession(devSessionId, { scope: GLOBAL }).roundCount, 2);
});

test('短暂掉线自动重连留在同一轮并推进 generation；重复 connected 不重复累计；关后不乱改', async (t) => {
  const { service, store, transports } = createHarness({
    ports: [{ path: 'COM18', pnpId: BOARD_A }],
  });
  t.after(() => service.dispose());

  const session = await openSerial(service, { reconnectDelaysMs: [10], channel: 'tool', agent: 'codex' });
  const runtimeId = session.getInfo().id;
  const card = service.listPersistentSessions({ scope: GLOBAL })[0];
  const roundId = card.activeRoundId;
  const initialGeneration = service.listPersistentSessionRounds(card.devSessionId, { scope: GLOBAL }).rounds[0].generation;
  assert.equal(initialGeneration >= 1, true, '打开轮次带权威 generation');

  transports[0].emitClose();
  await waitFor(() => transports.length >= 2);
  await waitFor(() => service.persistentSession(card.devSessionId, { scope: GLOBAL }).connected === true);
  await waitFor(() => service.listPersistentSessionRounds(card.devSessionId, { scope: GLOBAL }).rounds[0].reconnects >= 1);

  const live = service.persistentSession(card.devSessionId, { scope: GLOBAL });
  assert.equal(live.live, true);
  assert.equal(live.state, 'open');
  assert.equal(live.presence, 'online');
  assert.equal(live.liveSessionId, runtimeId);
  assert.equal(live.roundCount, 1, '自动重连不新增轮次');
  assert.equal(live.activeRoundId, roundId);
  const round = service.listPersistentSessionRounds(card.devSessionId, { scope: GLOBAL }).rounds[0];
  assert.equal(round.roundId, roundId);
  assert.equal(round.reconnects, 1);
  assert.equal(round.generation > initialGeneration, true, '重连推进 generation');
  const timeline = await service.readPersistentRoundTimeline(card.devSessionId, roundId, { scope: GLOBAL });
  const kinds = timeline.events.items.map((event) => event.kind);
  assert.equal(kinds.includes('disconnected'), true);
  assert.equal(kinds.includes('reconnected'), true);
  const reconnected = timeline.events.items.filter((event) => event.kind === 'reconnected');
  assert.equal(reconnected.length, 1);
  assert.equal(reconnected[0].generation, round.generation);

  // 关闭后迟到状态事件不得改动已封轮。
  await service.close(runtimeId, { scope: GLOBAL });
  const sealed = service.listPersistentSessionRounds(card.devSessionId, { scope: GLOBAL }).rounds[0];
  const beforeLate = await service.readPersistentRoundTimeline(card.devSessionId, roundId, { scope: GLOBAL });
  const late = store.onRuntimeState({
    runtimeSessionId: runtimeId,
    roundId,
    state: 'reconnected',
    generation: sealed.generation + 9,
  });
  assert.equal(late.accepted, false);
  assert.equal(late.reason, 'not-active');
  const afterLate = await service.readPersistentRoundTimeline(card.devSessionId, roundId, { scope: GLOBAL });
  assert.equal(afterLate.round.state, 'closed');
  assert.equal(afterLate.round.generation, beforeLate.round.generation);
  assert.equal(afterLate.events.total, beforeLate.events.total);
});

test('COM 只作定位：同强身份换 COM 合并、同 COM 换板隔离、未知身份临时隔离且离线卡保留', async (t) => {
  const { service, state } = createHarness({
    ports: [{ path: 'COM18', pnpId: BOARD_A }],
  });
  t.after(() => service.dispose());

  const first = await openSerial(service, { channel: 'tool', agent: 'codex' });
  const devA = service.listPersistentSessions({ scope: GLOBAL })[0].devSessionId;
  await service.close(first.getInfo().id, { scope: GLOBAL });

  // 同一强身份迁移到 COM21：同一持久会话第 2 轮，定位路径更新。
  state.ports = [{ path: 'COM21', pnpId: BOARD_A }];
  const migrated = await openSerial(service, { path: undefined, stableId: BOARD_A, channel: 'tool', agent: 'codex' });
  assert.equal(migrated.getState(), 'connected');
  assert.equal(service.listPersistentSessions({ scope: GLOBAL }).length, 1, '换 COM 不新建持久卡');
  const cardA = service.persistentSession(devA, { scope: GLOBAL });
  assert.equal(cardA.roundCount, 2);
  assert.equal(cardA.path, 'COM21');
  await service.close(migrated.getInfo().id, { scope: GLOBAL });
  assert.equal(service.persistentSession(devA, { scope: GLOBAL }).path, 'COM21', '离线卡保留最后一次定位（最新轮次）');

  // 同一 COM18 插入另一块强身份板卡：必须隔离为另一张持久卡，不跨读。
  state.ports = [{ path: 'COM18', pnpId: BOARD_B }];
  const boardB = await openSerial(service, { path: 'COM18', channel: 'tool', agent: 'claude' });
  const cardsAfterSwap = service.listPersistentSessions({ scope: GLOBAL });
  assert.equal(cardsAfterSwap.length, 2);
  const cardB = cardsAfterSwap.find((card) => card.devSessionId !== devA);
  assert.ok(cardB !== undefined);
  assert.equal(cardB.path, 'COM18');
  assert.equal(cardB.roundCount, 1);
  assert.equal(cardB.identityTrusted, true);
  assert.equal(cardB.identityKind, 'serial-stable');
  await service.close(boardB.getInfo().id, { scope: GLOBAL });
  assert.equal(service.persistentSession(devA, { scope: GLOBAL }).roundCount, 2, 'B 板的轮次不写进 A 卡');
  const oldATimeline = await service.readPersistentRoundTimeline(devA, cardA.latestRoundId, { scope: GLOBAL });
  assert.equal(oldATimeline.round.roundId, cardA.latestRoundId);
  assert.equal(oldATimeline.events.items.some((event) => event.detail === 'open-reused'), false);

  // 无稳定身份的纯 COM：临时隔离键，每次打开都是独立临时卡，不猜测合并。
  state.ports = [{ path: 'COM5' }];
  const temp1 = await openSerial(service, { path: 'COM5', channel: 'tool', agent: 'codex' });
  const tempCards1 = service.listPersistentSessions({ scope: GLOBAL });
  const tempCard1 = tempCards1.find((card) => card.path === 'COM5');
  assert.ok(tempCard1 !== undefined);
  assert.equal(tempCard1.identityKind, 'ephemeral');
  assert.equal(tempCard1.identityTrusted, false);
  await service.close(temp1.getInfo().id, { scope: GLOBAL });
  const temp2 = await openSerial(service, { path: 'COM5', channel: 'tool', agent: 'codex' });
  const tempCards2 = service.listPersistentSessions({ scope: GLOBAL });
  const tempCardsForCom5 = tempCards2.filter((card) => card.path === 'COM5');
  assert.equal(tempCardsForCom5.length, 2, '未知身份每次新开各自独立，不合并');
  assert.notEqual(tempCardsForCom5[0].devSessionId, tempCardsForCom5[1].devSessionId);
  assert.equal(service.persistentSession(tempCard1.devSessionId, { scope: GLOBAL }).roundCount, 1);
  assert.equal(tempCardsForCom5.every((card) => card.identityKind === 'ephemeral'), true);
  await service.close(temp2.getInfo().id, { scope: GLOBAL });
  assert.equal(service.listPersistentSessions({ scope: GLOBAL }).length, 4, '所有离线卡都保留，不因实时会话消失而删除');
  assert.equal(service.listSessions({ scope: GLOBAL }).length, 0);
});

test('跨项目隔离：同设备在不同项目各建各的持久卡，轮次与时间线互不可见', async (t) => {
  const { service, state } = createHarness({
    ports: [{ path: 'COM18', pnpId: BOARD_A }],
  });
  t.after(() => service.dispose());

  const projectA = await service.open({
    path: 'COM18', baudRate: 115200, projectKey: PROJECT_A, waitForDeviceMs: 0, reconnectDelaysMs: [2000],
  });
  const cardA = service.listPersistentSessions({ scope: scopeOf(PROJECT_A) })[0];
  assert.ok(cardA !== undefined);
  await service.close(projectA.getInfo().id, { scope: GLOBAL });

  state.ports = [{ path: 'COM18', pnpId: BOARD_A }];
  const projectB = await service.open({
    path: 'COM18', baudRate: 115200, projectKey: PROJECT_B, waitForDeviceMs: 0, reconnectDelaysMs: [2000],
  });
  const cardsB = service.listPersistentSessions({ scope: scopeOf(PROJECT_B) });
  assert.equal(cardsB.length, 1);
  const cardB = cardsB[0];
  assert.notEqual(cardB.devSessionId, cardA.devSessionId, '跨项目不复用持久会话 id');
  assert.equal(cardB.projectKey, PROJECT_B);

  assert.equal(service.listPersistentSessions({ scope: scopeOf(PROJECT_A) }).length, 1);
  assert.equal(service.persistentSession(cardA.devSessionId, { scope: scopeOf(PROJECT_B) }), null);
  assert.equal(service.listPersistentSessionRounds(cardA.devSessionId, { scope: scopeOf(PROJECT_B) }), null);
  assert.equal(
    await service.readPersistentRoundTimeline(cardA.devSessionId, cardB.activeRoundId, { scope: scopeOf(PROJECT_A) }),
    null,
  );
  await service.close(projectB.getInfo().id, { scope: GLOBAL });
  assert.equal(service.persistentSession(cardA.devSessionId, { scope: scopeOf(PROJECT_A) }).roundCount, 1);
});

test('多主题会话：默认会话与命名主题会话互不串轮次；显式指定归属；侧栏切换不改路由与已有连接归属', async (t) => {
  const { service, state } = createHarness({
    ports: [{ path: 'COM18', pnpId: BOARD_A }],
  });
  t.after(() => service.dispose());

  const opening = await openSerial(service, { channel: 'tool', agent: 'codex' });
  const defaultCard = service.listPersistentSessions({ scope: GLOBAL })[0];
  assert.equal(defaultCard.isDefault, true);
  assert.equal(defaultCard.topicName, null);
  const defaultId = defaultCard.devSessionId;
  await service.close(opening.getInfo().id, { scope: GLOBAL });

  // 手动新建并命名独立主题会话：同一对象键，不同稳定 sessionId。
  const named = createTopic(service, defaultId, '调试主题');
  assert.notEqual(named.devSessionId, defaultId);
  assert.equal(named.isDefault, false);
  assert.equal(named.topicName, '调试主题');
  assert.equal(named.name, '调试主题');
  assert.equal(named.objectKey, defaultCard.objectKey, '同一对象下挂多个主题会话');
  assert.equal(named.objectName, defaultCard.objectName, '同对象主题共享对象展示名');
  assert.equal(named.objectTopicCount, 2, '第二条主题出现后对象层可展开');
  assert.equal(named.roundCount, 0);
  assert.equal(service.listPersistentSessions({ scope: GLOBAL }).length, 2);

  // 显式指定已有主题会话作为新连接归属：轮次只进命名主题，不进默认会话。
  const namedConn = await openSerial(service, {
    topicSessionId: named.devSessionId,
    channel: 'tool',
    agent: 'claude',
  });
  const namedRuntime = namedConn.getInfo().id;
  const namedLive = service.persistentSession(named.devSessionId, { scope: GLOBAL });
  const defaultAfter = service.persistentSession(defaultId, { scope: GLOBAL });
  assert.equal(namedLive.roundCount, 1);
  assert.equal(namedLive.latestRoundNumber, 1);
  assert.equal(namedLive.objectTopicCount, 2);
  assert.equal(namedLive.live, true);
  assert.equal(namedLive.liveSessionId, namedRuntime);
  assert.equal(namedLive.state, 'open');
  assert.equal(defaultAfter.roundCount, 1, '默认会话轮次不被命名主题连接污染');
  assert.equal(defaultAfter.objectTopicCount, 2);
  assert.equal(defaultAfter.live, false);
  assert.equal(defaultAfter.state, 'closed');

  const namedTimeline = await service.readPersistentRoundTimeline(named.devSessionId, namedLive.activeRoundId, { scope: GLOBAL });
  assert.equal(namedTimeline.round.devSessionId, named.devSessionId);
  assert.equal(namedTimeline.round.topicId, named.topicId);
  assert.equal(namedTimeline.round.operators.some((operator) => operator.agent === 'claude'), true);
  assert.equal(namedTimeline.round.operators.some((operator) => operator.agent === 'codex'), false, '串读不跨主题');
  assert.equal(namedTimeline.round.roundNumber, 1);
  assert.equal(namedTimeline.events.items[0].kind, 'opened');
  assert.equal(namedTimeline.events.items[0].actor, 'agent');
  assert.equal(namedTimeline.events.items[0].agent, 'claude');
  assert.equal(namedTimeline.events.items[0].source, 'agent', '事件来源供 Agent/设备/系统徽标渲染');
  assert.equal(
    await service.readPersistentRoundTimeline(defaultId, namedLive.activeRoundId, { scope: GLOBAL }),
    null,
    '默认会话不能读到命名主题的轮次',
  );
  assert.equal(
    await service.readPersistentRoundTimeline(named.devSessionId, defaultCard.activeRoundId, { scope: GLOBAL }),
    null,
  );

  // 侧栏浏览/切换视图：只读查询任意主题卡，不改变已有连接的归属与默认路由。
  service.listPersistentSessions({ scope: GLOBAL });
  service.persistentSession(defaultId, { scope: GLOBAL });
  service.listPersistentSessionRounds(named.devSessionId, { scope: GLOBAL });
  const stillNamed = service.persistentSession(named.devSessionId, { scope: GLOBAL });
  assert.equal(stillNamed.liveSessionId, namedRuntime);
  assert.equal(stillNamed.activeRoundId, namedLive.activeRoundId);
  assert.equal(service.persistentSession(defaultId, { scope: GLOBAL }).live, false);

  // 关闭命名主题连接后，无主题新连接仍默认续到默认会话，不路由到最近浏览的主题。
  await service.close(namedRuntime, { scope: GLOBAL });
  const defaultConn = await openSerial(service, { channel: 'tool', agent: 'codex' });
  const defaultLive = service.persistentSession(defaultId, { scope: GLOBAL });
  assert.equal(defaultLive.roundCount, 2);
  assert.equal(defaultLive.liveSessionId, defaultConn.getInfo().id);
  assert.equal(defaultLive.state, 'open');
  assert.equal(service.persistentSession(named.devSessionId, { scope: GLOBAL }).roundCount, 1);
  await service.close(defaultConn.getInfo().id, { scope: GLOBAL });

  // 再次显式指定命名主题：追加其第 2 轮，默认会话仍 2 轮。
  const namedAgain = await openSerial(service, { topicSessionId: named.devSessionId, channel: 'tool', agent: 'claude' });
  assert.equal(service.persistentSession(named.devSessionId, { scope: GLOBAL }).roundCount, 2);
  assert.equal(service.persistentSession(defaultId, { scope: GLOBAL }).roundCount, 2);
  await service.close(namedAgain.getInfo().id, { scope: GLOBAL });

  // 无效主题归属被拒且不产生运行期会话/新轮次。
  await assert.rejects(
    openSerial(service, { topicSessionId: 'ps_does_not_exist', channel: 'tool', agent: 'codex' }),
    (error) => error.code === 'session/validation-failed',
  );
  assert.equal(service.listSessions({ scope: GLOBAL }).length, 0);
  assert.equal(service.listPersistentSessions({ scope: GLOBAL }).reduce((sum, card) => sum + card.roundCount, 0), 4);
  assert.equal(state.ports.length, 1);
});

test('跨主题物理资源互斥：同设备同一时刻不能在不同主题并行打开串口', async (t) => {
  const { service, transports } = createHarness({
    ports: [{ path: 'COM18', pnpId: BOARD_A }],
  });
  t.after(() => service.dispose());

  const defaultConn = await openSerial(service, { channel: 'tool', agent: 'codex' });
  const defaultCard = service.listPersistentSessions({ scope: GLOBAL })[0];
  const named = createTopic(service, defaultCard.devSessionId, '第二主题');
  assert.equal(transports.length, 1);

  // 默认主题占用串口时，显式指定另一主题打开同设备：必须按既有互斥规则拒绝。
  await assert.rejects(
    openSerial(service, { topicSessionId: named.devSessionId, channel: 'tool', agent: 'claude' }),
    (error) => error.code === 'session/already-active',
  );
  assert.equal(transports.length, 1, '冲突不打开第二路串口');
  assert.equal(service.listSessions({ scope: GLOBAL }).length, 1, '跨主题不复用也不新建第二个运行期会话');
  assert.equal(service.persistentSession(defaultCard.devSessionId, { scope: GLOBAL }).liveSessionId, defaultConn.getInfo().id);
  assert.equal(service.persistentSession(named.devSessionId, { scope: GLOBAL }).roundCount, 0, '被拒请求不写进命名主题');

  await service.close(defaultConn.getInfo().id, { scope: GLOBAL });

  // 反向：命名主题占用时，无主题新连接不能绕过互斥去并到该设备。
  const namedConn = await openSerial(service, { topicSessionId: named.devSessionId, channel: 'tool', agent: 'claude' });
  await assert.rejects(
    openSerial(service, { channel: 'tool', agent: 'codex' }),
    (error) => error.code === 'session/already-active',
  );
  assert.equal(transports.length, 2);
  assert.equal(service.persistentSession(defaultCard.devSessionId, { scope: GLOBAL }).roundCount, 1, '默认会话不被跨主题连接追加轮次');
  assert.equal(service.persistentSession(named.devSessionId, { scope: GLOBAL }).liveSessionId, namedConn.getInfo().id);

  // 两个命名主题之间同样互斥。
  const named2 = createTopic(service, defaultCard.devSessionId, '第三主题');
  await assert.rejects(
    openSerial(service, { topicSessionId: named2.devSessionId, channel: 'tool', agent: 'codex' }),
    (error) => error.code === 'session/already-active',
  );
  assert.equal(service.persistentSession(named2.devSessionId, { scope: GLOBAL }).roundCount, 0);
  await service.close(namedConn.getInfo().id, { scope: GLOBAL });
  assert.equal(service.listSessions({ scope: GLOBAL }).length, 0);
});

test('Host 重启：未完成轮次标 interrupted，历史归档可读，控制权不恢复；重开后归档按目录区分', async (t) => {
  const root = tempRoot(t);
  const clockState = { value: 1_700_000_000_000 };
  const now = () => (clockState.value += 10);

  const first = createHarness({ root, now, ports: [{ path: 'COM18', pnpId: BOARD_A }] });
  const session1 = await openSerial(first.service, { channel: 'tool', agent: 'codex' });
  const runtime1 = session1.getInfo().id;
  const cardBefore = first.service.listPersistentSessions({ scope: GLOBAL })[0];
  const devSessionId = cardBefore.devSessionId;
  const round1 = cardBefore.activeRoundId;

  first.transports[0].emitData(Buffer.from('boot evidence line\n'));
  await pollArchiveText(first.service, {
    projectKey: PROJECT_A,
    sessionId: runtime1,
    needle: 'boot evidence line',
  });

  // 模拟 Host 崩溃重启：只 dispose，不显式 close。
  await first.service.dispose();

  const second = createHarness({ root, now, ports: [{ path: 'COM18', pnpId: BOARD_A }] });
  t.after(() => second.service.dispose());
  const cards = second.service.listPersistentSessions({ scope: GLOBAL });
  assert.equal(cards.length, 1, '重启后持久卡仍在（不因无实时连接消失）');
  const recovered = cards[0];
  assert.equal(recovered.devSessionId, devSessionId);
  assert.equal(recovered.roundCount, 1, '未完成轮次不被关闭，只标中断');
  assert.equal(recovered.live, false);
  assert.equal(recovered.state, 'interrupted');
  assert.equal(recovered.presence, 'offline');
  assert.equal(recovered.interrupted, true);
  assert.equal(recovered.closeReason, 'host-restart');

  // 控制权不恢复：没有运行期会话可写/可关，也不能挂接。
  assert.equal(second.service.getSession(runtime1, { scope: GLOBAL }), null);
  assert.equal(second.service.listSessions({ scope: GLOBAL }).length, 0);
  await assert.rejects(second.service.write(runtime1, 'AT\n', { scope: GLOBAL }));
  assert.equal(second.service.attachPersistentSession(devSessionId, { scope: GLOBAL, actor: 'human' }), null);

  const rounds = second.service.listPersistentSessionRounds(devSessionId, { scope: GLOBAL });
  assert.equal(rounds.rounds[0].roundId, round1);
  assert.equal(rounds.rounds[0].state, 'interrupted');
  assert.equal(rounds.rounds[0].roundNumber, 1);
  assert.ok(Number.isInteger(rounds.rounds[0].closedAt));
  const timeline1 = await second.service.readPersistentRoundTimeline(devSessionId, round1, { scope: GLOBAL });
  assert.equal(timeline1.round.state, 'interrupted');
  assert.deepEqual(timeline1.events.items.map((event) => event.kind), ['opened', 'interrupted']);
  assert.equal(timeline1.events.items[0].source, 'agent');
  assert.equal(timeline1.events.items[1].source, 'system');
  assert.equal(timeline1.events.items[1].detail, 'host-restart');
  assert.equal(timeline1.archive.available, true);
  assert.equal(archiveText(timeline1.archive).includes('boot evidence line'), true, '重启后归档历史可读');
  assert.equal(timeline1.archive.eof, true);

  // 重启后显式重开：追加新轮（同 runtime id 在重启后重用，归档落新目录），旧轮历史仍是旧内容。
  const reopened = await openSerial(second.service, { channel: 'tool', agent: 'codex' });
  second.transports[0].emitData(Buffer.from('second round line\n'));
  const liveCard = second.service.persistentSession(devSessionId, { scope: GLOBAL });
  assert.equal(liveCard.roundCount, 2);
  assert.notEqual(liveCard.activeRoundId, round1);
  const round2 = liveCard.activeRoundId;
  assert.equal(liveCard.liveSessionId, reopened.getInfo().id);
  const timeline2 = await second.service.readPersistentRoundTimeline(devSessionId, round2, {
    scope: GLOBAL,
    maxBytes: 64 * 1024,
  });
  let secondRoundArchive = timeline2.archive;
  const started = Date.now();
  while (!archiveText(secondRoundArchive).includes('second round line') && Date.now() - started < 2000) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    secondRoundArchive = (await second.service.readPersistentRoundTimeline(devSessionId, round2, {
      scope: GLOBAL,
      eventLimit: 1,
      maxBytes: 64 * 1024,
    })).archive;
  }
  assert.equal(secondRoundArchive.available, true);
  assert.equal(archiveText(secondRoundArchive).includes('second round line'), true, '新轮归档可读');
  const oldAgain = await second.service.readPersistentRoundTimeline(devSessionId, round1, {
    scope: GLOBAL,
    maxBytes: 64 * 1024,
  });
  assert.equal(archiveText(oldAgain.archive).includes('boot evidence line'), true, '旧轮仍指向旧归档目录');
  assert.equal(archiveText(oldAgain.archive).includes('second round line'), false, '旧轮不误读重启后同名会话的新归档');

  await second.service.close(reopened.getInfo().id, { scope: GLOBAL });
  assert.equal(second.service.persistentSession(devSessionId, { scope: GLOBAL }).roundCount, 2);
});

test('SSH 隔离：同项目同主机+同账号合并轮次，不同账号/主机/项目各自隔离，不臆断为板卡', async (t) => {
  const { service } = createHarness({ ports: [] });
  t.after(() => service.dispose());

  const first = await sshOpen(service);
  const firstId = first.getInfo().id;
  const card1 = service.listPersistentSessions({ scope: scopeOf(PROJECT_A) })[0];
  assert.ok(card1 !== undefined);
  assert.equal(card1.sessionType, 'ssh');
  assert.equal(card1.identityKind, 'ssh-account');
  assert.equal(card1.targetDeviceId, null, 'SSH 主机绝不当成已确认板卡目标');
  assert.equal(typeof card1.executionHostId, 'string');
  assert.equal(card1.executionHostId.startsWith('ssh-host:'), true);

  // 同时再开同一主机+账号：同一持久会话追加独立活跃轮次，关闭只封对应轮。
  const second = await sshOpen(service, { agent: 'claude' });
  const secondId = second.getInfo().id;
  assert.notEqual(secondId, firstId);
  const liveCard = service.persistentSession(card1.devSessionId, { scope: GLOBAL });
  assert.equal(liveCard.roundCount, 2);
  assert.equal(liveCard.activeRoundIds.length, 2);
  assert.equal(liveCard.liveSessionIds.length, 2);
  await service.close(firstId, { scope: GLOBAL, actor: 'agent', agent: 'codex' });
  const afterOneClose = service.persistentSession(card1.devSessionId, { scope: GLOBAL });
  assert.equal(afterOneClose.roundCount, 2);
  assert.equal(afterOneClose.activeRoundIds.length, 1);
  assert.equal(afterOneClose.activeRoundId, afterOneClose.activeRoundIds[0], '只封对应轮次，另一连接仍活跃');
  assert.equal(afterOneClose.live, true);
  assert.equal(afterOneClose.liveSessionId, secondId);
  assert.equal(afterOneClose.state, 'open');
  await service.close(secondId, { scope: GLOBAL, actor: 'agent', agent: 'claude' });

  // 显式重开同主机+账号：追加第 3 轮，持久卡不增长。
  const third = await sshOpen(service, { agent: 'codex' });
  const finalCard = service.persistentSession(card1.devSessionId, { scope: GLOBAL });
  assert.equal(finalCard.roundCount, 3);
  assert.equal(service.listPersistentSessions({ scope: scopeOf(PROJECT_A) }).filter((card) => card.sessionType === 'ssh').length, 1);
  await service.close(third.getInfo().id, { scope: GLOBAL });

  // 换账号 / 换主机：不同持久卡。
  const rootUser = await sshOpen(service, { user: 'root' });
  const otherHost = await sshOpen(service, { host: 'other.local' });
  const differentAccountCards = service.listPersistentSessions({ scope: scopeOf(PROJECT_A) })
    .filter((card) => card.sessionType === 'ssh');
  assert.equal(differentAccountCards.length, 3, '账号不同、主机不同各自独立卡');
  assert.equal(new Set(differentAccountCards.map((card) => card.devSessionId)).size, 3);
  await service.close(rootUser.getInfo().id, { scope: GLOBAL });
  await service.close(otherHost.getInfo().id, { scope: GLOBAL });

  // 同主机+同账号但换项目：跨项目隔离。
  const otherProject = await sshOpen(service, { projectKey: PROJECT_B });
  const otherProjectCard = service.listPersistentSessions({ scope: scopeOf(PROJECT_B) })[0];
  assert.ok(otherProjectCard !== undefined);
  assert.notEqual(otherProjectCard.devSessionId, card1.devSessionId);
  assert.equal(service.persistentSession(card1.devSessionId, { scope: scopeOf(PROJECT_B) }), null);
  await service.close(otherProject.getInfo().id, { scope: GLOBAL });
});

test('并发默认会话去重：并发无主题新连接（SSH）只产生一个默认会话，各自独立轮次', async (t) => {
  const { service } = createHarness({ ports: [] });
  t.after(() => service.dispose());

  const sessions = await Promise.all([
    sshOpen(service, { agent: 'codex' }),
    sshOpen(service, { agent: 'claude' }),
    sshOpen(service, { agent: 'dsh' }),
  ]);
  const runtimeIds = sessions.map((session) => session.getInfo().id);
  assert.equal(new Set(runtimeIds).size, 3, 'SSH 三个连接各有独立运行期会话');
  const cards = service.listPersistentSessions({ scope: scopeOf(PROJECT_A) });
  assert.equal(cards.length, 1, '并发无主题新连接只产生一个默认会话');
  const card = cards[0];
  assert.equal(card.isDefault, true);
  assert.equal(card.roundCount, 3);
  assert.equal(card.activeRoundIds.length, 3);
  assert.equal(card.runIds.length, 3);
  assert.equal(new Set(card.runIds).size, 3);
  const rounds = service.listPersistentSessionRounds(card.devSessionId, { scope: GLOBAL }).rounds;
  assert.deepEqual(new Set(rounds.map((round) => round.runtimeSessionId)), new Set(runtimeIds));
  const agentSet = new Set(rounds.flatMap((round) => round.operators.map((operator) => operator.agent)));
  assert.deepEqual([...agentSet].sort(), ['claude', 'codex', 'dsh']);
  await Promise.all(sessions.map((session) => service.close(session.getInfo().id, { scope: GLOBAL })));
  assert.equal(service.persistentSession(card.devSessionId, { scope: GLOBAL }).live, false);
  assert.equal(service.persistentSession(card.devSessionId, { scope: GLOBAL }).roundCount, 3);
});

test('时间线懒加载：事件分页 + 归档分页按轮读取；旧轮无归档时明确不可用', async (t) => {
  const root = tempRoot(t);
  const { service, transports } = createHarness({ root, ports: [{ path: 'COM18', pnpId: BOARD_A }] });
  t.after(() => service.dispose());

  const session = await openSerial(service, { channel: 'tool', agent: 'codex' });
  const runtimeId = session.getInfo().id;
  transports[0].emitData(Buffer.from('line one\nline two\n'));
  await pollArchiveText(service, { projectKey: PROJECT_A, sessionId: runtimeId, needle: 'line two' });
  const card = service.listPersistentSessions({ scope: GLOBAL })[0];
  const roundId = card.activeRoundId;

  const page1 = await service.readPersistentRoundTimeline(card.devSessionId, roundId, {
    scope: GLOBAL,
    eventOffset: 0,
    eventLimit: 1,
    offsetBytes: 0,
    maxBytes: 32,
  });
  assert.equal(page1.events.total >= 1, true);
  assert.equal(page1.events.offset, 0);
  assert.equal(page1.events.limit, 1);
  assert.equal(page1.events.items.length, 1);
  assert.equal(page1.events.items[0].kind, 'opened');
  assert.equal(page1.archive.available, true);
  assert.equal(page1.archive.eof, false, '小分页未到末尾');
  assert.equal(page1.archive.nextOffsetBytes > 0, true);

  const page2 = await service.readPersistentRoundTimeline(card.devSessionId, roundId, {
    scope: GLOBAL,
    eventOffset: 1,
    eventLimit: 1,
    offsetBytes: page1.archive.nextOffsetBytes,
    maxBytes: 4096,
  });
  assert.equal(Array.isArray(page2.events.items), true);
  assert.equal(page2.archive.available, true);
  const whole = await service.readPersistentRoundTimeline(card.devSessionId, roundId, { scope: GLOBAL, maxBytes: 64 * 1024 });
  assert.equal(archiveText(whole.archive).includes('line one'), true);
  assert.equal(archiveText(whole.archive).includes('line two'), true);
  assert.equal(whole.archive.eof, true);
  assert.equal(whole.archive.sessionId, runtimeId);
  assert.equal(whole.round.roundId, roundId);

  // 未知轮次/不存在的持久会话返回 null。
  assert.equal(await service.readPersistentRoundTimeline(card.devSessionId, 'run_missing', { scope: GLOBAL }), null);
  assert.equal(await service.readPersistentRoundTimeline('ps_missing', roundId, { scope: GLOBAL }), null);

  // 无归档场景（SSH 假会话没有 setLinePersister）：timeline 仍返回事件，archive 明确不可用。
  const ssh = await sshOpen(service);
  const sshCard = service.listPersistentSessions({ scope: GLOBAL }).find((entry) => entry.sessionType === 'ssh');
  const sshTimeline = await service.readPersistentRoundTimeline(sshCard.devSessionId, sshCard.activeRoundId, { scope: GLOBAL });
  assert.equal(sshTimeline.archive.available, false);
  assert.equal(sshTimeline.archive.bytes, '');
  assert.equal(sshTimeline.events.items[0].kind, 'opened');
  await service.close(ssh.getInfo().id, { scope: GLOBAL });
});

test('原始日志超容量滚动裁剪只标 gap 不删摘要；裁剪后摘要与缺口可查且重启保留', async (t) => {
  const root = tempRoot(t);
  const clockState = { value: 1_700_000_000_000 };
  const now = () => (clockState.value += 10);
  const first = createHarness({ root, now, ports: [{ path: 'COM18', pnpId: BOARD_A }] });

  const sessions = [];
  for (const text of ['pruned line one\n', 'pruned line two\n']) {
    const session = await openSerial(first.service, { channel: 'tool', agent: 'codex' });
    first.transports.at(-1).emitData(Buffer.from(text));
    await pollArchiveText(first.service, {
      projectKey: PROJECT_A,
      sessionId: session.getInfo().id,
      needle: text.trim(),
    });
    sessions.push(session);
    await first.service.close(session.getInfo().id, { scope: GLOBAL });
  }
  const cardBefore = first.service.listPersistentSessions({ scope: GLOBAL })[0];
  const devSessionId = cardBefore.devSessionId;
  const roundIdsBefore = [...cardBefore.runIds];
  assert.equal(cardBefore.roundCount, 2);
  assert.equal(cardBefore.gapCount, 0);

  const harness = actionHarness({
    services: { sessions: first.service, logs: { archive: first.archive } },
  });
  const pruned = await harness.call('logs.prune', {
    projectKey: PROJECT_A,
    days: 0,
    maxBytes: 1,
    dryRun: false,
  });
  assert.equal(pruned.ok, true);
  assert.equal(pruned.value.removed.length >= 1, true, '容量裁剪移除了原始日志目录');
  assert.equal(pruned.value.removed.every((entry) => entry.reason === 'capacity'), true);
  const archiveAfter = await first.archive.listSessions({ projectKey: PROJECT_A });
  assert.equal(archiveAfter.length, 0, '原始日志已被裁剪');

  // 摘要永久保留：会话仍在、轮次数量/ID 不变，仅新增 gap 标记。
  const cardAfter = first.service.persistentSession(devSessionId, { scope: GLOBAL });
  assert.ok(cardAfter !== null, '裁剪原始日志不删除持久会话');
  assert.equal(cardAfter.roundCount, 2);
  assert.deepEqual(cardAfter.runIds, roundIdsBefore);
  assert.equal(cardAfter.gapCount >= 1, true);
  assert.equal(cardAfter.gaps.every((gap) => gap.reason === 'archive-pruned'), true);
  const roundsAfter = first.service.listPersistentSessionRounds(devSessionId, { scope: GLOBAL });
  assert.equal(roundsAfter.total, 2);
  assert.equal(roundsAfter.rounds.every((round) => round.state === 'closed'), true);
  assert.equal(roundsAfter.rounds.some((round) => round.gaps.some((gap) => gap.pruneReason === 'capacity')), true);

  const prunedRoundId = roundsAfter.rounds[0].roundId;
  const timeline = await first.service.readPersistentRoundTimeline(devSessionId, prunedRoundId, { scope: GLOBAL });
  assert.equal(timeline.round.roundId, prunedRoundId);
  assert.equal(timeline.round.state, 'closed', '轮次摘要仍在');
  assert.equal(timeline.events.items.some((event) => event.kind === 'opened'), true);
  assert.equal(timeline.events.items.some((event) => event.kind === 'closed'), true);
  const gapEvent = timeline.events.items.find((event) => event.kind === 'gap');
  assert.equal(gapEvent !== undefined, true, '时间线记录裁剪缺口');
  assert.equal(gapEvent.source, 'system');
  assert.equal(timeline.round.gaps.length >= 1, true);
  assert.equal(timeline.archive.available, false);
  assert.equal(timeline.archive.bytes, '');
  assert.equal(timeline.archive.reason === 'archive-pruned' || timeline.archive.reason === 'log-missing', true);
  assert.equal(Array.isArray(timeline.archive.gaps), true);

  // 重启后摘要与缺口仍然可读，控制权不恢复。
  await first.service.dispose();
  const second = createHarness({ root, now, ports: [{ path: 'COM18', pnpId: BOARD_A }] });
  t.after(() => second.service.dispose());
  const cardsAfterRestart = second.service.listPersistentSessions({ scope: GLOBAL });
  assert.equal(cardsAfterRestart.length, 1);
  const restarted = cardsAfterRestart[0];
  assert.equal(restarted.devSessionId, devSessionId);
  assert.equal(restarted.roundCount, 2);
  assert.deepEqual(restarted.runIds, roundIdsBefore);
  assert.equal(restarted.gapCount, cardAfter.gapCount, '缺口标记跨重启保留');
  assert.equal(restarted.state, 'closed');
  assert.equal(restarted.live, false);
  assert.equal(second.service.listSessions({ scope: GLOBAL }).length, 0);
  const restartedTimeline = await second.service.readPersistentRoundTimeline(devSessionId, prunedRoundId, { scope: GLOBAL });
  assert.equal(restartedTimeline.round.state, 'closed');
  assert.equal(restartedTimeline.round.gaps.length >= 1, true);
  assert.equal(restartedTimeline.events.items.some((event) => event.kind === 'gap'), true);
  assert.equal(restartedTimeline.archive.available, false);
});

test('重启后多主题摘要与 interrupted 轮可读，缺口保留；重开只追加对应主题轮次', async (t) => {
  const root = tempRoot(t);
  const clockState = { value: 1_700_000_000_000 };
  const now = () => (clockState.value += 10);
  const first = createHarness({ root, now, ports: [{ path: 'COM18', pnpId: BOARD_A }] });

  // 默认会话先开合一次，归档随后被容量裁剪，留下 gap。
  const oldDefault = await openSerial(first.service, { channel: 'tool', agent: 'codex' });
  first.transports[0].emitData(Buffer.from('default old evidence\n'));
  await pollArchiveText(first.service, {
    projectKey: PROJECT_A,
    sessionId: oldDefault.getInfo().id,
    needle: 'default old evidence',
  });
  await first.service.close(oldDefault.getInfo().id, { scope: GLOBAL });
  const defaultBefore = first.service.listPersistentSessions({ scope: GLOBAL })[0];
  const defaultId = defaultBefore.devSessionId;

  // 手动新建命名主题并保持连接（未结束轮）直到模拟崩溃。
  const named = createTopic(first.service, defaultId, '夜班主题');
  const activeNamed = await openSerial(first.service, {
    topicSessionId: named.devSessionId,
    channel: 'tool',
    agent: 'claude',
  });
  first.transports.at(-1).emitData(Buffer.from('named active evidence\n'));
  await pollArchiveText(first.service, {
    projectKey: PROJECT_A,
    sessionId: activeNamed.getInfo().id,
    needle: 'named active evidence',
  });
  const harness = actionHarness({
    services: { sessions: first.service, logs: { archive: first.archive } },
  });
  const pruned = await harness.call('logs.prune', {
    projectKey: PROJECT_A,
    days: 0,
    maxBytes: 1,
    dryRun: false,
  });
  assert.equal(pruned.ok, true);
  // 默认会话旧轮已关闭且被裁剪；命名主题的活动轮仍在写，应该不会被剪掉。
  assert.equal(pruned.value.removed.length, 1);
  const defaultRoundId = first.service.persistentSession(defaultId, { scope: GLOBAL }).latestRoundId;
  assert.equal(first.service.persistentSession(defaultId, { scope: GLOBAL }).gapCount >= 1, true);

  await first.service.dispose();

  const second = createHarness({ root, now, ports: [{ path: 'COM18', pnpId: BOARD_A }] });
  t.after(() => second.service.dispose());
  const cards = second.service.listPersistentSessions({ scope: GLOBAL });
  assert.equal(cards.length, 2, '重启后默认与命名主题两张摘要卡都在');
  const defaultCard = cards.find((card) => card.devSessionId === defaultId);
  const namedCard = cards.find((card) => card.devSessionId === named.devSessionId);
  assert.ok(defaultCard !== undefined);
  assert.ok(namedCard !== undefined);
  assert.equal(defaultCard.roundCount, 1);
  assert.equal(defaultCard.state, 'closed');
  assert.equal(defaultCard.gapCount >= 1, true, '默认会话缺口跨重启保留');
  assert.equal(defaultCard.live, false);
  assert.equal(namedCard.isDefault, false);
  assert.equal(namedCard.topicName, '夜班主题');
  assert.equal(namedCard.roundCount, 1);
  assert.equal(namedCard.state, 'interrupted');
  assert.equal(namedCard.interrupted, true);
  assert.equal(namedCard.live, false);
  assert.equal(namedCard.closeReason, 'host-restart');

  const defaultTimeline = await second.service.readPersistentRoundTimeline(defaultId, defaultRoundId, { scope: GLOBAL });
  assert.equal(defaultTimeline.events.items.some((event) => event.kind === 'gap'), true);
  assert.equal(defaultTimeline.archive.available, false);
  const namedRoundId = namedCard.latestRoundId;
  const namedTimeline = await second.service.readPersistentRoundTimeline(named.devSessionId, namedRoundId, { scope: GLOBAL });
  assert.equal(namedTimeline.round.state, 'interrupted');
  assert.deepEqual(namedTimeline.events.items.map((event) => event.kind), ['opened', 'interrupted']);
  assert.equal(namedTimeline.archive.available, true, '活动轮归档未被裁剪，重启后仍可读');
  assert.equal(archiveText(namedTimeline.archive).includes('named active evidence'), true);
  assert.equal(second.service.listSessions({ scope: GLOBAL }).length, 0, '重启不恢复控制权');

  // 重启后只在指定主题上追加新轮次，默认会话保持 1 轮与缺口。
  const reopened = await openSerial(second.service, {
    topicSessionId: named.devSessionId,
    channel: 'tool',
    agent: 'claude',
  });
  assert.equal(second.service.persistentSession(named.devSessionId, { scope: GLOBAL }).roundCount, 2);
  assert.equal(second.service.persistentSession(defaultId, { scope: GLOBAL }).roundCount, 1);
  assert.equal(second.service.persistentSession(defaultId, { scope: GLOBAL }).gapCount, defaultCard.gapCount);
  assert.equal(second.service.persistentSession(named.devSessionId, { scope: GLOBAL }).liveSessionId, reopened.getInfo().id);
  await second.service.close(reopened.getInfo().id, { scope: GLOBAL });
});

test('旧数据幂等迁移：不误合并、不清历史、不重复补事件', async (t) => {
  const root = tempRoot(t);
  const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
  const legacyRound = (id, openedAt, closedAt) => ({
    roundId: id,
    runId: id,
    devSessionId: 'legacy',
    projectKey: PROJECT_A,
    channelId: `${id}:serial`,
    runtimeSessionId: id,
    role: 'serial',
    state: 'closed',
    openedAt,
    closedAt,
    closeReason: 'closed',
    generation: 1,
    reconnects: 0,
    operators: [{ actor: 'human', kind: 'panel', agent: null, clientId: null, action: 'open', at: openedAt }],
    events: [
      { seq: 1, at: openedAt, kind: 'opened', generation: 1, actor: 'human', actorKind: 'panel', agent: null, clientId: null, detail: null },
      { seq: 2, at: closedAt, kind: 'closed', generation: 1, actor: 'human', actorKind: 'panel', agent: null, clientId: null, detail: null },
    ],
    archive: null,
    gaps: [],
    nextSeq: 3,
    display: { path: 'COM18', baudRate: 115200, stableId: BOARD_A },
  });
  const legacySession = (devSessionId, name, rounds, extra = {}) => ({
    devSessionId,
    projectKey: PROJECT_A,
    objectKey: `serial:stable:${BOARD_A}`,
    identityKind: 'serial-stable',
    identityTrusted: true,
    role: 'serial',
    targetDeviceId: 'serial-device:legacy',
    executionHostId: 'local-host:legacy',
    name,
    display: { name, path: 'COM18', baudRate: 115200, stableId: BOARD_A },
    createdAt: 100,
    updatedAt: 300,
    rounds: rounds.map((round) => ({ ...round, devSessionId })),
    ...extra,
  });
  // 模拟旧版本地文件：同对象下已存在两条历史记录（旧实现可能重复建卡），新实现不得替用户合并或丢历史。
  const legacyDoc = {
    version: 1,
    sessions: [
      legacySession('ps_legacy_default', 'COM18', [legacyRound('run_legacy_1', 100, 200)]),
      legacySession('ps_legacy_extra', 'COM18 旧主题', [legacyRound('run_legacy_2', 200, 300)]),
    ],
  };
  writeFileSync(filePath, JSON.stringify(legacyDoc, null, 2));

  const store1 = new PersistentSessionStore({ filePath, now: () => 500 });
  const sessions1 = store1.list({ scope: GLOBAL });
  assert.equal(sessions1.length, 2, '旧数据两条记录都保留，不自动合并');
  assert.deepEqual(new Set(sessions1.map((session) => session.devSessionId)), new Set(['ps_legacy_default', 'ps_legacy_extra']));
  const defaultLegacy = sessions1.find((session) => session.devSessionId === 'ps_legacy_default');
  const extraLegacy = sessions1.find((session) => session.devSessionId === 'ps_legacy_extra');
  assert.equal(defaultLegacy.isDefault, true, '同对象第一条成为默认会话');
  assert.equal(defaultLegacy.topicName, null);
  assert.equal(defaultLegacy.rounds.length, 1);
  assert.equal(defaultLegacy.rounds[0].roundId, 'run_legacy_1');
  assert.equal(extraLegacy.isDefault, false, '同对象第二条保成独立主题会话，不被合并');
  assert.equal(extraLegacy.topicName, 'COM18 旧主题');
  assert.equal(extraLegacy.rounds.length, 1);
  assert.equal(extraLegacy.rounds[0].roundId, 'run_legacy_2');
  assert.equal(extraLegacy.rounds[0].events.length, 2, '旧轮事件历史完整保留');
  assert.equal(defaultLegacy.rounds[0].roundNumber, 1, '旧数据轮次号按时间顺序补齐');
  assert.equal(extraLegacy.rounds[0].roundNumber, 1);

  // 再次加载（幂等）：不新增会话/轮次/事件，不重复补 interrupted 或 gap。
  const beforeReload = JSON.stringify(store1.list({ scope: GLOBAL }));
  const store2 = new PersistentSessionStore({ filePath, now: () => 600 });
  const sessions2 = store2.list({ scope: GLOBAL });
  assert.equal(sessions2.length, 2);
  assert.equal(JSON.stringify(sessions2), beforeReload, '二次加载迁移幂等');

  // 迁移后的摘要卡/轮次/时间线可用，历史可读。
  const harness = createHarness({ root, store: store2, withArchive: false, ports: [{ path: 'COM18', pnpId: BOARD_A }] });
  t.after(() => harness.service.dispose());
  const cards = harness.service.listPersistentSessions({ scope: GLOBAL });
  assert.equal(cards.length, 2);
  const legacyCard = harness.service.persistentSession('ps_legacy_default', { scope: GLOBAL });
  assert.equal(legacyCard.roundCount, 1);
  assert.equal(legacyCard.state, 'closed');
  const timeline = await harness.service.readPersistentRoundTimeline('ps_legacy_default', 'run_legacy_1', { scope: GLOBAL });
  assert.deepEqual(timeline.events.items.map((event) => event.kind), ['opened', 'closed']);
  assert.equal(timeline.events.items[0].source, 'human');
  assert.equal(timeline.round.roundNumber, 1);
  assert.equal(timeline.archive.available, false);
  assert.equal(timeline.archive.reason, 'no-archive');
});

test('sessions.list 叠加 persistentSessions（MCP 同源）与壳能力懒加载/建主题；桩服务保持旧返回形状', async (t) => {
  const { service } = createHarness({
    ports: [{ path: 'COM18', pnpId: BOARD_A }],
  });
  t.after(() => service.dispose());

  const session = await openSerial(service, { channel: 'tool', agent: 'codex' });
  const card = service.listPersistentSessions({ scope: GLOBAL })[0];
  const harness = actionHarness({ services: { sessions: service } });

  const rootListed = await harness.call('sessions.list', {});
  assert.equal(rootListed.ok, true);
  assert.equal(rootListed.value.sessions.length, 1);
  assert.equal(Array.isArray(rootListed.value.persistentSessions), true);
  assert.equal(rootListed.value.persistentSessions.length, 1);
  assert.equal(rootListed.value.persistentSessions[0].devSessionId, card.devSessionId);
  assert.equal(rootListed.value.persistentSessions[0].liveSessionId, session.getInfo().id);
  assert.equal(rootListed.value.persistentSessions[0].objectName.includes('COM18'), true);
  assert.equal(rootListed.value.persistentSessions[0].objectTopicCount, 1);
  assert.equal(rootListed.value.persistentSessions[0].latestRoundNumber, 1);

  // 项目令牌只看到本项目持久卡（MCP serial_list 复用同一 value）。
  const projectToken = harness.tokenForProject(PROJECT_A, 'cli');
  const projectListed = await harness.call('sessions.list', {}, { token: projectToken });
  assert.equal(projectListed.ok, true);
  assert.equal(projectListed.value.projectKey, PROJECT_A);
  assert.equal(projectListed.value.persistentSessions.length, 1);
  const otherToken = harness.tokenForProject(PROJECT_B, 'cli');
  const otherListed = await harness.call('sessions.list', {}, { token: otherToken });
  assert.equal(otherListed.ok, true);
  assert.equal(otherListed.value.persistentSessions.length, 0);

  // 壳能力：按轮次/时间线懒加载，只读，root+shell 人类身份才可用。
  const roundsCall = await harness.callShell('sessions.persistent.rounds', {
    devSessionId: card.devSessionId,
    projectKey: PROJECT_A,
    offset: 0,
    limit: 10,
  });
  assert.equal(roundsCall.ok, true);
  assert.equal(roundsCall.value.total, 1);
  assert.equal(roundsCall.value.rounds[0].roundId, card.activeRoundId);
  const timelineCall = await harness.callShell('sessions.persistent.timeline', {
    devSessionId: card.devSessionId,
    roundId: card.activeRoundId,
    projectKey: PROJECT_A,
    eventLimit: 10,
  });
  assert.equal(timelineCall.ok, true);
  assert.equal(timelineCall.value.round.roundId, card.activeRoundId);
  assert.equal(timelineCall.value.round.roundNumber, 1);
  assert.equal(timelineCall.value.events.items[0].kind, 'opened');
  assert.equal(timelineCall.value.events.items[0].source, 'agent');

  // 壳能力手动新建命名主题会话（同一对象，不改变已有连接归属）。
  const topicCreated = await harness.callShell('sessions.persistent.topic.create', {
    projectKey: PROJECT_A,
    baseDevSessionId: card.devSessionId,
    name: '壳创建主题',
  });
  assert.equal(topicCreated.ok, true);
  assert.equal(topicCreated.value.isDefault, false);
  assert.equal(topicCreated.value.topicName, '壳创建主题');
  assert.equal(topicCreated.value.objectKey, card.objectKey);
  assert.equal(service.persistentSession(card.devSessionId, { scope: GLOBAL }).liveSessionId, session.getInfo().id);

  const denied = await harness.callShell('sessions.persistent.rounds', {
    devSessionId: card.devSessionId,
  }, { token: projectToken });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'host/unauthorized');

  // 桩服务（无持久会话方法）保持旧严格形状，不凭空多字段。
  const stub = actionHarness({ services: { sessions: { listSessions: () => [] } } });
  const stubListed = await stub.call('sessions.list', {});
  assert.deepEqual(stubListed, { ok: true, value: { projectKey: null, sessions: [] } });
  const unavailable = await stub.callShell('sessions.persistent.rounds', { devSessionId: 'x' });
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.error.code, 'session/persistent-unavailable');

  // 持久文件路径落在隔离根；MCP 工具预算不变。
  const t2 = tempRoot(t);
  assert.equal(persistentSessionFilePath({ logsDir: join(t2, 'logs') }), join(t2, 'persistent-sessions.json'));
  assert.equal(TOOL_NAMES.length, 17);
  assert.equal(Buffer.byteLength(JSON.stringify(TOOLS)) <= 18432, true);
});

test('身份键纯函数：强稳定身份规范化、COM 回退临时键、SSH 以主机+账号为键', () => {
  const strongA = persistentSerialIdentity({ stableId: BOARD_A });
  const strongLower = persistentSerialIdentity({ stableId: 'usb\\vid_303a&pid_1001\\a' });
  assert.equal(strongA.identityKind, 'serial-stable');
  assert.equal(strongA.identityTrusted, true);
  assert.equal(strongA.objectKey, strongLower.objectKey, 'PnP 形态大小写归一后同一对象键');
  assert.equal(persistentSerialIdentity({ stableId: 'COM18' }).identityKind, 'ephemeral');
  const tempA = persistentSerialIdentity({ stableId: null });
  const tempB = persistentSerialIdentity({ stableId: null });
  assert.equal(tempA.identityKind, 'ephemeral');
  assert.equal(tempA.identityTrusted, false);
  assert.notEqual(tempA.objectKey, tempB.objectKey);
  const explicit = persistentSerialIdentity({ targetDeviceId: 'board-confirmed-1' });
  assert.equal(explicit.identityKind, 'serial-target');
  assert.equal(explicit.objectKey, 'serial:target:board-confirmed-1');
  const sshA = persistentSshIdentity({ host: 'Build.Local', port: 22, user: 'dev' });
  const sshB = persistentSshIdentity({ host: 'build.local', port: 22, user: 'dev' });
  assert.equal(sshA.identityKind, 'ssh-account');
  assert.equal(sshA.objectKey, sshB.objectKey, 'SSH 主机大小写归一后同键');
  assert.notEqual(persistentSshIdentity({ host: 'build.local', port: 22, user: 'root' }).objectKey, sshA.objectKey);
  assert.notEqual(persistentSshIdentity({ host: 'other.local', port: 22, user: 'dev' }).objectKey, sshA.objectKey);
});
