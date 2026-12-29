import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SerialSession } from '../host/serial-session.js';
import { ClientRegistry } from '../host/client-registry.js';
import { createActionDispatcher } from '../host/actions.js';
import { lineEventOf, presenceEventOfState, isPresenceEventType, hostIsoTime, presenceEventPayload } from '../host/serial-event.js';

/**
 * MCP v3 §2：`serial_read.events` 与行事件归一化（L0 `host/serial-event.js`）。
 *
 * 归一只看行上的结构字段（source/kind/eventKind/direction），绝不解析文本；
 * `serial_read` 的 `events.length === lineCount`，`maxBytes` 是整行预算，
 * `serial.snapshot` / `ssh.read` 保持原样、不冒 `events`。
 */

class FakeTransport {
  constructor() {
    this.opened = false;
    this.closed = false;
    this.signals = [];
    this.writes = [];
    this.dataListener = null;
    this.errorListener = null;
    this.closeListener = null;
  }

  async open() {
    this.opened = true;
  }

  async close() {
    this.closed = true;
    this.closeListener?.();
  }

  onData(listener) {
    this.dataListener = listener;
    return () => { this.dataListener = null; };
  }

  onError(listener) {
    this.errorListener = listener;
    return () => { this.errorListener = null; };
  }

  onClose(listener) {
    this.closeListener = listener;
    return () => { this.closeListener = null; };
  }

  async setSignals(signals) {
    this.signals.push(signals);
  }

  async write(data) {
    this.writes.push(data);
    return { bytesWritten: data.length };
  }

  emitData(chunk) {
    this.dataListener?.(chunk);
  }
}

const ROOT_TOKEN = 'r'.repeat(43);

function makeDispatcher(session) {
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const sessions = {
    listSessions: ({ scope } = {}) => (scope === undefined ? [] : [{ id: session.id, sessionType: 'serial', name: session.id, project: 'C:/work/a' }]),
    getSession: (id) => (id === session.id ? session : null),
  };
  const dispatcher = createActionDispatcher({ clientRegistry: clients, services: { sessions } });
  const call = (action, params) => dispatcher.dispatch(
    { action, params, client: { kind: 'shell', pid: 1 } },
    { token: ROOT_TOKEN },
  );
  return { call };
}

async function openSession(options = {}) {
  const transport = new FakeTransport();
  const session = new SerialSession({
    id: 'serial-events-1',
    path: 'COM9',
    baudRate: 115200,
    transport,
    ...options,
  });
  await session.open();
  return { session, transport };
}

/* ── L0 归一化表 ─────────────────────────────────────────────────────────── */

test('lineEventOf: rx/tx/flash normalization and event fields', () => {
  const hostTime = 1700000000123;
  const rx = lineEventOf({ seq: 3, hostTime, text: 'hello' }, { port: 'COM9' });
  assert.deepEqual(rx, {
    cursor: 3,
    timestamp: new Date(hostTime).toISOString(),
    hostTime,
    clock: 'host',
    kind: 'rx',
    port: 'COM9',
    source: 'device',
    text: 'hello',
  });
  assert.equal(rx.timestamp.endsWith('Z'), true, '时间戳必须是 UTC ISO（Z）');
  assert.equal(Object.hasOwn(rx, 'raw'), false, '事件里不许出现 raw 字段');

  assert.deepEqual(
    lineEventOf({ seq: 1, hostTime, source: 'flash', text: 'Writing...' }, { port: 'COM9' }),
    { cursor: 1, timestamp: new Date(hostTime).toISOString(), hostTime, clock: 'host', kind: 'flash', port: 'COM9', source: 'flash', text: 'Writing...' },
  );
  assert.equal(lineEventOf({ seq: 1, hostTime, kind: 'tx', source: 'human', text: 'help' }).source, 'human');
  assert.equal(lineEventOf({ seq: 1, hostTime, kind: 'tx', source: 'agent', text: 'help' }).source, 'agent');
  assert.equal(lineEventOf({ seq: 1, hostTime, kind: 'tx', source: 'device', text: 'help' }).source, 'human');
  assert.equal(lineEventOf({ seq: 1, hostTime, direction: 'tx', text: 'AT' }).kind, 'tx');
  assert.equal(lineEventOf({ seq: 1, hostTime, direction: 'tx', text: 'AT' }).source, 'human');
  // 非 agent 的 kind:'online' 不归 presence，仍是设备 rx。
  assert.equal(lineEventOf({ seq: 1, hostTime, kind: 'online', text: 'x' }).kind, 'rx');
  assert.equal(lineEventOf({ seq: 1, hostTime, kind: 'online', text: 'x' }).source, 'device');
});

test('lineEventOf: agent kind normalization table (§2.3)', () => {
  const hostTime = 1000;
  const norm = (fields) => {
    const event = lineEventOf({ seq: 7, hostTime, source: 'agent', text: 'x', ...fields }, { port: 'COM9' });
    return { kind: event.kind, source: event.source, detail: event.detail };
  };
  // flash → flash/flash（即使没有 source:'flash' 之外的特殊情况）
  assert.deepEqual(lineEventOf({ seq: 1, hostTime, source: 'flash', kind: 'agent' }).kind, 'flash');

  // eventKind 优先：online/offline/ambiguous/suspended → 同名/agent
  for (const eventKind of ['online', 'offline', 'ambiguous', 'suspended']) {
    assert.deepEqual(norm({ kind: 'presence', eventKind }), { kind: eventKind, source: 'agent', detail: undefined }, `eventKind=${eventKind}`);
  }
  // agent kind online/offline/ambiguous/suspended（无 eventKind）→ 同名/agent
  for (const kind of ['online', 'offline', 'ambiguous', 'suspended']) {
    assert.deepEqual(norm({ kind }), { kind, source: 'agent', detail: undefined }, `kind=${kind}`);
  }
  // kind start → suspended；resume → online
  assert.deepEqual(norm({ kind: 'start' }), { kind: 'suspended', source: 'agent', detail: undefined });
  assert.deepEqual(norm({ kind: 'resume' }), { kind: 'online', source: 'agent', detail: undefined });
  // 其它 agent kind → event + detail
  for (const kind of ['plan', 'probe', 'success', 'failure', 'event', 'presence']) {
    assert.deepEqual(norm({ kind }), { kind: 'event', source: 'agent', detail: kind }, `kind=${kind}`);
  }
  // 非法 eventKind 不生效，按 kind 规则归一（presence 无有效 eventKind → event + detail）
  assert.deepEqual(norm({ kind: 'presence', eventKind: 'bogus' }), { kind: 'event', source: 'agent', detail: 'presence' });
  // kind 缺失 → event，不带 detail
  assert.deepEqual(norm({ kind: '' }), { kind: 'event', source: 'agent', detail: undefined });
});

test('lineEventOf: fallbackHostTime, truncated, port defaults, no raw', () => {
  const fallback = 1700000000999;
  const event = lineEventOf({ seq: 2, text: 'abc', truncated: true }, { fallbackHostTime: fallback });
  assert.equal(event.hostTime, fallback);
  assert.equal(event.timestamp, new Date(fallback).toISOString());
  assert.equal(event.port, '');
  assert.equal(event.truncated, true);
  assert.equal(Object.hasOwn(event, 'raw'), false);

  const plain = lineEventOf({ seq: 2, text: 'abc' }, { port: 'COM1' });
  assert.equal(Object.hasOwn(plain, 'truncated'), false, '未截断时不带 truncated 字段');
  assert.equal(Object.hasOwn(plain, 'detail'), false, '无 detail 时不带字段');
  assert.equal(lineEventOf({ seq: 2, text: 'abc' }, { port: 42 }).port, '', '非字符串 port 归一为空串');
  assert.equal(lineEventOf({ text: 123 }).text, '123');
  assert.equal(lineEventOf({ text: 123 }).cursor, 0);
});

test('presenceEventOfState / isPresenceEventType / presenceEventPayload', () => {
  assert.equal(presenceEventOfState('connected'), 'online');
  for (const state of ['waiting-device', 'reconnecting', 'error']) assert.equal(presenceEventOfState(state), 'offline', state);
  assert.equal(presenceEventOfState('ambiguous'), 'ambiguous');
  for (const state of ['flashing', 'resuming']) assert.equal(presenceEventOfState(state), 'suspended', state);
  assert.equal(presenceEventOfState('connecting'), null);
  assert.equal(presenceEventOfState('disconnected'), null);
  assert.equal(presenceEventOfState('unknown'), null);

  for (const value of ['online', 'offline', 'ambiguous', 'suspended']) assert.equal(isPresenceEventType(value), true);
  for (const value of ['connected', 'presence', '', null, undefined, 42]) assert.equal(isPresenceEventType(value), false);

  assert.equal(hostIsoTime(1700000000123), '2023-11-14T22:13:20.123Z');
  assert.deepEqual(presenceEventPayload({
    cursor: 4, type: 'offline', hostTime: 1700000000123, state: 'waiting-device', presence: 'offline',
    port: 'COM9', reason: 'device/offline', lineCursor: 7,
  }), {
    cursor: 4,
    type: 'offline',
    timestamp: '2023-11-14T22:13:20.123Z',
    hostTime: 1700000000123,
    clock: 'host',
    port: 'COM9',
    state: 'waiting-device',
    presence: 'offline',
    reason: 'device/offline',
    lineCursor: 7,
  });
  const defaults = presenceEventPayload({});
  assert.equal(defaults.cursor, undefined);
  assert.equal(defaults.type, undefined);
  assert.equal(defaults.clock, 'host');
  assert.equal(defaults.port, '');
  assert.equal(defaults.reason, null);
  assert.equal(defaults.lineCursor, null);
  assert.equal(defaults.timestamp.endsWith('Z'), true);
});

/* ── appendWorkflowEvent 生产者 ───────────────────────────────────────────── */

test('appendWorkflowEvent: accepts only the four presence eventKind values and keeps UI kind', async () => {
  const { session } = await openSession();
  session.appendWorkflowEvent('设备上线', 'presence', { eventKind: 'online' });
  session.appendWorkflowEvent('设备离线', 'presence', { eventKind: 'offline' });
  session.appendWorkflowEvent('多设备', 'presence', { eventKind: 'ambiguous' });
  session.appendWorkflowEvent('烧录中', 'presence', { eventKind: 'suspended' });
  session.appendWorkflowEvent('非法值', 'presence', { eventKind: 'bogus' });
  session.appendWorkflowEvent('开始', 'start');
  session.appendWorkflowEvent('恢复', 'resume');
  session.appendWorkflowEvent('计划', 'plan');

  const lines = session.getSnapshot().lines;
  assert.deepEqual(lines.map((line) => line.text), [
    '设备上线', '设备离线', '多设备', '烧录中', '非法值', '开始', '恢复', '计划',
  ]);
  // UI 继续按 kind:'presence' 渲染，eventKind 只在四个合法值上写入行。
  for (const index of [0, 1, 2, 3, 4]) {
    assert.equal(lines[index].source, 'agent');
    assert.equal(lines[index].kind, 'presence');
  }
  assert.equal(lines[0].eventKind, 'online');
  assert.equal(lines[1].eventKind, 'offline');
  assert.equal(lines[2].eventKind, 'ambiguous');
  assert.equal(lines[3].eventKind, 'suspended');
  assert.equal(Object.hasOwn(lines[4], 'eventKind'), false, '非法 eventKind 不写入行');
  assert.equal(Object.hasOwn(lines[5], 'eventKind'), false);
  assert.equal(lines[5].kind, 'start');
  assert.equal(lines[6].kind, 'resume');
  assert.equal(lines[7].kind, 'plan');

  const kinds = lines.map((line) => lineEventOf({ ...line, seq: 1 }, { port: 'COM9' }).kind);
  assert.deepEqual(kinds, ['online', 'offline', 'ambiguous', 'suspended', 'event', 'suspended', 'online', 'event']);
  assert.equal(lineEventOf({ ...lines[4], seq: 1 }).detail, 'presence');
  assert.equal(lineEventOf({ ...lines[7], seq: 1 }).detail, 'plan');
  await session.close();
});

/* ── serial.read action ──────────────────────────────────────────────────── */

test('serial.read: events mirror returned lines with normalized kinds and absolute cursors', async () => {
  const { session, transport } = await openSession();
  transport.emitData(Buffer.from('boot line\r\n'));
  await session.write('help\n');
  session.appendWorkflowEvent('plan ready', 'plan');
  session.appendWorkflowEvent('设备上线', 'presence', { eventKind: 'online' });
  session.appendFlashOutput('flash out\n');

  const { call } = makeDispatcher(session);
  const result = await call('serial.read', { devSessionId: session.id });
  assert.equal(result.ok, true, JSON.stringify(result));
  const value = result.value;
  assert.deepEqual(Object.keys(value).sort(), ['dropped', 'events', 'lineCount', 'nextCursor', 'raw', 'text', 'totalLines']);
  // §4.4：serial_read 只新增 raw 摘要；没有 raw 管线时如实报 disabled。
  assert.deepEqual(value.raw, { available: false, reason: 'disabled' });
  assert.equal(value.totalLines, 5);
  assert.equal(value.lineCount, 5);
  assert.equal(value.dropped, 0);
  assert.equal(value.events.length, value.lineCount, 'events.length === lineCount');
  assert.equal(value.text, 'boot line\nhelp\nplan ready\n设备上线\nflash out');
  assert.deepEqual(value.events.map((event) => event.kind), ['rx', 'tx', 'event', 'online', 'flash']);
  assert.deepEqual(value.events.map((event) => event.source), ['device', 'human', 'agent', 'agent', 'flash']);
  assert.deepEqual(value.events.map((event) => event.cursor), [1, 2, 3, 4, 5]);
  assert.equal(value.events[2].detail, 'plan');
  assert.equal(Object.hasOwn(value.events[2], 'detail'), true);
  assert.equal(value.nextCursor, 6);
  for (const event of value.events) {
    assert.equal(event.port, 'COM9');
    assert.equal(event.clock, 'host');
    assert.equal(Number.isInteger(event.hostTime), true);
    assert.equal(event.timestamp, new Date(event.hostTime).toISOString());
    assert.equal(event.timestamp.endsWith('Z'), true);
    assert.equal(Object.hasOwn(event, 'raw'), false);
  }

  // 传回 nextCursor：没有新行时 lineCount=0、events=[]、nextCursor 原地不动。
  const empty = await call('serial.read', { devSessionId: session.id, cursor: value.nextCursor });
  assert.equal(empty.ok, true);
  assert.equal(empty.value.lineCount, 0);
  assert.deepEqual(empty.value.events, []);
  assert.equal(empty.value.nextCursor, 6);

  // 新行到达后从游标续读，只返回新行且事件游标接续绝对行号。
  transport.emitData(Buffer.from('after\n'));
  const next = await call('serial.read', { devSessionId: session.id, cursor: 6 });
  assert.equal(next.ok, true);
  assert.equal(next.value.lineCount, 1);
  assert.equal(next.value.text, 'after');
  assert.equal(next.value.events.length, 1);
  assert.equal(next.value.events[0].cursor, 6);
  assert.equal(next.value.events[0].kind, 'rx');
  assert.equal(next.value.nextCursor, 7);
  await session.close();
});

test('serial.read: explicit source filter returns only matching lines with absolute cursors', async () => {
  const { session, transport } = await openSession();
  transport.emitData(Buffer.from('boot line\r\n'));
  await session.write('help\n');
  session.appendWorkflowEvent('plan ready', 'plan');
  session.appendWorkflowEvent('设备上线', 'presence', { eventKind: 'online' });
  session.appendFlashOutput('flash out\n');
  const { call } = makeDispatcher(session);

  const device = await call('serial.read', { devSessionId: session.id, source: 'device' });
  assert.equal(device.ok, true, JSON.stringify(device));
  assert.equal(device.value.text, 'boot line');
  assert.equal(device.value.lineCount, 1);
  assert.equal(device.value.totalLines, 5);
  assert.deepEqual(device.value.events.map((event) => event.source), ['device']);
  assert.deepEqual(device.value.events.map((event) => event.cursor), [1]);
  assert.equal(device.value.nextCursor, 2, 'nextCursor 仍指向绝对行号');

  const flash = await call('serial.read', { devSessionId: session.id, source: 'flash' });
  assert.equal(flash.ok, true, JSON.stringify(flash));
  assert.equal(flash.value.text, 'flash out');
  assert.deepEqual(flash.value.events.map((event) => event.cursor), [5]);
  assert.equal(flash.value.nextCursor, 6);

  const agent = await call('serial.read', { devSessionId: session.id, source: 'agent' });
  assert.equal(agent.ok, true, JSON.stringify(agent));
  assert.equal(agent.value.text, 'plan ready\n设备上线');
  assert.deepEqual(agent.value.events.map((event) => event.cursor), [3, 4]);
  assert.equal(agent.value.nextCursor, 5);

  const human = await call('serial.read', { devSessionId: session.id, source: 'human' });
  assert.equal(human.ok, true, JSON.stringify(human));
  assert.equal(human.value.text, 'help');
  assert.deepEqual(human.value.events.map((event) => event.cursor), [2]);
  assert.equal(human.value.nextCursor, 3);

  // 起点之后没有匹配来源时：空结果把游标推进到已扫描末尾，避免在同一批旧行上打转。
  const none = await call('serial.read', { devSessionId: session.id, source: 'device', cursor: 2 });
  assert.equal(none.ok, true, JSON.stringify(none));
  assert.equal(none.value.lineCount, 0);
  assert.equal(none.value.text, '');
  assert.deepEqual(none.value.events, []);
  assert.equal(none.value.nextCursor, 6);

  // 缺省（不传 source）行为逐字段不变。
  const all = await call('serial.read', { devSessionId: session.id });
  assert.equal(all.value.lineCount, 5);
  assert.equal(Object.hasOwn(all.value, 'source'), false);

  const invalid = await call('serial.read', { devSessionId: session.id, source: 'bogus' });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error.code, 'session/validation-failed');
  assert.match(invalid.error.message, /source/);

  // waitMs 等的是匹配 source 的新行，不是任意新行。
  const waiting = call('serial.read', {
    devSessionId: session.id, source: 'device', cursor: 6, waitMs: 400,
  });
  setTimeout(() => {
    session.appendFlashOutput('still flash\n');
    transport.emitData(Buffer.from('late device\n'));
  }, 30);
  const got = await waiting;
  assert.equal(got.ok, true, JSON.stringify(got));
  assert.equal(got.value.lineCount, 1);
  assert.equal(got.value.text, 'late device');
  assert.deepEqual(got.value.events.map((event) => event.cursor), [7]);
  assert.equal(got.value.nextCursor, 8);
  await session.close();
});

test('serial.read: maxLines limits lines before the whole-line maxBytes budget', async () => {
  const { session, transport } = await openSession();
  transport.emitData(Buffer.from('abcd\nef\nghij\n'));
  const { call } = makeDispatcher(session);

  const byLines = await call('serial.read', { devSessionId: session.id, maxLines: 2 });
  assert.equal(byLines.ok, true);
  assert.equal(byLines.value.lineCount, 2);
  assert.equal(byLines.value.text, 'abcd\nef');
  assert.equal(byLines.value.events.length, 2);
  assert.equal(byLines.value.events[1].cursor, 2);
  assert.equal(byLines.value.nextCursor, 3);
  assert.equal(byLines.value.totalLines, 3);

  // maxBytes=7：4 + 换行 1 + 2 = 7 正好装下两行；第三行 4+1 超预算 → 停在两行。
  const byBytes = await call('serial.read', { devSessionId: session.id, maxBytes: 7 });
  assert.equal(byBytes.ok, true);
  assert.equal(byBytes.value.lineCount, 2);
  assert.equal(byBytes.value.text, 'abcd\nef');
  assert.equal(byBytes.value.events.length, 2);
  assert.equal(byBytes.value.nextCursor, 3);

  // maxBytes=6：换行也占整行预算；4 + 1 + 2 = 7 超预算 → 只回第一行。
  const newlineBudget = await call('serial.read', { devSessionId: session.id, maxBytes: 6 });
  assert.equal(newlineBudget.ok, true);
  assert.equal(newlineBudget.value.lineCount, 1);
  assert.equal(newlineBudget.value.text, 'abcd');
  assert.equal(newlineBudget.value.nextCursor, 2);

  // maxBytes=4：第一行自身正好 4 字节不算超；换行+第二行放不下 → 只回一行。
  const exact = await call('serial.read', { devSessionId: session.id, maxBytes: 4 });
  assert.equal(exact.ok, true);
  assert.equal(exact.value.lineCount, 1);
  assert.equal(exact.value.text, 'abcd');
  assert.equal(exact.value.events.length, 1);
  assert.equal(Object.hasOwn(exact.value.events[0], 'truncated'), false);

  // maxBytes<=0 不切字节：返回全部完整行。
  const zero = await call('serial.read', { devSessionId: session.id, maxBytes: 0 });
  assert.equal(zero.ok, true);
  assert.equal(zero.value.lineCount, 3);
  assert.equal(zero.value.text, 'abcd\nef\nghij');
  assert.equal(zero.value.events.length, 3);
  assert.equal(zero.value.events.some((event) => event.truncated === true), false);
  await session.close();
});

test('serial.read: a first line over maxBytes is truncated on a UTF-8 boundary and marked truncated', async () => {
  const { session, transport } = await openSession();
  transport.emitData(Buffer.from('中文字\nnext\n'));
  const { call } = makeDispatcher(session);

  // '中' 3 字节；'中文' 6 字节；4/5 字节切点落在续字节上必须回退到 3 字节。
  const cases = [
    { maxBytes: 4, text: '中' },
    { maxBytes: 5, text: '中' },
    { maxBytes: 6, text: '中文' },
    { maxBytes: 1, text: '' },
  ];
  for (const { maxBytes, text } of cases) {
    const result = await call('serial.read', { devSessionId: session.id, maxBytes });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.value.lineCount, 1, `maxBytes=${maxBytes} 只回首行`);
    assert.equal(result.value.text, text, `maxBytes=${maxBytes} 按 UTF-8 边界截断`);
    assert.equal(result.value.events.length, 1);
    assert.equal(result.value.events[0].truncated, true);
    assert.equal(result.value.events[0].cursor, 1);
    assert.equal(result.value.nextCursor, 2);
    assert.equal(result.value.totalLines, 2);
    assert.equal(Buffer.byteLength(result.value.text, 'utf8') <= maxBytes, true);
  }

  // 截断只作用于返回视图；会话缓冲里的原行仍完整。
  const full = await call('serial.read', { devSessionId: session.id, cursor: 2 });
  assert.equal(full.value.text, 'next');
  assert.equal(full.value.events[0].truncated, undefined);
  await session.close();
});

test('serial.read: dropped counts lines before the retained window and events carry absolute seq', async () => {
  const { session, transport } = await openSession({ maxLines: 2, maxBytes: 1024 });
  transport.emitData(Buffer.from('one\ntwo\nthree\nfour\n'));
  const { call } = makeDispatcher(session);
  const result = await call('serial.read', { devSessionId: session.id, cursor: 1 });
  assert.equal(result.ok, true);
  assert.equal(result.value.totalLines, 4);
  assert.equal(result.value.lineCount, 2);
  assert.equal(result.value.text, 'three\nfour');
  assert.equal(result.value.dropped, 2, '窗口前被挤掉的 2 行如实报数');
  assert.deepEqual(result.value.events.map((event) => event.cursor), [3, 4]);
  assert.deepEqual(result.value.events.map((event) => event.text), ['three', 'four']);
  assert.equal(result.value.nextCursor, 5);
  await session.close();
});

test('serial.snapshot keeps raw line objects and adds no events; serial.read rejects bad maxLines', async () => {
  const { session, transport } = await openSession();
  transport.emitData(Buffer.from('raw\r\n'));
  await session.write('tx\n');
  const { call } = makeDispatcher(session);

  const snapshot = await call('serial.snapshot', { devSessionId: session.id });
  assert.equal(snapshot.ok, true);
  assert.deepEqual(Object.keys(snapshot.value).sort(), ['lines', 'stats']);
  assert.equal(Object.hasOwn(snapshot.value, 'events'), false, 'serial.snapshot 不新增 events');
  assert.equal(snapshot.value.lines.length, 2);
  assert.equal(snapshot.value.lines[1].kind, 'tx');
  assert.equal(snapshot.value.lines[1].direction, 'tx');

  const badLines = await call('serial.read', { devSessionId: session.id, maxLines: 0 });
  assert.equal(badLines.ok, false);
  assert.equal(badLines.error.code, 'session/validation-failed');
  const fractional = await call('serial.read', { devSessionId: session.id, maxLines: 1.5 });
  assert.equal(fractional.ok, false);
  assert.equal(fractional.error.code, 'session/validation-failed');
  await session.close();
});
