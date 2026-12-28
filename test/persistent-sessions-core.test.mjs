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
import * as nodeFs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SerialLogService } from '../host/serial-service.js';
import { ChannelArchiveWriter } from '../host/log-archive.js';
import {
  PersistentSessionError,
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
import { TOOLS, TOOL_NAMES, rpcRequest } from '../host/mcp-face.js';

const PROJECT_A = 'persistent-proj-a';
const PROJECT_B = 'persistent-proj-b';
const scopeOf = (projectKey) => resolveScope({ level: 'project', projectKey });

class FakeTransport {
  constructor() {
    this.opened = false;
    this.closed = false;
    this.closeCalls = 0;
    this.dataListener = null;
    this.errorListener = null;
    this.closeListener = null;
    this.writes = [];
  }

  async open() { this.opened = true; }
  async close() { this.closeCalls += 1; this.closed = true; this.closeListener?.(); }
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
  const sshSessions = [];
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
    createSshTerminalSession: (options) => {
      const session = new FakeSshSession(options);
      sshSessions.push(session);
      return session;
    },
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
  return { service, store: persistent, archive, transports, sshSessions, state, clock, root };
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


/* ───────────────────────── DOT 回归测试（PR-1 首轮修复） ───────────────────────── */

function instrumentedFileSystem(state = {}) {
  const counts = {
    renameAttempts: 0,
    renameSuccesses: 0,
    targetUnlinks: 0,
    tempUnlinks: 0,
    journalWrites: 0,
    journalFsyncs: 0,
    snapshotTemps: 0,
    snapshotReads: 0,
    journalReads: 0,
    tempReads: 0,
    journalUnlinks: 0,
  };
  const fdPaths = new Map();
  const fs = {
    existsSync: (target) => nodeFs.existsSync(target),
    readFileSync(target, ...args) {
      const name = String(target);
      if (state.snapshotPath !== undefined && target === state.snapshotPath) {
        counts.snapshotReads += 1;
        if (state.failReadSnapshot === true) {
          const error = new Error('injected EIO on snapshot read');
          error.code = 'EIO';
          throw error;
        }
      }
      if (state.journalPath !== undefined && target === state.journalPath) {
        counts.journalReads += 1;
        if (state.failReadJournal === true) {
          const error = new Error('injected EIO on journal read');
          error.code = 'EIO';
          throw error;
        }
      }
      if (name.includes('.tmp-')) {
        counts.tempReads += 1;
        if (state.failReadTemp === true) {
          const error = new Error('injected EIO on temp verify read');
          error.code = 'EIO';
          throw error;
        }
      }
      return nodeFs.readFileSync(target, ...args);
    },
    mkdirSync: (...args) => nodeFs.mkdirSync(...args),
    openSync(target, flags, mode) {
      if (state.failJournalOpen === true && String(target).endsWith('.journal')) {
        const error = new Error('injected ENOSPC on journal open');
        error.code = 'ENOSPC';
        throw error;
      }
      if (String(target).includes('.tmp-')) counts.snapshotTemps += 1;
      const fd = nodeFs.openSync(target, flags, mode);
      fdPaths.set(fd, String(target));
      return fd;
    },
    writeSync(fd, buffer, offset, length, position) {
      const isJournal = fdPaths.get(fd)?.endsWith('.journal') === true;
      if (state.failJournalWrite === true && isJournal) {
        const error = new Error('injected EIO on journal write');
        error.code = 'EIO';
        throw error;
      }
      if (isJournal && state.journalInjectArmed === true
        && (state.journalInjectMode === 'json-mid'
          || state.journalInjectMode === 'before-newline'
          || state.journalInjectMode === 'short-write')) {
        state.journalInjectArmed = false;
        const prefix = state.journalInjectMode === 'before-newline'
          ? Math.max(0, length - 1)
          : Math.max(1, Math.floor(length / 2));
        if (prefix > 0) {
          const partial = nodeFs.writeSync(fd, buffer, offset, prefix, position);
          counts.journalWrites += 1;
          if (state.journalInjectMode === 'short-write') return partial;
        }
        const error = new Error(`injected EIO at ${state.journalInjectMode} on journal write`);
        error.code = 'EIO';
        throw error;
      }
      const written = nodeFs.writeSync(fd, buffer, offset, length, position);
      if (isJournal) counts.journalWrites += 1;
      return written;
    },
    closeSync: (fd) => {
      fdPaths.delete(fd);
      return nodeFs.closeSync(fd);
    },
    fsyncSync(fd) {
      const isJournal = fdPaths.get(fd)?.endsWith('.journal') === true;
      if (isJournal) counts.journalFsyncs += 1;
      if (isJournal && state.journalInjectMode === 'after-line-sync' && state.journalInjectArmed === true) {
        state.journalInjectArmed = false;
        const error = new Error('injected EIO on journal fsync after full line');
        error.code = 'EIO';
        throw error;
      }
      return nodeFs.fsyncSync(fd);
    },
    renameSync(from, to) {
      counts.renameAttempts += 1;
      if (typeof state.failRename === 'function' && state.failRename(counts.renameAttempts, from, to)) {
        const error = new Error('injected EPERM on rename');
        error.code = 'EPERM';
        throw error;
      }
      counts.renameSuccesses += 1;
      return nodeFs.renameSync(from, to);
    },
    unlinkSync(target) {
      if (state.targetPath !== undefined && target === state.targetPath) counts.targetUnlinks += 1;
      else if (state.journalPath !== undefined && target === state.journalPath) counts.journalUnlinks += 1;
      else counts.tempUnlinks += 1;
      return nodeFs.unlinkSync(target);
    },
  };
  return { fs, counts, state };
}

function legacySnapshotDocument() {
  const legacyRound = (id, openedAt, closedAt, devSessionId) => ({
    roundId: id,
    runId: id,
    devSessionId,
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
  return {
    version: 1,
    sessions: [{
      devSessionId: 'ps_legacy_atomic',
      projectKey: PROJECT_A,
      objectKey: `serial:stable:${BOARD_A}`,
      identityKind: 'serial-stable',
      identityTrusted: true,
      role: 'serial',
      targetDeviceId: 'serial-device:legacy',
      executionHostId: 'local-host:legacy',
      name: 'COM18',
      display: { name: 'COM18', path: 'COM18', baudRate: 115200, stableId: BOARD_A },
      createdAt: 100,
      updatedAt: 300,
      rounds: [legacyRound('run_legacy_atomic', 100, 200, 'ps_legacy_atomic')],
    }],
  };
}

test('DOT-001 原子快照：迁移 rename 永久失败不清旧记录、不 unlink 唯一有效文件，重启可恢复历史', (t) => {
  const root = tempRoot(t);
  const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
  nodeFs.mkdirSync(join(root, 'logs'), { recursive: true });
  const originalText = JSON.stringify(legacySnapshotDocument(), null, 2);
  writeFileSync(filePath, originalText);
  // 模拟上次进程在临时文件写完后、rename 前退出留下的孤儿临时文件。
  const orphanTemp = `${filePath}.tmp-999999-deadbeef`;
  writeFileSync(orphanTemp, '{"version":1,"sessions":[{"devSessionId":"partial');

  const failing = instrumentedFileSystem({
    targetPath: filePath,
    failRename: () => true,
  });
  // 迁移写入失败不崩溃、不删除主文件；旧版本必须保持可读。
  const store = new PersistentSessionStore({
    filePath,
    now: () => 500,
    fileSystem: failing.fs,
  });
  assert.equal(failing.counts.renameAttempts, 3, '原子替换按预算重试 3 次');
  assert.equal(failing.counts.renameSuccesses, 0);
  assert.equal(failing.counts.targetUnlinks, 0, '绝不能先 unlink 唯一有效主文件');
  assert.equal(nodeFs.readFileSync(filePath, 'utf8'), originalText, 'rename 失败后旧主文件字节原样保留');
  assert.deepEqual(store.listSummaries({ scope: GLOBAL }).map((item) => item.devSessionId), ['ps_legacy_atomic']);

  // 正常重启：旧 v1 文件仍可加载并完成幂等迁移，历史/事件完整。
  const restarted = new PersistentSessionStore({ filePath, now: () => 600 });
  const sessions = restarted.list({ scope: GLOBAL });
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].devSessionId, 'ps_legacy_atomic');
  assert.equal(sessions[0].rounds.length, 1);
  assert.equal(sessions[0].rounds[0].roundId, 'run_legacy_atomic');
  assert.equal(sessions[0].rounds[0].events.length, 2);
  assert.equal(sessions[0].rounds[0].roundNumber, 1);
  const migrated = JSON.parse(nodeFs.readFileSync(filePath, 'utf8'));
  assert.equal(migrated.version, 2);
  assert.equal(migrated.sessions[0].rounds[0].roundId, 'run_legacy_atomic');
});

test('DOT-001 原子快照：rename 重试成功即替换主文件；compact 失败保留旧快照+增量日志并可重启恢复', (t) => {
  const root = tempRoot(t);
  const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
  nodeFs.mkdirSync(join(root, 'logs'), { recursive: true });
  writeFileSync(filePath, JSON.stringify(legacySnapshotDocument(), null, 2));
  const retrying = instrumentedFileSystem({
    targetPath: filePath,
    failRename: (attempt) => attempt <= 2,
  });
  const migratedStore = new PersistentSessionStore({
    filePath,
    now: () => 700,
    fileSystem: retrying.fs,
  });
  assert.equal(retrying.counts.renameAttempts, 3);
  assert.equal(retrying.counts.renameSuccesses, 1);
  assert.equal(retrying.counts.targetUnlinks, 0);
  assert.equal(migratedStore.list({ scope: GLOBAL })[0].rounds[0].roundId, 'run_legacy_atomic');
  assert.equal(JSON.parse(nodeFs.readFileSync(filePath, 'utf8')).version, 2);

  // 再做一轮增量写入，然后让下一次 compact 原子替换失败：旧快照必须保留，日志不能丢。
  const open = migratedStore.openRound({
    projectKey: PROJECT_A,
    objectKey: `serial:stable:${BOARD_A}`,
    role: 'serial',
    runtimeSessionId: 'rt-dot001',
    display: { path: 'COM18' },
    at: 710,
  });
  migratedStore.endRound({
    devSessionId: open.devSessionId,
    roundId: open.roundId,
    runtimeSessionId: 'rt-dot001',
    actor: 'human',
    kind: 'panel',
    reason: 'closed',
    at: 720,
  });
  const beforeSnapshot = nodeFs.readFileSync(filePath, 'utf8');
  const journalPath = `${filePath}.journal`;
  assert.equal(nodeFs.existsSync(journalPath), true, '增量日志独立落盘');
  const journalBefore = nodeFs.readFileSync(journalPath, 'utf8');

  const failingCompact = instrumentedFileSystem({
    targetPath: filePath,
    failRename: () => true,
  });
  const failingStore = new PersistentSessionStore({
    filePath,
    now: () => 800,
    fileSystem: failingCompact.fs,
  });
  assert.throws(
    () => failingStore.compact(),
    (error) => error?.code === 'session/persistent-save-failed',
  );
  assert.equal(failingCompact.counts.targetUnlinks, 0, 'compact 失败也不 unlink 主文件');
  assert.equal(nodeFs.readFileSync(filePath, 'utf8'), beforeSnapshot, '旧快照未被破坏');
  assert.equal(nodeFs.readFileSync(journalPath, 'utf8'), journalBefore, '增量日志仍保留');

  const restarted = new PersistentSessionStore({ filePath, now: () => 900 });
  const summary = restarted.getSummary(open.devSessionId, { scope: GLOBAL });
  assert.equal(summary.roundCount, 2);
  assert.equal(summary.latest.roundNumber, 2);
  assert.equal(summary.latest.state, 'closed');
});

test('DOT-001 增量日志：半行/坏尾不丢前面记录，重启后继续追加可恢复；孤儿临时文件被忽略', (t) => {
  const root = tempRoot(t);
  const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
  const store = new PersistentSessionStore({ filePath, now: () => 1000 });
  const first = store.openRound({
    projectKey: PROJECT_A,
    objectKey: `serial:stable:${BOARD_A}`,
    role: 'serial',
    runtimeSessionId: 'rt-1',
    display: { path: 'COM18' },
    at: 1001,
  });
  store.endRound({
    devSessionId: first.devSessionId,
    roundId: first.roundId,
    runtimeSessionId: 'rt-1',
    actor: 'human',
    kind: 'panel',
    reason: 'closed',
    at: 1002,
  });
  const journalPath = `${filePath}.journal`;
  assert.equal(nodeFs.existsSync(journalPath), true);
  // 模拟进程在写日志行中途崩溃：留下没有换行的半行 JSON。
  nodeFs.appendFileSync(journalPath, '{"v":1,"seq":999,"t":"open","round":');
  writeFileSync(`${filePath}.tmp-12345-crash`, '{"version":2,"seq":999,"sessions":[');

  const restarted = new PersistentSessionStore({ filePath, now: () => 1100 });
  assert.equal(restarted.getSummary(first.devSessionId, { scope: GLOBAL }).roundCount, 1);
  assert.equal(restarted.getSummary(first.devSessionId, { scope: GLOBAL }).latest.state, 'closed');
  const second = restarted.openRound({
    projectKey: PROJECT_A,
    objectKey: `serial:stable:${BOARD_A}`,
    role: 'serial',
    runtimeSessionId: 'rt-2',
    display: { path: 'COM18' },
    at: 1101,
  });
  assert.equal(second.roundId !== first.roundId, true);
  restarted.endRound({
    devSessionId: second.devSessionId,
    roundId: second.roundId,
    runtimeSessionId: 'rt-2',
    actor: 'human',
    kind: 'panel',
    reason: 'closed',
    at: 1102,
  });

  const final = new PersistentSessionStore({ filePath, now: () => 1200 });
  const summary = final.getSummary(first.devSessionId, { scope: GLOBAL });
  assert.equal(summary.roundCount, 2);
  assert.equal(summary.latest.roundNumber, 2);
  assert.equal(summary.latest.state, 'closed');
});

test('DOT-002 关闭收尾：endRound 抛错也 finally 释放硬件/注册表，保留轮次映射并可 close 重试恢复', async (t) => {
  const root = tempRoot(t);
  const base = new PersistentSessionStore({ filePath: null, now: () => 2100 });
  let failEnd = true;
  const store = {
    openRound: (...args) => base.openRound(...args),
    resolveOpenSession: (...args) => base.resolveOpenSession(...args),
    list: (...args) => base.list(...args),
    get: (...args) => base.get(...args),
    getSummary: (...args) => base.getSummary(...args),
    listSummaries: (...args) => base.listSummaries(...args),
    getRoundsPage: (...args) => base.getRoundsPage(...args),
    getRoundContext: (...args) => base.getRoundContext(...args),
    getRound: (...args) => base.getRound(...args),
    attachRound: (...args) => base.attachRound(...args),
    onRuntimeState: (...args) => base.onRuntimeState(...args),
    markArchivePruned: (...args) => base.markArchivePruned(...args),
    markArchiveMissing: (...args) => base.markArchiveMissing(...args),
    endRound: (...args) => {
      if (failEnd) {
        throw new PersistentSessionError('session/persistent-save-failed', 'injected endRound failure');
      }
      return base.endRound(...args);
    },
  };
  const harness = createHarness({ root, store, ports: [{ path: 'COM18', pnpId: BOARD_A }] });
  t.after(() => harness.service.dispose());
  const session = await openSerial(harness.service);
  const runtimeId = session.getInfo().id;
  const before = harness.service.listPersistentSessions({ scope: GLOBAL })[0];
  assert.equal(before.activeRoundId !== null, true);

  await assert.rejects(
    () => harness.service.close(runtimeId, { scope: GLOBAL }),
    (error) => error?.code === 'session/close-failed',
  );
  // 旧实现在这里会漏掉 registry / closing / opening 清理，并先删掉轮次映射。
  assert.equal(harness.transports[0].closed, true, '硬件已释放');
  assert.deepEqual(harness.service.listSessions({ scope: GLOBAL }), [], '注册表条目必须已移除');
  assert.deepEqual(harness.service.closingSessionIds, [], 'closing 标记必须已清理');
  const pending = base.getSummary(before.devSessionId, { scope: GLOBAL });
  assert.equal(pending.roundCount, 1);
  assert.equal(pending.activeRounds.length, 1, '持久封轮失败保留 active 轮');
  assert.equal(pending.activeRoundId, before.activeRoundId);

  failEnd = false;
  assert.equal(await harness.service.close(runtimeId, { scope: GLOBAL }), true, '重试 close 仅补封轮');
  const recovered = base.getSummary(before.devSessionId, { scope: GLOBAL });
  assert.equal(recovered.roundCount, 1, '重试不新增轮次');
  assert.equal(recovered.activeRounds.length, 0);
  assert.equal(recovered.latest.roundId, before.activeRoundId);
  assert.equal(recovered.latest.state, 'closed');
  assert.equal(await harness.service.close(runtimeId, { scope: GLOBAL }), false);
});

test('DOT-002 关闭收尾：持久摘要写入失败仍释放硬件/注册表，冻结库拒绝同进程盲重试，重启不伪造完成', async (t) => {
  const root = tempRoot(t);
  const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
  const journalPath = `${filePath}.journal`;
  const disk = instrumentedFileSystem({ failJournalOpen: false });
  const store = new PersistentSessionStore({
    filePath,
    now: () => 2000,
    fileSystem: disk.fs,
  });
  const harness = createHarness({ root, store, ports: [{ path: 'COM18', pnpId: BOARD_A }] });
  t.after(() => harness.service.dispose());

  const session = await openSerial(harness.service);
  const runtimeId = session.getInfo().id;
  const before = harness.service.listPersistentSessions({ scope: GLOBAL });
  assert.equal(before.length, 1);
  const devSessionId = before[0].devSessionId;
  assert.equal(before[0].activeRoundId !== null, true);
  assert.equal(harness.transports.length, 1);

  disk.state.failJournalOpen = true;
  await assert.rejects(
    () => harness.service.close(runtimeId, { scope: GLOBAL, actor: 'human', kind: 'panel' }),
    (error) => error?.code === 'session/close-failed' && error?.details?.reason === 'session/persistent-save-failed'
      && error?.details?.degraded === true && error?.details?.storageReason === 'journal-write-failed',
  );
  // 硬件已关闭、注册表/closing 已清理，不能因持久化失败卡在 closing 或残留会话条目。
  assert.equal(harness.transports[0].closed, true, '会话关闭完成，硬件释放');
  assert.equal(harness.transports[0].closeCalls, 1);
  assert.deepEqual(harness.service.listSessions({ scope: GLOBAL }), []);
  assert.deepEqual(harness.service.closingSessionIds, [], 'closing 收尾不能跳过');
  // 映射/轮次仍保留：轮次仍是同一 active 轮，不能被删或丢失。
  assert.equal(store.isDegraded, true, '写失败立即冻结库');
  assert.equal(store.degraded?.reason, 'journal-write-failed');
  const pendingSummary = store.getSummary(devSessionId, { scope: GLOBAL });
  assert.equal(pendingSummary.roundCount, 1);
  assert.equal(pendingSummary.activeRounds.length, 1, '持久失败保留活跃轮映射');
  assert.equal(pendingSummary.latest.roundId, before[0].activeRoundId);
  assert.equal(harness.service.pendingPersistentCloseOf(runtimeId, { scope: scopeOf(PROJECT_A) }) !== null, true);
  const faultSnapshot = nodeFs.readFileSync(filePath);
  const faultJournal = nodeFs.readFileSync(journalPath);

  disk.state.failJournalOpen = false;
  await assert.rejects(
    () => harness.service.close(runtimeId, { scope: GLOBAL, actor: 'human', kind: 'panel' }),
    (error) => error?.code === 'session/close-failed'
      && (error?.details?.degraded === true || error?.details?.details?.degraded === true),
    '同进程盲重试必须被冻结态拒绝，不得伪造封轮成功',
  );
  assert.equal(harness.transports[0].closeCalls, 1, '拒绝补封不得再次关闭硬件');
  assert.equal(nodeFs.readFileSync(filePath).equals(faultSnapshot), true, '冻结期快照原件不变');
  assert.equal(nodeFs.readFileSync(journalPath).equals(faultJournal), true, '冻结期日志原件不变');
  const stillPending = store.getSummary(devSessionId, { scope: GLOBAL });
  assert.equal(stillPending.roundCount, 1);
  assert.equal(stillPending.activeRounds.length, 1);

  // 重启按已验证记录恢复：没有完整 end 记录，不得伪造 closed 成功。
  await harness.service.dispose();
  const restarted = new PersistentSessionStore({ filePath, now: () => 2100 });
  assert.equal(restarted.isDegraded, false);
  const recovered = restarted.getSummary(devSessionId, { scope: GLOBAL });
  assert.equal(recovered.roundCount, 1);
  assert.equal(recovered.activeRounds.length, 0);
  assert.equal(recovered.latest.state, 'interrupted');
  assert.equal(recovered.latest.closeReason, 'host-restart');
  const recoveredRound = restarted.getRoundContext(devSessionId, before[0].activeRoundId, { scope: GLOBAL }).round;
  assert.equal(recoveredRound.events.some((event) => event.kind === 'closed'), false, '失败回包不得落成 closed 凭据');
});

test('DOT-002 关闭收尾：日志 write 失败也按同一路径收尾，冻结后拒绝同进程补封且重启按中断恢复', async (t) => {
  const root = tempRoot(t);
  const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
  const journalPath = `${filePath}.journal`;
  const disk = instrumentedFileSystem();
  const store = new PersistentSessionStore({
    filePath,
    now: () => 2500,
    fileSystem: disk.fs,
  });
  const harness = createHarness({ root, store, ports: [{ path: 'COM18', pnpId: BOARD_A }] });
  t.after(() => harness.service.dispose());
  const session = await openSerial(harness.service);
  const runtimeId = session.getInfo().id;
  const card = harness.service.listPersistentSessions({ scope: GLOBAL })[0];
  const devSessionId = card.devSessionId;

  disk.state.failJournalWrite = true;
  await assert.rejects(
    () => harness.service.close(runtimeId, { scope: GLOBAL }),
    (error) => error?.code === 'session/close-failed'
      && (error?.details?.degraded === true || error?.details?.details?.degraded === true),
  );
  assert.equal(harness.transports[0].closed, true);
  assert.equal(harness.transports[0].closeCalls, 1);
  assert.deepEqual(harness.service.listSessions({ scope: GLOBAL }), []);
  assert.deepEqual(harness.service.closingSessionIds, []);
  assert.equal(store.isDegraded, true);
  assert.equal(store.degraded?.reason, 'journal-write-failed');
  assert.equal(store.getSummary(devSessionId, { scope: GLOBAL }).activeRounds.length, 1);
  const faultSnapshot = nodeFs.readFileSync(filePath);
  const faultJournal = nodeFs.readFileSync(journalPath);

  disk.state.failJournalWrite = false;
  await assert.rejects(
    () => harness.service.close(runtimeId, { scope: GLOBAL }),
    (error) => error?.code === 'session/close-failed'
      && (error?.details?.degraded === true || error?.details?.details?.degraded === true),
    '写失败冻结后不得同进程盲重试成功',
  );
  assert.equal(harness.transports[0].closeCalls, 1);
  assert.equal(nodeFs.readFileSync(filePath).equals(faultSnapshot), true);
  assert.equal(nodeFs.readFileSync(journalPath).equals(faultJournal), true);
  await harness.service.dispose();
  const restarted = new PersistentSessionStore({ filePath, now: () => 2600 });
  const summary = restarted.getSummary(devSessionId, { scope: GLOBAL });
  assert.equal(summary.latest.state, 'interrupted');
  assert.equal(summary.latest.closeReason, 'host-restart');
  assert.equal(summary.roundCount, 1);
});

test('DOT-003 万轮规模预算探针：摘要/列表/IPC 有界、分页索引 O(1)、增量日志线性恢复', async (t) => {
  const root = tempRoot(t);
  const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
  let tick = 3_000_000_000_000;
  const now = () => (tick += 1);
  // 万轮规模探针测摘要/IPC/增量日志线性增长；每次同步落盘的物理磁盘延迟由 DOT-001 R3
  // 写失败注入用例覆盖，这里隔离 OS fsync 耗时，避免把磁盘性能混入规模预算。
  const store = new PersistentSessionStore({ filePath, now, fileSystem: { fsyncSync: () => {} } });
  const totalRounds = 10_000;
  const started = Date.now();
  let devSessionId = null;
  let oldestRoundId = null;
  let latestRoundId = null;
  for (let index = 0; index < totalRounds; index += 1) {
    const opened = store.openRound({
      projectKey: PROJECT_A,
      objectKey: `serial:stable:${BOARD_A}`,
      role: 'serial',
      runtimeSessionId: `rt-budget-${index}`,
      channelId: `rt-budget-${index}:serial`,
      display: { path: 'COM18', baudRate: 115200, stableId: BOARD_A },
      operator: { actor: 'agent', kind: 'tool', agent: 'codex' },
      at: now(),
    });
    devSessionId = opened.devSessionId;
    if (index === 0) oldestRoundId = opened.roundId;
    latestRoundId = opened.roundId;
    const ended = store.endRound({
      devSessionId,
      roundId: opened.roundId,
      runtimeSessionId: `rt-budget-${index}`,
      actor: 'agent',
      kind: 'tool',
      agent: 'codex',
      reason: 'closed',
      at: now(),
    });
    assert.equal(ended.ok, true);
  }
  const writeMs = Date.now() - started;
  assert.equal(writeMs < 30_000, true, `万轮增量写入超出预算：${writeMs}ms`);

  const summary = store.getSummary(devSessionId, { scope: GLOBAL });
  assert.equal(summary.roundCount, totalRounds);
  assert.equal(summary.latestRoundNumber, totalRounds);
  assert.equal(summary.latest.roundId, latestRoundId);
  assert.equal(summary.runIds.length, 100, '卡片 runIds 有界 100');
  assert.equal(summary.runIdsTruncated, true);
  assert.equal(summary.runIds.at(-1), latestRoundId);
  assert.equal(summary.gaps.length <= 50, true);
  assert.equal(Buffer.byteLength(JSON.stringify(summary)) < 16 * 1024, true, '摘要 JSON < 16KB');

  const page = store.getRoundsPage(devSessionId, { scope: GLOBAL, offset: 5000, limit: 20 });
  assert.equal(page.total, totalRounds);
  assert.equal(page.rounds.length, 20);
  assert.equal(page.rounds[0].roundNumber, 5000, '按轮次号索引直接分页，不扫全历史');
  assert.equal(page.rounds.at(-1).roundNumber, 4981);
  const contextOld = store.getRoundContext(devSessionId, oldestRoundId, { scope: GLOBAL });
  assert.equal(contextOld.round.roundNumber, 1);
  assert.equal(contextOld.round.events.length >= 2, true);

  // 持久层预算：主快照保持小体积（首轮种子），10k 轮以增量日志线性追加而非全库重写。
  const snapshotSize = nodeFs.statSync(filePath).size;
  const journalPath = `${filePath}.journal`;
  const journalSize = nodeFs.statSync(journalPath).size;
  assert.equal(snapshotSize < 64 * 1024, true, `主快照不应随历史膨胀：${snapshotSize}`);
  assert.equal(journalSize < 64 * 1024 * 1024, true, `增量日志超出线性预算：${journalSize}`);
  assert.equal(journalSize > snapshotSize, true, '万轮历史落在增量日志中');

  // 经服务热路径（IPC 卡片/轮次分页/时间线）读取同样有界。
  const harness = createHarness({ root, store, withArchive: false });
  t.after(() => harness.service.dispose());
  const card = harness.service.listPersistentSessions({ scope: GLOBAL })[0];
  assert.equal(card.roundCount, totalRounds);
  assert.equal(card.latestRoundNumber, totalRounds);
  assert.equal(card.runIds.length, 100);
  assert.equal(card.runIdsTruncated, true);
  assert.equal(Buffer.byteLength(JSON.stringify(card)) < 32 * 1024, true, 'IPC 卡片 JSON < 32KB');
  const ipcPage = harness.service.listPersistentSessionRounds(devSessionId, { scope: GLOBAL, offset: 9000, limit: 20 });
  assert.equal(ipcPage.rounds[0].roundNumber, 1000);
  const latestTimeline = await harness.service.readPersistentRoundTimeline(devSessionId, latestRoundId, { scope: GLOBAL });
  assert.equal(latestTimeline.round.roundNumber, totalRounds);
  assert.equal(latestTimeline.events.items[0].kind, 'opened');

  // 重启从快照+增量日志恢复：历史仍完整、摘要仍小、分页/旧轮可读。
  const reloadStarted = Date.now();
  const reloaded = new PersistentSessionStore({ filePath, now });
  const reloadMs = Date.now() - reloadStarted;
  assert.equal(reloadMs < 30_000, true, `重启恢复超出预算：${reloadMs}ms`);
  const restored = reloaded.getSummary(devSessionId, { scope: GLOBAL });
  assert.equal(restored.roundCount, totalRounds);
  assert.equal(restored.latest.roundId, latestRoundId);
  assert.equal(restored.runIds.length, 100);
  assert.equal(restored.gaps.length <= 50, true);
  assert.equal(reloaded.getRoundContext(devSessionId, oldestRoundId, { scope: GLOBAL }).round.roundNumber, 1);
});

test('DOT-004 跨对象主题归属：存储预检与提交都核验 objectKey；串口跨对象负例零触碰/零改动', async (t) => {
  const root = tempRoot(t);
  const store = new PersistentSessionStore({ filePath: null, now: () => 4000 });
  const harness = createHarness({
    root,
    store,
    withArchive: false,
    ports: [
      { path: 'COM18', pnpId: BOARD_A },
      { path: 'COM19', pnpId: BOARD_B },
    ],
  });
  t.after(() => harness.service.dispose());

  const serial = await openSerial(harness.service);
  await harness.service.close(serial.getInfo().id, { scope: GLOBAL });
  assert.equal(harness.transports.length, 1, '仅第一次打开建过传输');
  const defaultCard = harness.service.listPersistentSessions({ scope: GLOBAL })[0];
  const topicCard = await createTopic(harness.service, defaultCard.devSessionId, '调试主题');
  assert.equal(topicCard.roundCount, 0);
  const topicId = topicCard.devSessionId;
  const identityB = persistentSerialIdentity({ stableId: BOARD_B, targetDeviceId: null });
  assert.throws(
    () => store.resolveOpenSession({
      projectKey: PROJECT_A,
      objectKey: identityB.objectKey,
      topicSessionId: topicId,
      role: 'serial',
    }),
    (error) => error?.code === 'session/topic-not-found' && error?.details?.reason === 'topic-object-mismatch',
  );
  assert.throws(
    () => store.openRound({
      projectKey: PROJECT_A,
      objectKey: identityB.objectKey,
      topicSessionId: topicId,
      role: 'serial',
      runtimeSessionId: 'rt-forged-cross-object',
      at: 4010,
    }),
    (error) => error?.code === 'session/topic-not-found' && error?.details?.reason === 'topic-object-mismatch',
  );
  assert.equal(store.getSummary(topicId, { scope: GLOBAL }).roundCount, 0, '提交时拒绝也不得新增轮次');

  const cardsBefore = JSON.stringify(harness.service.listPersistentSessions({ scope: GLOBAL }));
  const transportsBefore = harness.transports.length;
  const sessionsBefore = harness.service.listSessions({ scope: GLOBAL }).length;
  await assert.rejects(
    () => openSerial(harness.service, {
      path: 'COM19',
      topicSessionId: topicId,
      channel: 'tool',
      agent: 'codex',
    }),
    (error) => error?.code === 'session/validation-failed'
      && (error?.details?.reason === 'persistent-topic-invalid' || error?.details?.reason === 'session/topic-not-found'),
  );
  assert.equal(harness.transports.length, transportsBefore, '跨对象主题预检失败：不得创建/触碰任何串口传输');
  assert.equal(harness.service.listSessions({ scope: GLOBAL }).length, sessionsBefore, '注册表零新增');
  assert.equal(JSON.stringify(harness.service.listPersistentSessions({ scope: GLOBAL })), cardsBefore, '持久卡/轮次/主题零改动');
  assert.equal(store.getSummary(topicId, { scope: GLOBAL }).roundCount, 0);
});

test('DOT-004 跨对象主题归属：SSH 跨主机/账号负例零触碰/零改动', async (t) => {
  const root = tempRoot(t);
  const store = new PersistentSessionStore({ filePath: null, now: () => 4500 });
  const harness = createHarness({ root, store, withArchive: false, ports: [] });
  t.after(() => harness.service.dispose());

  const ssh = await sshOpen(harness.service);
  await harness.service.close(ssh.getInfo().id, { scope: GLOBAL });
  assert.equal(harness.sshSessions.length, 1);
  const defaultCard = harness.service.listPersistentSessions({ scope: GLOBAL })[0];
  const topicCard = await createTopic(harness.service, defaultCard.devSessionId, 'SSH 调试');
  const topicId = topicCard.devSessionId;
  const otherIdentity = persistentSshIdentity({ host: 'other.local', port: 22, user: 'dev', hostKeyFingerprint: null });
  assert.throws(
    () => store.resolveOpenSession({
      projectKey: PROJECT_A,
      objectKey: otherIdentity.objectKey,
      topicSessionId: topicId,
      role: 'ssh',
    }),
    (error) => error?.code === 'session/topic-not-found' && error?.details?.reason === 'topic-object-mismatch',
  );
  assert.throws(
    () => store.openRound({
      projectKey: PROJECT_A,
      objectKey: otherIdentity.objectKey,
      topicSessionId: topicId,
      role: 'ssh',
      runtimeSessionId: 'rt-forged-ssh-cross-object',
      at: 4510,
    }),
    (error) => error?.code === 'session/topic-not-found' && error?.details?.reason === 'topic-object-mismatch',
  );
  assert.equal(store.getSummary(topicId, { scope: GLOBAL }).roundCount, 0);

  const cardsBefore = JSON.stringify(harness.service.listPersistentSessions({ scope: GLOBAL }));
  const sshSessionsBefore = harness.sshSessions.length;
  const sessionsBefore = harness.service.listSessions({ scope: GLOBAL }).length;
  await assert.rejects(
    () => sshOpen(harness.service, {
      host: 'other.local',
      topicSessionId: topicId,
    }),
    (error) => error?.code === 'ssh/validation-failed',
  );
  assert.equal(harness.sshSessions.length, sshSessionsBefore, '跨对象主题预检失败：不得创建/触碰任何 SSH 会话');
  assert.equal(harness.service.listSessions({ scope: GLOBAL }).length, sessionsBefore, '注册表零新增');
  assert.equal(JSON.stringify(harness.service.listPersistentSessions({ scope: GLOBAL })), cardsBefore, '持久卡/轮次/主题零改动');
  assert.equal(store.getSummary(topicId, { scope: GLOBAL }).roundCount, 0);
});


/* ───────────────────────── 第 2 轮 DOT 回归测试 ───────────────────────── */

function seedRoundsOnStore(filePath, { rounds = 2, nowStart = 10_000 } = {}) {
  let tick = nowStart;
  const now = () => (tick += 1);
  const store = new PersistentSessionStore({ filePath, now });
  const roundIds = [];
  let devSessionId = null;
  for (let index = 0; index < rounds; index += 1) {
    const opened = store.openRound({
      projectKey: PROJECT_A,
      objectKey: `serial:stable:${BOARD_A}`,
      role: 'serial',
      runtimeSessionId: `rt-r2-${nowStart}-${index}`,
      channelId: `rt-r2-${nowStart}-${index}:serial`,
      display: { path: 'COM18', baudRate: 115200, stableId: BOARD_A },
      operator: { actor: 'agent', kind: 'tool', agent: 'codex' },
      at: now(),
    });
    devSessionId = opened.devSessionId;
    roundIds.push(opened.roundId);
    const ended = store.endRound({
      devSessionId,
      roundId: opened.roundId,
      runtimeSessionId: `rt-r2-${nowStart}-${index}`,
      actor: 'agent',
      kind: 'tool',
      agent: 'codex',
      reason: 'closed',
      at: now(),
    });
    assert.equal(ended.ok, true);
  }
  return { store, devSessionId, roundIds, now };
}

function rawRoundArgs(runtimeSessionId = 'rt-r2-direct') {
  return {
    projectKey: PROJECT_A,
    objectKey: `serial:stable:${BOARD_A}`,
    role: 'serial',
    runtimeSessionId,
    display: { path: 'COM18' },
    at: 20_000,
  };
}

test('DOT-001 R2 降级：注入快照真实读错保留全部原件、禁写禁压缩、恢复重启历史不丢不重', (t) => {
  const root = tempRoot(t);
  const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
  const { store: seeded, devSessionId, roundIds } = seedRoundsOnStore(filePath, { rounds: 2, nowStart: 11_000 });
  seeded.compact();
  // compact 后再追加一轮，让快照与增量日志同时存在。
  const extra = seeded.openRound({
    projectKey: PROJECT_A,
    objectKey: `serial:stable:${BOARD_A}`,
    role: 'serial',
    runtimeSessionId: 'rt-r2-extra',
    display: { path: 'COM18' },
    at: 11_100,
  });
  seeded.endRound({
    devSessionId: extra.devSessionId,
    roundId: extra.roundId,
    runtimeSessionId: 'rt-r2-extra',
    actor: 'agent', kind: 'tool', agent: 'codex', reason: 'closed', at: 11_101,
  });
  const allRoundIds = [...roundIds, extra.roundId];
  const journalPath = `${filePath}.journal`;
  const snapshotBefore = nodeFs.readFileSync(filePath);
  const journalBefore = nodeFs.readFileSync(journalPath);

  const disk = instrumentedFileSystem({ snapshotPath: filePath, journalPath });
  disk.state.failReadSnapshot = true;
  const degraded = new PersistentSessionStore({ filePath, now: () => 11_200, fileSystem: disk.fs });
  assert.equal(degraded.isDegraded, true, '快照读错必须进入降级状态');
  assert.equal(degraded.degraded?.reason, 'snapshot-read-failed');
  const status = degraded.getStatus();
  assert.equal(status.degraded, true);
  assert.equal(status.writable, false);
  assert.equal(status.reason, 'snapshot-read-failed');
  assert.equal(nodeFs.readFileSync(filePath).equals(snapshotBefore), true, '失败期快照字节不变');
  assert.equal(nodeFs.readFileSync(journalPath).equals(journalBefore), true, '失败期日志字节不变');
  assert.equal(disk.counts.renameAttempts, 0, '降级期不得写快照');
  assert.equal(disk.counts.journalWrites, 0, '降级期不得写日志');
  assert.equal(disk.counts.targetUnlinks, 0);
  assert.equal(disk.counts.journalUnlinks, 0);
  assert.throws(
    () => degraded.openRound(rawRoundArgs('rt-degraded-open')),
    (error) => error?.code === 'session/persistent-degraded' && error?.details?.degraded === true,
  );
  assert.throws(
    () => degraded.compact(),
    (error) => error?.code === 'session/persistent-degraded',
  );
  assert.equal(nodeFs.readFileSync(filePath).equals(snapshotBefore), true, '拒绝写入后快照仍不变');
  assert.equal(nodeFs.readFileSync(journalPath).equals(journalBefore), true, '拒绝写入后日志仍不变');
  assert.equal(disk.counts.renameAttempts, 0);
  assert.equal(disk.counts.journalWrites, 0);
  assert.equal(disk.counts.journalUnlinks, 0);

  const recovered = new PersistentSessionStore({ filePath, now: () => 11_300 });
  assert.equal(recovered.isDegraded, false);
  const rounds = recovered.getRoundsPage(devSessionId, { scope: GLOBAL, offset: 0, limit: 20 });
  assert.deepEqual(rounds.rounds.map((round) => round.roundId).reverse(), allRoundIds, '恢复后已提交历史不丢');
  assert.equal(new Set(rounds.rounds.map((round) => round.roundId)).size, allRoundIds.length, '恢复后轮次不重复');
  assert.equal(rounds.rounds.every((round) => round.state === 'closed'), true);
});

test('DOT-001 R2 降级：注入日志真实读错保留全部原件、禁写禁压缩、恢复重启历史不丢不重', (t) => {
  const root = tempRoot(t);
  const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
  const { store: seeded, devSessionId, roundIds } = seedRoundsOnStore(filePath, { rounds: 2, nowStart: 12_000 });
  seeded.compact();
  const extra = seeded.openRound({
    projectKey: PROJECT_A,
    objectKey: `serial:stable:${BOARD_A}`,
    role: 'serial',
    runtimeSessionId: 'rt-r2-journal-extra',
    display: { path: 'COM18' },
    at: 12_100,
  });
  seeded.endRound({
    devSessionId: extra.devSessionId,
    roundId: extra.roundId,
    runtimeSessionId: 'rt-r2-journal-extra',
    actor: 'agent', kind: 'tool', agent: 'codex', reason: 'closed', at: 12_101,
  });
  const allRoundIds = [...roundIds, extra.roundId];
  const journalPath = `${filePath}.journal`;
  const snapshotBefore = nodeFs.readFileSync(filePath);
  const journalBefore = nodeFs.readFileSync(journalPath);

  const disk = instrumentedFileSystem({ snapshotPath: filePath, journalPath });
  disk.state.failReadJournal = true;
  const degraded = new PersistentSessionStore({ filePath, now: () => 12_200, fileSystem: disk.fs });
  assert.equal(degraded.isDegraded, true);
  assert.equal(degraded.degraded?.reason, 'journal-read-failed');
  assert.equal(degraded.getStatus().writable, false);
  assert.equal(nodeFs.readFileSync(filePath).equals(snapshotBefore), true);
  assert.equal(nodeFs.readFileSync(journalPath).equals(journalBefore), true);
  assert.equal(disk.counts.renameAttempts, 0);
  assert.equal(disk.counts.journalWrites, 0);
  assert.equal(disk.counts.journalUnlinks, 0);
  assert.throws(
    () => degraded.openRound(rawRoundArgs('rt-degraded-journal')),
    (error) => error?.code === 'session/persistent-degraded',
  );
  assert.throws(() => degraded.compact(), (error) => error?.code === 'session/persistent-degraded');
  assert.equal(nodeFs.readFileSync(filePath).equals(snapshotBefore), true);
  assert.equal(nodeFs.readFileSync(journalPath).equals(journalBefore), true);
  assert.equal(disk.counts.renameAttempts, 0);
  assert.equal(disk.counts.journalWrites, 0);

  const recovered = new PersistentSessionStore({ filePath, now: () => 12_300 });
  assert.equal(recovered.isDegraded, false);
  const rounds = recovered.getRoundsPage(devSessionId, { scope: GLOBAL, offset: 0, limit: 20 });
  assert.deepEqual(rounds.rounds.map((round) => round.roundId).reverse(), allRoundIds);
  assert.equal(new Set(rounds.rounds.map((round) => round.roundId)).size, allRoundIds.length);
});

test('DOT-001 R2 失败保留原件：快照截尾/中段损坏、日志中段损坏、快照缺件均降级禁写，恢复重启不丢不重', (t) => {
  const root = tempRoot(t);
  const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
  const journalPath = `${filePath}.journal`;
  const { store: seeded, devSessionId, roundIds } = seedRoundsOnStore(filePath, { rounds: 2, nowStart: 13_000 });
  seeded.compact();
  const extraRoundIds = [];
  for (let index = 0; index < 2; index += 1) {
    const extra = seeded.openRound({
      projectKey: PROJECT_A,
      objectKey: `serial:stable:${BOARD_A}`,
      role: 'serial',
      runtimeSessionId: `rt-r2-corrupt-extra-${index}`,
      display: { path: 'COM18' },
      at: 13_100 + (index * 2),
    });
    seeded.endRound({
      devSessionId: extra.devSessionId,
      roundId: extra.roundId,
      runtimeSessionId: `rt-r2-corrupt-extra-${index}`,
      actor: 'agent', kind: 'tool', agent: 'codex', reason: 'closed', at: 13_101 + (index * 2),
    });
    extraRoundIds.push(extra.roundId);
  }
  const allRoundIds = [...roundIds, ...extraRoundIds];
  const healthySnapshot = nodeFs.readFileSync(filePath);
  const healthyJournal = nodeFs.readFileSync(journalPath);

  const assertDegradedReadOnly = (store, bytesSnapshot, bytesJournal, reason) => {
    assert.equal(store.isDegraded, true);
    assert.equal(store.degraded?.reason, reason);
    assert.equal(store.getStatus().writable, false);
    if (bytesSnapshot === null) {
      assert.equal(nodeFs.existsSync(filePath), false, `${reason}: 不得重建缺失快照`);
    } else {
      assert.equal(nodeFs.readFileSync(filePath).equals(bytesSnapshot), true, `${reason}: 快照字节不变`);
    }
    assert.equal(nodeFs.readFileSync(journalPath).equals(bytesJournal), true, `${reason}: 日志字节不变`);
    assert.throws(
      () => store.openRound(rawRoundArgs(`rt-${reason}`)),
      (error) => error?.code === 'session/persistent-degraded',
    );
    assert.throws(() => store.compact(), (error) => error?.code === 'session/persistent-degraded');
    if (bytesSnapshot === null) {
      assert.equal(nodeFs.existsSync(filePath), false, `${reason}: 拒绝写入后仍不重建快照`);
    } else {
      assert.equal(nodeFs.readFileSync(filePath).equals(bytesSnapshot), true);
    }
    assert.equal(nodeFs.readFileSync(journalPath).equals(bytesJournal), true);
  };

  // ① 快照截尾（JSON 不完整）。
  const truncatedSnapshot = healthySnapshot.subarray(0, Math.max(1, Math.floor(healthySnapshot.length / 2)));
  writeFileSync(filePath, truncatedSnapshot);
  assertDegradedReadOnly(
    new PersistentSessionStore({ filePath, now: () => 13_200 }),
    truncatedSnapshot,
    healthyJournal,
    'snapshot-corrupt',
  );

  // ② 快照中段损坏（仍是合法 JSON，但历史结构被破坏）。
  const corruptDoc = JSON.parse(healthySnapshot.toString('utf8'));
  corruptDoc.sessions[0].rounds = 'not-an-array';
  const corruptSnapshot = Buffer.from(JSON.stringify(corruptDoc), 'utf8');
  writeFileSync(filePath, corruptSnapshot);
  assertDegradedReadOnly(
    new PersistentSessionStore({ filePath, now: () => 13_300 }),
    corruptSnapshot,
    healthyJournal,
    'snapshot-invalid',
  );

  // 恢复健康快照后重启：完整历史回来且不重复。
  writeFileSync(filePath, healthySnapshot);
  const afterSnapshotRestore = new PersistentSessionStore({ filePath, now: () => 13_400 });
  assert.equal(afterSnapshotRestore.isDegraded, false);
  const restoredRounds = afterSnapshotRestore.getRoundsPage(devSessionId, { scope: GLOBAL, offset: 0, limit: 20 });
  assert.deepEqual(restoredRounds.rounds.map((round) => round.roundId).reverse(), allRoundIds);
  assert.equal(new Set(restoredRounds.rounds.map((round) => round.roundId)).size, allRoundIds.length);

  // ③ 日志中段损坏：保留快照与损坏日志原件，不得跳过中间坏行继续写入。
  const journalText = healthyJournal.toString('utf8');
  const lines = journalText.split('\n').filter((line) => line !== '');
  assert.equal(lines.length >= 4, true);
  const corruptedLines = [...lines];
  corruptedLines[1] = '{"v":1,"seq":2,"t":"end","roundId":"corrupted-middle"'; // 中间行损坏且保留换行
  const corruptJournal = Buffer.from(`${corruptedLines.join('\n')}\n`, 'utf8');
  writeFileSync(journalPath, corruptJournal);
  assertDegradedReadOnly(
    new PersistentSessionStore({ filePath, now: () => 13_500 }),
    healthySnapshot,
    corruptJournal,
    'journal-corrupt',
  );

  // ④ 快照缺件但日志存在：不可只凭残余日志初始化，保留日志原件并降级。
  nodeFs.unlinkSync(filePath);
  assertDegradedReadOnly(
    new PersistentSessionStore({ filePath, now: () => 13_600 }),
    null,
    corruptJournal,
    'journal-history-missing',
  );
  assert.equal(nodeFs.existsSync(filePath), false);
  assert.equal(nodeFs.readFileSync(journalPath).equals(corruptJournal), true);

  // 恢复健康快照与健康日志后重启：已提交历史全部回来且不重复。
  writeFileSync(filePath, healthySnapshot);
  writeFileSync(journalPath, healthyJournal);
  const fullyRecovered = new PersistentSessionStore({ filePath, now: () => 13_700 });
  assert.equal(fullyRecovered.isDegraded, false);
  const allRounds = fullyRecovered.getRoundsPage(devSessionId, { scope: GLOBAL, offset: 0, limit: 20 });
  assert.deepEqual(allRounds.rounds.map((round) => round.roundId).reverse(), allRoundIds);
  assert.equal(new Set(allRounds.rounds.map((round) => round.roundId)).size, allRoundIds.length);
});

test('DOT-001 R2 bad tail：仅隔离可证未提交坏尾、原件不动；新快照验真失败不退役日志，恢复后重启不丢不重', (t) => {
  const root = tempRoot(t);
  const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
  const journalPath = `${filePath}.journal`;
  const { store: seeded, devSessionId, roundIds } = seedRoundsOnStore(filePath, { rounds: 2, nowStart: 14_000 });
  assert.equal(seeded.isDegraded, false);
  // 追加一条没有换行的半截日志（可证未提交坏尾）。
  nodeFs.appendFileSync(journalPath, '{"v":1,"seq":99,"t":"open","round":');
  const tailSnapshotBytes = nodeFs.readFileSync(filePath);
  const tailJournalBytes = nodeFs.readFileSync(journalPath);

  const disk = instrumentedFileSystem({ snapshotPath: filePath, journalPath });
  const loaded = new PersistentSessionStore({ filePath, now: () => 14_100, fileSystem: disk.fs });
  assert.equal(loaded.isDegraded, false, '可证未提交坏尾隔离不降级');
  assert.equal(loaded.getStatus().journalTailUncommitted, true);
  assert.equal(nodeFs.readFileSync(filePath).equals(tailSnapshotBytes), true, '加载时不得改写快照');
  assert.equal(nodeFs.readFileSync(journalPath).equals(tailJournalBytes), true, '加载时不得清理坏尾');
  const beforeTailRounds = loaded.getRoundsPage(devSessionId, { scope: GLOBAL, offset: 0, limit: 20 });
  assert.deepEqual(beforeTailRounds.rounds.map((round) => round.roundId).reverse(), roundIds);

  // 下次写入前必须先落盘新快照并验真；验真读失败时不得退役日志/不得改写原件。
  disk.state.failReadTemp = true;
  assert.throws(
    () => loaded.openRound(rawRoundArgs('rt-r2-tail-verify-fail')),
    (error) => error?.code === 'session/persistent-save-failed',
  );
  assert.equal(loaded.isDegraded, true, '新快照验真失败进入降级');
  assert.equal(loaded.degraded?.reason, 'snapshot-verify-failed');
  assert.equal(nodeFs.readFileSync(filePath).equals(tailSnapshotBytes), true, '验真失败时旧快照字节不变');
  assert.equal(nodeFs.readFileSync(journalPath).equals(tailJournalBytes), true, '验真失败时日志（含坏尾）字节不变');
  assert.equal(disk.counts.journalUnlinks, 0);
  assert.equal(disk.counts.targetUnlinks, 0);
  assert.equal(disk.counts.renameAttempts, 0, '验真在 rename 之前失败');

  // 恢复后重启：先隔离坏尾继续写新轮，新快照验真通过后才退役旧日志；最终重启历史不丢不重。
  const recovered = new PersistentSessionStore({ filePath, now: () => 14_200 });
  assert.equal(recovered.isDegraded, false);
  assert.equal(recovered.getStatus().journalTailUncommitted, true);
  assert.equal(nodeFs.existsSync(journalPath), true);
  const third = recovered.openRound(rawRoundArgs('rt-r2-tail-new'));
  recovered.endRound({
    devSessionId: third.devSessionId,
    roundId: third.roundId,
    runtimeSessionId: 'rt-r2-tail-new',
    actor: 'human', kind: 'panel', reason: 'closed', at: 14_201,
  });
  const afterWriteSnapshot = JSON.parse(nodeFs.readFileSync(filePath, 'utf8'));
  assert.equal(afterWriteSnapshot.seq >= 4, true, '写前已把已提交历史持久进新快照');
  assert.equal(afterWriteSnapshot.sessions[0].rounds.length, 2, '新快照覆盖原 journal 已提交的两轮');

  const final = new PersistentSessionStore({ filePath, now: () => 14_300 });
  const finalRounds = final.getRoundsPage(devSessionId, { scope: GLOBAL, offset: 0, limit: 20 });
  assert.deepEqual(
    finalRounds.rounds.map((round) => round.roundId).reverse(),
    [...roundIds, third.roundId],
  );
  assert.equal(new Set(finalRounds.rounds.map((round) => round.roundId)).size, 3, '重启后不丢不重');
  assert.equal(finalRounds.rounds.every((round) => round.state === 'closed'), true);
});

test('DOT-001 R2 降级仍释放硬件：持久存储降级导致打开失败时串口传输必须关闭', async (t) => {
  const root = tempRoot(t);
  const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
  nodeFs.mkdirSync(join(root, 'logs'), { recursive: true });
  writeFileSync(filePath, '{"version":2, "seq": 4, "sessions": [');
  const corrupted = nodeFs.readFileSync(filePath);
  const store = new PersistentSessionStore({ filePath, now: () => 15_000 });
  assert.equal(store.isDegraded, true);
  const harness = createHarness({
    root,
    store,
    withArchive: false,
    ports: [{ path: 'COM18', pnpId: BOARD_A }],
  });
  t.after(() => harness.service.dispose());
  await assert.rejects(
    () => openSerial(harness.service, { projectKey: PROJECT_A }),
    (error) => error?.code === 'session/validation-failed' || error?.code === 'session/open-failed',
  );
  assert.equal(harness.transports.length, 1);
  assert.equal(harness.transports[0].closed, true, '持久降级导致打开失败时仍须释放已打开的硬件');
  assert.equal(harness.transports[0].closeCalls >= 1, true);
  assert.deepEqual(harness.service.listSessions({ scope: GLOBAL }), []);
  assert.equal(nodeFs.readFileSync(filePath).equals(corrupted), true, '降级期不得覆盖损坏原件');
});

function wrapStoreWithFailOnce(base, control) {
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === 'endRound') {
        return (...args) => {
          control.endRoundCalls += 1;
          if (control.failEndRoundOnce === true) {
            control.failEndRoundOnce = false;
            throw new PersistentSessionError(
              control.failCode ?? 'session/persistent-save-failed',
              'injected endRound failure',
              { cause: 'injected' },
            );
          }
          return target.endRound(...args);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function createPendingCloseFixture(t, { projectKey = PROJECT_A } = {}) {
  const root = tempRoot(t);
  const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
  let tick = 16_000;
  const now = () => (tick += 1);
  const base = new PersistentSessionStore({ filePath, now });
  const control = { failEndRoundOnce: true, endRoundCalls: 0, failCode: undefined };
  const store = wrapStoreWithFailOnce(base, control);
  const harness = createHarness({
    root,
    store,
    now,
    withArchive: false,
    ports: [{ path: 'COM18', pnpId: BOARD_A }],
  });
  const actions = actionHarness({ services: { sessions: harness.service }, now });
  const tokenA = actions.tokenForProject(PROJECT_A, 'cli');
  const tokenB = actions.tokenForProject(PROJECT_B, 'cli');
  return { root, filePath, base, control, store, harness, actions, tokenA, tokenB, now };
}

test('DOT-002 R2 公开 sessions.close 待补记项：同项目重试成功、跨项目拒绝不泄露、硬件只关一次', async (t) => {
  const fx = createPendingCloseFixture(t);
  t.after(() => fx.harness.service.dispose());
  const session = await openSerial(fx.harness.service, { projectKey: PROJECT_A });
  const runtimeId = session.getInfo().id;
  assert.equal(fx.harness.transports.length, 1);
  const cardBefore = fx.harness.service.listPersistentSessions({ scope: GLOBAL })[0];
  const devSessionId = cardBefore.devSessionId;
  const roundId = cardBefore.activeRoundId;
  const generation = cardBefore.generation;

  const first = await fx.actions.call('sessions.close', { devSessionId: runtimeId }, { token: fx.tokenA });
  assert.equal(first.ok, false);
  assert.equal(first.error.code, 'session/close-failed');
  assert.equal(fx.harness.transports[0].closeCalls, 1, '首次关闭硬件只关一次');
  assert.deepEqual(fx.harness.service.listSessions({ scope: GLOBAL }), []);
  assert.deepEqual(fx.harness.service.closingSessionIds, []);
  assert.equal(fx.control.endRoundCalls, 1);

  const pendingA = fx.harness.service.pendingPersistentCloseOf(runtimeId, { scope: scopeOf(PROJECT_A) });
  assert.equal(pendingA !== null, true, '同项目可见待补记项');
  assert.equal(pendingA.projectKey, PROJECT_A);
  assert.equal(pendingA.runtimeSessionId, runtimeId);
  assert.equal(pendingA.devSessionId, devSessionId);
  assert.equal(pendingA.roundId, roundId);
  assert.equal(pendingA.generation, generation);
  assert.equal(fx.harness.service.pendingPersistentCloseOf(runtimeId, { scope: scopeOf(PROJECT_B) }), null, '跨项目查询不泄露');
  assert.equal(fx.base.getSummary(devSessionId, { scope: GLOBAL }).activeRounds.length, 1, '待补记项保持活跃轮');

  const cross = await fx.actions.call('sessions.close', { devSessionId: runtimeId }, { token: fx.tokenB });
  assert.deepEqual(cross, {
    ok: false,
    error: { code: 'session/not-found', message: `No active session ${runtimeId}` },
  }, '跨项目与不存在同形，不泄露待补记项');
  const crossText = JSON.stringify(cross);
  assert.equal(crossText.includes(PROJECT_A), false);
  assert.equal(crossText.includes(roundId), false);
  assert.equal(crossText.includes(devSessionId), false);
  assert.equal(fx.control.endRoundCalls, 1, '跨项目拒绝不得触发补封轮');
  assert.equal(fx.base.getSummary(devSessionId, { scope: GLOBAL }).activeRounds.length, 1);
  assert.equal(fx.harness.transports[0].closeCalls, 1);
  assert.equal(fx.harness.service.pendingPersistentCloseOf(runtimeId, { scope: scopeOf(PROJECT_A) }) !== null, true);

  const missing = await fx.actions.call('sessions.close', { devSessionId: 'serial-log-404' }, { token: fx.tokenA });
  assert.equal(cross.error.code, missing.error.code, '跨项目错误码与随机不存在一致');
  assert.equal(missing.error.message, 'No active session serial-log-404');
  assert.deepEqual(Object.keys(cross), Object.keys(missing), '跨项目错误形状与随机不存在一致');

  const retried = await fx.actions.call('sessions.close', { devSessionId: runtimeId }, { token: fx.tokenA });
  assert.deepEqual(retried, { ok: true, value: { sessionId: runtimeId, closed: true } });
  assert.equal(fx.control.endRoundCalls, 2, '同项目重试只补封轮一次');
  assert.equal(fx.harness.transports[0].closeCalls, 1, '重试不重复关硬件');
  assert.equal(fx.harness.service.pendingPersistentCloseOf(runtimeId, { scope: scopeOf(PROJECT_A) }), null);
  const summary = fx.base.getSummary(devSessionId, { scope: GLOBAL });
  assert.equal(summary.roundCount, 1, '重试不新增轮次');
  assert.equal(summary.activeRounds.length, 0);
  assert.equal(summary.latest.state, 'closed');
  const events = fx.base.getRoundContext(devSessionId, roundId, { scope: GLOBAL }).round.events;
  assert.equal(events.filter((event) => event.kind === 'closed').length, 1, '只产生一条 closed 事件');

  const again = await fx.actions.call('sessions.close', { devSessionId: runtimeId }, { token: fx.tokenA });
  assert.deepEqual(again, {
    ok: false,
    error: { code: 'session/not-found', message: `No active session ${runtimeId}` },
  });
  assert.equal(fx.control.endRoundCalls, 2);
  assert.equal(fx.harness.transports[0].closeCalls, 1);
});

test('DOT-002 R2 并发重复补封轮：不重复封轮/不重复关硬件', async (t) => {
  const fx = createPendingCloseFixture(t);
  t.after(() => fx.harness.service.dispose());
  const session = await openSerial(fx.harness.service, { projectKey: PROJECT_A });
  const runtimeId = session.getInfo().id;
  const card = fx.harness.service.listPersistentSessions({ scope: GLOBAL })[0];
  const devSessionId = card.devSessionId;
  const oldRoundId = card.activeRoundId;
  const failed = await fx.actions.call('sessions.close', { devSessionId: runtimeId }, { token: fx.tokenA });
  assert.equal(failed.ok, false);
  assert.equal(fx.harness.transports[0].closeCalls, 1);

  const results = await Promise.all(Array.from({ length: 8 }, () => (
    fx.actions.call('sessions.close', { devSessionId: runtimeId }, { token: fx.tokenA })
  )));
  const successes = results.filter((result) => result.ok === true);
  const notFounds = results.filter((result) => result.ok === false
    && result.error?.code === 'session/not-found'
    && result.error?.message === `No active session ${runtimeId}`);
  assert.equal(successes.length >= 1, true, '并发重复至少一次成功补封轮');
  assert.equal(successes.length + notFounds.length, results.length, '其余重复只能幂等 not-found');
  assert.equal(fx.control.endRoundCalls, 2, '并发重复只调用一次补封轮');
  assert.equal(fx.harness.transports[0].closeCalls, 1, '并发重复不重复关硬件');
  const summary = fx.base.getSummary(devSessionId, { scope: GLOBAL });
  assert.equal(summary.roundCount, 1);
  assert.equal(summary.activeRounds.length, 0);
  const events = fx.base.getRoundContext(devSessionId, oldRoundId, { scope: GLOBAL }).round.events;
  assert.equal(events.filter((event) => event.kind === 'closed').length, 1);
});

test('DOT-002 R2 重开（新轮）后迟到关闭：只补封原轮，不关闭新轮硬件也不污染新轮', async (t) => {
  const fx = createPendingCloseFixture(t);
  t.after(() => fx.harness.service.dispose());
  const session = await openSerial(fx.harness.service, { projectKey: PROJECT_A });
  const runtimeId = session.getInfo().id;
  const card = fx.harness.service.listPersistentSessions({ scope: GLOBAL })[0];
  const devSessionId = card.devSessionId;
  const oldRoundId = card.activeRoundId;
  const failed = await fx.actions.call('sessions.close', { devSessionId: runtimeId }, { token: fx.tokenA });
  assert.equal(failed.ok, false);
  assert.equal(fx.harness.transports[0].closeCalls, 1);

  // 旧轮待补记尚未完成时直接重开（新轮），随后旧 runtimeSessionId 的迟到关闭只能补封原轮。
  const secondSession = await openSerial(fx.harness.service, { projectKey: PROJECT_A, channel: 'tool', agent: 'codex' });
  const newRuntimeId = secondSession.getInfo().id;
  assert.notEqual(newRuntimeId, runtimeId);
  assert.equal(fx.harness.transports.length, 2);
  const beforeLate = fx.base.getSummary(devSessionId, { scope: GLOBAL });
  assert.equal(beforeLate.roundCount, 2);
  assert.equal(beforeLate.activeRounds.length, 2, '旧轮仍未完成且新轮活跃');
  const newRoundId = beforeLate.latestRoundId;
  assert.notEqual(newRoundId, oldRoundId);

  const lateOld = await fx.actions.call('sessions.close', { devSessionId: runtimeId }, { token: fx.tokenA });
  assert.deepEqual(lateOld, { ok: true, value: { sessionId: runtimeId, closed: true } });
  const afterLate = fx.base.getSummary(devSessionId, { scope: GLOBAL });
  assert.equal(afterLate.roundCount, 2);
  assert.equal(afterLate.activeRounds.length, 1, '新轮不被旧轮迟到关闭污染');
  assert.equal(afterLate.activeRoundId, newRoundId);
  assert.equal(fx.base.getRoundContext(devSessionId, oldRoundId, { scope: GLOBAL }).round.state, 'closed');
  assert.equal(fx.base.getRoundContext(devSessionId, newRoundId, { scope: GLOBAL }).round.state, 'active');
  assert.equal(fx.harness.transports[1].closed, false, '旧轮补封不得关闭新轮硬件');
  assert.equal(fx.harness.transports[1].closeCalls, 0);
  assert.equal(fx.harness.service.listSessions({ scope: GLOBAL }).length, 1);

  const closeNew = await fx.actions.call('sessions.close', { devSessionId: newRuntimeId }, { token: fx.tokenA });
  assert.deepEqual(closeNew, { ok: true, value: { sessionId: newRuntimeId, closed: true } });
  assert.equal(fx.harness.transports[1].closeCalls, 1);
  const finalSummary = fx.base.getSummary(devSessionId, { scope: GLOBAL });
  assert.equal(finalSummary.roundCount, 2);
  assert.equal(finalSummary.activeRounds.length, 0);
});

test('DOT-002 R2 重启无完成凭据：待补记项不落盘，重启后未完成轮按 interrupted 处理且无 closed 事件', async (t) => {
  const fx = createPendingCloseFixture(t);
  const session = await openSerial(fx.harness.service, { projectKey: PROJECT_A });
  const runtimeId = session.getInfo().id;
  const card = fx.harness.service.listPersistentSessions({ scope: GLOBAL })[0];
  const devSessionId = card.devSessionId;
  const roundId = card.activeRoundId;
  const failed = await fx.actions.call('sessions.close', { devSessionId: runtimeId }, { token: fx.tokenA });
  assert.equal(failed.ok, false);
  assert.equal(fx.harness.transports[0].closeCalls, 1);
  assert.equal(fx.harness.service.pendingPersistentCloseOf(runtimeId, { scope: scopeOf(PROJECT_A) }) !== null, true);

  // 模拟 Host 重启：进程内待补记凭据丢失，只保留落盘文件。
  await fx.harness.service.dispose();
  assert.equal(fx.base.getSummary(devSessionId, { scope: GLOBAL }).activeRounds.length, 1, '失败归档后落盘仍是 active 轮');
  const restartedStore = new PersistentSessionStore({ filePath: fx.filePath, now: () => 17_000 });
  assert.equal(restartedStore.isDegraded, false);
  const summary = restartedStore.getSummary(devSessionId, { scope: GLOBAL });
  assert.equal(summary.roundCount, 1);
  assert.equal(summary.activeRounds.length, 0);
  assert.equal(summary.latest.state, 'interrupted', '重启无完成凭据按中断处理');
  assert.equal(summary.latest.closeReason, 'host-restart');
  const round = restartedStore.getRoundContext(devSessionId, roundId, { scope: GLOBAL }).round;
  assert.equal(round.events.some((event) => event.kind === 'closed'), false, '不得伪造 completed 凭据');
  assert.equal(round.events.some((event) => event.kind === 'interrupted' && event.detail === 'host-restart'), true);

  const restartedHarness = createHarness({
    root: fx.root,
    store: restartedStore,
    now: () => 17_100,
    withArchive: false,
    ports: [],
  });
  t.after(() => restartedHarness.service.dispose());
  const restartedActions = actionHarness({ services: { sessions: restartedHarness.service } });
  const restartedTokenA = restartedActions.tokenForProject(PROJECT_A, 'cli');
  const retryAfterRestart = await restartedActions.call('sessions.close', { devSessionId: runtimeId }, { token: restartedTokenA });
  assert.deepEqual(retryAfterRestart, {
    ok: false,
    error: { code: 'session/not-found', message: `No active session ${runtimeId}` },
  }, '重启后无待补记凭据，不得把 interrupted 轮补成 closed');
  assert.equal(restartedStore.getSummary(devSessionId, { scope: GLOBAL }).latest.state, 'interrupted');
});

/* ───────────────────────── 第 3 轮 DOT-001 专项回归测试 ───────────────────────── */

function readJournalLines(journalPath) {
  const text = nodeFs.readFileSync(journalPath, 'utf8');
  const raw = text.split('\n');
  if (text.endsWith('\n')) raw.pop();
  return raw.filter((line) => line !== '').map((line) => JSON.parse(line));
}

function assertJournalLinesContinuous(journalPath, { startSeq = null } = {}) {
  const lines = readJournalLines(journalPath);
  assert.equal(lines.length >= 1, true, '日志至少包含一条完整记录');
  if (startSeq !== null) assert.equal(lines[0].seq, startSeq, '日志首条 seq 紧接快照序号');
  for (let index = 1; index < lines.length; index += 1) {
    assert.equal(lines[index].seq, lines[index - 1].seq + 1, '日志 seq 连续、无复用');
  }
  assert.equal(nodeFs.readFileSync(journalPath, 'utf8').endsWith('\n'), true, '完整记录必须以换行结束');
  return lines;
}

function assertFsFrozen(disk, countsBefore) {
  assert.deepEqual(
    {
      journalWrites: disk.counts.journalWrites,
      journalFsyncs: disk.counts.journalFsyncs,
      renameAttempts: disk.counts.renameAttempts,
      tempUnlinks: disk.counts.tempUnlinks,
      journalUnlinks: disk.counts.journalUnlinks,
      targetUnlinks: disk.counts.targetUnlinks,
      snapshotTemps: disk.counts.snapshotTemps,
    },
    {
      journalWrites: countsBefore.journalWrites,
      journalFsyncs: countsBefore.journalFsyncs,
      renameAttempts: countsBefore.renameAttempts,
      tempUnlinks: countsBefore.tempUnlinks,
      journalUnlinks: countsBefore.journalUnlinks,
      targetUnlinks: countsBefore.targetUnlinks,
      snapshotTemps: countsBefore.snapshotTemps,
    },
    '冻结期不得再发生任何写/同步/重命名/清理',
  );
}

function assertDegradedRejectsAllMutations(store, { devSessionId, roundId, runtimeSessionId, disk, faultSnapshot, faultJournal }) {
  assert.equal(store.isDegraded, true);
  const countsBefore = { ...disk.counts };
  const expectDegraded = (error) => error?.code === 'session/persistent-degraded'
    && error?.details?.degraded === true
    && error?.details?.reason === store.degraded?.reason;
  assert.throws(() => store.openRound(rawRoundArgs(runtimeSessionId)), expectDegraded, '同进程重试写入必须拒绝');
  assert.throws(() => store.compact(), expectDegraded, '冻结后压缩必须拒绝');
  assert.throws(
    () => store.markArchivePruned({ projectKey: PROJECT_A, removed: [{ directoryName: 'archive-x', reason: 'retention' }] }),
    expectDegraded,
    '冻结后清理/缺口标记必须拒绝',
  );
  assert.throws(
    () => store.markArchiveMissing({ devSessionId, roundId, reason: 'log-missing' }),
    expectDegraded,
    '冻结后清理/缺口补记必须拒绝',
  );
  assert.equal(nodeFs.readFileSync(store.filePath).equals(faultSnapshot), true, '冻结期快照原件字节不变');
  const journalPath = `${store.filePath}.journal`;
  assert.equal(nodeFs.readFileSync(journalPath).equals(faultJournal), true, '冻结期日志原件字节不变');
  assertFsFrozen(disk, countsBefore);
}

async function partialTailInjectionScenario(t, mode) {
  const root = tempRoot(t);
  const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
  const journalPath = `${filePath}.journal`;
  const seeded = seedRoundsOnStore(filePath, { rounds: 2, nowStart: mode === 'json-mid' ? 30_000 : 31_000 });
  const committedRoundIds = [...seeded.roundIds];
  const committedEntries = readJournalLines(journalPath);
  const committedMaxSeq = committedEntries.at(-1).seq;
  const beforeSnapshot = nodeFs.readFileSync(filePath);
  const beforeJournal = nodeFs.readFileSync(journalPath);

  const disk = instrumentedFileSystem({
    snapshotPath: filePath,
    journalPath,
    journalInjectMode: mode,
    journalInjectArmed: true,
  });
  const store = new PersistentSessionStore({ filePath, now: () => 30_500, fileSystem: disk.fs });
  assert.equal(store.isDegraded, false);
  const runtimeId = `rt-r3-${mode}`;

  let failure = null;
  assert.throws(
    () => store.openRound(rawRoundArgs(runtimeId)),
    (error) => {
      failure = error;
      return error?.code === 'session/persistent-save-failed' && error?.details?.degraded === true;
    },
    `${mode}: 部分写/换行前失败必须抛出结构化降级错误，不得报成功`,
  );
  assert.equal(failure.details?.operation, 'open');
  assert.equal(store.degraded?.reason, 'journal-write-failed');
  assert.equal(store.getStatus().writable, false);
  assert.equal(store.getStatus().sequence, committedMaxSeq, '失败前不得发布新序号');
  assert.equal(store.listSummaries({ scope: GLOBAL })[0].roundCount, 2, '失败前不得发布内存状态');
  const faultSnapshot = nodeFs.readFileSync(filePath);
  const faultJournal = nodeFs.readFileSync(journalPath);
  assert.equal(faultSnapshot.equals(beforeSnapshot), true, '注入失败不得改动快照原件');
  assert.equal(faultJournal.subarray(0, beforeJournal.length).equals(beforeJournal), true, '失败前已确认日志前缀不变');
  assert.equal(faultJournal.length > beforeJournal.length, true, '注入确实写入真实文件部分字节');
  assert.equal(faultJournal.at(-1) === 0x0a, false, `${mode}: 注入后日志尾部没有换行，属可证未提交尾部`);
  if (mode === 'before-newline') {
    const tail = faultJournal.subarray(beforeJournal.length).toString('utf8');
    assert.equal(JSON.parse(tail).t, 'open', '换行前已写完整 JSON，但缺换行仍不可提交');
    assert.equal(tail.endsWith('\n'), false);
  }

  assertDegradedRejectsAllMutations(store, {
    devSessionId: seeded.devSessionId,
    roundId: committedRoundIds[0],
    runtimeSessionId: runtimeId,
    disk,
    faultSnapshot,
    faultJournal,
  });

  // 重启 1：保留原件，仅逻辑隔离未提交尾部，恢复已确认历史且不出现失败轮。
  const firstRestart = new PersistentSessionStore({ filePath, now: () => 30_600 });
  assert.equal(firstRestart.isDegraded, false, '可证未提交尾部不判损坏');
  assert.equal(firstRestart.getStatus().journalTailUncommitted, true);
  assert.equal(nodeFs.readFileSync(filePath).equals(faultSnapshot), true, '加载期快照原件不变');
  assert.equal(nodeFs.readFileSync(journalPath).equals(faultJournal), true, '加载期日志原件不变');
  const recoveredSummary = firstRestart.getSummary(seeded.devSessionId, { scope: GLOBAL });
  assert.equal(recoveredSummary.roundCount, 2, '已确认历史不丢');
  assert.deepEqual(recoveredSummary.runIds.slice().sort(), committedRoundIds.slice().sort(), '已确认轮次不重');
  assert.equal(firstRestart.getStatus().sequence > committedMaxSeq, true, '失败尾中的已落盘序号不得复用');

  // 恢复写入：先写并验真覆盖已提交历史的新快照，再退役旧日志，无坏中段。
  const recovered = firstRestart.openRound(rawRoundArgs('rt-r3-after-tail'));
  const snapshotAfterRecovery = JSON.parse(nodeFs.readFileSync(filePath, 'utf8'));
  assert.equal(snapshotAfterRecovery.seq >= committedMaxSeq + 1, true, '新快照覆盖已验证历史并跨过旧尾已落盘序号');
  assert.equal(snapshotAfterRecovery.seq < firstRestart.getStatus().sequence, true, '新记录序号高于新快照');
  assert.deepEqual(
    snapshotAfterRecovery.sessions[0].rounds.map((round) => round.roundId),
    committedRoundIds,
    '新快照仅含已确认历史，不含失败尾',
  );
  const afterOpenLines = assertJournalLinesContinuous(journalPath, { startSeq: snapshotAfterRecovery.seq + 1 });
  assert.equal(afterOpenLines.length, 1);
  assert.equal(afterOpenLines[0].round.roundId, recovered.roundId);
  firstRestart.endRound({
    devSessionId: recovered.devSessionId,
    roundId: recovered.roundId,
    runtimeSessionId: 'rt-r3-after-tail',
    actor: 'human',
    kind: 'panel',
    reason: 'closed',
    at: 30_700,
  });
  const afterEndLines = assertJournalLinesContinuous(journalPath, { startSeq: snapshotAfterRecovery.seq + 1 });
  assert.equal(afterEndLines.length, 2);

  // 重启 2：历史完整连续、无坏中段、不丢不重。
  const secondRestart = new PersistentSessionStore({ filePath, now: () => 30_800 });
  assert.equal(secondRestart.isDegraded, false);
  const finalSummary = secondRestart.getSummary(seeded.devSessionId, { scope: GLOBAL });
  assert.equal(finalSummary.roundCount, 3);
  const finalRounds = secondRestart.get(seeded.devSessionId, { scope: GLOBAL }).rounds;
  assert.equal(new Set(finalRounds.map((round) => round.roundId)).size, 3, '再次重启后不重');
  assert.equal(finalRounds.some((round) => round.runtimeSessionId === runtimeId), false, '失败操作不得混入历史');
  assert.equal(finalRounds.every((round) => round.state === 'closed'), true);
}

test('DOT-001 R3 写失败冻结：JSON 中途部分写不报成功、禁同进程盲重试/压缩/清理，重启隔离坏尾且再次重启不丢不重', async (t) => {
  await partialTailInjectionScenario(t, 'json-mid');
});

test('DOT-001 R3 写失败冻结：换行前部分写不报成功、禁同进程盲重试/压缩/清理，重启隔离坏尾且再次重启不丢不重', async (t) => {
  await partialTailInjectionScenario(t, 'before-newline');
});

test('DOT-001 R3 写失败冻结：短写返回也必须立即冻结，不得继续拼完或盲重试', (t) => {
  const root = tempRoot(t);
  const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
  const journalPath = `${filePath}.journal`;
  const seeded = seedRoundsOnStore(filePath, { rounds: 1, nowStart: 32_000 });
  const beforeSnapshot = nodeFs.readFileSync(filePath);
  const beforeJournal = nodeFs.readFileSync(journalPath);
  const disk = instrumentedFileSystem({
    snapshotPath: filePath,
    journalPath,
    journalInjectMode: 'short-write',
    journalInjectArmed: true,
  });
  const store = new PersistentSessionStore({ filePath, now: () => 32_500, fileSystem: disk.fs });
  assert.throws(
    () => store.openRound(rawRoundArgs('rt-r3-short-write')),
    (error) => error?.code === 'session/persistent-save-failed' && error?.details?.degraded === true,
  );
  assert.equal(store.isDegraded, true);
  assert.equal(store.degraded?.reason, 'journal-write-failed');
  assert.equal(store.listSummaries({ scope: GLOBAL })[0].roundCount, 1);
  const faultSnapshot = nodeFs.readFileSync(filePath);
  const faultJournal = nodeFs.readFileSync(journalPath);
  assert.equal(faultSnapshot.equals(beforeSnapshot), true);
  assert.equal(faultJournal.subarray(0, beforeJournal.length).equals(beforeJournal), true);
  assert.equal(faultJournal.at(-1) === 0x0a, false, '短写留下无换行尾部');
  assertDegradedRejectsAllMutations(store, {
    devSessionId: seeded.devSessionId,
    roundId: seeded.roundIds[0],
    runtimeSessionId: 'rt-r3-short-write',
    disk,
    faultSnapshot,
    faultJournal,
  });
  const restarted = new PersistentSessionStore({ filePath, now: () => 32_600 });
  assert.equal(restarted.isDegraded, false);
  assert.equal(restarted.getSummary(seeded.devSessionId, { scope: GLOBAL }).roundCount, 1);
});

test('DOT-001 R3 整行后同步失败：不报成功、并发排队/同进程重试全拒，重启按稳定操作键去重、不复用序号且再次重启不丢不重', async (t) => {
  const root = tempRoot(t);
  const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
  const journalPath = `${filePath}.journal`;
  const seeded = seedRoundsOnStore(filePath, { rounds: 2, nowStart: 40_000 });
  const committedRoundIds = [...seeded.roundIds];
  const committedMaxSeq = readJournalLines(journalPath).at(-1).seq;
  const beforeSnapshot = nodeFs.readFileSync(filePath);
  const beforeJournal = nodeFs.readFileSync(journalPath);
  const disk = instrumentedFileSystem({
    snapshotPath: filePath,
    journalPath,
    journalInjectMode: 'after-line-sync',
    journalInjectArmed: true,
  });
  const store = new PersistentSessionStore({ filePath, now: () => 40_500, fileSystem: disk.fs });

  const unknownRuntime = 'rt-r3-unknown-open';
  let failure = null;
  assert.throws(
    () => store.openRound(rawRoundArgs(unknownRuntime)),
    (error) => {
      failure = error;
      return error?.code === 'session/persistent-save-failed' && error?.details?.degraded === true;
    },
    '整行写入后同步失败不得报成功',
  );
  assert.equal(failure.details?.operation, 'open');
  assert.equal(store.degraded?.reason, 'journal-sync-failed');
  assert.equal(store.getStatus().sequence, committedMaxSeq, '同步失败前不得发布序号');
  assert.equal(store.listSummaries({ scope: GLOBAL })[0].roundCount, 2, '同步失败前不得发布内存状态');
  const faultSnapshot = nodeFs.readFileSync(filePath);
  const faultJournal = nodeFs.readFileSync(journalPath);
  assert.equal(faultSnapshot.equals(beforeSnapshot), true, '同步失败不改快照');
  assert.equal(faultJournal.subarray(0, beforeJournal.length).equals(beforeJournal), true, '旧日志前缀不变');
  const faultLines = assertJournalLinesContinuous(journalPath);
  assert.equal(faultLines.length, committedMaxSeq + 1);
  const unknownSeq = faultLines.at(-1).seq;
  assert.equal(unknownSeq, committedMaxSeq + 1);
  assert.equal(faultLines.at(-1).t, 'open', '整行（含换行）已真实落盘但回包不明');

  // 并发排队与同进程重试：全部拒绝，且不得再触碰文件。
  const countsBefore = { ...disk.counts };
  const queued = await Promise.allSettled([
    Promise.resolve().then(() => store.openRound(rawRoundArgs(unknownRuntime))),
    Promise.resolve().then(() => store.openRound(rawRoundArgs('rt-r3-queued-1'))),
    Promise.resolve().then(() => store.openRound(rawRoundArgs('rt-r3-queued-2'))),
    Promise.resolve().then(() => store.compact()),
    Promise.resolve().then(() => store.markArchivePruned({
      projectKey: PROJECT_A,
      removed: [{ directoryName: 'archive-q', reason: 'retention' }],
    })),
  ]);
  assert.equal(queued.every((item) => item.status === 'rejected'), true, '排队与后续写入全部拒绝');
  assert.equal(
    queued.every((item) => item.reason?.code === 'session/persistent-degraded'
      && item.reason?.details?.degraded === true),
    true,
    '拒绝必须是结构化降级错误',
  );
  assert.equal(nodeFs.readFileSync(filePath).equals(faultSnapshot), true);
  assert.equal(nodeFs.readFileSync(journalPath).equals(faultJournal), true);
  assertFsFrozen(disk, countsBefore);

  // 重启 1：完整但回包不明的记录被重放，宿主机重启把它标为 interrupted。
  const firstRestart = new PersistentSessionStore({ filePath, now: () => 41_000 });
  assert.equal(firstRestart.isDegraded, false);
  const recoveredSummary = firstRestart.getSummary(seeded.devSessionId, { scope: GLOBAL });
  assert.equal(recoveredSummary.roundCount, 3, '完整记录在重启后恢复，不因失败回包丢失');
  const recoveredRoundId = recoveredSummary.latestRoundId;
  assert.equal(recoveredSummary.latest.runtimeSessionId, unknownRuntime);
  assert.equal(recoveredSummary.latest.state, 'interrupted');
  assert.equal(recoveredSummary.latest.closeReason, 'host-restart');
  const rewrittenSnapshot = JSON.parse(nodeFs.readFileSync(filePath, 'utf8'));
  assert.equal(rewrittenSnapshot.seq, unknownSeq, '落盘序号被验证并保留');
  assert.equal(nodeFs.existsSync(journalPath), false, '中断态快照验真后退役旧日志');
  assert.equal(firstRestart.getStatus().sequence, unknownSeq);

  // 稳定操作键去重：重启后重试同一 openRound 不新增轮次、不新增日志、不复用或错配序号。
  const deduped = firstRestart.openRound(rawRoundArgs(unknownRuntime));
  assert.equal(deduped.roundId, recoveredRoundId, '按稳定操作键返回原轮次');
  assert.equal(deduped.created, false);
  assert.equal(deduped.deduplicated, true);
  assert.equal(firstRestart.getSummary(seeded.devSessionId, { scope: GLOBAL }).roundCount, 3);
  assert.equal(firstRestart.getStatus().sequence, unknownSeq);
  assert.equal(nodeFs.existsSync(journalPath), false, '去重不得追加新日志');

  // 后续新操作必须使用未被占用的新序号；再次重启不丢不重。
  const next = firstRestart.openRound(rawRoundArgs('rt-r3-after-unknown'));
  assert.equal(next.created, true);
  assert.equal(firstRestart.getStatus().sequence, unknownSeq + 1, '禁止复用已落盘序号');
  const nextEnded = firstRestart.endRound({
    devSessionId: next.devSessionId,
    roundId: next.roundId,
    runtimeSessionId: 'rt-r3-after-unknown',
    actor: 'human',
    kind: 'panel',
    reason: 'closed',
    at: 41_050,
  });
  assert.equal(nextEnded.ok, true);
  assert.equal(firstRestart.getStatus().sequence, unknownSeq + 2);
  assertJournalLinesContinuous(journalPath, { startSeq: unknownSeq + 1 });

  const secondRestart = new PersistentSessionStore({ filePath, now: () => 42_000 });
  assert.equal(secondRestart.isDegraded, false);
  const finalSummary = secondRestart.getSummary(seeded.devSessionId, { scope: GLOBAL });
  assert.equal(finalSummary.roundCount, 4);
  assert.equal(finalSummary.latest.roundId, next.roundId);
  assert.equal(finalSummary.latest.state, 'closed');
  const finalRounds = secondRestart.get(seeded.devSessionId, { scope: GLOBAL }).rounds;
  assert.equal(new Set(finalRounds.map((round) => round.roundId)).size, 4, '再次重启不丢不重');
  assert.deepEqual(finalRounds.slice(0, 2).map((round) => round.roundId), committedRoundIds);
  assert.equal(finalRounds[2].roundId, recoveredRoundId);
  assert.equal(finalRounds[2].state, 'interrupted');
  const retryAfterSecondRestart = secondRestart.openRound(rawRoundArgs(unknownRuntime));
  assert.equal(retryAfterSecondRestart.roundId, recoveredRoundId, '再次重启后仍按稳定操作键去重');
  assert.equal(retryAfterSecondRestart.deduplicated, true);
  assert.equal(secondRestart.getSummary(seeded.devSessionId, { scope: GLOBAL }).roundCount, 4);
});

test('DOT-001 R3 整行后同步失败（封轮）：完整 end 记录回包不明，重启后同操作键幂等去重且不重复 closed 事件', (t) => {
  const root = tempRoot(t);
  const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
  const journalPath = `${filePath}.journal`;
  const disk = instrumentedFileSystem({ snapshotPath: filePath, journalPath });
  const store = new PersistentSessionStore({ filePath, now: () => 50_000, fileSystem: disk.fs });
  const opened = store.openRound(rawRoundArgs('rt-r3-end-sync'));
  assert.equal(store.getStatus().sequence, 1);
  const beforeSnapshot = nodeFs.readFileSync(filePath);
  const beforeJournal = nodeFs.readFileSync(journalPath);

  disk.state.journalInjectMode = 'after-line-sync';
  disk.state.journalInjectArmed = true;
  const closeArgs = {
    devSessionId: opened.devSessionId,
    roundId: opened.roundId,
    runtimeSessionId: 'rt-r3-end-sync',
    actor: 'human',
    kind: 'panel',
    reason: 'closed',
    at: 50_002,
  };
  let failure = null;
  assert.throws(
    () => store.endRound(closeArgs),
    (error) => {
      failure = error;
      return error?.code === 'session/persistent-save-failed' && error?.details?.degraded === true;
    },
    '封轮整行同步失败不得报成功',
  );
  assert.equal(failure.details?.operation, 'end');
  assert.equal(store.isDegraded, true);
  assert.equal(store.degraded?.reason, 'journal-sync-failed');
  assert.equal(store.getStatus().sequence, 1, '失败前不得发布序号');
  assert.equal(store.getSummary(opened.devSessionId, { scope: GLOBAL }).activeRounds.length, 1, '内存仍保持 active 未发布封轮');
  const faultSnapshot = nodeFs.readFileSync(filePath);
  const faultJournal = nodeFs.readFileSync(journalPath);
  assert.equal(faultSnapshot.equals(beforeSnapshot), true);
  assert.equal(faultJournal.subarray(0, beforeJournal.length).equals(beforeJournal), true);
  const faultLines = assertJournalLinesContinuous(journalPath);
  assert.equal(faultLines.length, 2);
  assert.equal(faultLines[1].t, 'end');

  assertDegradedRejectsAllMutations(store, {
    devSessionId: opened.devSessionId,
    roundId: opened.roundId,
    runtimeSessionId: 'rt-r3-end-sync',
    disk,
    faultSnapshot,
    faultJournal,
  });
  assert.throws(
    () => store.endRound(closeArgs),
    (error) => error?.code === 'session/persistent-degraded' && error?.details?.degraded === true,
  );

  const firstRestart = new PersistentSessionStore({ filePath, now: () => 50_100 });
  assert.equal(firstRestart.isDegraded, false);
  const recoveredSummary = firstRestart.getSummary(opened.devSessionId, { scope: GLOBAL });
  assert.equal(recoveredSummary.roundCount, 1);
  assert.equal(recoveredSummary.activeRounds.length, 0);
  assert.equal(recoveredSummary.latest.state, 'closed');
  assert.equal(firstRestart.getStatus().sequence, 2);
  const beforeDedupJournal = nodeFs.readFileSync(journalPath);
  const deduped = firstRestart.endRound(closeArgs);
  assert.equal(deduped.ok, true, '完整但回包不明的封轮记录重试按稳定操作键幂等成功');
  assert.equal(deduped.deduplicated, true);
  assert.equal(deduped.round.state, 'closed');
  assert.equal(firstRestart.getRoundContext(opened.devSessionId, opened.roundId, { scope: GLOBAL })
    .round.events.filter((event) => event.kind === 'closed').length, 1, '不得重复 closed 事件');
  assert.equal(nodeFs.readFileSync(journalPath).equals(beforeDedupJournal), true, '去重不追加日志');
  const lateDifferentReason = firstRestart.endRound({ ...closeArgs, reason: 'late-close', at: 50_101 });
  assert.deepEqual(lateDifferentReason.ok, false, '不同操作键的迟到关闭仍被拒绝');
  assert.equal(lateDifferentReason.reason, 'not-active');

  const next = firstRestart.openRound(rawRoundArgs('rt-r3-after-end'));
  assert.equal(firstRestart.getStatus().sequence, 3, '新操作使用新序号，不复用已落盘序号');
  assert.equal(next.roundId !== opened.roundId, true);
  firstRestart.endRound({
    devSessionId: next.devSessionId,
    roundId: next.roundId,
    runtimeSessionId: 'rt-r3-after-end',
    actor: 'human',
    kind: 'panel',
    reason: 'closed',
    at: 50_102,
  });
  assertJournalLinesContinuous(journalPath, { startSeq: 1 });
  const secondRestart = new PersistentSessionStore({ filePath, now: () => 50_200 });
  assert.equal(secondRestart.isDegraded, false);
  const finalSummary = secondRestart.getSummary(opened.devSessionId, { scope: GLOBAL });
  assert.equal(finalSummary.roundCount, 2);
  assert.equal(finalSummary.activeRounds.length, 0);
  assert.equal(new Set(secondRestart.get(opened.devSessionId, { scope: GLOBAL }).rounds.map((round) => round.roundId)).size, 2);
  const finalClosed = secondRestart.getRoundContext(opened.devSessionId, opened.roundId, { scope: GLOBAL })
    .round.events.filter((event) => event.kind === 'closed').length;
  assert.equal(finalClosed, 1, '再次重启后旧轮仍仅一条 closed 事件');
});

test('DOT-001 R3 写失败冻结仍释放硬件：打开期整行同步失败关闭串口，恢复重启按中断处理不丢记录', async (t) => {
  const root = tempRoot(t);
  const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
  const journalPath = `${filePath}.journal`;
  const disk = instrumentedFileSystem({
    snapshotPath: filePath,
    journalPath,
    journalInjectMode: 'after-line-sync',
    journalInjectArmed: true,
  });
  const store = new PersistentSessionStore({ filePath, now: () => 60_000, fileSystem: disk.fs });
  const harness = createHarness({
    root,
    store,
    now: () => 60_010,
    withArchive: false,
    ports: [{ path: 'COM18', pnpId: BOARD_A }],
  });
  t.after(() => harness.service.dispose());
  await assert.rejects(
    () => openSerial(harness.service, { projectKey: PROJECT_A }),
    (error) => error?.code === 'session/validation-failed' && error?.details?.degraded === true,
    '打开时持久同步失败返回结构化降级错误',
  );
  assert.equal(store.isDegraded, true);
  assert.equal(store.degraded?.reason, 'journal-sync-failed');
  assert.equal(harness.transports.length, 1);
  assert.equal(harness.transports[0].closed, true, '持久写失败不得阻塞硬件关闭');
  assert.equal(harness.transports[0].closeCalls >= 1, true);
  assert.deepEqual(harness.service.listSessions({ scope: GLOBAL }), []);
  const faultSnapshot = nodeFs.readFileSync(filePath);
  const faultJournal = nodeFs.readFileSync(journalPath);
  const countsBefore = { ...disk.counts };
  await assert.rejects(
    () => openSerial(harness.service, { projectKey: PROJECT_A }),
    (error) => error?.code === 'session/validation-failed' && error?.details?.degraded === true,
  );
  assert.equal(harness.transports.length, 2);
  assert.equal(harness.transports[1].closed, true, '冻结后再次打开也不能泄漏硬件');
  assert.equal(nodeFs.readFileSync(filePath).equals(faultSnapshot), true);
  assert.equal(nodeFs.readFileSync(journalPath).equals(faultJournal), true);
  assert.equal(disk.counts.journalWrites, countsBefore.journalWrites, '冻结后重试不得再写日志');
  assert.equal(disk.counts.journalFsyncs, countsBefore.journalFsyncs);
  const recovered = new PersistentSessionStore({ filePath, now: () => 60_100 });
  assert.equal(recovered.isDegraded, false);
  const summary = recovered.listSummaries({ scope: GLOBAL })[0];
  assert.equal(summary.roundCount, 1, '完整 open 记录在重启后恢复');
  assert.equal(summary.latest.state, 'interrupted');
  assert.equal(summary.latest.closeReason, 'host-restart');
});

test('DOT-001 R3 写失败冻结仍释放硬件：关闭期整行同步失败关闭串口一次，同进程补封拒绝且不改原件，重启恢复完整封轮记录', async (t) => {
  const root = tempRoot(t);
  const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
  const journalPath = `${filePath}.journal`;
  const disk = instrumentedFileSystem({ snapshotPath: filePath, journalPath });
  const store = new PersistentSessionStore({ filePath, now: () => 61_000, fileSystem: disk.fs });
  const harness = createHarness({
    root,
    store,
    now: () => 61_010,
    withArchive: false,
    ports: [{ path: 'COM18', pnpId: BOARD_A }],
  });
  t.after(() => harness.service.dispose());
  const session = await openSerial(harness.service, { projectKey: PROJECT_A });
  const runtimeId = session.getInfo().id;
  const card = harness.service.listPersistentSessions({ scope: GLOBAL })[0];
  assert.equal(store.getStatus().sequence, 1);
  disk.state.journalInjectMode = 'after-line-sync';
  disk.state.journalInjectArmed = true;

  await assert.rejects(
    () => harness.service.close(runtimeId, { scope: GLOBAL }),
    (error) => error?.code === 'session/close-failed'
      && error?.details?.degraded === true
      && error?.details?.storageReason === 'journal-sync-failed',
    '关闭时持久同步失败返回结构化降级错误',
  );
  assert.equal(store.isDegraded, true);
  assert.equal(store.degraded?.reason, 'journal-sync-failed');
  assert.equal(store.getStatus().sequence, 1, '失败前不得发布序号');
  assert.equal(store.getSummary(card.devSessionId, { scope: GLOBAL }).activeRounds.length, 1);
  assert.equal(harness.transports[0].closed, true, '持久写失败仍释放串口硬件');
  assert.equal(harness.transports[0].closeCalls, 1, '硬件只关闭一次');
  assert.deepEqual(harness.service.listSessions({ scope: GLOBAL }), []);
  assert.equal(harness.service.pendingPersistentCloseOf(runtimeId, { scope: scopeOf(PROJECT_A) }) !== null, true);
  const faultSnapshot = nodeFs.readFileSync(filePath);
  const faultJournal = nodeFs.readFileSync(journalPath);
  const faultLines = assertJournalLinesContinuous(journalPath);
  assert.equal(faultLines.length, 2);
  assert.equal(faultLines[1].t, 'end');

  const countsBefore = { ...disk.counts };
  await assert.rejects(
    () => harness.service.close(runtimeId, { scope: GLOBAL }),
    (error) => error?.code === 'session/close-failed'
      && (error?.details?.degraded === true || error?.details?.details?.degraded === true),
    '同进程补封轮不得盲重试成功',
  );
  assert.equal(harness.transports[0].closeCalls, 1, '拒绝补封也不得再次关闭硬件');
  assert.equal(nodeFs.readFileSync(filePath).equals(faultSnapshot), true);
  assert.equal(nodeFs.readFileSync(journalPath).equals(faultJournal), true);
  assertFsFrozen(disk, countsBefore);

  await harness.service.dispose();
  const recovered = new PersistentSessionStore({ filePath, now: () => 61_100 });
  assert.equal(recovered.isDegraded, false);
  const summary = recovered.getSummary(card.devSessionId, { scope: GLOBAL });
  assert.equal(summary.roundCount, 1);
  assert.equal(summary.activeRounds.length, 0);
  assert.equal(summary.latest.state, 'closed');
  assert.equal(summary.latest.closeReason, 'closed');
});

test('DOT-001 R3 写失败冻结仍释放硬件：SSH 打开期整行同步失败关闭 SSH 会话', async (t) => {
  const root = tempRoot(t);
  const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
  const journalPath = `${filePath}.journal`;
  const disk = instrumentedFileSystem({
    snapshotPath: filePath,
    journalPath,
    journalInjectMode: 'after-line-sync',
    journalInjectArmed: true,
  });
  const store = new PersistentSessionStore({ filePath, now: () => 60_500, fileSystem: disk.fs });
  const harness = createHarness({
    root,
    store,
    now: () => 60_510,
    withArchive: false,
    ports: [],
  });
  t.after(() => harness.service.dispose());
  await assert.rejects(
    () => sshOpen(harness.service),
    (error) => (error?.code === 'ssh/validation-failed' || error?.code === 'session/validation-failed')
      && error?.details?.degraded === true,
    'SSH 打开时持久同步失败返回结构化降级错误',
  );
  assert.equal(store.isDegraded, true);
  assert.equal(store.degraded?.reason, 'journal-sync-failed');
  assert.equal(harness.sshSessions.length, 1);
  assert.equal(harness.sshSessions[0].closed, true, '持久写失败不得阻塞 SSH 会话释放');
  assert.equal(harness.sshSessions[0].getState(), 'disconnected');
  assert.deepEqual(harness.service.listSessions({ scope: GLOBAL }), []);
  const faultSnapshot = nodeFs.readFileSync(filePath);
  const faultJournal = nodeFs.readFileSync(journalPath);
  const countsBefore = { ...disk.counts };
  await assert.rejects(
    () => sshOpen(harness.service),
    (error) => error?.details?.degraded === true,
  );
  assert.equal(harness.sshSessions.length, 2);
  assert.equal(harness.sshSessions[1].closed, true);
  assert.equal(nodeFs.readFileSync(filePath).equals(faultSnapshot), true);
  assert.equal(nodeFs.readFileSync(journalPath).equals(faultJournal), true);
  assertFsFrozen(disk, countsBefore);
  const recovered = new PersistentSessionStore({ filePath, now: () => 60_600 });
  assert.equal(recovered.isDegraded, false);
  const summary = recovered.listSummaries({ scope: GLOBAL }).find((item) => item.role === 'ssh');
  assert.ok(summary !== undefined, '完整 SSH open 记录重启后恢复');
  assert.equal(summary.roundCount, 1);
  assert.equal(summary.latest.state, 'interrupted');
  assert.equal(summary.latest.closeReason, 'host-restart');
});

test('DOT-001 R3 上层感知：sessions.list 透出持久存储 ready/degraded 状态，降级不掩盖只读历史', async (t) => {
  const root = tempRoot(t);
  const healthy = createHarness({ root, withArchive: false, ports: [] });
  t.after(() => healthy.service.dispose());
  const healthyActions = actionHarness({ services: { sessions: healthy.service } });
  const healthyToken = healthyActions.tokenForProject(PROJECT_A, 'cli');
  const healthyListed = await healthyActions.call('sessions.list', {}, { token: healthyToken });
  assert.equal(healthyListed.ok, true);
  assert.equal(healthyListed.value.persistentStorage.status, 'ready');
  assert.equal(healthyListed.value.persistentStorage.degraded, false);
  assert.equal(healthyListed.value.persistentStorage.writable, true);
  assert.equal(healthyListed.value.persistentStorage.reason, null);

  const brokenRoot = tempRoot(t);
  const brokenFilePath = persistentSessionFilePath({ logsDir: join(brokenRoot, 'logs') });
  nodeFs.mkdirSync(join(brokenRoot, 'logs'), { recursive: true });
  writeFileSync(brokenFilePath, '{"version":2,"seq":1,"sessions":[');
  const degradedStore = new PersistentSessionStore({ filePath: brokenFilePath, now: () => 62_000 });
  assert.equal(degradedStore.isDegraded, true);
  const degradedHarness = createHarness({ root: brokenRoot, store: degradedStore, withArchive: false, ports: [] });
  t.after(() => degradedHarness.service.dispose());
  const degradedActions = actionHarness({ services: { sessions: degradedHarness.service } });
  const degradedToken = degradedActions.tokenForProject(PROJECT_A, 'cli');
  const degradedListed = await degradedActions.call('sessions.list', {}, { token: degradedToken });
  assert.equal(degradedListed.ok, true, '只读摘要仍可返回');
  assert.equal(degradedListed.value.persistentStorage.status, 'degraded');
  assert.equal(degradedListed.value.persistentStorage.degraded, true);
  assert.equal(degradedListed.value.persistentStorage.writable, false);
  assert.equal(degradedListed.value.persistentStorage.reason, 'snapshot-corrupt');
  assert.equal(degradedListed.value.persistentSessions.length, 0);
});

test('DOT-001 R3 重启重放：完整但回包不明的重复记录按稳定操作键去重，序号连续消费且再次重启不重', (t) => {
  const root = tempRoot(t);
  const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
  const journalPath = `${filePath}.journal`;
  const seeded = seedRoundsOnStore(filePath, { rounds: 1, nowStart: 46_000 });
  const original = readJournalLines(journalPath);
  assert.equal(original.length, 2);
  // 模拟回包不明 + 重启重试造成的两条完整重复操作记录（不同 seq、稳定操作键相同）。
  nodeFs.appendFileSync(
    journalPath,
    `${JSON.stringify({ ...original[0], seq: 3 })}\n${JSON.stringify({ ...original[1], seq: 4 })}\n`,
  );
  const loaded = new PersistentSessionStore({ filePath, now: () => 46_100 });
  assert.equal(loaded.isDegraded, false, '完整连续记录按操作键去重，不判坏中段');
  const summary = loaded.getSummary(seeded.devSessionId, { scope: GLOBAL });
  assert.equal(summary.roundCount, 1, '重复 open 记录不重复建轮');
  assert.equal(summary.latest.state, 'closed');
  assert.equal(summary.latest.roundId, seeded.roundIds[0]);
  assert.equal(loaded.getStatus().sequence, 4, '重复记录仍消费各自连续序号');
  const round = loaded.getRoundContext(seeded.devSessionId, seeded.roundIds[0], { scope: GLOBAL }).round;
  assert.equal(round.events.filter((event) => event.kind === 'opened').length, 1);
  assert.equal(round.events.filter((event) => event.kind === 'closed').length, 1, '重复 end 记录不重复 closed 事件');

  const next = loaded.openRound(rawRoundArgs('rt-r3-after-dup'));
  assert.equal(loaded.getStatus().sequence, 5, '新操作不复用已消费序号');
  loaded.endRound({
    devSessionId: next.devSessionId,
    roundId: next.roundId,
    runtimeSessionId: 'rt-r3-after-dup',
    actor: 'human',
    kind: 'panel',
    reason: 'closed',
    at: 46_102,
  });
  assertJournalLinesContinuous(journalPath, { startSeq: 1 });
  const secondRestart = new PersistentSessionStore({ filePath, now: () => 46_200 });
  assert.equal(secondRestart.isDegraded, false);
  const finalSummary = secondRestart.getSummary(seeded.devSessionId, { scope: GLOBAL });
  assert.equal(finalSummary.roundCount, 2);
  assert.equal(new Set(secondRestart.get(seeded.devSessionId, { scope: GLOBAL }).rounds.map((item) => item.roundId)).size, 2);
  assert.equal(secondRestart.getRoundContext(seeded.devSessionId, seeded.roundIds[0], { scope: GLOBAL })
    .round.events.filter((event) => event.kind === 'closed').length, 1);
});

/* ───────────────────────── 去重误吞修复回归测试 ───────────────────────── */

test('去重修复：同毫秒不同客户端 attach 都成功且各自保留事件，不按时间戳/内容吞并', async (t) => {
  const root = tempRoot(t);
  const fixedNow = () => 61_010;
  const store = new PersistentSessionStore({
    filePath: persistentSessionFilePath({ logsDir: join(root, 'logs') }),
    now: fixedNow,
  });
  const harness = createHarness({
    root,
    store,
    now: fixedNow,
    withArchive: false,
    ports: [{ path: 'COM18', pnpId: BOARD_A }],
  });
  t.after(() => harness.service.dispose());
  const session = await openSerial(harness.service, { channel: 'tool', agent: 'codex' });
  const card = harness.service.listPersistentSessions({ scope: GLOBAL })[0];
  const first = harness.service.attachPersistentSession(card.devSessionId, {
    scope: GLOBAL,
    actor: 'human',
    agent: null,
    kind: 'shell',
    clientId: 'client-a',
    at: 61_010,
  });
  const second = harness.service.attachPersistentSession(card.devSessionId, {
    scope: GLOBAL,
    actor: 'human',
    agent: null,
    kind: 'shell',
    clientId: 'client-b',
    at: 61_010,
  });
  assert.equal(first?.roundId, card.activeRoundId, '客户端 A 挂接成功');
  assert.equal(second?.roundId, card.activeRoundId, '客户端 B 挂接成功');
  const timeline = await harness.service.readPersistentRoundTimeline(card.devSessionId, card.activeRoundId, {
    scope: GLOBAL,
  });
  const attached = timeline.events.items.filter((event) => event.kind === 'attached');
  assert.equal(attached.length, 2, '同毫秒两个独立客户端都必须留下 attach 事件');
  assert.deepEqual(attached.map((event) => event.clientId), ['client-a', 'client-b']);
  assert.equal(new Set(attached.map((event) => event.seq)).size, 2, '两条事件序号独立');
  assert.equal(timeline.round.operators.filter((operator) => operator.actor === 'human').length, 2,
    '两个客户端都是独立操作者');
  await harness.service.close(session.getInfo().id, { scope: GLOBAL });
});

test('去重修复：同轮 generation=0 的 error/connected 重复转换按顺序落盘，不得报成功却保持旧断线状态', (t) => {
  const root = tempRoot(t);
  const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
  const store = new PersistentSessionStore({ filePath, now: () => 62_000 });
  const opened = store.openRound({
    projectKey: PROJECT_A,
    objectKey: `serial:stable:${BOARD_A}`,
    role: 'serial',
    runtimeSessionId: 'rt-state-repeat',
    at: 62_000,
  });
  const seqAfterOpen = store.getStatus().sequence;
  const results = [
    store.onRuntimeState({ runtimeSessionId: 'rt-state-repeat', state: 'error', generation: 0, at: 3 }),
    store.onRuntimeState({ runtimeSessionId: 'rt-state-repeat', state: 'connected', generation: 0, at: 4 }),
    store.onRuntimeState({ runtimeSessionId: 'rt-state-repeat', state: 'error', generation: 0, at: 5 }),
    store.onRuntimeState({ runtimeSessionId: 'rt-state-repeat', state: 'connected', generation: 0, at: 6 }),
  ];
  assert.equal(results.every((result) => result.accepted === true), true, '四次状态帧都被接受');
  assert.equal(results[1].reconnected, true, '第一次恢复真正生效');
  assert.equal(results[3].reconnected, true, '第二次恢复也必须真正生效');
  const round = store.getRoundContext(opened.devSessionId, opened.roundId, { scope: GLOBAL }).round;
  assert.equal(round.disconnectedAt, null, '第二次恢复后不能停留在 disconnectedAt=5');
  assert.equal(round.reconnects, 2, '两次恢复各累计一次 reconnects');
  assert.equal(round.events.filter((event) => event.kind === 'disconnected').length, 2);
  assert.equal(round.events.filter((event) => event.kind === 'reconnected').length, 2);
  assert.equal(store.getStatus().sequence, seqAfterOpen + 4, '每次真实状态迁移都写入连续新序号');
  const second = new PersistentSessionStore({ filePath, now: () => 62_100 });
  const restored = second.getRoundContext(opened.devSessionId, opened.roundId, { scope: GLOBAL }).round;
  assert.equal(restored.reconnects, 2);
  assert.equal(restored.disconnectedAt, null);
});

test('去重修复：旧格式无操作键日志按连续序号全量回放，压缩并二次重启仍逐条保留', (t) => {
  const root = tempRoot(t);
  const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
  const journalPath = `${filePath}.journal`;
  // 先取当前 open/end 记录的结构作为旧格式模板，再剥掉 operationKey（模拟 3150442d）。
  const templateRoot = tempRoot(t);
  const templateFile = persistentSessionFilePath({ logsDir: join(templateRoot, 'logs') });
  const template = new PersistentSessionStore({ filePath: templateFile, now: () => 1 });
  const opened = template.openRound({
    projectKey: PROJECT_A,
    objectKey: `serial:stable:${BOARD_A}`,
    role: 'serial',
    runtimeSessionId: 'rt-old-format',
    at: 1,
  });
  template.endRound({
    devSessionId: opened.devSessionId,
    roundId: opened.roundId,
    runtimeSessionId: 'rt-old-format',
    actor: 'human',
    kind: 'panel',
    reason: 'closed',
    at: 7,
  });
  const templateLines = readJournalLines(`${templateFile}.journal`);
  const openEntry = { ...JSON.parse(JSON.stringify(templateLines[0])) };
  delete openEntry.operationKey;
  const endEntry = { ...JSON.parse(JSON.stringify(templateLines[1])) };
  delete endEntry.operationKey;
  const base = { devSessionId: opened.devSessionId, roundId: opened.roundId };
  const attach = (seq, clientId) => ({
    v: 1,
    seq,
    t: 'attach',
    ...base,
    at: 61_010,
    updatedAt: 61_010,
    operator: { actor: 'human', kind: 'shell', clientId },
    actionName: 'attach',
    event: { kind: 'attached', at: 61_010, generation: 0, detail: null },
  });
  const disconnected = (seq, at, reconnects) => ({
    v: 1,
    seq,
    t: 'state',
    ...base,
    generation: 0,
    reconnects,
    disconnectedAt: at,
    connected: false,
    updatedAt: at,
    event: { kind: 'disconnected', at, generation: 0, detail: null },
  });
  const reconnected = (seq, at, reconnects) => ({
    v: 1,
    seq,
    t: 'state',
    ...base,
    generation: 0,
    reconnects,
    disconnectedAt: null,
    connected: true,
    updatedAt: at,
    event: { kind: 'reconnected', at, generation: 0, detail: null },
  });
  const oldEntries = [
    openEntry,
    attach(2, 'client-a'),
    attach(3, 'client-b'),
    disconnected(4, 3, 0),
    reconnected(5, 4, 1),
    disconnected(6, 5, 1),
    reconnected(7, 6, 2),
    { ...endEntry, seq: 8 },
  ];
  assert.equal(oldEntries.every((entry) => entry.operationKey === undefined), true);
  writeFileSync(filePath, JSON.stringify({ version: 2, seq: 0, sessions: [] }));
  writeFileSync(journalPath, `${oldEntries.map((entry) => JSON.stringify(entry)).join('\n')}\n`);

  const expectedKinds = ['opened', 'attached', 'attached', 'disconnected', 'reconnected', 'disconnected', 'reconnected', 'closed'];
  const expectedClients = [null, 'client-a', 'client-b', null, null, null, null, null];
  const loaded = new PersistentSessionStore({ filePath, now: () => 100 });
  assert.equal(loaded.isDegraded, false, '旧日志不得被误判降级');
  assert.equal(loaded.getStatus().sequence, 8, '八条旧记录序号全部消费');
  const first = loaded.getRoundContext(opened.devSessionId, opened.roundId, { scope: GLOBAL }).round;
  assert.equal(first.state, 'closed');
  assert.equal(first.reconnects, 2, '旧日志重复转换不得被内容键吞掉');
  assert.equal(first.disconnectedAt, null);
  assert.deepEqual(first.events.map((event) => event.kind), expectedKinds, '旧日志事件逐条保留');
  assert.deepEqual(first.events.map((event) => event.clientId), expectedClients);
  assert.deepEqual(first.events.map((event) => event.at), [1, 61_010, 61_010, 3, 4, 5, 6, 7]);
  assert.equal(first.operators.filter((operator) => operator.actor === 'human').length, 3);

  loaded.compact();
  assert.equal(nodeFs.existsSync(journalPath), false, '压缩后增量日志退役');
  const afterCompact = new PersistentSessionStore({ filePath, now: () => 200 });
  assert.equal(afterCompact.isDegraded, false);
  const second = afterCompact.getRoundContext(opened.devSessionId, opened.roundId, { scope: GLOBAL }).round;
  assert.equal(second.state, 'closed');
  assert.equal(second.reconnects, 2);
  assert.equal(second.disconnectedAt, null);
  assert.deepEqual(second.events.map((event) => event.kind), expectedKinds, '压缩并二次重启后逐条一致');
  assert.deepEqual(second.events.map((event) => event.clientId), expectedClients);
  assert.deepEqual(second.events.map((event) => event.at), [1, 61_010, 61_010, 3, 4, 5, 6, 7]);
  assert.deepEqual(
    second.events.map((event) => event.seq),
    first.events.map((event) => event.seq),
    '事件序号在压缩重启后不重排',
  );
});

test('去重修复：显式操作标识绑定项目/轮次/调用身份，同步回包不明后同操作换时间戳重试只记一次，不同调用身份不互相吞并', (t) => {
  const root = tempRoot(t);
  const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
  const journalPath = `${filePath}.journal`;
  const disk = instrumentedFileSystem({ snapshotPath: filePath, journalPath });
  const store = new PersistentSessionStore({ filePath, now: () => 70_000, fileSystem: disk.fs });
  const openArgs = {
    projectKey: PROJECT_A,
    objectKey: `serial:stable:${BOARD_A}`,
    role: 'serial',
    runtimeSessionId: 'rt-explicit-op',
    at: 70_001,
    operationKey: 'ui-connect-0001',
  };
  disk.state.journalInjectMode = 'after-line-sync';
  disk.state.journalInjectArmed = true;
  assert.throws(
    () => store.openRound(openArgs),
    (error) => error?.code === 'session/persistent-save-failed' && error?.details?.degraded === true,
    '整行落盘后回包不明必须失败冻结',
  );
  const recovered = new PersistentSessionStore({ filePath, now: () => 70_100 });
  assert.equal(recovered.isDegraded, false);
  const before = recovered.listSummaries({ scope: GLOBAL })[0];
  assert.equal(before.roundCount, 1);
  const recoveredRoundId = before.latestRoundId;
  const sequenceBeforeRetry = recovered.getStatus().sequence;

  // 同一逻辑操作重试：换了 at（重试时刻），但 operationKey 与调用身份相同 → 必须命中同一次，不新增轮次。
  const retried = recovered.openRound({ ...openArgs, at: 70_109 });
  assert.equal(retried?.deduplicated, true, '同一操作重试按显式标识幂等');
  assert.equal(retried?.roundId, recoveredRoundId, '返回原轮次');
  assert.equal(recovered.getSummary(before.devSessionId, { scope: GLOBAL }).roundCount, 1, '重试不得新增轮次');
  assert.equal(recovered.getStatus().sequence, sequenceBeforeRetry, '重试不消耗新序号');

  // 新开一个活跃轮做 attach（重启后旧轮已按 interrupted 收口）。
  const active = recovered.openRound({
    ...openArgs,
    runtimeSessionId: 'rt-explicit-op-2',
    operationKey: 'ui-connect-0002',
    at: 70_150,
  });
  assert.equal(active.created, true);
  // 同一 operationKey 但不同调用者：操作身份绑定调用身份，必须是独立操作（同毫秒 attach 也要保留）。
  const base = { devSessionId: active.devSessionId, actionName: 'attach' };
  recovered.attachRound({
    ...base, actor: 'human', kind: 'shell', clientId: 'client-a', at: 70_201, operationKey: 'ui-attach-0001',
  });
  const attachRetry = recovered.attachRound({
    ...base, actor: 'human', kind: 'shell', clientId: 'client-a', at: 70_209, operationKey: 'ui-attach-0001',
  });
  assert.equal(attachRetry?.deduplicated, true, 'attach 同操作重试换时间戳仍幂等');
  recovered.attachRound({
    ...base, actor: 'human', kind: 'shell', clientId: 'client-b', at: 70_210, operationKey: 'ui-attach-0001',
  });
  let round = recovered.getRoundContext(active.devSessionId, active.roundId, { scope: GLOBAL }).round;
  const attached = round.events.filter((event) => event.kind === 'attached');
  assert.equal(attached.length, 2, '不同调用身份独立留存');
  assert.deepEqual(attached.map((event) => event.clientId), ['client-a', 'client-b']);
  recovered.endRound({
    devSessionId: active.devSessionId,
    roundId: active.roundId,
    runtimeSessionId: 'rt-explicit-op-2',
    actor: 'human',
    kind: 'panel',
    reason: 'closed',
    at: 70_300,
  });
  const restarted = new PersistentSessionStore({ filePath, now: () => 70_400 });
  assert.equal(restarted.isDegraded, false);
  round = restarted.getRoundContext(active.devSessionId, active.roundId, { scope: GLOBAL }).round;
  assert.equal(round.events.filter((event) => event.kind === 'attached').length, 2);
});

/* ───────────────────── PR-4：MCP 分页/稳定游标 + 旧数据迁移加固 ───────────────────── */

function pr4LegacyRound(id, openedAt, closedAt, devSessionId, projectKey = PROJECT_A, { active = false } = {}) {
  return {
    roundId: id,
    runId: id,
    devSessionId,
    projectKey,
    channelId: `${id}:serial`,
    runtimeSessionId: id,
    role: 'serial',
    state: active ? 'active' : 'closed',
    openedAt,
    closedAt: active ? null : closedAt,
    closeReason: active ? null : 'closed',
    generation: 1,
    reconnects: 0,
    operators: [{ actor: 'human', kind: 'panel', agent: null, clientId: null, action: 'open', at: openedAt }],
    events: [
      { seq: 1, at: openedAt, kind: 'opened', generation: 1, actor: 'human', actorKind: 'panel', agent: null, clientId: null, detail: null },
      ...active ? [] : [{ seq: 2, at: closedAt, kind: 'closed', generation: 1, actor: 'human', actorKind: 'panel', agent: null, clientId: null, detail: null }],
    ],
    archive: null,
    gaps: [],
    nextSeq: active ? 2 : 3,
    display: { path: 'COM18', baudRate: 115200, stableId: BOARD_A },
  };
}

function pr4McpCaller(harness) {
  const tokens = new Map();
  const call = (toolName, projectKey, args = {}) => {
    let token = tokens.get(projectKey);
    if (token === undefined) {
      token = harness.clients.register({ kind: 'mcp', projectKey }).token;
      tokens.set(projectKey, token);
    }
    const request = rpcRequest(toolName, { project: projectKey, ...args });
    return harness.call(request.action, request.params, { token, client: { kind: 'mcp' } });
  };
  return { call };
}

test('PR-4 旧数据迁移加固：显式主题映射与身份原样保留、缺失证据不升格为可信、重复加载幂等', (t) => {
  const root = tempRoot(t);
  const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
  const legacyDoc = {
    version: 1,
    sessions: [
      {
        devSessionId: 'ps_legacy_named',
        projectKey: PROJECT_A,
        objectKey: `serial:stable:${BOARD_A}`,
        identityKind: 'serial-stable',
        identityTrusted: true,
        role: 'serial',
        name: '现场主题',
        topicId: 'field-topic',
        topicName: '现场主题',
        display: { name: 'COM18', path: 'COM18', baudRate: 115200, stableId: BOARD_A },
        createdAt: 100,
        updatedAt: 300,
        rounds: [
          pr4LegacyRound('run_named_1', 100, 200, 'ps_legacy_named'),
          pr4LegacyRound('run_named_2', 200, 300, 'ps_legacy_named'),
        ],
      },
      {
        devSessionId: 'ps_legacy_unknown',
        projectKey: PROJECT_B,
        role: 'serial',
        name: '身份未知',
        display: { name: 'COM19', path: 'COM19', baudRate: 115200 },
        createdAt: 400,
        updatedAt: 500,
        rounds: [pr4LegacyRound('run_unknown_1', 400, 500, 'ps_legacy_unknown', PROJECT_B)],
      },
    ],
  };
  writeFileSync(filePath, JSON.stringify(legacyDoc, null, 2));

  const store1 = new PersistentSessionStore({ filePath, now: () => 600 });
  const sessions1 = store1.list({ scope: GLOBAL });
  assert.equal(sessions1.length, 2, '两条旧记录都保留，不自动合并');
  const named = sessions1.find((session) => session.devSessionId === 'ps_legacy_named');
  const unknown = sessions1.find((session) => session.devSessionId === 'ps_legacy_unknown');
  assert.equal(named.devSessionId, 'ps_legacy_named', '既有 devSessionId 映射不变');
  assert.equal(named.objectKey, `serial:stable:${BOARD_A}`, '既有 objectKey 映射不变');
  assert.equal(named.topicId, 'field-topic', 'v1 显式 topicId 不得被 default/legacy: 覆盖');
  assert.equal(named.topicName, '现场主题', 'v1 显式 topicName 不得被清空');
  assert.equal(named.isDefault, false, '显式非默认主题不得被擅自升成对象默认会话');
  assert.deepEqual(named.rounds.map((round) => round.roundId), ['run_named_1', 'run_named_2']);
  assert.deepEqual(named.rounds.map((round) => round.events.length), [2, 2]);
  assert.equal(unknown.objectKey, 'legacy:ps_legacy_unknown', '缺失对象键只回退到 legacy: 稳定键');
  assert.equal(unknown.identityKind, 'legacy', '缺失身份类型不得伪装成 serial-stable');
  assert.equal(unknown.identityTrusted, false, '缺失可信证据不得默认升格为可信身份');
  assert.deepEqual(unknown.rounds.map((round) => round.roundId), ['run_unknown_1']);
  assert.equal(unknown.rounds[0].events.length, 2, '旧事件历史完整保留');

  const before = JSON.stringify(sessions1);
  const store2 = new PersistentSessionStore({ filePath, now: () => 700 });
  assert.equal(JSON.stringify(store2.list({ scope: GLOBAL })), before, '重复加载迁移幂等，不重复轮次/事件');
  const snapshot = JSON.parse(nodeFs.readFileSync(filePath, 'utf8'));
  assert.equal(snapshot.version, 2);
  assert.equal(snapshot.sessions.find((session) => session.devSessionId === 'ps_legacy_named').topicId, 'field-topic');
  assert.equal(snapshot.sessions.find((session) => session.devSessionId === 'ps_legacy_named').isDefault, false);
  assert.equal(snapshot.sessions.find((session) => session.devSessionId === 'ps_legacy_unknown').identityTrusted, false);
});

test('PR-4 旧数据迁移中断重跑：失败保留 v1 原件，重跑不重复补事件，已覆盖旧日志自动退役', (t) => {
  const root = tempRoot(t);
  const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
  nodeFs.mkdirSync(join(root, 'logs'), { recursive: true });
  const legacyDoc = {
    version: 1,
    sessions: [{
      devSessionId: 'ps_legacy_interrupted',
      projectKey: PROJECT_A,
      objectKey: `serial:stable:${BOARD_A}`,
      identityKind: 'serial-stable',
      identityTrusted: true,
      role: 'serial',
      name: 'COM18',
      display: { name: 'COM18', path: 'COM18', baudRate: 115200, stableId: BOARD_A },
      createdAt: 100,
      updatedAt: 200,
      rounds: [pr4LegacyRound('run_legacy_active', 100, 200, 'ps_legacy_interrupted', PROJECT_A, { active: true })],
    }],
  };
  const originalText = JSON.stringify(legacyDoc, null, 2);
  writeFileSync(filePath, originalText);

  // 第一次迁移在原子 rename 阶段中断：原件不变，旧记录与历史仍可读。
  const failing = instrumentedFileSystem({ targetPath: filePath, failRename: () => true });
  const failed = new PersistentSessionStore({ filePath, now: () => 300, fileSystem: failing.fs });
  assert.equal(nodeFs.readFileSync(filePath, 'utf8'), originalText, '中断失败绝不改写/丢失 v1 原件');
  assert.equal(failed.list({ scope: GLOBAL })[0].rounds[0].roundId, 'run_legacy_active');
  assert.equal(failed.degraded?.reason, 'snapshot-write-failed');

  // 重跑迁移成功：active 旧轮只补一次 interrupted，不重复轮次/事件，映射不变。
  const migrated = new PersistentSessionStore({ filePath, now: () => 400 });
  const rounds = migrated.getRoundsPage('ps_legacy_interrupted', { scope: GLOBAL });
  assert.equal(rounds.total, 1);
  assert.equal(rounds.rounds[0].roundId, 'run_legacy_active');
  const migratedRound = migrated.getRound('ps_legacy_interrupted', 'run_legacy_active', { scope: GLOBAL });
  assert.equal(migratedRound.state, 'interrupted');
  assert.deepEqual(migratedRound.events.map((event) => event.kind), ['opened', 'interrupted']);
  const migratedJson = JSON.stringify(migrated.list({ scope: GLOBAL }));
  const reloaded = new PersistentSessionStore({ filePath, now: () => 500 });
  assert.equal(JSON.stringify(reloaded.list({ scope: GLOBAL })), migratedJson, '再次重启不重复补 interrupted/gap');

  // 模拟“新快照已 rename 成功、旧 journal 尚未退役”时中断：重跑自动退役被覆盖日志且不重放重复事件。
  const opened = migrated.openRound({
    projectKey: PROJECT_A,
    objectKey: `serial:stable:${BOARD_A}`,
    role: 'serial',
    runtimeSessionId: 'rt-pr4-covered',
    display: { path: 'COM18' },
    at: 600,
  });
  migrated.endRound({
    devSessionId: opened.devSessionId,
    roundId: opened.roundId,
    runtimeSessionId: 'rt-pr4-covered',
    actor: 'human',
    kind: 'panel',
    reason: 'closed',
    at: 610,
  });
  const journalPath = `${filePath}.journal`;
  const coveredJournal = nodeFs.readFileSync(journalPath);
  migrated.compact();
  assert.equal(nodeFs.existsSync(journalPath), false);
  nodeFs.writeFileSync(journalPath, coveredJournal); // 快照已含这些 seq，但退役前崩溃留下旧日志
  const recovered = new PersistentSessionStore({ filePath, now: () => 700 });
  assert.equal(nodeFs.existsSync(journalPath), false, '被新快照完整覆盖的旧日志在重跑时自动退役');
  assert.equal(recovered.isDegraded, false);
  const recoveredPage = recovered.getRoundsPage('ps_legacy_interrupted', { scope: GLOBAL });
  assert.equal(recoveredPage.total, 2, '中断重跑不重复轮次，也不丢已提交历史');
  assert.deepEqual(recoveredPage.rounds.map((round) => round.roundId), [opened.roundId, 'run_legacy_active']);
  const recoveredJson = JSON.stringify(recovered.list({ scope: GLOBAL }));
  const again = new PersistentSessionStore({ filePath, now: () => 800 });
  assert.equal(JSON.stringify(again.list({ scope: GLOBAL })), recoveredJson, '退役后再次加载仍逐字幂等');
});

test('PR-4 持久会话题分页：稳定游标跨新增会话不回退，MCP serial_list 复用 Host 作用域', async (t) => {
  const harness = createHarness({ ports: [{ path: 'COM18', pnpId: BOARD_A }] });
  t.after(() => harness.service.dispose());
  const session = await openSerial(harness.service, { channel: 'tool', agent: 'codex' });
  const defaultCard = harness.service.listPersistentSessions({ scope: GLOBAL })[0];
  const baseAt = defaultCard.createdAt;
  const topics = [];
  for (let index = 1; index <= 5; index += 1) {
    topics.push(harness.service.createPersistentTopicSession({
      scope: GLOBAL,
      baseDevSessionId: defaultCard.devSessionId,
      name: `PR4 主题 ${index}`,
      at: baseAt + index * 10,
    }));
  }
  const idsBefore = [defaultCard.devSessionId, ...topics.map((card) => card.devSessionId)];
  const actions = actionHarness({ services: { sessions: harness.service } });
  const mcp = pr4McpCaller(actions);

  const page1 = await mcp.call('serial_list', PROJECT_A, { limit: 2 });
  assert.equal(page1.ok, true, JSON.stringify(page1.error));
  assert.deepEqual(page1.value.persistentSessions.map((card) => card.devSessionId), idsBefore.slice(0, 2));
  assert.equal(page1.value.persistentTotal, 6);
  assert.equal(page1.value.hasMore, true);
  assert.equal(typeof page1.value.nextCursor, 'string');

  // 第一页之后新建的主题不得让旧游标的后续页重复或跳过既有会话。
  const lateTopic = harness.service.createPersistentTopicSession({
    scope: GLOBAL,
    baseDevSessionId: defaultCard.devSessionId,
    name: 'PR4 后建主题',
    at: baseAt + 999,
  });
  const page2 = await mcp.call('serial_list', PROJECT_A, { cursor: page1.value.nextCursor, limit: 2 });
  assert.equal(page2.ok, true, JSON.stringify(page2.error));
  assert.deepEqual(page2.value.persistentSessions.map((card) => card.devSessionId), idsBefore.slice(2, 4));
  assert.equal(page2.value.persistentSessions.some((card) => card.devSessionId === lateTopic.devSessionId), false);
  assert.equal(page2.value.hasMore, true);
  const page3 = await mcp.call('serial_list', PROJECT_A, { cursor: page2.value.nextCursor, limit: 2 });
  assert.equal(page3.ok, true, JSON.stringify(page3.error));
  assert.deepEqual(page3.value.persistentSessions.map((card) => card.devSessionId), idsBefore.slice(4, 6));
  assert.equal(page3.value.hasMore, false);
  assert.equal(page3.value.nextCursor, null);
  const seen = [...page1.value.persistentSessions, ...page2.value.persistentSessions, ...page3.value.persistentSessions]
    .map((card) => card.devSessionId);
  assert.deepEqual(seen, idsBefore, '旧游标翻完原有全部会话，不重不漏');
  assert.equal(seen.includes(lateTopic.devSessionId), false, '旧游标不吸收翻页期间新增的会话');

  // 新开的首页才看到后建主题；Host 与 MCP 同一分页语义。
  const fresh = await mcp.call('serial_list', PROJECT_A, { limit: 50 });
  assert.equal(fresh.ok, true, JSON.stringify(fresh.error));
  assert.equal(fresh.value.persistentTotal, 7);
  assert.equal(fresh.value.hasMore, false);
  assert.deepEqual(
    fresh.value.persistentSessions.map((card) => card.devSessionId),
    [...idsBefore, lateTopic.devSessionId],
  );
  const mcpFreshPage = await mcp.call('serial_list', PROJECT_A, { limit: 2 });
  assert.equal(mcpFreshPage.ok, true, JSON.stringify(mcpFreshPage.error));
  const hostPage = harness.service.listPersistentSessionsPage({ scope: scopeOf(PROJECT_A), limit: 2 });
  assert.deepEqual(hostPage.items.map((card) => card.devSessionId), idsBefore.slice(0, 2));
  assert.deepEqual(
    mcpFreshPage.value.persistentSessions.map((card) => card.devSessionId),
    hostPage.items.map((card) => card.devSessionId),
  );
  assert.equal(hostPage.nextCursor, mcpFreshPage.value.nextCursor, 'MCP 与 Host 游标同源');

  // 跨项目/伪造游标一律拒绝，不泄露其他项目会话。
  const cross = await mcp.call('serial_list', PROJECT_B, { cursor: page1.value.nextCursor, limit: 2 });
  assert.equal(cross.ok, false);
  assert.equal(cross.error.code, 'session/validation-failed');
  const bogus = await mcp.call('serial_list', PROJECT_A, { cursor: 'not-a-real-cursor', limit: 2 });
  assert.equal(bogus.ok, false);
  assert.equal(bogus.error.code, 'session/validation-failed');
  const otherProject = await mcp.call('serial_list', PROJECT_B, { limit: 2 });
  assert.equal(otherProject.ok, true, JSON.stringify(otherProject.error));
  assert.equal(otherProject.value.persistentSessions.length, 0);
  const emptyTopicRounds = await mcp.call('serial_list', PROJECT_A, {
    devSessionId: lateTopic.devSessionId, limit: 2,
  });
  assert.equal(emptyTopicRounds.ok, true, JSON.stringify(emptyTopicRounds.error));
  assert.equal(emptyTopicRounds.value.total, 0);
  assert.deepEqual(emptyTopicRounds.value.rounds, []);
  assert.equal(emptyTopicRounds.value.nextCursor, null);
  assert.equal(emptyTopicRounds.value.hasMore, false);
  const conflicting = await actions.call(
    'sessions.list', { projectKey: PROJECT_A, devSessionId: defaultCard.devSessionId, groupByWorkspace: true },
    { token: actions.tokenForProject(PROJECT_A) },
  );
  assert.equal(conflicting.ok, false);
  assert.equal(conflicting.error.code, 'session/validation-failed');
  await harness.service.close(session.getInfo().id, { scope: GLOBAL });
});

test('PR-4 轮次/时间线稳定游标：按轮懒加载，MCP serial_list/serial_read 与 Host/壳一致', async (t) => {
  const root = tempRoot(t);
  const harness = createHarness({ root, ports: [{ path: 'COM18', pnpId: BOARD_A }] });
  t.after(() => harness.service.dispose());
  const roundIds = [];
  for (let index = 0; index < 5; index += 1) {
    const serial = await openSerial(harness.service, { channel: 'tool', agent: 'codex' });
    const card = harness.service.listPersistentSessions({ scope: GLOBAL })[0];
    roundIds.push(card.activeRoundId);
    await harness.service.close(serial.getInfo().id, { scope: GLOBAL, actor: 'agent', agent: 'codex' });
  }
  const card = harness.service.listPersistentSessions({ scope: GLOBAL })[0];
  const devSessionId = card.devSessionId;
  const actions = actionHarness({ services: { sessions: harness.service } });
  const mcp = pr4McpCaller(actions);

  const page1 = await mcp.call('serial_list', PROJECT_A, { devSessionId, limit: 2 });
  assert.equal(page1.ok, true, JSON.stringify(page1.error));
  assert.equal(page1.value.total, 5);
  assert.deepEqual(page1.value.rounds.map((round) => round.roundId), [roundIds[4], roundIds[3]], '最新在前');
  assert.equal(page1.value.hasMore, true);
  assert.equal(typeof page1.value.nextCursor, 'string');

  // 翻页期间追加新轮次：旧游标继续返回原有旧轮，不重复、不把新轮插入后续页。
  const sixth = await openSerial(harness.service, { channel: 'tool', agent: 'codex' });
  const liveCard = harness.service.listPersistentSessions({ scope: GLOBAL })[0];
  const sixthRoundId = liveCard.activeRoundId;
  assert.equal(roundIds.includes(sixthRoundId), false);
  const page2 = await mcp.call('serial_list', PROJECT_A, { devSessionId, cursor: page1.value.nextCursor, limit: 2 });
  assert.equal(page2.ok, true, JSON.stringify(page2.error));
  assert.deepEqual(page2.value.rounds.map((round) => round.roundId), [roundIds[2], roundIds[1]]);
  const page3 = await mcp.call('serial_list', PROJECT_A, { devSessionId, cursor: page2.value.nextCursor, limit: 2 });
  assert.equal(page3.ok, true, JSON.stringify(page3.error));
  assert.deepEqual(page3.value.rounds.map((round) => round.roundId), [roundIds[0]]);
  assert.equal(page3.value.hasMore, false);
  assert.equal(page3.value.nextCursor, null);
  const seenRounds = [...page1.value.rounds, ...page2.value.rounds, ...page3.value.rounds].map((round) => round.roundId);
  assert.deepEqual(seenRounds, [...roundIds].reverse(), '旧游标翻页覆盖全部旧轮且不重不漏');

  // 新查询看到最新轮；壳能力与 MCP 游标逐字同源。
  const fresh = await mcp.call('serial_list', PROJECT_A, { devSessionId, limit: 2 });
  assert.equal(fresh.value.rounds[0].roundId, sixthRoundId);
  const shellPage1 = await actions.callShell('sessions.persistent.rounds', {
    devSessionId, projectKey: PROJECT_A, limit: 2,
  });
  assert.equal(shellPage1.ok, true, JSON.stringify(shellPage1.error));
  assert.equal(shellPage1.value.nextCursor, fresh.value.nextCursor, 'MCP 与壳同一时刻返回逐字相同游标');
  assert.deepEqual(shellPage1.value.rounds.map((round) => round.roundId), [sixthRoundId, roundIds[4]]);
  const shellOld = await actions.callShell('sessions.persistent.rounds', {
    devSessionId, projectKey: PROJECT_A, cursor: page1.value.nextCursor, limit: 2,
  });
  assert.equal(shellOld.ok, true, JSON.stringify(shellOld.error));
  assert.deepEqual(shellOld.value.rounds.map((round) => round.roundId), [roundIds[2], roundIds[1]]);
  const shellPage2 = await actions.callShell('sessions.persistent.rounds', {
    devSessionId, projectKey: PROJECT_A, cursor: page1.value.nextCursor, limit: 2,
  });
  assert.equal(shellPage2.ok, true, JSON.stringify(shellPage2.error));
  assert.deepEqual(shellPage2.value.rounds.map((round) => round.roundId), [roundIds[2], roundIds[1]]);

  // 单轮时间线懒加载：只取该轮摘要/事件页/归档页，不内联全部轮历史。
  const sixthRuntimeId = sixth.getInfo().id;
  for (let index = 1; index <= 10; index += 1) {
    harness.transports.at(-1).emitData(Buffer.from(`mcp line ${index}\n`));
  }
  await pollArchiveText(harness.service, { projectKey: PROJECT_A, sessionId: sixthRuntimeId, needle: 'mcp line 10' });
  await harness.service.attachPersistentSession(devSessionId, {
    scope: GLOBAL, actor: 'human', agent: null, kind: 'shell', clientId: 'pr4-a',
  });
  const timeline1 = await mcp.call('serial_read', PROJECT_A, {
    devSessionId, roundId: sixthRoundId, eventLimit: 1, offsetBytes: 0, maxBytes: 32,
  });
  assert.equal(timeline1.ok, true, JSON.stringify(timeline1.error));
  assert.equal(timeline1.value.round.roundId, sixthRoundId);
  assert.equal(timeline1.value.round.roundNumber, 6);
  assert.equal('events' in timeline1.value.round, false, '轮次摘要不内联事件数组');
  assert.equal(timeline1.value.events.total, 2);
  assert.equal(timeline1.value.events.items.length, 1);
  assert.equal(timeline1.value.events.items[0].kind, 'opened');
  assert.equal(timeline1.value.events.hasMore, true);
  assert.equal(typeof timeline1.value.events.nextCursor, 'string');
  assert.equal(timeline1.value.archive.available, true);
  assert.equal(timeline1.value.archive.eof, false);
  assert.ok(timeline1.value.archive.nextOffsetBytes > 0);
  assert.equal(archiveText(timeline1.value.archive).includes('mcp line 1'), true);
  const archivePage2 = await mcp.call('serial_read', PROJECT_A, {
    devSessionId, roundId: sixthRoundId, eventLimit: 1,
    offsetBytes: timeline1.value.archive.nextOffsetBytes, maxBytes: 64 * 1024,
  });
  assert.equal(archivePage2.ok, true, JSON.stringify(archivePage2.error));
  assert.equal(archivePage2.value.archive.available, true);
  assert.equal(archivePage2.value.archive.eof, true);
  assert.equal(
    (archiveText(timeline1.value.archive) + archiveText(archivePage2.value.archive)).includes('mcp line 10'),
    true,
    'MCP 可按 Host 同形 offsetBytes/nextOffsetBytes 逐页懒加载归档',
  );

  // 翻页期间继续向活跃轮追加事件：游标不重不漏，Host/壳/动作层返回同一页。
  await harness.service.attachPersistentSession(devSessionId, {
    scope: GLOBAL, actor: 'human', agent: null, kind: 'shell', clientId: 'pr4-b',
  });
  const timeline2 = await mcp.call('serial_read', PROJECT_A, {
    devSessionId, roundId: sixthRoundId, eventCursor: timeline1.value.events.nextCursor, eventLimit: 1,
  });
  assert.equal(timeline2.ok, true, JSON.stringify(timeline2.error));
  assert.equal(timeline2.value.events.items.length, 1);
  assert.equal(timeline2.value.events.items[0].kind, 'attached');
  assert.equal(timeline2.value.events.items[0].clientId, 'pr4-a');
  assert.equal(timeline2.value.events.hasMore, true);
  assert.equal(typeof timeline2.value.events.nextCursor, 'string');
  const hostTimeline = await harness.service.readPersistentRoundTimeline(devSessionId, sixthRoundId, {
    scope: GLOBAL, eventCursor: timeline1.value.events.nextCursor, eventLimit: 1,
  });
  assert.deepEqual(timeline2.value, hostTimeline, 'MCP serial_read 与 Host 时间线逐字段一致');
  const shellTimeline = await actions.callShell('sessions.persistent.timeline', {
    devSessionId, roundId: sixthRoundId, projectKey: PROJECT_A,
    eventCursor: timeline1.value.events.nextCursor, eventLimit: 1,
  });
  assert.equal(shellTimeline.ok, true, JSON.stringify(shellTimeline.error));
  assert.deepEqual(shellTimeline.value, hostTimeline, '壳能力与 Host/MCP 时间线一致');

  // 追加收尾事件后，旧 eventCursor 仍从原偏移继续，不因追加而错位；最终翻到 closed。
  await harness.service.close(sixth.getInfo().id, { scope: GLOBAL, actor: 'agent', agent: 'codex' });
  const afterAppend = await mcp.call('serial_read', PROJECT_A, {
    devSessionId, roundId: sixthRoundId, eventCursor: timeline2.value.events.nextCursor, eventLimit: 2,
  });
  assert.equal(afterAppend.ok, true, JSON.stringify(afterAppend.error));
  assert.equal(afterAppend.value.events.items.length, 2);
  assert.equal(afterAppend.value.events.items[1].kind, 'closed');
  assert.equal(afterAppend.value.events.hasMore, false);
  assert.equal(afterAppend.value.events.nextCursor, null);
  const allSeen = [
    ...timeline1.value.events.items,
    ...timeline2.value.events.items,
    ...afterAppend.value.events.items,
  ];
  assert.equal(new Set(allSeen.map((event) => event.seq)).size, allSeen.length, '事件游标不重复、不漏事件');

  // 跨轮/伪造游标与跨项目作用域拒绝。
  const mismatched = await mcp.call('serial_read', PROJECT_A, {
    devSessionId, roundId: roundIds[0], eventCursor: timeline1.value.events.nextCursor, eventLimit: 1,
  });
  assert.equal(mismatched.ok, false);
  assert.equal(mismatched.error.code, 'session/validation-failed');
  const bogusEvent = await mcp.call('serial_read', PROJECT_A, {
    devSessionId, roundId: sixthRoundId, eventCursor: 'bogus', eventLimit: 1,
  });
  assert.equal(bogusEvent.ok, false);
  assert.equal(bogusEvent.error.code, 'session/validation-failed');
  const bogusRounds = await mcp.call('serial_list', PROJECT_A, { devSessionId, cursor: 'bogus', limit: 2 });
  assert.equal(bogusRounds.ok, false);
  assert.equal(bogusRounds.error.code, 'session/validation-failed');
  const crossProjectRounds = await mcp.call('serial_list', PROJECT_B, { devSessionId, limit: 2 });
  assert.equal(crossProjectRounds.ok, false);
  assert.equal(crossProjectRounds.error.code, 'session/not-found');
});

function pr4DecodeCursor(cursor) {
  return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
}

function pr4EncodeCursorPayload(payload) {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

async function pr4OpenClosedSession(service, { topicSessionId = undefined } = {}) {
  const serial = await openSerial(service, {
    channel: 'tool',
    agent: 'codex',
    ...topicSessionId === undefined ? {} : { topicSessionId },
  });
  const runtimeSessionId = serial.getInfo().id;
  await service.close(runtimeSessionId, { scope: GLOBAL, actor: 'agent', agent: 'codex' });
  return runtimeSessionId;
}

test('PR-4 游标不可伪造：合法 JSON 篡改被拒（旧红新绿）', async (t) => {
  const harness = createHarness({ ports: [{ path: 'COM18', pnpId: BOARD_A }] });
  t.after(() => harness.service.dispose());
  const serial = await openSerial(harness.service, { channel: 'tool', agent: 'codex' });
  const defaultCard = harness.service.listPersistentSessions({ scope: GLOBAL })[0];
  await harness.service.close(serial.getInfo().id, { scope: GLOBAL });
  const baseAt = defaultCard.createdAt;
  for (let index = 1; index <= 3; index += 1) {
    createTopic(harness.service, defaultCard.devSessionId, `篡改主题 ${index}`, { at: baseAt + index * 10 });
  }
  const actions = actionHarness({ services: { sessions: harness.service } });
  const mcp = pr4McpCaller(actions);
  const page1 = await mcp.call('serial_list', PROJECT_A, { limit: 2 });
  assert.equal(page1.ok, true, JSON.stringify(page1.error));
  const forged = pr4DecodeCursor(page1.value.nextCursor);
  const lastTopic = harness.service.listPersistentSessions({ scope: GLOBAL }).at(-1);
  forged.ua = lastTopic.createdAt;
  forged.ud = lastTopic.devSessionId;
  forged.a = forged.ua;
  forged.d = forged.ud;
  const tampered = await mcp.call('serial_list', PROJECT_A, {
    cursor: pr4EncodeCursorPayload(forged),
    limit: 2,
  });
  assert.equal(tampered.ok, false, '合法 JSON 但被改写的游标边界不得被接受');
  assert.equal(tampered.error.code, 'session/validation-failed');
});

test('PR-4 游标不可伪造：越界事件偏移被拒（旧红新绿）', async (t) => {
  const harness = createHarness({ ports: [{ path: 'COM18', pnpId: BOARD_A }] });
  t.after(() => harness.service.dispose());
  const serial = await openSerial(harness.service, { channel: 'tool', agent: 'codex' });
  const card = harness.service.listPersistentSessions({ scope: GLOBAL })[0];
  const devSessionId = card.devSessionId;
  const roundId = card.activeRoundId;
  await harness.service.attachPersistentSession(devSessionId, {
    scope: GLOBAL, actor: 'human', agent: null, kind: 'shell', clientId: 'oob-a',
  });
  await harness.service.close(serial.getInfo().id, { scope: GLOBAL });
  const actions = actionHarness({ services: { sessions: harness.service } });
  const mcp = pr4McpCaller(actions);
  const first = await mcp.call('serial_read', PROJECT_A, {
    devSessionId, roundId, eventLimit: 1,
  });
  assert.equal(first.ok, true, JSON.stringify(first.error));
  assert.equal(first.value.events.total, 3);
  const forged = pr4DecodeCursor(first.value.events.nextCursor);
  forged.o = 999999;
  const outOfRange = await mcp.call('serial_read', PROJECT_A, {
    devSessionId, roundId, eventCursor: pr4EncodeCursorPayload(forged), eventLimit: 1,
  });
  assert.equal(outOfRange.ok, false, '越界事件偏移不得静默返回空页');
  assert.equal(outOfRange.error.code, 'session/validation-failed');
});

test('PR-4 游标不可伪造：范围内任意偏移被拒（旧红新绿）', async (t) => {
  const harness = createHarness({ ports: [{ path: 'COM18', pnpId: BOARD_A }] });
  t.after(() => harness.service.dispose());
  const serial = await openSerial(harness.service, { channel: 'tool', agent: 'codex' });
  const card = harness.service.listPersistentSessions({ scope: GLOBAL })[0];
  const devSessionId = card.devSessionId;
  const roundId = card.activeRoundId;
  await harness.service.attachPersistentSession(devSessionId, {
    scope: GLOBAL, actor: 'human', agent: null, kind: 'shell', clientId: 'range-a',
  });
  await harness.service.close(serial.getInfo().id, { scope: GLOBAL });
  const actions = actionHarness({ services: { sessions: harness.service } });
  const mcp = pr4McpCaller(actions);
  const first = await mcp.call('serial_read', PROJECT_A, {
    devSessionId, roundId, eventLimit: 1,
  });
  assert.equal(first.ok, true, JSON.stringify(first.error));
  const forged = pr4DecodeCursor(first.value.events.nextCursor);
  forged.o = 2;
  const arbitraryOffset = await mcp.call('serial_read', PROJECT_A, {
    devSessionId, roundId, eventCursor: pr4EncodeCursorPayload(forged), eventLimit: 1,
  });
  assert.equal(arbitraryOffset.ok, false, '范围内被改写的偏移不得跳过/重放事件');
  assert.equal(arbitraryOffset.error.code, 'session/validation-failed');
});

test('PR-4 游标不可伪造：错误会话/轮次/项目绑定被拒（旧红新绿）', async (t) => {
  const harness = createHarness({ ports: [{ path: 'COM18', pnpId: BOARD_A }] });
  t.after(() => harness.service.dispose());
  const serial1 = await openSerial(harness.service, { channel: 'tool', agent: 'codex' });
  let card = harness.service.listPersistentSessions({ scope: GLOBAL })[0];
  const devSessionId = card.devSessionId;
  const round1 = card.activeRoundId;
  await harness.service.attachPersistentSession(devSessionId, {
    scope: GLOBAL, actor: 'human', agent: null, kind: 'shell', clientId: 'bind-a',
  });
  await harness.service.close(serial1.getInfo().id, { scope: GLOBAL });

  const serial2 = await openSerial(harness.service, { channel: 'tool', agent: 'codex' });
  card = harness.service.listPersistentSessions({ scope: GLOBAL })[0];
  const round2 = card.activeRoundId;
  await harness.service.close(serial2.getInfo().id, { scope: GLOBAL });

  const topic = createTopic(harness.service, devSessionId, '绑定主题', { at: card.createdAt + 50 });
  await pr4OpenClosedSession(harness.service, { topicSessionId: topic.devSessionId });
  const topicCard = harness.service.listPersistentSessions({ scope: GLOBAL })
    .find((candidate) => candidate.devSessionId === topic.devSessionId);
  assert.equal(topicCard.roundCount, 1);
  const topicRoundId = topicCard.latestRoundId;

  const actions = actionHarness({ services: { sessions: harness.service } });
  const mcp = pr4McpCaller(actions);
  const first = await mcp.call('serial_read', PROJECT_A, {
    devSessionId, roundId: round1, eventLimit: 1,
  });
  assert.equal(first.ok, true, JSON.stringify(first.error));

  const wrongRound = pr4DecodeCursor(first.value.events.nextCursor);
  wrongRound.r = round2;
  const mismatchedRound = await mcp.call('serial_read', PROJECT_A, {
    devSessionId, roundId: round2, eventCursor: pr4EncodeCursorPayload(wrongRound), eventLimit: 1,
  });
  assert.equal(mismatchedRound.ok, false, '从其他轮次改写绑定字段的游标不得被接受');
  assert.equal(mismatchedRound.error.code, 'session/validation-failed');

  const wrongSession = pr4DecodeCursor(first.value.events.nextCursor);
  wrongSession.d = topic.devSessionId;
  wrongSession.r = topicRoundId;
  const mismatchedSession = await mcp.call('serial_read', PROJECT_A, {
    devSessionId: topic.devSessionId,
    roundId: topicRoundId,
    eventCursor: pr4EncodeCursorPayload(wrongSession),
    eventLimit: 1,
  });
  assert.equal(mismatchedSession.ok, false, '从其他会话改写绑定字段的游标不得被接受');
  assert.equal(mismatchedSession.error.code, 'session/validation-failed');

  const page1 = await mcp.call('serial_list', PROJECT_A, { limit: 1 });
  assert.equal(page1.ok, true, JSON.stringify(page1.error));
  assert.equal(typeof page1.value.nextCursor, 'string');
  const wrongProject = pr4DecodeCursor(page1.value.nextCursor);
  wrongProject.p = PROJECT_B;
  const mismatchedProject = await mcp.call('serial_list', PROJECT_B, {
    cursor: pr4EncodeCursorPayload(wrongProject),
    limit: 2,
  });
  assert.equal(mismatchedProject.ok, false, '改写项目绑定的游标不得被接受');
  assert.equal(mismatchedProject.error.code, 'session/validation-failed');
});

test('PR-4 serial_read 等待归档读取后使用最新轮次快照生成页（旧红新绿）', async (t) => {
  const root = tempRoot(t);
  const harness = createHarness({ root, ports: [{ path: 'COM18', pnpId: BOARD_A }] });
  t.after(() => harness.service.dispose());
  const serial = await openSerial(harness.service, { channel: 'tool', agent: 'codex' });
  const runtimeSessionId = serial.getInfo().id;
  harness.transports.at(-1).emitData(Buffer.from('suspended archive line\n'));
  await pollArchiveText(harness.service, {
    projectKey: PROJECT_A,
    sessionId: runtimeSessionId,
    needle: 'suspended archive line',
  });
  const card = harness.service.listPersistentSessions({ scope: GLOBAL })[0];
  const devSessionId = card.devSessionId;
  const roundId = card.activeRoundId;
  await harness.service.attachPersistentSession(devSessionId, {
    scope: GLOBAL, actor: 'human', agent: null, kind: 'shell', clientId: 'suspend-a',
  });
  const actions = actionHarness({ services: { sessions: harness.service } });
  const mcp = pr4McpCaller(actions);
  const first = await mcp.call('serial_read', PROJECT_A, {
    devSessionId, roundId, eventLimit: 1, offsetBytes: 0, maxBytes: 32,
  });
  assert.equal(first.ok, true, JSON.stringify(first.error));
  assert.equal(first.value.archive.available, true);
  assert.equal(first.value.events.total, 2);
  assert.equal(typeof first.value.events.nextCursor, 'string');

  const originalRead = harness.archive.read.bind(harness.archive);
  let enterRead;
  let releaseRead;
  const entered = new Promise((resolve) => { enterRead = resolve; });
  const gate = new Promise((resolve) => { releaseRead = resolve; });
  let suspended = false;
  harness.archive.read = async (options) => {
    if (!suspended) {
      suspended = true;
      enterRead();
      await gate;
    }
    return originalRead(options);
  };

  const pending = mcp.call('serial_read', PROJECT_A, {
    devSessionId,
    roundId,
    eventCursor: first.value.events.nextCursor,
    eventLimit: 1,
    offsetBytes: 0,
    maxBytes: 32,
  });
  await entered;
  await harness.service.attachPersistentSession(devSessionId, {
    scope: GLOBAL, actor: 'human', agent: null, kind: 'shell', clientId: 'suspend-b',
  });
  await harness.service.close(runtimeSessionId, { scope: GLOBAL });
  releaseRead();
  const second = await pending;
  assert.equal(second.ok, true, JSON.stringify(second.error));
  assert.equal(second.value.events.total, 4, '等待期间的追加事件与封轮必须计入同一最新快照');
  assert.equal(second.value.events.items.length, 1);
  assert.equal(second.value.events.items[0].kind, 'attached');
  assert.equal(second.value.events.items[0].clientId, 'suspend-a');
  assert.equal(second.value.events.hasMore, true);
  assert.equal(typeof second.value.events.nextCursor, 'string');

  const third = await mcp.call('serial_read', PROJECT_A, {
    devSessionId, roundId, eventCursor: second.value.events.nextCursor, eventLimit: 2,
  });
  assert.equal(third.ok, true, JSON.stringify(third.error));
  assert.deepEqual(third.value.events.items.map((event) => event.kind), ['attached', 'closed']);
  assert.equal(third.value.events.hasMore, false);
  assert.equal(third.value.events.nextCursor, null);
});

test('PR-4 持久会话题分页 total 与旧游标快照同口径（旧红新绿）', async (t) => {
  const harness = createHarness({ ports: [{ path: 'COM18', pnpId: BOARD_A }] });
  t.after(() => harness.service.dispose());
  const serial = await openSerial(harness.service, { channel: 'tool', agent: 'codex' });
  const defaultCard = harness.service.listPersistentSessions({ scope: GLOBAL })[0];
  await harness.service.close(serial.getInfo().id, { scope: GLOBAL });
  const baseAt = defaultCard.createdAt;
  for (let index = 1; index <= 3; index += 1) {
    createTopic(harness.service, defaultCard.devSessionId, `总数主题 ${index}`, { at: baseAt + index * 10 });
  }
  const actions = actionHarness({ services: { sessions: harness.service } });
  const mcp = pr4McpCaller(actions);
  const page1 = await mcp.call('serial_list', PROJECT_A, { limit: 2 });
  assert.equal(page1.ok, true, JSON.stringify(page1.error));
  assert.equal(page1.value.persistentTotal, 4);
  createTopic(harness.service, defaultCard.devSessionId, '总数后建主题', { at: baseAt + 999 });
  const page2 = await mcp.call('serial_list', PROJECT_A, { cursor: page1.value.nextCursor, limit: 2 });
  assert.equal(page2.ok, true, JSON.stringify(page2.error));
  assert.equal(page2.value.persistentTotal, 4, '旧游标 total 只统计快照上界内会话，不吸收翻页期间新增');
  assert.equal(page2.value.total, 4);
  assert.equal(page2.value.persistentSessions.length, 2);
  assert.equal(page2.value.hasMore, false);
  const hostPage2 = harness.service.listPersistentSessionsPage({
    scope: scopeOf(PROJECT_A), cursor: page1.value.nextCursor, limit: 2,
  });
  assert.equal(hostPage2.total, 4);
  const fresh = await mcp.call('serial_list', PROJECT_A, { limit: 2 });
  assert.equal(fresh.ok, true, JSON.stringify(fresh.error));
  assert.equal(fresh.value.persistentTotal, 5);
  assert.equal(fresh.value.total, 5);
});

test('PR-4 v1 显式默认主题名迁移保留（旧红新绿）', (t) => {
  const root = tempRoot(t);
  const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
  const legacyDoc = {
    version: 1,
    sessions: [{
      devSessionId: 'ps_legacy_explicit_default',
      projectKey: PROJECT_A,
      objectKey: `serial:stable:${BOARD_A}`,
      role: 'serial',
      name: '现场默认主题',
      topicId: 'default',
      topicName: '现场默认主题',
      display: { name: 'COM18', path: 'COM18', baudRate: 115200, stableId: BOARD_A },
      createdAt: 100,
      updatedAt: 200,
      rounds: [pr4LegacyRound('run_explicit_default_1', 100, 200, 'ps_legacy_explicit_default')],
    }],
  };
  writeFileSync(filePath, JSON.stringify(legacyDoc, null, 2));
  const store = new PersistentSessionStore({ filePath, now: () => 300 });
  const [session] = store.list({ scope: GLOBAL });
  assert.equal(session.isDefault, true);
  assert.equal(session.topicId, 'default');
  assert.equal(session.topicName, '现场默认主题', 'v1 显式默认主题名不得被迁移清空');
  const summary = store.getSummary('ps_legacy_explicit_default', { scope: GLOBAL });
  assert.equal(summary.topicName, '现场默认主题');
  const rounds = store.getRoundsPage('ps_legacy_explicit_default', { scope: GLOBAL });
  assert.equal(rounds.topicName, '现场默认主题');
  const snapshot = JSON.parse(nodeFs.readFileSync(filePath, 'utf8'));
  assert.equal(snapshot.sessions[0].topicName, '现场默认主题');
  const reloaded = new PersistentSessionStore({ filePath, now: () => 400 });
  assert.equal(reloaded.getSummary('ps_legacy_explicit_default', { scope: GLOBAL }).topicName, '现场默认主题');
});

function createItem246Fixture(store, { projectKey = 'p', objectKey = 'serial:stable:X' } = {}) {
  const topic1 = store.createTopicSession({
    projectKey, objectKey, topicId: 'topic-1', name: 'Topic 1', at: 100,
  });
  const topic2 = store.createTopicSession({
    projectKey, objectKey, topicId: 'topic-2', name: 'Topic 2', at: 200,
  });
  const topic3 = store.createTopicSession({
    projectKey, objectKey, topicId: 'topic-3', name: 'Topic 3', at: 300,
  });
  return { topic1, topic2, topic3 };
}

test('item 246 分页快照成员固定：同毫秒（300）新建主题不插入旧游标下一页，不改真实创建时间', () => {
  const store = new PersistentSessionStore();
  const projectKey = 'p';
  const objectKey = 'serial:stable:X';
  const scope = scopeOf(projectKey);
  const { topic1, topic2, topic3 } = createItem246Fixture(store, { projectKey, objectKey });

  const page1 = store.listSummariesPage({ scope, limit: 2 });
  assert.deepEqual(
    page1.items.map((item) => item.devSessionId),
    [topic1.session.devSessionId, topic2.session.devSessionId],
  );
  assert.equal(page1.total, 3);
  assert.equal(page1.hasMore, true);
  assert.equal(typeof page1.nextCursor, 'string');

  const topic6 = store.createTopicSession({
    projectKey, objectKey, topicId: 'topic-6', name: 'Topic 6', at: 300,
  });
  assert.equal(topic6.session.createdAt, 300, '不得篡改后建主题的真实创建时间');
  assert.equal(topic3.session.createdAt, 300, '不得篡改既有主题的真实创建时间');

  const page2 = store.listSummariesPage({ scope, cursor: page1.nextCursor, limit: 2 });
  assert.deepEqual(page2.items.map((item) => item.topicId), ['topic-3']);
  assert.deepEqual(page2.items.map((item) => item.devSessionId), [topic3.session.devSessionId]);
  assert.equal(page2.total, 3, '同毫秒新建主题不得改变旧游标快照 total');
  assert.equal(page2.hasMore, false);
  assert.equal(page2.nextCursor, null);

  const fresh = store.listSummariesPage({ scope, limit: 50 });
  assert.equal(fresh.total, 4);
  assert.equal(fresh.items.length, 4);
  const freshTopic6 = fresh.items.find((item) => item.topicId === 'topic-6');
  assert.ok(freshTopic6 !== undefined);
  assert.equal(freshTopic6.createdAt, 300);
});

test('item 246 分页快照成员固定：时钟回拨（250/50）新建主题不插入旧游标下一页，不改真实创建时间', () => {
  const store = new PersistentSessionStore();
  const projectKey = 'p';
  const objectKey = 'serial:stable:X';
  const scope = scopeOf(projectKey);
  const { topic1, topic2, topic3 } = createItem246Fixture(store, { projectKey, objectKey });

  const page1 = store.listSummariesPage({ scope, limit: 2 });
  assert.deepEqual(
    page1.items.map((item) => item.devSessionId),
    [topic1.session.devSessionId, topic2.session.devSessionId],
  );
  assert.equal(page1.total, 3);
  assert.equal(page1.hasMore, true);

  const topic6 = store.createTopicSession({
    projectKey, objectKey, topicId: 'topic-6', name: 'Topic 6', at: 250,
  });
  assert.equal(topic6.session.createdAt, 250, '时钟回拨创建保留真实创建时间');

  const page2 = store.listSummariesPage({ scope, cursor: page1.nextCursor, limit: 2 });
  assert.deepEqual(page2.items.map((item) => item.topicId), ['topic-3']);
  assert.deepEqual(page2.items.map((item) => item.devSessionId), [topic3.session.devSessionId]);
  assert.equal(page2.total, 3, '时钟回拨新建主题不得改变旧游标快照 total');
  assert.equal(page2.hasMore, false);
  assert.equal(page2.nextCursor, null);

  const fresh = store.listSummariesPage({ scope, limit: 50 });
  assert.equal(fresh.total, 4);
  assert.deepEqual(fresh.items.map((item) => item.topicId), ['topic-1', 'topic-2', 'topic-6', 'topic-3']);
  assert.equal(fresh.items.find((item) => item.topicId === 'topic-6').createdAt, 250);

  // 回拨到首页之前（50）也不得污染旧游标的 total 或成员集合。
  store.createTopicSession({
    projectKey, objectKey, topicId: 'topic-early', name: 'Topic Early', at: 50,
  });
  const page2Again = store.listSummariesPage({ scope, cursor: page1.nextCursor, limit: 2 });
  assert.deepEqual(page2Again.items.map((item) => item.topicId), ['topic-3']);
  assert.equal(page2Again.total, 3);
  assert.equal(store.listSummariesPage({ scope, limit: 50 }).total, 5);
});

test('item 246 分页快照成员固定：项目隔离、游标校验与重启压缩后成员序号稳定不退化', (t) => {
  const root = tempRoot(t);
  const filePath = persistentSessionFilePath({ logsDir: join(root, 'logs') });
  const store = new PersistentSessionStore({ filePath, now: () => 500 });
  const projectKey = 'p';
  const otherProject = 'q';
  const objectKey = 'serial:stable:X';
  const scope = scopeOf(projectKey);
  createItem246Fixture(store, { projectKey, objectKey });
  store.createTopicSession({
    projectKey: otherProject, objectKey, topicId: 'other-1', name: 'Other 1', at: 150,
  });

  const page1 = store.listSummariesPage({ scope, limit: 2 });
  assert.equal(page1.total, 3);
  assert.equal(page1.hasMore, true);

  // 跨项目与全局作用域复用游标一律拒绝。
  assert.throws(
    () => store.listSummariesPage({ scope: scopeOf(otherProject), cursor: page1.nextCursor, limit: 2 }),
    (error) => error instanceof PersistentSessionError && error.code === 'session/validation-failed',
  );
  assert.throws(
    () => store.listSummariesPage({ scope: GLOBAL, cursor: page1.nextCursor, limit: 2 }),
    (error) => error instanceof PersistentSessionError && error.code === 'session/validation-failed',
  );

  // 篡改游标快照成员边界被拒。
  const tampered = pr4DecodeCursor(page1.nextCursor);
  tampered.m = 999;
  assert.throws(
    () => store.listSummariesPage({ scope, cursor: pr4EncodeCursorPayload(tampered), limit: 2 }),
    (error) => error instanceof PersistentSessionError && error.code === 'session/validation-failed',
  );

  // 另建其他项目与本项目的同毫秒/回拨主题，再压缩重启后旧游标仍固定原快照成员。
  store.createTopicSession({
    projectKey: otherProject, objectKey, topicId: 'other-2', name: 'Other 2', at: 250,
  });
  store.createTopicSession({
    projectKey, objectKey, topicId: 'topic-6', name: 'Topic 6', at: 250,
  });
  store.compact();
  const reloaded = new PersistentSessionStore({ filePath, now: () => 600 });
  const page2AfterReload = reloaded.listSummariesPage({ scope, cursor: page1.nextCursor, limit: 2 });
  assert.deepEqual(page2AfterReload.items.map((item) => item.topicId), ['topic-3']);
  assert.equal(page2AfterReload.total, 3);
  assert.equal(page2AfterReload.hasMore, false);
  const freshAfterReload = reloaded.listSummariesPage({ scope, limit: 50 });
  assert.equal(freshAfterReload.total, 4);
  assert.equal(freshAfterReload.items.find((item) => item.topicId === 'topic-6').createdAt, 250);
  const otherFresh = reloaded.listSummariesPage({ scope: scopeOf(otherProject), limit: 50 });
  assert.equal(otherFresh.total, 2);
});
