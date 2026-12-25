import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACTION_PARAMS } from '../host/actions.js';
import { HOST_AUDIT_ACTIONS } from '../host/host-audit.js';
import { actionHarness } from './action-harness.mjs';

/**
 * `shell.ports` 迁移差分（F7，item 103）。
 *
 * 迁移前实现是 main `174b45f` 的 `host/actions.js` 里的 `runPortsList`，下面逐字复制
 * （只把 `ok()` 换成测试内的一行同名函数）。每个场景同时跑"迁移前处理器"与"迁移后
 * 能力声明处理器 + 真分派器"，要求请求/返回/错误码/错误文案逐字相同。
 *
 * 权限、参数形状与审计不属于处理器内部，单独按迁移前的冻结行为断言：
 * 令牌/作用域/身份判据仍全部发生在原分派器里，能力声明没有另开一条入口。
 */

const ok = (value) => ({ ok: true, value });

/** 冻结参照：main 174b45f `host/actions.js` 的 `runPortsList`。 */
async function legacyPortsList(ctx) {
  const catalog = ctx.services.catalog;
  if (catalog === null || typeof catalog?.list !== 'function') return { ok: false, error: { code: 'port/list-failed', message: 'No port catalog is available' } };
  let ports;
  try {
    ports = await catalog.list({ signal: ctx.signal, peer: null });
  } catch (error) {
    return { ok: false, error: { code: 'port/list-failed', message: error instanceof Error ? error.message : String(error) } };
  }
  const holdingStates = new Set(['connected', 'connecting', 'flashing', 'resuming']);
  const sessions = typeof ctx.services.sessions?.listSessions === 'function'
    ? ctx.services.sessions.listSessions({ scope: { level: 'global', projectKey: 'uncategorized' } })
    : [];
  const busy = new Set();
  for (const info of Array.isArray(sessions) ? sessions : []) {
    if (info?.transport === 'ssh' || !holdingStates.has(info?.state)) continue;
    if (typeof info.path === 'string' && info.path !== '') busy.add(info.path);
  }
  return ok({ ports: (Array.isArray(ports) ? ports : []).map((port) => ({ ...port, inUse: busy.has(port.path) })) });
}

const PORTS = [
  {
    path: 'COM3',
    name: 'CP2102 USB to UART Bridge (COM3)',
    manufacturer: 'Silicon Labs',
    serialNumber: '0001',
    pnpId: 'USB\\VID_10C4&PID_EA60\\0001',
    vendorId: '10C4',
    productId: 'EA60',
    kind: 'bridge',
    chip: 'CP210x',
    stableId: 'USB\\VID_10C4&PID_EA60\\0001',
  },
  { path: 'COM7', name: 'USB Serial Device (COM7)', vendorId: '303A', productId: '1001', kind: 'native', chip: 'ESP32-S3' },
];

/** 同一场景：迁移后的真分派器 vs 迁移前的冻结处理器。 */
async function runBoth(services, params = {}) {
  const harness = actionHarness({ services });
  const current = await harness.callShell('shell.ports', params);
  const legacy = await legacyPortsList({
    services,
    params,
    signal: new AbortController().signal,
    scope: { level: 'global', projectKey: 'uncategorized' },
    now: Date.now,
  });
  assert.deepEqual(current, legacy, '迁移前后必须逐字相同');
  return current;
}

test('differential: success envelope and inUse marking match the pre-migration handler', async () => {
  const services = {
    catalog: { list: async () => PORTS },
    sessions: {
      listSessions: () => [
        { id: 's1', transport: 'serial', path: 'COM3', state: 'connected' },
        { id: 's2', transport: 'ssh', path: 'COM7', state: 'connected' },
        { id: 's3', transport: 'serial', path: 'COM7', state: 'waiting-device' },
      ],
    },
  };
  const result = await runBoth(services);
  assert.deepEqual(result, {
    ok: true,
    value: {
      ports: [
        { ...PORTS[0], inUse: true },
        { ...PORTS[1], inUse: false },
      ],
    },
  });
  assert.deepEqual(Object.keys(result.value), ['ports'], '返回键仍只有 ports');
  assert.equal(typeof result.value.ports[0].inUse, 'boolean');
});

test('differential: every holding state, non-holding state and transport is identical', async () => {
  const states = ['connected', 'connecting', 'flashing', 'resuming', 'waiting-device', 'error', 'closed', undefined];
  for (const state of states) {
    for (const transport of ['serial', 'ssh', undefined]) {
      const services = {
        catalog: { list: async () => [{ path: 'COM3' }] },
        sessions: {
          listSessions: () => [
            { id: 's1', transport, path: 'COM3', state },
            { id: 's2', transport: transport ?? 'serial', path: '', state: 'connected' },
            { id: 's3', transport: transport ?? 'serial', path: null, state: 'connected' },
          ],
        },
      };
      const result = await runBoth(services);
      assert.equal(result.value.ports[0].inUse, transport !== 'ssh' && ['connected', 'connecting', 'flashing', 'resuming'].includes(state),
        `state=${state} transport=${transport}`);
    }
  }
});

test('differential: catalog and session-service failures keep the same codes and messages', async () => {
  for (const [services] of [
    [{}],
    [{ catalog: null }],
    [{ catalog: {} }],
    [{ catalog: { list: async () => null } }],
    [{ catalog: { list: async () => 'not-an-array' } }],
    [{ catalog: { list: async () => { throw new Error('access denied'); } } }],
    [{ catalog: { list: async () => { throw new Error(''); } } }],
    [{ catalog: { list: async () => [] }, sessions: {} }],
    [{ catalog: { list: async () => PORTS }, sessions: { listSessions: () => null } }],
    [{ catalog: { list: async () => PORTS }, sessions: { listSessions: () => ({}) } }],
  ]) {
    await runBoth(services);
  }
});

test('differential: catalog receives the same options (peer null, a real signal)', async () => {
  const seen = [];
  const services = {
    catalog: {
      list: async (options) => {
        seen.push(options);
        return PORTS;
      },
    },
  };
  await runBoth(services);
  assert.equal(seen.length, 2, '两个实现各调用一次');
  for (const options of seen) {
    assert.equal(options.peer, null);
    assert.ok(options.signal instanceof AbortSignal, 'ctx.signal 必须是真实 AbortSignal');
    assert.equal(options.signal.aborted, false);
  }
});

test('differential: unknown params are ignored exactly as before; params must be an object', async () => {
  const services = { catalog: { list: async () => PORTS } };
  const withExtras = await runBoth(services, { unknown: 1, projectKey: 'C:/elsewhere' });
  assert.equal(withExtras.ok, true);

  // 旧登记行是 `needsObject: true`：非对象参数先报形状错。迁移后的能力行也必须是
  // needsObject 行（契约默认），错误码与文案保持冻结动作面的那一份。
  const harness = actionHarness({ services });
  for (const params of ['ports', 42, [], null]) {
    const result = await harness.callShell('shell.ports', params);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'session/validation-failed');
    assert.equal(result.error.message, 'shell.ports 的参数必须是一个对象');
  }
  assert.equal('shell.ports' in ACTION_PARAMS, false, 'ports.list 已不在 30 个公开动作参数表里');
});

test('differential: token, scope and identity checks stay in the original dispatcher', async () => {
  let listCalls = 0;
  const services = {
    catalog: {
      list: async () => {
        listCalls += 1;
        return PORTS;
      },
    },
    sessions: {
      listSessions: () => [
        { id: 's1', transport: 'serial', path: 'COM3', state: 'connected', project: 'C:/work/b' },
      ],
    },
  };
  const harness = actionHarness({ services });
  const dispatch = (params, token, kind = 'shell') => harness.dispatcher.dispatchShell(
    { action: 'shell.ports', params, client: { kind } },
    { token },
  );

  const missing = await dispatch({}, undefined);
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'host/unauthorized');
  assert.equal(listCalls, 0, '没有令牌时不许走到处理器');

  const malformed = await dispatch({}, 'not-a-token');
  assert.equal(malformed.ok, false);
  assert.equal(malformed.error.code, 'host/unauthorized');
  assert.equal(listCalls, 0);

  // U7：ports.list 已迁到仅壳可达的能力；项目级 cli/mcp 令牌不再具备人类能力。
  const projectCli = harness.tokenForProject('C:/work/a', 'cli');
  const cli = await dispatch({}, projectCli, 'cli');
  assert.equal(cli.ok, false);
  assert.equal(cli.error.code, 'host/unauthorized');
  assert.equal(listCalls, 0, '非 root 令牌不许走到处理器');

  const projectMcp = harness.tokenForProject('C:/work/a', 'mcp');
  const mcpNoHint = await dispatch({}, projectMcp, 'mcp');
  assert.equal(mcpNoHint.ok, false);
  assert.equal(mcpNoHint.error.code, 'session/scope-required');
  assert.equal(listCalls, 0, 'mcp 令牌缺 projectKey 提示时先被作用域判据拒绝');

  const mcpHint = await dispatch({ projectKey: 'C:/work/a' }, projectMcp, 'mcp');
  assert.equal(mcpHint.ok, false);
  assert.equal(mcpHint.error.code, 'host/unauthorized');
  assert.equal(listCalls, 0);

  const mcpWrongHint = await dispatch({ projectKey: 'C:/work/b' }, projectMcp, 'mcp');
  assert.equal(mcpWrongHint.ok, false);
  assert.equal(mcpWrongHint.error.code, 'session/scope-required');
  assert.equal(listCalls, 0);

  // 根壳令牌仍可读全机占用：别的项目的会话占着 COM3 照样标 inUse。
  const busyForShell = await dispatch({}, harness.clients.rootToken, 'shell');
  assert.equal(busyForShell.ok, true, JSON.stringify(busyForShell.error));
  assert.deepEqual(busyForShell.value.ports.map((port) => port.inUse), [true, false]);
  assert.equal(listCalls, 1);
});

test('differential: ports.list never writes host audit, before and after', async () => {
  assert.equal(HOST_AUDIT_ACTIONS.includes('shell.ports'), false, '审计动作词汇在迁移前就不含 ports.list');
  let auditTouches = 0;
  const services = {
    catalog: { list: async () => PORTS },
    sessions: { listSessions: () => [] },
    audit: {
      record() {
        auditTouches += 1;
      },
      recordBestEffort() {
        auditTouches += 1;
      },
    },
  };
  const harness = actionHarness({ services });
  const result = await harness.callShell('shell.ports', {});
  assert.equal(result.ok, true);
  assert.equal(auditTouches, 0, '端口列表不写主机审计，迁移前后一致');
});
