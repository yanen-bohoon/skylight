import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createSerialLogRpcHandler } from '../host/rpc.js';
import { createSerialSessionTool } from '../host/session-tool.js';
import { createSerialCliBridge } from '../host/serial-cli-bridge.js';
import { parseSerialOpenOptions } from '../host/serial-open-options.js';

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
