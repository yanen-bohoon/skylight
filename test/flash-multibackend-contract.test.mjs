import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FLASH_BACKEND_ACTIONS,
  FLASH_BACKEND_CAPABILITIES,
  FLASH_BACKEND_DEFAULTS,
  FLASH_BACKEND_FORMATS,
  FLASH_BACKEND_IDS,
  FLASH_BACKEND_OUTPUT_LIMIT_CHARS,
  FLASH_BACKEND_REQUEST_FIELDS,
  FLASH_BACKEND_RESET_TYPES,
  FLASH_CAPABILITY_ACTIONS,
  FLASH_EXECUTION_PHASES,
  FLASH_MUTATING_ACTIONS,
  FLASH_TRANSPORT_IDS,
  assertFlashBackend,
  boundFlashBackendOutput,
  createFlashBackendRegistry,
  flashBackendNotExecuted,
  flashBackendOutcomeOf,
  flashBackendProblem,
  flashExecutionPhaseOf,
  normalizeFlashBackendRequest,
  normalizeFlashBackendResult,
} from '../host/flash-backend-contract.js';

const SHA = 'a'.repeat(64);

test('多后端契约：能力表冻结，openocd 声明 SWD、openocd-jtag 声明 JTAG，esptool 声明 serial/BIN+ELF', () => {
  assert.deepEqual([...FLASH_BACKEND_IDS], ['esptool', 'openocd', 'openocd-jtag']);
  assert.deepEqual([...FLASH_TRANSPORT_IDS], ['serial', 'swd', 'jtag']);
  assert.deepEqual([...FLASH_BACKEND_ACTIONS], ['probe', 'plan', 'flash', 'erase', 'reset']);
  assert.deepEqual([...FLASH_MUTATING_ACTIONS], ['probe', 'flash', 'erase', 'reset']);
  assert.deepEqual([...FLASH_CAPABILITY_ACTIONS], ['probe', 'plan', 'flash', 'erase', 'reset', 'history']);
  assert.deepEqual([...FLASH_BACKEND_FORMATS], ['bin', 'elf']);
  assert.deepEqual([...FLASH_BACKEND_RESET_TYPES], ['run', 'halt', 'init']);
  assert.equal(FLASH_BACKEND_OUTPUT_LIMIT_CHARS, 8 * 1024);
  assert.deepEqual(FLASH_BACKEND_DEFAULTS, {
    verify: true,
    timeoutMs: 60000,
    format: 'auto',
    resetType: 'run',
  });

  const esptool = FLASH_BACKEND_CAPABILITIES.esptool;
  const openocd = FLASH_BACKEND_CAPABILITIES.openocd;
  const openocdJtag = FLASH_BACKEND_CAPABILITIES['openocd-jtag'];
  assert.equal(Object.isFrozen(FLASH_BACKEND_CAPABILITIES), true);
  assert.equal(Object.isFrozen(openocd), true);
  assert.equal(Object.isFrozen(openocd.actions), true);
  assert.equal(Object.isFrozen(openocd.formats), true);
  assert.equal(esptool.transport, 'serial');
  assert.deepEqual([...esptool.formats], ['bin', 'elf']);
  assert.equal(openocd.transport, 'swd');
  assert.deepEqual([...openocd.formats], ['bin']);
  assert.deepEqual([...openocd.actions], [...FLASH_BACKEND_ACTIONS]);
  assert.equal(openocd.eraseNeedsRange, true);
  assert.equal(openocdJtag.transport, 'jtag');
  assert.equal(openocdJtag.targetBinding, 'probe-serial+target');
  assert.deepEqual([...openocdJtag.formats], ['bin']);
  assert.equal(openocdJtag.eraseNeedsRange, true);
  for (const field of ['action', 'backend', 'transport', 'firmwarePath', 'offset', 'size', 'format', 'dryRun', 'sha256', 'expectedSha256', 'sourceElfSha256', 'expectedChip', 'verify', 'timeoutMs', 'devSessionId', 'probeSerial', 'expectedSerial', 'resetType']) {
    assert.equal(FLASH_BACKEND_REQUEST_FIELDS.includes(field), true, `request field ${field}`);
  }
});

test('多后端契约：请求归一化默认值、别名与逐字段校验', () => {
  const plan = normalizeFlashBackendRequest({
    action: 'plan',
    firmwarePath: ' C:\\fw\\app.bin ',
    offset: 0x10000,
    sha256: SHA.toUpperCase(),
    expectedSerial: ' AA:BB:CC:DD:EE:FF ',
  });
  assert.equal(plan.ok, true, JSON.stringify(plan));
  assert.deepEqual(plan.value, {
    action: 'plan',
    backend: null,
    transport: null,
    firmwarePath: 'C:\\fw\\app.bin',
    offset: '0x10000',
    size: null,
    format: 'auto',
    dryRun: false,
    sha256: SHA,
    expectedSha256: null,
    sourceElfSha256: null,
    expectedChip: null,
    verify: true,
    timeoutMs: 60000,
    devSessionId: null,
    probeSerial: 'AA:BB:CC:DD:EE:FF',
    expectedSerial: 'AA:BB:CC:DD:EE:FF',
    resetType: 'run',
  });
  const again = normalizeFlashBackendRequest(plan.value);
  assert.equal(again.ok, true, '归一化结果必须幂等');
  assert.deepEqual(again.value, plan.value);

  const erase = normalizeFlashBackendRequest({
    action: 'erase',
    backend: 'openocd',
    transport: 'swd',
    offset: '0x0',
    size: '4KB',
    probeSerial: 'aa:bb:cc:dd:ee:ff',
    expectedSerial: 'AA:BB:CC:DD:EE:FF',
  });
  assert.equal(erase.ok, true, JSON.stringify(erase));
  assert.equal(erase.value.size, 4096);
  assert.equal(erase.value.offset, '0x0');
  assert.equal(erase.value.probeSerial, 'aa:bb:cc:dd:ee:ff');
  assert.equal(erase.value.expectedSerial, 'aa:bb:cc:dd:ee:ff');

  const elven = normalizeFlashBackendRequest({
    action: 'plan',
    firmwarePath: 'app.elf',
    format: 'elf',
    dryRun: true,
  });
  assert.equal(elven.ok, true, JSON.stringify(elven));
  assert.equal(elven.value.offset, null);

  const dryRunProbe = normalizeFlashBackendRequest({ action: 'probe', dryRun: true });
  assert.equal(dryRunProbe.ok, false, 'dryRun 转 plan 后仍须显式 firmwarePath/offset');
  assert.match(dryRunProbe.message, /require firmwarePath/);

  const invalid = [
    [null, /must be an object/],
    [[], /must be an object/],
    [{}, /action must be one of/],
    [{ action: 'history', unknownField: 1 }, /unknown request field/],
    [{ action: 'probe', scope: { level: 'project' } }, /scope\/session fields/],
    [{ action: 'probe', sessionId: 's1' }, /scope\/session fields/],
    [{ action: 'probe', backend: '' }, /backend must be a non-empty/],
    [{ action: 'probe', backend: 'Bad Id' }, /backend must be a non-empty/],
    [{ action: 'probe', transport: 'usb' }, /transport must be one of/],
    [{ action: 'probe', firmwarePath: 7 }, /firmwarePath must be a non-empty/],
    [{ action: 'plan', offset: '0x0' }, /require firmwarePath/],
    [{ action: 'plan', firmwarePath: 'a.bin' }, /explicit offset/],
    [{ action: 'plan', firmwarePath: 'a.bin', offset: 'nope' }, /offset must be a hex/],
    [{ action: 'flash', firmwarePath: 'a.bin' }, /explicit offset/],
    [{ action: 'plan', firmwarePath: 'a.elf', format: 'elf', offset: '0x0' }, /offset must not be provided for ELF/],
    [{ action: 'plan', firmwarePath: 'a.bin', offset: '0x0', format: 'hex' }, /format must be one of/],
    [{ action: 'plan', firmwarePath: 'a.bin', offset: '0x0', size: 0 }, /size must be a positive/],
    [{ action: 'plan', firmwarePath: 'a.bin', offset: '0x0', dryRun: 'yes' }, /dryRun must be a boolean/],
    [{ action: 'plan', firmwarePath: 'a.bin', offset: '0x0', sha256: 'zz' }, /sha256 must be a 64-character/],
    [{ action: 'plan', firmwarePath: 'a.bin', offset: '0x0', expectedSha256: 42 }, /expectedSha256 must be a string/],
    [{ action: 'plan', firmwarePath: 'a.bin', offset: '0x0', sha256: SHA, expectedSha256: 'b'.repeat(64) }, /must match/],
    [{ action: 'plan', firmwarePath: 'a.bin', offset: '0x0', sourceElfSha256: 'zz' }, /sourceElfSha256 must be a 64-character/],
    [{ action: 'plan', firmwarePath: 'a.bin', offset: '0x0', expectedChip: '' }, /expectedChip must be a non-empty/],
    [{ action: 'plan', firmwarePath: 'a.bin', offset: '0x0', verify: 'false' }, /verify must be a boolean/],
    [{ action: 'plan', firmwarePath: 'a.bin', offset: '0x0', timeoutMs: 0 }, /timeoutMs must be a positive/],
    [{ action: 'plan', firmwarePath: 'a.bin', offset: '0x0', devSessionId: '' }, /devSessionId must be a non-empty/],
    [{ action: 'plan', firmwarePath: 'a.bin', offset: '0x0', probeSerial: 'A', expectedSerial: 'B' }, /must match/],
    [{ action: 'reset', resetType: 'power' }, /resetType must be one of/],
  ];
  for (const [input, pattern] of invalid) {
    const parsed = normalizeFlashBackendRequest(input);
    assert.equal(parsed.ok, false, `应拒绝 ${JSON.stringify(input)}`);
    assert.match(parsed.message, pattern, `错误文案 ${JSON.stringify(input)}`);
  }
});

test('多后端契约：后端描述校验与注册表只按显式 backend/transport 选择', () => {
  const openocd = {
    id: 'openocd',
    transport: 'swd',
    capabilities: {
      id: 'openocd',
      transport: 'swd',
      actions: ['probe', 'plan', 'flash', 'erase', 'reset'],
      formats: ['bin'],
    },
    execute: async () => ({ ok: true }),
  };
  const esptool = {
    id: 'esptool',
    transport: 'serial',
    capabilities: {
      id: 'esptool',
      transport: 'serial',
      actions: ['probe', 'plan', 'flash', 'erase', 'reset'],
      formats: ['bin', 'elf'],
    },
    execute: async () => ({ ok: true }),
  };
  const openocdJtag = {
    ...openocd,
    id: 'openocd-jtag',
    transport: 'jtag',
    capabilities: { ...openocd.capabilities, id: 'openocd-jtag', transport: 'jtag' },
  };
  assert.equal(flashBackendProblem(openocd), null);
  assert.equal(flashBackendProblem(esptool), null);
  assert.equal(flashBackendProblem(openocdJtag), null);
  assert.equal(assertFlashBackend(openocd), openocd);
  assert.match(String(flashBackendProblem(null)), /must be an object/);
  assert.match(String(flashBackendProblem({ ...openocd, transport: 'serial' })), /transport/);
  assert.match(String(flashBackendProblem({
    ...openocd,
    capabilities: { ...openocd.capabilities, transport: 'serial' },
  })), /capabilities\.transport must match/);
  assert.match(String(flashBackendProblem({
    ...openocd,
    capabilities: { actions: openocd.capabilities.actions, formats: openocd.capabilities.formats },
    transport: 'serial',
  })), /must use transport swd/);
  assert.match(String(flashBackendProblem({ ...openocd, execute: null })), /execute must be a function/);
  assert.match(String(flashBackendProblem({
    ...openocd,
    capabilities: { ...openocd.capabilities, actions: ['flash', 'flash'] },
  })), /duplicates/);
  assert.match(String(flashBackendProblem({
    ...openocd,
    capabilities: { ...openocd.capabilities, actions: ['history'] },
  })), /unsupported action/);
  assert.match(String(flashBackendProblem({
    ...openocd,
    capabilities: { ...openocd.capabilities, formats: ['hex'] },
  })), /unsupported format/);
  assert.throws(() => assertFlashBackend({ ...openocd, transport: 'serial' }), TypeError);

  const registry = createFlashBackendRegistry([openocd, esptool, openocdJtag]);
  assert.deepEqual(registry.list().map((entry) => entry.id), ['openocd', 'esptool', 'openocd-jtag']);
  assert.equal(registry.resolve({ backend: 'openocd' }).backend, openocd);
  assert.equal(registry.resolve({ transport: 'serial' }).backend, esptool);
  assert.equal(registry.resolve({ transport: 'jtag' }).backend, openocdJtag);
  assert.equal(registry.resolve({ backend: 'openocd-jtag', transport: 'swd' }).error.details.reason, 'backend-transport-mismatch');
  const mismatch = registry.resolve({ backend: 'openocd', transport: 'serial' });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error.code, 'flash/invalid-plan');
  assert.equal(mismatch.error.details.reason, 'backend-transport-mismatch');
  const missing = registry.resolve({ backend: 'missing' });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'flash/unsupported');
  assert.equal(missing.error.details.reason, 'backend-unavailable');
  const ambiguous = registry.resolve({});
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.error.details.reason, 'backend-ambiguous');
  const missingTransport = registry.resolve({ transport: 'sdio' });
  assert.equal(missingTransport.ok, false);
  assert.equal(missingTransport.error.code, 'session/validation-failed');
  assert.throws(() => registry.register(openocd), /already registered/);

  const single = createFlashBackendRegistry([openocd]);
  assert.equal(single.resolve().backend, openocd);
  const empty = createFlashBackendRegistry();
  const none = empty.resolve();
  assert.equal(none.ok, false);
  assert.equal(none.error.code, 'flash/unsupported');
  assert.equal(none.error.details.reason, 'backend-unavailable');

  const custom = {
    id: 'custom-swd',
    transport: 'swd',
    capabilities: { actions: ['plan'], formats: ['bin'] },
    execute: async () => ({ ok: true }),
  };
  const sameTransport = createFlashBackendRegistry([openocd, custom]);
  const ambiguousTransport = sameTransport.resolve({ transport: 'swd' });
  assert.equal(ambiguousTransport.ok, false);
  assert.equal(ambiguousTransport.error.details.reason, 'backend-ambiguous');
  assert.deepEqual(ambiguousTransport.error.details.backends, ['openocd', 'custom-swd']);
});

test('多后端契约：四轴结论、结果归一化与有界输出边界', () => {
  assert.equal(flashBackendOutcomeOf({ executed: false, exitCode: 0, verification: 'passed', device: 'online' }), 'not-executed');
  assert.equal(flashBackendOutcomeOf({ executed: true, exitCode: 0, verification: 'passed', device: 'unverified' }), 'unknown');
  assert.equal(flashBackendOutcomeOf({ executed: true, exitCode: null, verification: 'passed', device: 'online' }), 'unknown');
  assert.equal(flashBackendOutcomeOf({ executed: true, exitCode: 1, verification: 'skipped', device: 'online' }), 'failed');
  assert.equal(flashBackendOutcomeOf({ executed: true, exitCode: 0, verification: 'failed', device: 'online' }), 'failed');
  assert.equal(flashBackendOutcomeOf({ executed: true, exitCode: 0, verification: 'unknown', device: 'online' }), 'unknown');
  assert.equal(flashBackendOutcomeOf({ executed: true, exitCode: 0, verification: 'skipped', device: 'online' }), 'succeeded');
  assert.equal(flashBackendOutcomeOf({ executed: true, exitCode: 0, verification: 'passed', device: 'online' }), 'succeeded');
  assert.equal(flashBackendOutcomeOf({ executed: true, exitCode: 0, verification: 'unknown', device: 'unverified' }), 'unknown');
  assert.equal(flashBackendOutcomeOf({ executed: true, exitCode: 0, verification: 'passed', device: 'migrated' }), 'succeeded');

  const denied = flashBackendNotExecuted('flash/invalid-plan', 'bad plan', { reason: 'bad' });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'flash/invalid-plan');
  assert.deepEqual(denied.error.details, { reason: 'bad' });
  assert.equal(denied.executed, false);
  assert.equal(denied.processesStarted, 0);
  assert.equal(denied.outcome, 'not-executed');
  assert.equal(denied.verification, 'skipped');
  assert.equal(denied.exitCode, null);
  assert.deepEqual(denied.retry, { auto: false });

  const normalized = normalizeFlashBackendResult({
    ok: true,
    stdout: 'x',
    retry: { auto: true },
    verification: 'not-a-verification',
  }, { backend: 'openocd', transport: 'swd', action: 'probe' });
  assert.equal(normalized.backend, 'openocd');
  assert.equal(normalized.transport, 'swd');
  assert.equal(normalized.action, 'probe');
  assert.equal(normalized.executed, false);
  assert.equal(normalized.verification, 'skipped');
  assert.equal(normalized.processesStarted, 0);
  assert.equal(normalized.outcome, 'not-executed');
  assert.deepEqual(normalized.retry, { auto: false });

  const unknownVerification = normalizeFlashBackendResult({
    ok: true,
    executed: true,
    exitCode: 0,
    verification: 'unknown',
    device: 'online',
    outcome: 'succeeded',
  }, { backend: 'openocd', transport: 'swd', action: 'flash' });
  assert.equal(unknownVerification.verification, 'unknown');
  assert.equal(unknownVerification.outcome, 'unknown', '请求校验但无本次证据时不得伪装成功');

  const cleanupFailed = normalizeFlashBackendResult({
    ok: true,
    executed: true,
    exitCode: 0,
    verification: 'passed',
    device: 'online',
    outcome: 'succeeded',
    cleanup: { ok: false, reason: 'close-failed', adapterClosed: false, targetStateUnknown: true },
  }, { backend: 'openocd', transport: 'swd', action: 'flash' });
  assert.equal(cleanupFailed.outcome, 'unknown', '清理失败不得保留 succeeded');

  const invalidResult = normalizeFlashBackendResult(null, { backend: 'openocd', transport: 'swd', action: 'flash' });
  assert.equal(invalidResult.ok, false);
  assert.equal(invalidResult.error.code, 'flash/outcome-unknown');

  const bounded = boundFlashBackendOutput({
    stdout: 's'.repeat(100),
    stderr: 'e'.repeat(100),
  }, 10);
  assert.equal(bounded.stdout, 'ssssssssss');
  assert.equal(bounded.stderr, 'eeeeeeeeee');
  assert.equal(bounded.outputTruncated, true);
  assert.equal(bounded.outputOmittedChars, 180);
  const prior = boundFlashBackendOutput({
    stdout: 'tiny',
    stderr: '',
    outputTruncated: true,
    outputOmittedChars: 40,
  }, 10);
  assert.equal(prior.stdout, 'tiny');
  assert.equal(prior.outputTruncated, true);
  assert.equal(prior.outputOmittedChars, 40);
  const untouched = boundFlashBackendOutput({ ok: true, action: 'plan' }, 10);
  assert.deepEqual(untouched, { ok: true, action: 'plan' });
});

test('多后端契约：执行阶段分类区分提交前/仅打开/变更已提交/阶段不明，归一化保守保留未知结局与清理证据', () => {
  assert.deepEqual([...FLASH_EXECUTION_PHASES], ['pre-submit', 'open-only', 'committed', 'phase-unknown']);
  const denied = flashBackendNotExecuted('flash/invalid-plan', 'bad plan');
  assert.equal(denied.executionPhase, 'pre-submit');
  assert.equal(denied.submitted, false);
  assert.equal(flashExecutionPhaseOf({ executed: false, processesStarted: 0 }), 'pre-submit');
  assert.equal(flashExecutionPhaseOf({ executed: false, processesStarted: 1 }), 'open-only');
  assert.equal(flashExecutionPhaseOf({ executed: true }), 'committed');
  assert.equal(flashExecutionPhaseOf({ submitted: true }), 'committed');
  assert.equal(flashExecutionPhaseOf({ executionPhase: 'phase-unknown', executed: false }), 'phase-unknown');

  const phaseUnknown = normalizeFlashBackendResult({
    ok: false,
    error: { code: 'device/outcome-unknown', message: 'phase unknown', details: { reason: 'execution-phase-unknown' } },
    executed: false,
    exitCode: null,
    verification: 'unknown',
    outcome: 'not-executed',
    submitted: null,
    processesStarted: 1,
    cleanup: { ok: true, adapterClosed: true, targetStateUnknown: false },
    executionPhase: 'phase-unknown',
    retry: { auto: true },
  }, { backend: 'openocd', transport: 'swd', action: 'flash' });
  assert.equal(phaseUnknown.executionPhase, 'phase-unknown');
  assert.equal(phaseUnknown.executed, true, '阶段不明不得被归一化成未执行');
  assert.equal(phaseUnknown.submitted, null);
  assert.equal(phaseUnknown.outcome, 'unknown');
  assert.deepEqual(phaseUnknown.retry, { auto: false });
  assert.deepEqual(phaseUnknown.cleanup, { ok: true, adapterClosed: true, targetStateUnknown: false });

  const committed = normalizeFlashBackendResult({
    ok: false,
    executed: false,
    outcome: 'not-executed',
    verification: 'skipped',
    cleanup: { ok: false, reason: 'close-failed', adapterClosed: false, targetStateUnknown: true },
    executionPhase: 'committed',
  }, { backend: 'openocd', transport: 'swd', action: 'flash' });
  assert.equal(committed.executionPhase, 'committed');
  assert.equal(committed.executed, true, '已提交变更必须保留 executed:true');
  assert.equal(committed.submitted, true);
  assert.notEqual(committed.outcome, 'not-executed');
  assert.equal(committed.outcome, 'unknown');
  assert.equal(committed.device, 'unverified');
  assert.deepEqual(committed.cleanup, { ok: false, reason: 'close-failed', adapterClosed: false, targetStateUnknown: true });

  const openOnly = normalizeFlashBackendResult({
    ok: false,
    error: { code: 'device/probe-identity-mismatch', message: 'binding failed' },
    executed: false,
    outcome: 'not-executed',
    processesStarted: 1,
    cleanup: { ok: true, adapterClosed: true, targetStateUnknown: false },
    executionPhase: 'open-only',
  }, { backend: 'openocd', transport: 'swd', action: 'flash' });
  assert.equal(openOnly.executionPhase, 'open-only');
  assert.equal(openOnly.executed, false);
  assert.equal(openOnly.submitted, false);
  assert.equal(openOnly.outcome, 'not-executed');
  assert.deepEqual(openOnly.cleanup, { ok: true, adapterClosed: true, targetStateUnknown: false });
});
