import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  STREAM_TAIL_CHARS,
  createBoundedText,
} from '../host/flash-tool.js';
import { createSerialFlashTool } from './flash-tool-live-auth.mjs';

/**
 * 阶段 1B F3：烧录输出在外围的有界化。
 *
 * 场景就是审计里那条：runner 通过 `onStdout` 每块吐固定大输出、最终返回空 stdout；
 * 外围不能 `+=` 无界增长，芯片字段还不能因为"字段在开头、尾巴里已经没了"而丢。
 */

const FIRMWARE = Buffer.from('firmware-image');
const SCOPE = { level: 'project', projectKey: 'test-project' };

function harness(runner) {
  const output = [];
  const session = {
    getInfo: () => ({ id: 'session-1', path: 'COM7', baudRate: 115200, stableId: 'PNP-F3', state: 'connected' }),
    getIdentity: () => ({ id: 'session-1', path: 'COM7', stableId: 'PNP-F3', generation: 1, state: 'connected' }),
    getGeneration: () => 1,
  };
  const service = {
    findSerialSession: ({ sessionId } = {}) => (sessionId === 'session-1' ? session : null),
    appendWorkflowEvent() {},
    operationBindingOf: () => ({ targetDeviceId: 'board-f3', channelId: 'session-1:serial', generation: 1 }),
    async withFlashSuspended(_label, work, { sessionId } = {}) {
      if (sessionId !== 'session-1') throw Object.assign(new Error('session/not-found'), { code: 'session/not-found' });
      return work({
        output: (text) => output.push(text),
        event() {},
        markDeviceLost() {},
        identity: async () => session.getIdentity(),
        generation: 1,
      });
    },
  };
  const files = { 'C:\\firmware.bin': FIRMWARE };
  const tool = createSerialFlashTool({
    service,
    processRunner: runner,
    fileSystem: {
      async stat(path) {
        if (!(path in files)) throw Object.assign(new Error('file not found'), { code: 'ENOENT' });
        return { isFile: () => true, size: files[path].byteLength };
      },
      async readFile(path) {
        if (!(path in files)) throw Object.assign(new Error('file not found'), { code: 'ENOENT' });
        return files[path];
      },
    },
    resolveEsptool: async () => ({ command: 'python', args: ['-m', 'esptool'] }),
    now: () => 1000,
  });
  return { tool, output };
}

test('F3: the outer stream tail is bounded at 64 KiB and counts omitted characters', () => {
  assert.equal(STREAM_TAIL_CHARS, 64 * 1024, '与内层 defaultProcessRunner 同口径');
  const tail = createBoundedText(STREAM_TAIL_CHARS);

  for (let index = 0; index < 100; index += 1) tail.push('x'.repeat(1024));
  assert.equal(tail.text().length, STREAM_TAIL_CHARS, '保存上限就是 64 KiB');
  assert.equal(tail.total(), 100 * 1024);
  assert.equal(tail.omitted(), 36 * 1024, '省略计数 = 总量 − 保存上限');

  // 单块就超过上限：直接切片，不留中间大拼接。
  const oneShot = createBoundedText(8);
  const oversized = '0123456789ABCDEF-END';
  oneShot.push(oversized);
  assert.equal(oneShot.text(), oversized.slice(-8));
  assert.equal(oneShot.text(), 'CDEF-END');
  assert.equal(oneShot.omitted(), oversized.length - 8);
});

test('F3 probe: huge streamed output keeps chip fields (incremental) and returns a bounded tail with an omission count', async () => {
  const header = 'Chip is ESP32-S3\nMAC: aa:bb:cc:dd:ee:ff\nFlash size: 8MB\n';
  const chunk = `${'noise-'.repeat(1024)}`; // 6 KiB
  const chunks = 40; // 240 KiB，远超 64 KiB
  const seen = [];
  const runner = async (_command, _args, options) => {
    seen.push(header);
    options.onStdout(header);
    for (let index = 0; index < chunks; index += 1) {
      seen.push(chunk);
      options.onStdout(chunk);
    }
    const tail = 'TAIL-MARKER';
    seen.push(tail);
    options.onStdout(tail);
    // 审计场景：runner 通过回调实时吐完，最后却返回空 stdout。
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  const { tool, output } = harness(runner);

  const result = await tool.execute({ action: 'probe', portPath: 'COM7', devSessionId: 'session-1' }, { scope: SCOPE });

  assert.equal(result.ok, true);
  assert.equal(result.chip, 'ESP32-S3', '芯片字段在输出开头，不能因为尾巴里没有就丢');
  assert.equal(result.mac, 'aa:bb:cc:dd:ee:ff');
  assert.equal(result.flashSize, '8MB');

  const total = seen.reduce((sum, text) => sum + text.length, 0);
  assert.ok(total > STREAM_TAIL_CHARS, '用例本身必须超过外围上限');
  assert.ok(result.stdout.length <= 8 * 1024, '最终回包仍是最多 8 KiB 的尾巴');
  assert.match(result.stdout, /TAIL-MARKER$/u);
  assert.equal(result.outputTruncated, true);
  assert.equal(result.outputOmittedChars, total - 8 * 1024, '省略计数从回包尾巴算起，明确可核对');
  assert.equal(
    result.outputStreamRetainedChars,
    STREAM_TAIL_CHARS,
    '外围真正保存的只有 64 KiB 尾巴（无界 += 变异会在这里变成输出总量）',
  );

  // 实时语义不变：每一块都原样交给了 output（串口面板能看到完整流）。
  assert.equal(output.length, seen.length);
  assert.equal(output.join(''), seen.join(''));
});

test('F3 probe: small streamed output is not marked truncated and fields split across chunks still parse', async () => {
  const parts = ['Chip is ESP', '32-S3\nMAC: aa:bb', ':cc:dd:ee:ff\nFlash ', 'size: 8MB'];
  const runner = async (_command, _args, options) => {
    for (const part of parts) options.onStdout(part);
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  const { tool, output } = harness(runner);

  const result = await tool.execute({ action: 'probe', portPath: 'COM7', devSessionId: 'session-1' }, { scope: SCOPE });

  assert.equal(result.ok, true);
  assert.equal(result.chip, 'ESP32-S3', '跨 chunk 的行拼接后才能匹配');
  assert.equal(result.mac, 'aa:bb:cc:dd:ee:ff');
  assert.equal(result.flashSize, '8MB');
  assert.equal(result.stdout, parts.join(''), '小输出逐字节回填，不截断');
  assert.equal(result.outputTruncated, false);
  assert.equal('outputOmittedChars' in result, false, '没有省略时不新增字段');
  assert.deepEqual(output, parts, '实时 output 的块边界保持原样');
});

test('F3 flash: a runner returning static output still gets the bounded tail and omitted count', async () => {
  const staticStdout = `${'start'.repeat(5000)}${'END'}`; // 25 KB > 8 KiB
  const runner = async (_command, args) => {
    if (args.includes('chip_id') || args.includes('flash_id')) {
      return { exitCode: 0, stdout: 'Chip is ESP32-S3\nFlash size: 4MB\n', stderr: '' };
    }
    return { exitCode: 0, stdout: staticStdout, stderr: '' };
  };
  const { tool } = harness(runner);

  const result = await tool.execute({
    action: 'flash',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    portPath: 'COM7',
  }, { scope: SCOPE });

  assert.equal(result.ok, true);
  assert.ok(result.stdout.length <= 8 * 1024);
  assert.match(result.stdout, /END$/u);
  assert.equal(result.outputTruncated, true);
  assert.equal(result.outputOmittedChars, staticStdout.length - 8 * 1024);
});

test('F2 flash tool: a cancel that arrives before writing stops at the safe point without spawning esptool', async () => {
  const calls = [];
  const runner = async (...args) => {
    calls.push(args);
    return { exitCode: 0, stdout: 'should not run', stderr: '' };
  };
  const { tool } = harness(runner);

  const result = await tool.execute({
    action: 'flash',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    portPath: 'COM7',
  }, {
    operationId: 'op-flash-safe-point',
    cancelRequested: () => true,
    scope: SCOPE,
  });

  assert.equal(result.ok, false);
  assert.equal(result.cancelled, true);
  assert.equal(result.error.code, 'session/aborted');
  assert.equal(result.error.details.operationId, 'op-flash-safe-point');
  assert.equal(calls.length, 0, '写之前取消 = 一次 esptool 都不启动');
});
