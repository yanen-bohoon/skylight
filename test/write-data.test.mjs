import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeWriteData, MAX_WRITE_BYTES } from '../host/write-data.js';
import { createSerialSessionTool } from '../host/session-tool.js';
import { createActionDispatcher } from '../host/actions.js';
import { ClientRegistry } from '../host/client-registry.js';
import { actionHarness } from './action-harness.mjs';

/**
 * 「data → 字节」的唯一解码器。
 *
 * 表驱动是刻意的：这份表就是四个入口共同的验收单，改一条规则只需要改表里的一行，
 * 而不是去四个适配器里各找一遍。
 */

const hex = (bytes) => Buffer.from(bytes).toString('hex');

const ACCEPTED = [
  { name: 'utf8 默认', input: { data: 'AT\r\n' }, hex: '41540d0a' },
  { name: 'utf8 多字节', input: { data: '欢迎' }, hex: hex(Buffer.from('欢迎', 'utf8')) },
  { name: 'text 是 utf8 的旧名', input: { data: 'AT', encoding: 'text' }, hex: '4154' },
  // 「没提供 encoding」有两种写法，语义只有一种：都按默认 utf8。
  { name: 'encoding:null 等于没给', input: { data: 'AT\r\n', encoding: null }, hex: '41540d0a' },
  { name: 'encoding:undefined 等于没给', input: { data: 'AT\r\n', encoding: undefined }, hex: '41540d0a' },
  { name: 'hex 小写', input: { data: '410a', encoding: 'hex' }, hex: '410a' },
  { name: 'hex 大写', input: { data: 'FFee', encoding: 'hex' }, hex: 'ffee' },
  { name: 'hex 容忍空白', input: { data: ' 41\t0A\n', encoding: 'hex' }, hex: '410a' },
  { name: 'base64', input: { data: 'QVQNCg==', encoding: 'base64' }, hex: '41540d0a' },
  { name: '字节数组', input: { data: [0x41, 0x00, 0xff] }, hex: '4100ff' },
  { name: '数组不按编码解码', input: { data: [0x41], encoding: 'hex' }, hex: '41' },
  { name: '刚好到上限', input: { data: 'abcd', maxBytes: 4 }, hex: '61626364' },
  { name: 'hex 解码后按上限算', input: { data: '61626364', encoding: 'hex', maxBytes: 4 }, hex: '61626364' },
];

test('write-data: 四种编码的合法输入解出同一份字节', () => {
  for (const entry of ACCEPTED) {
    const result = decodeWriteData(entry.input);
    assert.equal(result.ok, true, `${entry.name}: ${JSON.stringify(result)}`);
    assert.equal(result.bytes.toString('hex'), entry.hex, entry.name);
  }
});

const REJECTED = [
  { name: '未知编码', input: { data: 'x', encoding: 'utf16' }, code: 'write/invalid-encoding' },
  { name: '空字符串编码', input: { data: 'x', encoding: '' }, code: 'write/invalid-encoding' },
  { name: '编码不是字符串', input: { data: 'x', encoding: 7 }, code: 'write/invalid-encoding' },
  { name: 'hex 奇数位', input: { data: 'abc', encoding: 'hex' }, code: 'write/invalid-data' },
  { name: 'hex 非十六进制', input: { data: 'zz', encoding: 'hex' }, code: 'write/invalid-data' },
  { name: 'hex 只有空白', input: { data: ' \t\n', encoding: 'hex' }, code: 'write/invalid-data' },
  { name: 'hex 中间夹非十六进制', input: { data: '41 0g', encoding: 'hex' }, code: 'write/invalid-data' },
  { name: 'base64 长度不是 4 的倍数', input: { data: 'abc', encoding: 'base64' }, code: 'write/invalid-data' },
  { name: 'base64 字符非法', input: { data: '@@@@', encoding: 'base64' }, code: 'write/invalid-data' },
  { name: '空字符串', input: { data: '' }, code: 'write/invalid-data' },
  { name: '空数组', input: { data: [] }, code: 'write/invalid-data' },
  { name: '字节超上界', input: { data: [0x41, 256] }, code: 'write/invalid-data' },
  { name: '负字节', input: { data: [-1] }, code: 'write/invalid-data' },
  { name: '非整数字节', input: { data: [1.5] }, code: 'write/invalid-data' },
  { name: '数字不是字节', input: { data: 42 }, code: 'write/invalid-data' },
  { name: '缺 data', input: {}, code: 'write/invalid-data' },
  { name: '超过上限一个字节', input: { data: 'abcde', maxBytes: 4 }, code: 'write/too-large' },
];

test('write-data: 非法输入按三类错误拒绝，且文案只有一份', () => {
  for (const entry of REJECTED) {
    const result = decodeWriteData(entry.input);
    assert.equal(result.ok, false, `${entry.name}: 不该被接受`);
    assert.equal(result.code, entry.code, entry.name);
    assert.equal(typeof result.message, 'string', entry.name);
    assert.ok(result.message.length > 0, `${entry.name}: 错误文案不能为空`);
    assert.equal('bytes' in result, false, `${entry.name}: 失败时不该带字节`);
  }
});

test('write-data: 默认上限是唯一一份 MAX_WRITE_BYTES', () => {
  const atLimit = decodeWriteData({ data: 'a'.repeat(MAX_WRITE_BYTES) });
  assert.equal(atLimit.ok, true, '正好到上限应当通过');
  assert.equal(atLimit.bytes.length, MAX_WRITE_BYTES);

  const overLimit = decodeWriteData({ data: 'a'.repeat(MAX_WRITE_BYTES + 1) });
  assert.equal(overLimit.ok, false);
  assert.equal(overLimit.code, 'write/too-large');
  assert.match(overLimit.message, new RegExp(String(MAX_WRITE_BYTES)), '文案要说出真实上限');

  // 上限算的是解码后的字节数，不是输入字符数：base64 输入比字节长，hex 比字节长一倍。
  const base64 = 'YQ=='.repeat(1);
  assert.equal(decodeWriteData({ data: base64, encoding: 'base64', maxBytes: 1 }).ok, true);
  assert.equal(decodeWriteData({ data: base64, encoding: 'base64', maxBytes: 0 }).ok, false);
});

/**
 * 四个入口共用同一份解码：同一句 data 在哪都解出同一份字节，在哪都同样被拒。
 * 入口自己的错误码不同是契约的一部分（RPC 回 session/validation-failed 一类），
 * 但「接受还是拒绝」「解出什么字节」必须只有一个答案。
 */

const SHARED_CASES = [
  { name: 'utf8', payload: { data: 'AT\r\n' }, hex: '41540d0a' },
  { name: 'hex', payload: { data: '410d0a', encoding: 'hex' }, hex: '410d0a' },
  { name: 'hex 带空格', payload: { data: '41 0D 0A', encoding: 'hex' }, hex: '410d0a' },
  { name: 'base64', payload: { data: 'QVQNCg==', encoding: 'base64' }, hex: '41540d0a' },
  { name: '字节数组', payload: { data: [0x41, 0x0d, 0x0a] }, hex: '410d0a' },
  // 五入口一致性的重点一行：`encoding: null` 以前在 RPC 两个端点上结论相反
  // （ssh/terminal/input 拒、session/write 收），CLI 与工具也各说一套。
  { name: 'encoding:null', payload: { data: 'AT\r\n', encoding: null }, hex: '41540d0a' },
];

const SHARED_REJECTS = [
  { name: 'hex 奇数位', payload: { data: 'abc', encoding: 'hex' } },
  { name: '未知编码', payload: { data: 'x', encoding: 'utf16' } },
  { name: '空字符串编码', payload: { data: 'x', encoding: '' } },
  { name: '空 data', payload: { data: '' } },
  { name: '超上限', payload: { data: 'a'.repeat(MAX_WRITE_BYTES + 1) } },
];

/** 四个入口的采集器：每个都只记录「最终送进会话的字节」。 */
function entriesOf() {
  const rpcWrite = [];
  const sshInput = [];
  const toolWrite = [];
  const cliWrite = [];
  const cliSshWrite = [];

  // 旧扁平 RPC 的两个写端点已并入动作面：`serial.write` / `ssh.write`。
  const { call } = actionHarness({
    services: {
      sessions: {
        listSessions: () => [
          { id: 's1', sessionType: 'serial', state: 'open' },
          { id: 'ssh-1', sessionType: 'ssh', state: 'open' },
        ],
        async write(sessionId, data) {
          rpcWrite.push(data);
          return { bytesWritten: data.length };
        },
        async writeTerminalInput(sessionId, data) {
          sshInput.push(data);
          return { bytesWritten: data.length };
        },
        getSshTerminalSession: id => (id === 'ssh-1' ? { getInfo: () => ({ id }) } : null),
      },
    },
  });

  const tool = createSerialSessionTool({
    service: {
      findSerialSession: () => ({
        getInfo: () => ({ id: 'session-1' }),
        async write(data) {
          toolWrite.push(data);
          return { bytesWritten: data.length };
        },
      }),
    },
  });

  return {
    rpcWrite,
    sshInput,
    toolWrite,
    cliWrite,
    cliSshWrite,
    /** 同一份 payload 依次过三个进程内入口（CLI 走 HTTP，见 bootCli）。 */
    async run(payload) {
      const serial = await call('serial.write', { sessionId: 's1', ...payload });
      const ssh = await call('ssh.write', { sessionId: 'ssh-1', ...payload });
      const toolResult = await tool.execute({ action: 'write', sessionId: 'session-1', ...payload }, {});
      return { serial, ssh, toolResult };
    },
  };
}

/** CLI 现在走独立主机的动作面（serial.write / ssh.write）：用真 dispatcher + 假服务驱动。 */
const CLI_ROOT_TOKEN = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 11 + 3) & 0xff)).toString('base64url');

function bootCli(service) {
  const clients = new ClientRegistry({ rootToken: CLI_ROOT_TOKEN });
  const dispatcher = createActionDispatcher({ clientRegistry: clients, services: { sessions: service } });
  const call = async (payload) => {
    const { action, sessionId, ...params } = payload;
    const hostAction = action === 'write' ? 'serial.write' : 'ssh.write';
    return dispatcher.dispatch(
      {
        action: hostAction,
        params: { sessionId, ...params },
        client: { kind: 'cli', pid: process.pid },
      },
      { token: CLI_ROOT_TOKEN },
    );
  };
  return { call };
}

/** CLI 的两个写动作：只记录最终送到会话的字节。 */
function cliCaptureOf(entries) {
  return {
    listSessions: () => [{ id: 's1', sessionType: 'serial' }],
    async write(sessionId, data) {
      entries.cliWrite.push(data);
      return { bytesWritten: data.length };
    },
    async writeTerminalInput() {
      return { bytesWritten: 0 };
    },
    getSshTerminalSession: () => ({
      async write(data) {
        entries.cliSshWrite.push(data);
        return { bytesWritten: data.length };
      },
    }),
  };
}

function clearCaptures(entries) {
  for (const captured of [entries.rpcWrite, entries.sshInput, entries.toolWrite, entries.cliWrite, entries.cliSshWrite]) {
    captured.length = 0;
  }
}

test('write-data: 同一份 data 在四个入口解出同一份字节', async () => {
  const entries = entriesOf();
  const cli = bootCli(cliCaptureOf(entries));
  {
    for (const entry of SHARED_CASES) {
      clearCaptures(entries);

      const { serial, ssh, toolResult } = await entries.run(entry.payload);
      const cliSerial = await cli.call({ action: 'write', sessionId: 's1', ...entry.payload });
      const cliSsh = await cli.call({ action: 'ssh-write', sessionId: 'ssh-1', ...entry.payload });

      assert.equal(serial.ok, true, `serial.write 拒绝了 ${entry.name}: ${JSON.stringify(serial)}`);
      assert.equal(ssh.ok, true, `ssh.write 拒绝了 ${entry.name}: ${JSON.stringify(ssh)}`);
      assert.equal(toolResult.ok, true, `serial_session 拒绝了 ${entry.name}: ${JSON.stringify(toolResult)}`);
      assert.equal(cliSerial.ok, true, `CLI write 拒绝了 ${entry.name}: ${JSON.stringify(cliSerial)}`);
      assert.equal(cliSsh.ok, true, `CLI ssh-write 拒绝了 ${entry.name}: ${JSON.stringify(cliSsh)}`);

      const seen = {
        'serial.write': entries.rpcWrite,
        'ssh.write': entries.sshInput,
        'serial_session write': entries.toolWrite,
        'CLI write': entries.cliWrite,
        'CLI ssh-write': entries.cliSshWrite,
      };
      for (const [label, captured] of Object.entries(seen)) {
        assert.equal(captured.length, 1, `${label} 必须恰好写一次（${entry.name}）`);
        assert.ok(Buffer.isBuffer(captured[0]), `${label} 交给会话的应当是字节（${entry.name}）`);
        assert.equal(captured[0].toString('hex'), entry.hex, `${label} 解出的字节与其它入口不同（${entry.name}）`);
      }
    }
  }
});

test('write-data: 同一份非法 data 在四个入口同样被拒', async () => {
  const entries = entriesOf();
  const cli = bootCli(cliCaptureOf(entries));
  {
    for (const entry of SHARED_REJECTS) {
      clearCaptures(entries);

      const { serial, ssh, toolResult } = await entries.run(entry.payload);
      const cliSerial = await cli.call({ action: 'write', sessionId: 's1', ...entry.payload });
      const cliSsh = await cli.call({ action: 'ssh-write', sessionId: 'ssh-1', ...entry.payload });

      for (const [label, result] of Object.entries({
        'serial.write': serial,
        'ssh.write': ssh,
        'serial_session write': toolResult,
        'CLI write': cliSerial,
        'CLI ssh-write': cliSsh,
      })) {
        assert.equal(result.ok, false, `${label} 接受了非法输入（${entry.name}）: ${JSON.stringify(result)}`);
        assert.equal(typeof result.error?.code, 'string', `${label} 的错误缺 code（${entry.name}）`);
      }
      for (const [label, captured] of Object.entries({
        'serial.write': entries.rpcWrite,
        'ssh.write': entries.sshInput,
        'serial_session write': entries.toolWrite,
        'CLI write': entries.cliWrite,
        'CLI ssh-write': entries.cliSshWrite,
      })) {
        assert.equal(captured.length, 0, `${label} 被拒后不该写到会话（${entry.name}）`);
      }
    }
  }
});

/**
 * CLI 以前零校验透传：空 data、非法 encoding、奇数位 hex 都会「成功地」写出去。
 * 解码统一后它必须和其他入口一样被拒，而且回的是 CLI 自己的码与自己那份文案——
 * 只断言「有 code」等于没断言，所以这里把 code 与文案都钉住。
 */
test('write-data: CLI 的非法写入精确回主机的 session/validation-failed', async () => {
  const entries = entriesOf();
  const cli = bootCli(cliCaptureOf(entries));
  const cases = [
    { name: '空 data', payload: { data: '' }, message: /must not be empty/ },
    { name: '奇数位 hex', payload: { data: 'abc', encoding: 'hex' }, message: /even number of hexadecimal digits/ },
    { name: '非法 encoding', payload: { data: 'x', encoding: 'utf16' }, message: /encoding must be one of/ },
    { name: '超上限', payload: { data: 'a'.repeat(MAX_WRITE_BYTES + 1) }, message: /exceeds \d+ bytes/ },
  ];
  {
    for (const action of ['write', 'ssh-write']) {
      for (const entry of cases) {
        clearCaptures(entries);
        const body = await cli.call({
          action,
          sessionId: action === 'write' ? 's1' : 'ssh-1',
          ...entry.payload,
        });
        const label = `CLI ${action} · ${entry.name}`;
        assert.equal(body.ok, false, `${label}: ${JSON.stringify(body)}`);
        assert.equal(body.error.code, 'session/validation-failed', `${label}: ${JSON.stringify(body)}`);
        assert.match(body.error.message, entry.message, `${label}: 文案应当来自解码器那一份`);
      }
    }
    assert.deepEqual(entries.cliWrite, [], 'CLI write 被拒后不该把原字符串透传出去');
    assert.deepEqual(entries.cliSshWrite, [], 'CLI ssh-write 被拒后不该写到终端');
  }
});
