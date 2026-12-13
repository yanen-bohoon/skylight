import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createSerialLogRpcHandler } from '../host/rpc.js';
import { createSerialSessionTool } from '../host/session-tool.js';
import { createSerialCliBridge } from '../host/serial-cli-bridge.js';
import { parseSerialOpenOptions } from '../host/serial-open-options.js';
import { SerialLogService } from '../host/serial-service.js';
import { SessionRegistry } from '../host/session-registry.js';
import { ClientRegistry } from '../host/client-registry.js';
import { createActionDispatcher } from '../host/actions.js';
import { GLOBAL_SCOPE } from '../host/project-scope.js';

/**
 * 打开串口只该有一套词汇：同一份入参在 RPC、Agent 工具、wait-online 建会话和
 * CLI 桥四个入口必须给出同样的接受/拒绝结论，拒绝时文案也必须是同一句。
 */

const VALIDATION_CODE = 'session/validation-failed';
const DEFAULT_BAUD_RATE = 115200;

/** RPC、工具与 CLI 桥的入参字段名：只有 path 在工具/CLI 侧叫 portPath。 */
const OPEN_FIELD_NAMES = Object.freeze({
  path: 'portPath',
  baudRate: 'baudRate',
  kind: 'kind',
  stableId: 'stableId',
  autoReconnect: 'autoReconnect',
  presencePolicy: 'presencePolicy',
  absenceTimeoutMs: 'absenceTimeoutMs',
  waitForDeviceMs: 'waitForDeviceMs',
  reconnectDelaysMs: 'reconnectDelaysMs',
  maxLines: 'maxLines',
  maxBytes: 'maxBytes',
  dataBits: 'dataBits',
  parity: 'parity',
  stopBits: 'stopBits',
  flow: 'flow',
  rts: 'rts',
  dtr: 'dtr',
});

function createFakeService() {
  const calls = [];
  return {
    calls,
    findSerialSession() {
      return null;
    },
    listSessions() {
      return [];
    },
    async open(options) {
      calls.push(options);
      return {
        getInfo: () => ({ id: `session-${calls.length}`, path: options.path, baudRate: options.baudRate }),
        getState: () => 'connected',
        waitForOnline: async () => ({ online: true, timeout: false, state: 'connected' }),
      };
    },
    async close() {
      return true;
    },
  };
}

function outcome(result, options) {
  return {
    ok: result.ok === true,
    code: result.ok === true ? null : result.error?.code ?? null,
    message: result.ok === true ? null : result.error?.message ?? null,
    options,
  };
}

async function driveRpc(input) {
  const service = createFakeService();
  const handler = createSerialLogRpcHandler({ service });
  const result = await handler('session/open', input, undefined, {});
  return outcome(result, service.calls.at(-1));
}

function toolArgs(action, input) {
  const args = { action };
  for (const [field, name] of Object.entries(OPEN_FIELD_NAMES)) {
    if (input[field] !== undefined) args[name] = input[field];
  }
  if (action === 'wait-online') args.timeoutMs = 1000;
  return args;
}

async function driveTool(action, input) {
  const service = createFakeService();
  const tool = createSerialSessionTool({ service });
  const result = await tool.execute(toolArgs(action, input), {});
  return outcome(result, service.calls.at(-1));
}

async function withCliBridge(run) {
  const service = createFakeService();
  const bridge = createSerialCliBridge({
    service,
    discoveryFile: path.join(os.tmpdir(), `dsh-serial-open-vocabulary-${randomUUID()}.json`),
  });
  const endpoint = await bridge.ready;
  try {
    return await run(endpoint, service);
  } finally {
    await bridge.dispose();
  }
}

async function driveCli(endpoint, service, input) {
  const before = service.calls.length;
  const payload = { action: 'open' };
  for (const [field, name] of Object.entries(OPEN_FIELD_NAMES)) {
    if (input[field] !== undefined) payload[name] = input[field];
  }
  const response = await fetch(`${endpoint.url}/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-serial-log-token': endpoint.token },
    body: JSON.stringify(payload),
  });
  const body = await response.json();
  return outcome(body, service.calls.length > before ? service.calls.at(-1) : undefined);
}

/**
 * 每个字段三行：合法值、非法值、缺省。
 * - 基线请求本身必须合法，所以带 path + stableId + intermittent；
 * - path 的非法行把 presencePolicy 收紧成 strict（intermittent 允许无 path）；
 * - stableId 缺省在 intermittent 下应当被拒（这正是各入口原先漂移的地方）；
 * - wait-online 建会话固定 intermittent + waitForDeviceMs=0，这两项落参单独跳过。
 */
const BASE = Object.freeze({
  path: 'COM3',
  baudRate: 115200,
  stableId: 'usb-1',
  presencePolicy: 'intermittent',
});

const FIELD_MATRIX = Object.freeze([
  { field: 'path', legal: ' COM7 ', normalized: 'COM7', illegal: { path: '   ', presencePolicy: 'strict' } },
  { field: 'baudRate', legal: 9600, illegal: 0, omittedValue: DEFAULT_BAUD_RATE },
  { field: 'kind', legal: 'native', illegal: 'usb' },
  { field: 'stableId', legal: ' usb-2 ', normalized: 'usb-2', illegal: '' },
  { field: 'presencePolicy', legal: 'intermittent', illegal: 'mark' },
  { field: 'autoReconnect', legal: true, illegal: 'yes' },
  { field: 'absenceTimeoutMs', legal: 500, illegal: -1 },
  { field: 'waitForDeviceMs', legal: 500, illegal: 1.5 },
  { field: 'reconnectDelaysMs', legal: [10, 20], illegal: [10, 1.5] },
  { field: 'maxLines', legal: 500, illegal: 0 },
  { field: 'maxBytes', legal: 65536, illegal: '1024' },
  { field: 'dataBits', legal: 7, illegal: 4 },
  { field: 'parity', legal: 'even', illegal: 'mark' },
  { field: 'stopBits', legal: 2, illegal: 1.5 },
  { field: 'flow', legal: 'rtscts', illegal: 'hardware' },
  { field: 'rts', legal: true, illegal: 'yes' },
  { field: 'dtr', legal: true, illegal: 1 },
]);

function rowsOf(matrix) {
  const rows = [];
  for (const spec of matrix) {
    rows.push({
      field: spec.field,
      variant: 'legal',
      input: { ...BASE, [spec.field]: spec.legal },
      expect: {
        ok: true,
        value: spec.normalized ?? spec.legal,
        waitOnlineOptions: spec.field !== 'waitForDeviceMs',
      },
    });
    const illegalInput = spec.illegal !== null && typeof spec.illegal === 'object' && !Array.isArray(spec.illegal)
      ? { ...BASE, ...spec.illegal }
      : { ...BASE, [spec.field]: spec.illegal };
    rows.push({
      field: spec.field,
      variant: 'illegal',
      input: illegalInput,
      expect: { ok: false },
    });
    const omittedInput = { ...BASE };
    delete omittedInput[spec.field];
    rows.push({
      field: spec.field,
      variant: 'omitted',
      input: omittedInput,
      expect: spec.field === 'stableId'
        ? { ok: false }
        : {
          ok: true,
          absent: spec.omittedValue === undefined,
          value: spec.omittedValue,
          // wait-online 建会话会补上 intermittent 与 waitForDeviceMs: 0。
          waitOnlineOptions: spec.field !== 'presencePolicy' && spec.field !== 'waitForDeviceMs',
        },
    });
  }
  return rows;
}

test('serial open: the same input gets the same verdict at all four entry points', async () => {
  await withCliBridge(async (endpoint, cliService) => {
    for (const row of rowsOf(FIELD_MATRIX)) {
      const label = `${row.field}/${row.variant}`;
      const results = {
        rpc: await driveRpc(row.input),
        toolOpen: await driveTool('open', row.input),
        waitOnline: await driveTool('wait-online', row.input),
        cli: await driveCli(endpoint, cliService, row.input),
      };

      for (const [name, result] of Object.entries(results)) {
        assert.equal(result.ok, row.expect.ok, `${label} ${name}: ok mismatch (message=${result.message})`);
      }

      if (row.expect.ok) {
        for (const [name, result] of Object.entries(results)) {
          assert.ok(result.options !== undefined, `${label} ${name}: service.open must be called`);
          if (name === 'waitOnline' && !row.expect.waitOnlineOptions) continue;
          if (row.expect.absent) {
            assert.equal(row.field in result.options, false, `${label} ${name}: omitted field must stay absent`);
            continue;
          }
          const expected = row.expect.value !== undefined ? row.expect.value : row.input[row.field];
          assert.deepEqual(result.options[row.field], expected, `${label} ${name}: normalized value`);
        }
        continue;
      }

      const codes = new Set(Object.values(results).map((result) => result.code));
      assert.deepEqual([...codes], [VALIDATION_CODE], `${label}: every entry keeps its own code family`);
      const messages = new Set(Object.values(results).map((result) => result.message));
      assert.equal(messages.size, 1, `${label}: one rejection sentence, got ${JSON.stringify([...messages])}`);
    }
  });
});

/* ─────────── §3.5 名字：动作面 → 真服务 → 注册表，一路看到的必须是同一个值 ─────────── */

const VOCAB_ROOT_TOKEN = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 29 + 5) & 0xff)).toString('base64url');

/** 一个不碰真串口的会话：只需要 getInfo/getState，`name` 的存法全在服务与注册表那两层。 */
class NameOnlySession {
  constructor(options) {
    this.options = options;
    this.state = 'disconnected';
  }

  async open() {
    this.state = 'connected';
    return this;
  }

  async close() {
    this.state = 'disconnected';
  }

  getInfo() {
    return { id: this.options.id, path: this.options.path, baudRate: this.options.baudRate };
  }

  getState() {
    return this.state;
  }
}

/** 动作面 + 真 `SerialLogService` + 真 `SessionRegistry`：名字经过的每一层都是真的。 */
function nameHarness() {
  const clients = new ClientRegistry({ rootToken: VOCAB_ROOT_TOKEN });
  const registry = new SessionRegistry();
  const service = new SerialLogService({ createSession: (options) => new NameOnlySession(options), registry });
  const dispatcher = createActionDispatcher({ clientRegistry: clients, services: { sessions: service } });
  const open = (params) => dispatcher.dispatch(
    { action: 'serial.open', params, client: { kind: 'shell', pid: 1 } },
    { token: VOCAB_ROOT_TOKEN },
  );
  const names = () => service.listSessions({ scope: GLOBAL_SCOPE }).map((entry) => entry.name);
  return { dispatcher, service, registry, open, names };
}

test('open: name is trimmed, control chars stripped, empty means fallback', async () => {
  const cases = [
    // trim：首尾空白不进存储值，也不进投影。
    ['  my board  ', 'my board'],
    // 控制字符先去掉、再 trim：BEL/STX 夹在中间与两头都一样不留。
    ['\u0007my\u0001board\u001f', 'myboard'],
    [' \u0000\u0007 ', null],
    // 空串与纯空白 = 没给名字（**不是**"名叫空"），走兜底名。
    ['', null],
    ['   ', null],
    ['\u0000\u0007\u001b', null],
    [undefined, null],
  ];
  for (const [input, expected] of cases) {
    const { open, names, service } = nameHarness();
    const result = await open({ path: 'COM3', ...input === undefined ? {} : { name: input } });
    assert.equal(result.ok, true, `name=${JSON.stringify(input)} 必须被接受：${JSON.stringify(result.error)}`);
    const projected = result.value.session.name;
    assert.equal(projected, expected ?? service.listSessions({ scope: GLOBAL_SCOPE })[0].name,
      `name=${JSON.stringify(input)} 的投影名`);
    if (expected === null) {
      assert.equal(projected, 'COM3 #1', `空 name 由主机补兜底名，实际 ${projected}`);
    }
    assert.deepEqual(names(), [projected], '投影里只有一个名字，动作返回与列表逐字相同');
    assert.equal(projected, projected.trim(), '名字不带首尾空白');
    assert.equal(projected.length > 0, true, '§3.5：投影里 name 永不为空');
  }

  // 超过 40 是参数错：不静默截断（截断会让调用方以为存的就是它给的那一串）。
  const { open } = nameHarness();
  const tooLong = await open({ path: 'COM3', name: 'x'.repeat(41) });
  assert.equal(tooLong.ok, false, '41 字符必须被拒');
  assert.equal(tooLong.error.code, VALIDATION_CODE);
  assert.match(tooLong.error.message, /name/);

  // name 不进 parseSerialOpenOptions（§4.4 C）：词表认不出它，也不会把它带进串口参数。
  assert.deepEqual(
    { ...parseSerialOpenOptions({ path: 'COM3', name: 'x' }).options, name: undefined },
    { ...parseSerialOpenOptions({ path: 'COM3' }).options, name: undefined },
    'name 是动作层唯一的附加键，词汇表本身不看它',
  );
});

test('open: fallback name is COM3 #1 then COM3 #2 with no recycle', async () => {
  const { open, names, dispatcher } = nameHarness();

  const first = await open({ path: 'COM3' });
  assert.equal(first.value.session.name, 'COM3 #1', '首次兜底名从 1 开始');

  // 序号按 (sessionType, endpointBase) 各自计数：别的端口从自己的 #1 起。
  const other = await open({ path: 'COM7' });
  assert.equal(other.value.session.name, 'COM7 #1', '别的端点有自己的计数器');

  // 关掉 #1 再开同一端口：序号**不回收**（G4），下一个是 #2，不是 #1。
  const closed = await dispatcher.dispatch(
    { action: 'sessions.close', params: { sessionId: first.value.session.id }, client: { kind: 'shell', pid: 1 } },
    { token: VOCAB_ROOT_TOKEN },
  );
  assert.equal(closed.ok, true, JSON.stringify(closed.error));
  assert.deepEqual(names().sort(), ['COM7 #1'], '关掉的那条已不在列表');

  const second = await open({ path: 'COM3', name: '   ' });
  assert.equal(second.value.session.name, 'COM3 #2', '删除不回收：关掉 #1 之后是 #2（纯空白 name 走兜底）');
  assert.deepEqual(names().sort(), ['COM3 #2', 'COM7 #1']);

  // 同一端口第二次打开必然是 `session/already-active`：不做去重、也不顶掉在飞的那条（§4.1 通则 3）。
  const duplicate = await open({ path: 'COM3' });
  assert.equal(duplicate.ok, false, '同端口重复打开不许成功');
  assert.equal(duplicate.error.code, 'session/already-active');
  assert.deepEqual(names().sort(), ['COM3 #2', 'COM7 #1'], '被拒的那次没有消耗序号、也没多出一条会话');
});

test('serial open: the agent tool now accepts full 7E1 framing', async () => {
  const input = { path: 'COM7', baudRate: 115200, dataBits: 7, parity: 'even', stopBits: 2 };
  const rpc = await driveRpc(input);
  const toolOpen = await driveTool('open', input);
  const waitOnline = await driveTool('wait-online', {
    ...input,
    stableId: 'usb-1',
    presencePolicy: 'intermittent',
  });
  const cli = await withCliBridge((endpoint, service) => driveCli(endpoint, service, input));

  for (const [name, result] of Object.entries({ rpc, toolOpen, waitOnline, cli })) {
    assert.equal(result.ok, true, `${name}: 7E1 must be accepted`);
    assert.equal(result.options.dataBits, 7, `${name}: dataBits`);
    assert.equal(result.options.parity, 'even', `${name}: parity`);
    assert.equal(result.options.stopBits, 2, `${name}: stopBits`);
  }
});

test('serial open vocabulary: success shape and rejection copy', () => {
  assert.deepEqual(parseSerialOpenOptions({ path: ' COM3 ' }), {
    ok: true,
    options: { baudRate: DEFAULT_BAUD_RATE, path: 'COM3' },
  });

  const rejected = [
    [null, 'session/open payload must be an object'],
    [[], 'session/open payload must be an object'],
    [{}, 'session/open requires a non-empty path'],
    [{ path: 'COM3', presencePolicy: 'mark' }, 'session/open presencePolicy must be strict or intermittent'],
    [{ path: 'COM3', baudRate: 0 }, 'session/open baudRate must be a positive integer'],
    [{ path: 'COM3', baudRate: 115200, kind: 'usb' }, 'session/open kind must be native, bridge, or unknown'],
    [{ path: 'COM3', stableId: 42 }, 'session/open stableId must be a non-empty string'],
    [{ path: 'COM3', presencePolicy: 'intermittent' }, 'session/open intermittent presencePolicy requires a stableId'],
    [{ path: 'COM3', autoReconnect: 'yes' }, 'session/open autoReconnect must be a boolean'],
    [{ path: 'COM3', absenceTimeoutMs: -1 }, 'session/open absenceTimeoutMs must be a non-negative integer'],
    [{ path: 'COM3', waitForDeviceMs: 1.5 }, 'session/open waitForDeviceMs must be a non-negative integer'],
    [{ path: 'COM3', reconnectDelaysMs: [] }, 'session/open reconnectDelaysMs must be a non-empty array'],
    [{ path: 'COM3', reconnectDelaysMs: [10, 'x'] }, 'session/open reconnectDelaysMs must contain non-negative integers'],
    [{ path: 'COM3', reconnectDelaysMs: [10, 1.5] }, 'session/open reconnectDelaysMs must contain non-negative integers'],
    [{ path: 'COM3', maxLines: 0 }, 'session/open maxLines must be a positive integer'],
    [{ path: 'COM3', maxBytes: '1024' }, 'session/open maxBytes must be a positive integer'],
    [{ path: 'COM3', dataBits: 4 }, 'session/open dataBits must be 5, 6, 7, or 8'],
    [{ path: 'COM3', parity: 'mark' }, 'session/open parity must be none, even, or odd'],
    [{ path: 'COM3', stopBits: 1.5 }, 'session/open stopBits must be 1 or 2'],
    [{ path: 'COM3', flow: 'hardware' }, 'session/open flow must be none or rtscts'],
    [{ path: 'COM3', rts: 'yes' }, 'session/open rts must be a boolean'],
    [{ path: 'COM3', dtr: 1 }, 'session/open dtr must be a boolean'],
  ];
  for (const [input, message] of rejected) {
    assert.deepEqual(parseSerialOpenOptions(input), { ok: false, message }, JSON.stringify(input));
  }
});
