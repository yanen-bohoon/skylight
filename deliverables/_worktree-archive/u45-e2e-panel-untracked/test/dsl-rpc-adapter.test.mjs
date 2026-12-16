import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACTION_LIST, ACTION_NAMES } from '../host/protocol.js';
import { SERIAL_LOG_ROUTES, SERIAL_LOG_ALIAS_ROUTES } from '../host/rpc.js';
import { createDslRpcAdapter, DSL_RPC_METHODS } from '../shell/dsl-rpc-adapter.mjs';

/**
 * U45：面板旧方法名 → 冻结动作的转接。
 *
 * 面板（`client-src/`，实际发出的 21 个名字由 `client.js` 里的 `rpc('serialLog/…')` 核对）只认识
 * DSH 时代的名字，独立主机只认 39 个冻结动作。这里锁住三件事：
 *
 * 1. 21 个旧名**全部**有映射，且目标都在 `ACTION_NAMES` 里（不新增第 40 个动作）；
 * 2. 参数（旧形状 → 新形状）与回包（新形状 → 旧形状）双向适配；
 * 3. 适配模块里不出现冻结动作名字面量（G4 的同一判据，按源码核对）。
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PREFIX = 'serialLog/';

/** 面板真实调用的旧方法名：直接从产物里数，避免"测试里抄一份"漂移。 */
function clientMethodNames() {
  const source = readFileSync(path.join(ROOT, 'client.js'), 'utf8');
  const found = new Set();
  for (const match of source.matchAll(/rpc\('([^']+)'/g)) {
    // 注释里的举例不算调用；只数路径里带 / 的（`serialLog/no-model` 这类是错误码，不是方法名）。
    const lineStart = source.lastIndexOf('\n', match.index) + 1;
    const before = source.slice(lineStart, match.index);
    if (before.includes('//')) continue;
    if (match[1].startsWith(PREFIX) && match[1].includes('/')) found.add(match[1]);
  }
  return [...found].sort();
}

/**
 * 一个记录调用的假主机：`answer` 决定回什么。它同时把每次调用的 `(action, params)` 记下来，
 * 断言的是"发出去的到底是什么"，不是适配层自己怎么描述的。
 */
function fakeHost(answer = () => ({ ok: true, value: {} })) {
  const calls = [];
  const adapter = createDslRpcAdapter({
    send: async (action, params) => {
      calls.push({ action, params });
      return answer(action, params);
    },
  });
  return { calls, call: (method, payload) => adapter(method, payload) };
}

/**
 * 任务书给的 `grep -o "rpc('[a-zA-Z/.]*'" client.js` 会漏掉带连字符的名字：真实调用是 **22** 个，
 * 多出来的是 `serialLog/ssh/terminal/archive-now`（面板确实在调归档）。所以这里按"路径里带 /"数。
 */
const PANEL_METHODS = Object.freeze([
  'serialLog/logs/prune',
  'serialLog/logs/read',
  'serialLog/logs/sessions',
  'serialLog/logs/settings',
  'serialLog/session/close',
  'serialLog/session/current',
  'serialLog/session/list',
  'serialLog/session/open',
  'serialLog/session/write',
  'serialLog/ssh/guard/get',
  'serialLog/ssh/guard/set',
  'serialLog/ssh/profiles/delete',
  'serialLog/ssh/profiles/list',
  'serialLog/ssh/profiles/repair',
  'serialLog/ssh/profiles/rotate',
  'serialLog/ssh/profiles/update',
  'serialLog/ssh/terminal/active',
  'serialLog/ssh/terminal/archive',
  'serialLog/ssh/terminal/archive-now',
  'serialLog/ssh/terminal/input',
  'serialLog/ssh/terminal/open',
  'serialLog/ssh/terminal/resize',
]);

test('U45 mapping: every old method name the panel sends maps into the frozen 39', () => {
  const names = clientMethodNames();
  assert.deepEqual(names, [...PANEL_METHODS], '面板实际发出的旧名变了：映射表必须跟着走');
  for (const name of names) {
    const binding = DSL_RPC_METHODS[name];
    assert.ok(binding !== undefined, `${name} 没有冻结动作映射`);
    assert.ok(ACTION_LIST.includes(binding.action), `${name} → ${binding.action} 不在 ACTION_NAMES 里`);
  }
  // 路由表加旧名而适配没跟：装配期就炸，不是运行期静默 404。
  for (const route of [...SERIAL_LOG_ROUTES, ...SERIAL_LOG_ALIAS_ROUTES]) {
    assert.ok(DSL_RPC_METHODS[route.method] !== undefined, `${route.method} 在路由表里但没有映射`);
  }
});

test('U45 mapping: the six names the task calls out land on the semantics of the old handler', () => {
  // 对照 `host/rpc.js` 的 createSerialLogRpcHandler：不是按名字猜出来的。
  assert.equal(DSL_RPC_METHODS['serialLog/session/current'].action, ACTION_NAMES.SESSIONS[0], 'session/current = 当前串口会话 → 列表里挑一条');
  assert.equal(DSL_RPC_METHODS['serialLog/ssh/terminal/active'].action, ACTION_NAMES.SESSIONS[2], 'terminal/active = 设活动会话 → sessions.activate');
  assert.equal(DSL_RPC_METHODS['serialLog/ssh/terminal/archive'].action, ACTION_NAMES.LOGS[4], 'terminal/archive = 读归档 → ssh.archive.get');
  assert.equal(DSL_RPC_METHODS['serialLog/ssh/terminal/archive-now'].action, ACTION_NAMES.LOGS[5], 'terminal/archive-now → ssh.archive.now');
  assert.equal(DSL_RPC_METHODS['serialLog/ssh/terminal/input'].action, ACTION_NAMES.SSH[1], 'terminal/input → ssh.write（壳 kind 本来就路由到人工输入）');
  assert.equal(DSL_RPC_METHODS['serialLog/session/close'].action, ACTION_NAMES.SESSIONS[4]);
});

test('U45 params: the panel scope fields are translated to the frozen scope hint', async () => {
  const host = fakeHost(() => ({ ok: true, value: { projectKey: null, sessions: [] } }));
  await host.call('serialLog/session/list', { scopeLevel: 'global', dshSessionId: 'dsh-1' });
  assert.deepEqual(host.calls[0], { action: ACTION_NAMES.SESSIONS[0], params: { scope: { level: 'global' } } });

  // `project` 的提示在 root 令牌下必然越权（root 解出来是 global），转过去只会把一次可用
  // 的列表变成 session/scope-required。缺省不转，`dshSessionId` 也不进参数（那是 DSH 的东西）。
  host.calls.length = 0;
  await host.call('serialLog/session/list', { scopeLevel: 'project', projectKey: 'p1', dshSessionId: 'dsh-1' });
  assert.deepEqual(host.calls[0], { action: ACTION_NAMES.SESSIONS[0], params: { scope: undefined } });
});

test('U45 params: unknown keys never reach the frozen action', async () => {
  const host = fakeHost(() => ({ ok: true, value: { session: null } }));
  await host.call('serialLog/ssh/terminal/open', {
    host: '127.0.0.1', port: 12222, user: 'a001', identityFile: 'C:\\k', scopeLevel: 'global', dshSessionId: 'x', terminal: true,
  });
  assert.deepEqual(host.calls[0], {
    action: ACTION_NAMES.SSH[0],
    params: { host: '127.0.0.1', port: 12222, user: 'a001', identityFile: 'C:\\k' },
  });

  host.calls.length = 0;
  await host.call('serialLog/session/write', { sessionId: 's1', data: 'aGk=', encoding: 'base64', projectKey: 'leak' });
  assert.deepEqual(host.calls[0], { action: ACTION_NAMES.SERIAL[1], params: { sessionId: 's1', data: 'aGk=', encoding: 'base64' } });
});

test('U45 shape: session/current folds the new list answer back into the old one-session shape', async () => {
  const ssh = { id: 't1', sessionType: 'ssh', project: 'uncategorized' };
  const serial = { id: 's1', sessionType: 'serial', project: 'uncategorized' };
  const host = fakeHost(() => ({ ok: true, value: { projectKey: 'p9', sessions: [ssh, serial] } }));
  const answer = await host.call('serialLog/session/current', {});
  assert.deepEqual(answer, { ok: true, value: { projectKey: 'p9', session: serial } });

  const empty = fakeHost(() => ({ ok: true, value: { projectKey: null, sessions: [ssh] } }));
  assert.deepEqual(await empty.call('serialLog/session/current', {}), { ok: true, value: { projectKey: null, session: null } });
});

test('U45 shape: ssh/terminal/active answers the old {sessionId, active} and sessions.activate gets the id', async () => {
  const host = fakeHost(() => ({ ok: true, value: { activeSessionId: 't7', unreadCleared: [] } }));
  const answer = await host.call('serialLog/ssh/terminal/active', { sessionId: 't7' });
  assert.deepEqual(host.calls[0], { action: ACTION_NAMES.SESSIONS[2], params: { sessionId: 't7' } });
  assert.deepEqual(answer, { ok: true, value: { sessionId: 't7', active: true } });
});

test('U45 shape: failures pass through untouched, and unknown names are refused, not forwarded', async () => {
  const refusal = { ok: false, error: { code: 'session/not-found', message: 'No active session s1' } };
  const host = fakeHost(() => refusal);
  assert.deepEqual(await host.call('serialLog/session/close', { sessionId: 's1' }), refusal);

  // 不认识的旧名一个字节都不发出去。
  const before = host.calls.length;
  const unknown = await host.call('serialLog/shell/reboot', {});
  assert.deepEqual(unknown, { ok: false, error: { code: 'host/internal', message: '未知动作 serialLog/shell/reboot' } });
  assert.equal(host.calls.length, before);
});

test('U45 G4: the adapter never spells a frozen action name', () => {
  const source = readFileSync(path.join(ROOT, 'shell/dsl-rpc-adapter.mjs'), 'utf8');
  // 字面量里出现任何动作名（含拼接成的前缀）都是冻结表的第二份副本。
  for (const name of ACTION_LIST) {
    assert.equal(source.includes(`'${name}'`), false, `shell/dsl-rpc-adapter.mjs 里写了动作名字面量 ${name}`);
    assert.equal(source.includes(`"${name}"`), false, `shell/dsl-rpc-adapter.mjs 里写了动作名字面量 ${name}`);
  }
});
