import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFlashCapability } from '../host/flash-capability.js';
import { createFlashRecordStore } from '../host/flash-records.js';

const SCOPE = Object.freeze({ level: 'project', projectKey: 'proj-flash-capability' });
const FW_PATH = 'secret/host/path/fw.bin';

function makeBackend({
  id = 'openocd',
  transport = 'swd',
  actions = ['probe', 'plan', 'flash', 'erase', 'reset'],
  formats = ['bin'],
  execute = null,
  calls = null,
} = {}) {
  const recorded = calls ?? [];
  return {
    id,
    transport,
    capabilities: {
      id,
      transport,
      actions: [...actions],
      formats: [...formats],
    },
    execute: async (request, context) => {
      recorded.push({ request, context });
      if (typeof execute === 'function') return execute(request, context);
      return {
        ok: true,
        action: request.action,
        executed: false,
        exitCode: null,
        verification: 'skipped',
        outcome: 'not-executed',
        retry: { auto: false },
      };
    },
  };
}

function allowHardware() {
  return async (request, options) => {
    const finalResult = options.finalSubmit({ ok: true });
    return { ok: true, finalResult };
  };
}

const PLAN_ARGS = Object.freeze({ action: 'plan', firmwarePath: FW_PATH, offset: '0x10000' });
const EXEC_PLAN = Object.freeze({ scope: SCOPE, beforeHardware: allowHardware() });

test('Flash 能力：多后端按 backend/transport 选择，缺省有歧义即拒绝且不猜', async () => {
  const openocdCalls = [];
  const esptoolCalls = [];
  const capability = createFlashCapability({
    backends: [
      makeBackend({ id: 'openocd', transport: 'swd', formats: ['bin'], calls: openocdCalls }),
      makeBackend({ id: 'esptool', transport: 'serial', formats: ['bin', 'elf'], calls: esptoolCalls }),
    ],
  });
  assert.deepEqual(capability.backendIds(), ['openocd', 'esptool']);
  const descriptors = capability.capabilities();
  assert.deepEqual(descriptors.map((entry) => entry.id), ['openocd', 'esptool']);
  assert.equal(descriptors[0].capabilities.eraseNeedsRange, true);
  assert.equal(descriptors[1].transport, 'serial');

  const byBackend = await capability.execute({ ...PLAN_ARGS, backend: 'openocd' }, EXEC_PLAN);
  assert.equal(byBackend.ok, true, JSON.stringify(byBackend));
  assert.equal(byBackend.backend, 'openocd');
  assert.equal(byBackend.transport, 'swd');
  assert.equal(openocdCalls.length, 1);
  assert.equal(esptoolCalls.length, 0);

  const byTransport = await capability.execute({ ...PLAN_ARGS, transport: 'serial' }, EXEC_PLAN);
  assert.equal(byTransport.ok, true, JSON.stringify(byTransport));
  assert.equal(byTransport.backend, 'esptool');
  assert.equal(byTransport.transport, 'serial');
  assert.equal(esptoolCalls.length, 1);
  assert.equal(openocdCalls.length, 1);

  const ambiguous = await capability.execute(PLAN_ARGS, EXEC_PLAN);
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.error.code, 'flash/unsupported');
  assert.equal(ambiguous.error.details.reason, 'backend-ambiguous');
  assert.equal(openocdCalls.length, 1);
  assert.equal(esptoolCalls.length, 1);

  const missing = await capability.execute({ ...PLAN_ARGS, backend: 'missing' }, EXEC_PLAN);
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'flash/unsupported');
  assert.equal(missing.error.details.reason, 'backend-unavailable');

  const mixed = await capability.execute({ ...PLAN_ARGS, backend: 'openocd', transport: 'serial' }, EXEC_PLAN);
  assert.equal(mixed.ok, false);
  assert.equal(mixed.error.code, 'flash/invalid-plan');
  assert.equal(mixed.error.details.reason, 'backend-transport-mismatch');

  const planOnlyCalls = [];
  const planOnly = createFlashCapability({
    backends: [makeBackend({ id: 'plan-only', transport: 'swd', actions: ['plan'], formats: ['bin'], calls: planOnlyCalls })],
  });
  const unsupportedAction = await planOnly.execute({
    action: 'flash',
    firmwarePath: FW_PATH,
    offset: '0x10000',
  }, EXEC_PLAN);
  assert.equal(unsupportedAction.ok, false);
  assert.equal(unsupportedAction.error.code, 'flash/unsupported');
  assert.equal(unsupportedAction.error.details.reason, 'action-unsupported');
  assert.deepEqual(unsupportedAction.error.details.supportedActions, ['plan']);
  assert.equal(planOnlyCalls.length, 0);

  const formatUnsupported = await planOnly.execute({
    action: 'plan',
    firmwarePath: FW_PATH,
    format: 'elf',
  }, EXEC_PLAN);
  assert.equal(formatUnsupported.ok, false);
  assert.equal(formatUnsupported.error.code, 'flash/unsupported');
  assert.equal(formatUnsupported.error.details.reason, 'format-unsupported');
  assert.deepEqual(formatUnsupported.error.details.supportedFormats, ['bin']);
  assert.equal(planOnlyCalls.length, 0);
});

test('Flash 能力：项目作用域/活体回调 fail-closed、dryRun 转 plan 与单飞 busy', async () => {
  const calls = [];
  const capability = createFlashCapability({
    backends: [makeBackend({ calls })],
  });

  const noScope = await capability.execute(PLAN_ARGS, { beforeHardware: allowHardware() });
  assert.equal(noScope.ok, false);
  assert.equal(noScope.error.code, 'session/scope-required');
  assert.equal(noScope.error.details.reason, 'scope-required');
  assert.equal(calls.length, 0);

  const globalScope = await capability.execute(PLAN_ARGS, {
    scope: { level: 'global' },
    beforeHardware: allowHardware(),
  });
  assert.equal(globalScope.ok, false);
  assert.equal(globalScope.error.code, 'session/scope-required');
  assert.equal(calls.length, 0);

  const noAuth = await capability.execute(PLAN_ARGS, { scope: SCOPE });
  assert.equal(noAuth.ok, false);
  assert.equal(noAuth.error.code, 'session/scope-required');
  assert.equal(noAuth.error.details.reason, 'grant-source-unavailable');
  assert.equal(noAuth.executed, false);
  assert.equal(calls.length, 0);

  const directAuth = async () => ({ ok: true });
  const viaAlias = await capability.execute(PLAN_ARGS, { scope: SCOPE, beforeHardware: directAuth });
  assert.equal(viaAlias.ok, true, JSON.stringify(viaAlias));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].context.beforeHardware, directAuth);
  assert.equal(calls[0].context.scope.projectKey, SCOPE.projectKey);
  assert.deepEqual(viaAlias.retry, { auto: false });

  const dryRun = await capability.execute({
    action: 'flash',
    firmwarePath: FW_PATH,
    offset: '0x10000',
    dryRun: true,
  }, EXEC_PLAN);
  assert.equal(dryRun.ok, true, JSON.stringify(dryRun));
  assert.equal(dryRun.action, 'plan');
  assert.equal(dryRun.executed, false);
  assert.equal(dryRun.outcome, 'not-executed');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].request.action, 'plan');
  assert.equal(calls[1].request.dryRun, true);

  let release;
  let started;
  const startedPromise = new Promise((resolve) => { started = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const slowCalls = [];
  const slow = createFlashCapability({
    backends: [makeBackend({
      calls: slowCalls,
      execute: async (request) => {
        started();
        await gate;
        return {
          ok: true,
          action: request.action,
          executed: false,
          outcome: 'not-executed',
          retry: { auto: false },
        };
      },
    })],
  });
  const first = slow.execute(PLAN_ARGS, EXEC_PLAN);
  await startedPromise;
  const second = await slow.execute(PLAN_ARGS, EXEC_PLAN);
  assert.equal(second.ok, false);
  assert.equal(second.error.code, 'flash/port-busy');
  assert.equal(second.executed, false);
  assert.equal(second.outcome, 'not-executed');
  assert.deepEqual(second.retry, { auto: false });
  assert.equal(slowCalls.length, 1, '在途期间第二笔不得进入后端');
  release();
  const firstResult = await first;
  assert.equal(firstResult.ok, true, JSON.stringify(firstResult));
  const third = await slow.execute(PLAN_ARGS, EXEC_PLAN);
  assert.equal(third.ok, true, '首笔完成后单飞位必须释放');
  assert.equal(slowCalls.length, 2);
});

test('Flash 能力：结果归一化覆盖后端口径/异常值，输出边界 8 KiB 且有省略计数', async () => {
  const capability = createFlashCapability({
    backends: [makeBackend({
      execute: async () => ({
        ok: true,
        action: 'probe',
        backend: 'bogus',
        transport: 'bogus',
        executed: true,
        exitCode: 0,
        verification: 'weird',
        device: 'online',
        stdout: 'a'.repeat(9000),
        stderr: 'b'.repeat(9000),
        outputTruncated: true,
        outputOmittedChars: 10,
        retry: { auto: true },
      }),
    })],
  });
  const result = await capability.execute({ action: 'probe' }, EXEC_PLAN);
  assert.equal(result.ok, true);
  assert.equal(result.backend, 'openocd');
  assert.equal(result.transport, 'swd');
  assert.equal(result.verification, 'unknown');
  assert.equal(result.outcome, 'unknown');
  assert.equal(result.executed, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.device, 'online');
  assert.deepEqual(result.retry, { auto: false });
  assert.equal(result.stdout.length, 8 * 1024);
  assert.equal(result.stderr.length, 8 * 1024);
  assert.equal(result.stdout, 'a'.repeat(8 * 1024));
  assert.equal(result.stderr, 'b'.repeat(8 * 1024));
  assert.equal(result.outputTruncated, true);
  assert.equal(result.outputOmittedChars, 10 + 808 * 2);

  const throwing = createFlashCapability({
    backends: [makeBackend({
      execute: async () => { throw new Error('adapter exploded'); },
    })],
  });
  const thrown = await throwing.execute({ action: 'probe' }, EXEC_PLAN);
  assert.equal(thrown.ok, false);
  assert.equal(thrown.error.code, 'flash/write-failed');
  assert.equal(thrown.error.details.reason, 'backend-threw');
  assert.equal(thrown.executed, false);
  assert.equal(thrown.outcome, 'not-executed');
  assert.deepEqual(thrown.retry, { auto: false });
});

test('Flash 能力：flash 记录只写白名单字段并可 history 按项目隔离回读', async () => {
  const fingerprint = {
    format: 'bin',
    sourceElfSha256: null,
    sourceElfSize: null,
    imageSha256: 'c'.repeat(64),
    imageSize: 123,
    offset: '0x10000',
    partition: null,
    chip: null,
    flashParams: null,
    mapping: null,
    chipObserved: null,
  };
  const calls = [];
  const backend = makeBackend({
    calls,
    execute: async (request) => ({
      ok: true,
      action: 'flash',
      executed: true,
      exitCode: 0,
      verification: 'passed',
      device: 'online',
      deviceId: 'esp32s3:AA:BB:CC:DD:EE:FF',
      offset: '0x10000',
      fingerprint,
      plan: { offset: '0x10000' },
      stdout: 'programmed',
      stderr: '',
      retry: { auto: true },
    }),
  });
  let clock = 1_800_000_000_000;
  const now = () => {
    clock += 10;
    return clock;
  };
  const records = createFlashRecordStore();
  const capability = createFlashCapability({
    backends: [backend],
    records,
    now,
  });
  const flashed = await capability.execute({
    action: 'flash',
    firmwarePath: FW_PATH,
    offset: '0x10000',
  }, EXEC_PLAN);
  assert.equal(flashed.ok, true, JSON.stringify(flashed));
  assert.match(flashed.flashId, /^flash-[0-9a-f-]+$/);
  assert.equal(flashed.submitted, true);
  assert.deepEqual(flashed.fingerprint, fingerprint);
  assert.deepEqual(flashed.retry, { auto: false });
  assert.equal(calls.length, 1);

  const history = await capability.execute({ action: 'history' }, { scope: SCOPE });
  assert.equal(history.ok, true, JSON.stringify(history));
  assert.equal(history.action, 'history');
  assert.equal(history.total, 1);
  assert.equal(history.truncated, false);
  assert.equal(history.records.length, 1);
  const record = history.records[0];
  assert.equal(record.flashId, flashed.flashId);
  assert.equal(record.sessionId, null);
  assert.deepEqual(record.deviceKey, {
    projectKey: SCOPE.projectKey,
    deviceId: 'esp32s3:AA:BB:CC:DD:EE:FF',
  });
  assert.equal(record.backend, 'openocd');
  assert.equal(record.transport, 'swd');
  assert.equal(record.firmware.imageSha256, 'c'.repeat(64));
  assert.equal(record.firmware.imageSize, 123);
  assert.equal(record.firmware.offset, '0x10000');
  assert.equal(record.firmware.flashId, flashed.flashId);
  assert.equal(record.offset, '0x10000');
  assert.equal(record.executed, true);
  assert.equal(record.exitCode, 0);
  assert.equal(record.verification, 'passed');
  assert.equal(record.deviceAfter, 'online');
  assert.equal(record.outcome, 'succeeded');
  assert.equal(record.submitted, true);
  assert.equal(record.submitted, flashed.submitted, '回包与历史从同一归一化结果取 submitted');
  assert.deepEqual(record.evidenceRefs, []);
  assert.equal(Number.isNaN(Date.parse(record.startedAt)), false);
  assert.equal(Number.isNaN(Date.parse(record.finishedAt)), false);
  const serialized = JSON.stringify(record);
  assert.equal(serialized.includes('secret/host/path'), false, '记录不得含宿主固件路径');
  assert.equal(Object.hasOwn(record, 'firmwarePath'), false);

  const otherProject = await capability.execute({ action: 'history' }, {
    scope: { level: 'project', projectKey: 'proj-other' },
  });
  assert.equal(otherProject.ok, true);
  assert.equal(otherProject.total, 0);
  assert.deepEqual(otherProject.records, []);

  const filtered = await capability.execute({ action: 'history', devSessionId: 'session-x' }, { scope: SCOPE });
  assert.equal(filtered.ok, true);
  assert.equal(filtered.total, 0);
  assert.equal(filtered.sessionId, 'session-x');
  assert.deepEqual(filtered.records, []);

  const listed = await capability.records().list({ projectKey: SCOPE.projectKey });
  assert.equal(listed.total, 1);
  assert.equal(listed.records[0].flashId, flashed.flashId);
});

test('Flash 能力：通用后端仅有 finalSubmit 回调调用而无阶段证据时归类 phase-unknown，不补造 online/进程数且禁止自动重试', async () => {
  let submits = 0;
  let execCalls = 0;
  const capability = createFlashCapability({
    backends: [makeBackend({
      execute: async (request, context) => {
        execCalls += 1;
        await context.beforeHardware(request, {
          finalSubmit: () => {
            submits += 1;
            return Promise.resolve({ ok: true });
          },
        });
        throw new Error('backend threw after submit');
      },
    })],
  });
  const result = await capability.execute({
    action: 'flash',
    firmwarePath: FW_PATH,
    offset: '0x10000',
  }, EXEC_PLAN);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'device/outcome-unknown');
  assert.equal(result.error.details.reason, 'post-submit-phase-unknown');
  assert.equal(result.error.details.submitted, null);
  assert.match(result.error.message, /禁止自动重试/);
  assert.equal(result.executed, true);
  assert.equal(result.submitted, null);
  assert.equal(result.executionPhase, 'phase-unknown');
  assert.equal(result.outcome, 'unknown');
  assert.equal(result.device, 'unverified', '不得凭回调次数补造在线设备');
  assert.equal(result.processesStarted, 0, '不得凭回调次数补造进程数');
  assert.deepEqual(result.retry, { auto: false });
  assert.equal(submits, 1, '回调调用事实必须保留');
  assert.equal(execCalls, 1, '禁止自动重试');
});

test('Flash 能力：通用后端 finalSubmit 抛错后归类阶段不明，保守保留未知结局与禁止重试', async () => {
  let execCalls = 0;
  const capability = createFlashCapability({
    backends: [makeBackend({
      execute: async (request, context) => {
        execCalls += 1;
        await context.beforeHardware(request, {
          finalSubmit: () => {
            throw new Error('submit launch failed');
          },
        });
      },
    })],
  });
  const result = await capability.execute({
    action: 'erase',
    offset: '0x0',
    size: '0x1000',
  }, EXEC_PLAN);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'device/outcome-unknown');
  assert.match(result.error.details.reason, /phase-unknown/);
  assert.equal(result.executed, true);
  assert.equal(result.executionPhase, 'phase-unknown');
  assert.equal(result.outcome, 'unknown');
  assert.deepEqual(result.retry, { auto: false });
  assert.equal(execCalls, 1, '阶段不明不得自动重试');
});
