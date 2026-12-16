import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACTION_NAMES } from '../host/protocol.js';
import { shellModelServices } from '../client-src/lib/host-service-map.js';

/**
 * 壳（独立主机）的模型服务表：面板的 DSH 路由方言 → §4.4 的冻结动作。
 *
 * 2026-12-14 端到端验收的事故：壳里的模型把 `serialLog/session/list` 直接发给独立主机，
 * `/rpc` 只认 40 个冻结动作，回 `未知动作`，面板的会话列表因此永远是空的。这张表把每一条
 * 都钉到族表里的那个动作名上——断言用 `ACTION_NAMES` 反查，不抄字面量，改名会当场红。
 */

const ACTION_LIST = Object.values(ACTION_NAMES).flat();

/** 一张记录调用的接缝；`reply` 可以按动作名给不同回包。 */
function recordingSeam(reply = () => ({ ok: true, value: {} })) {
  const calls = [];
  return {
    calls,
    rpc: (action, params, options) => {
      calls.push({ action, params, options });
      return Promise.resolve(reply(action, params));
    },
  };
}

const EXPECTED = Object.freeze({
  listSessions: 'sessions.list',
  openSession: 'serial.open',
  closeSession: 'sessions.close',
  writeSession: 'serial.write',
  sshTerminalOpen: 'ssh.open',
  terminalInput: 'ssh.write',
  terminalResize: 'ssh.resize',
  terminalActive: 'sessions.activate',
  terminalArchive: 'ssh.archive.get',
  terminalArchiveNow: 'ssh.archive.now',
  sshProfilesList: 'ssh.profiles.list',
  sshProfileUpdate: 'ssh.profiles.update',
  sshProfileRepair: 'ssh.profiles.repair',
  sshProfileRotate: 'ssh.profiles.rotate',
  sshProfileDelete: 'ssh.profiles.delete',
  guardGet: 'ssh.guard.get',
  guardSet: 'ssh.guard.set',
  listLogSessions: 'logs.sessions',
  pruneLogs: 'logs.prune',
  readLogPage: 'logs.read',
  logSettings: 'logs.settings',
});

test('host-service-map: every model service names a frozen action from protocol.js', async () => {
  const seam = recordingSeam();
  const services = shellModelServices(seam);
  for (const [key, action] of Object.entries(EXPECTED)) {
    assert.equal(typeof services[key], 'function', `${key} 必须存在（模型构造要它）`);
    assert.ok(ACTION_LIST.includes(action), `${action} 必须是 §4.4 的冻结动作`);
  }
  // 一条一条真发一次：动作名与参数原样过接缝，不多包一层信封。
  await services.listSessions({ scopeLevel: 'global' });
  assert.deepEqual(seam.calls.at(-1).action, 'sessions.list');
  assert.deepEqual(seam.calls.at(-1).params, { scopeLevel: 'global' });
  await services.writeSession({ sessionId: 'serial-log-2', data: 'AT', encoding: 'utf8' });
  assert.equal(seam.calls.at(-1).action, 'serial.write');
  await services.terminalInput({ sessionId: 'ssh-1', data: 'ls\n', encoding: 'utf8' });
  assert.equal(seam.calls.at(-1).action, 'ssh.write');
  await services.closeSession({ sessionId: 'serial-log-2' });
  assert.equal(seam.calls.at(-1).action, 'sessions.close');
});

test('host-service-map: terminalActive only forwards sessionId (the Host takes scope from the token)', async () => {
  const seam = recordingSeam();
  const services = shellModelServices(seam);
  await services.terminalActive({ sessionId: 'ssh-1', projectKey: 'C:\\projects\\a' });
  const call = seam.calls.at(-1);
  assert.equal(call.action, 'sessions.activate');
  assert.deepEqual(call.params, { sessionId: 'ssh-1' }, '作用域不许由面板声明（K3）');
  // 没有 sessionId 时与冻结动作同义：null = 清空当前会话，不是参数错。
  await services.terminalActive({});
  assert.deepEqual(seam.calls.at(-1).params, { sessionId: null });
});

test('host-service-map: getCurrentSession derives the active entry from sessions.list', async () => {
  const rows = [
    { id: 'serial-log-2', name: '间歇COM20', active: false },
    { id: 'serial-log-3', name: 'COM3', active: true },
  ];
  const seam = recordingSeam((action) => (action === 'sessions.list'
    ? { ok: true, value: { projectKey: null, sessions: rows } }
    : { ok: true, value: {} }));
  const services = shellModelServices(seam);
  const current = await services.getCurrentSession();
  assert.equal(seam.calls.at(-1).action, 'sessions.list');
  assert.deepEqual(current, { ok: true, value: { projectKey: null, session: rows[1] } });
  // 没有 active 行时回 session:null（与遗留 session/current 同形），不猜第一条。
  const none = shellModelServices(recordingSeam(() => ({ ok: true, value: { projectKey: 'p', sessions: [rows[0]] } })));
  assert.deepEqual(await none.getCurrentSession(), { ok: true, value: { projectKey: 'p', session: null } });
  // 失败信封原样透传。
  const failed = shellModelServices(recordingSeam(() => ({ ok: false, error: { code: 'host/internal', message: 'x' } })));
  assert.deepEqual(await failed.getCurrentSession(), { ok: false, error: { code: 'host/internal', message: 'x' } });
});

test('host-service-map: a seam without rpc is rejected at assembly, not per call', () => {
  assert.throws(() => shellModelServices(null), /接缝/);
  assert.throws(() => shellModelServices({}), /接缝/);
});

test('host-service-map: getCurrentSession forwards request and signal to sessions.list', async () => {
  const seam = recordingSeam(() => ({ ok: true, value: { projectKey: null, sessions: [] } }));
  const services = shellModelServices(seam);
  const controller = new AbortController();
  const request = { scopeLevel: 'project', dshSessionId: 'dsh-a' };
  await services.getCurrentSession(request, controller.signal);
  const call = seam.calls.at(-1);
  assert.equal(call.action, 'sessions.list');
  assert.deepEqual(call.params, request, 'getCurrentSession must not drop the caller scope request');
  assert.equal(call.options.signal, controller.signal, 'getCurrentSession must forward the abort signal');
});
