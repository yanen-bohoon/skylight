import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEBUG_ACTIONS,
  DEBUG_FIVE_TOOL_ACTIONS,
} from '../host/debug-tools-contract.js';
import {
  DEBUG_LAUNCH_ATTACH_OPEN_FIELDS,
  DEBUG_LAUNCH_ATTACH_WARNING_CODES,
  compareDebugElfWithFirmware,
  debugFlashOutcomeSummary,
  debugLaunchAttachWarnings,
  normalizeDebugLaunchAttachRequest,
  normalizeFirmwareIdentity,
} from '../host/debug-launch-attach-contract.js';

const MAC = 'CC:68:C7:8D:B4:0C';
const DEVICE = `esp32s3:${MAC}`;
const PROBE = `usb-jtag:${MAC}`;
const ELF_SHA = 'a'.repeat(64);
const OTHER_SHA = 'b'.repeat(64);
const FW_SHA = 'c'.repeat(64);
const BUILD_ID = '0123456789abcdef';

const OPEN = Object.freeze({
  requestId: 'req-launch-1',
  deviceRef: DEVICE,
  probeRef: PROBE,
  profileRef: 'esp32s3',
  elfRef: 'app',
  onClose: 'leave',
});

const FLASH = Object.freeze({
  backend: 'openocd-jtag',
  firmwarePath: 'C:\\fw\\app.bin',
  offset: '0x10000',
  sha256: FW_SHA,
  expectedChip: 'esp32s3',
  verify: true,
  timeoutMs: 5000,
});

test('launch/attach contract: actions and tables are the single source', () => {
  assert.ok(DEBUG_ACTIONS.debug_session.includes('launch'));
  assert.ok(DEBUG_ACTIONS.debug_session.includes('attach'));
  assert.deepEqual(
    DEBUG_FIVE_TOOL_ACTIONS.debug_session.launch.required,
    ['requestId', 'deviceRef', 'probeRef', 'profileRef', 'elfRef'],
  );
  assert.equal(DEBUG_FIVE_TOOL_ACTIONS.debug_session.launch.allowed.includes('flash'), true);
  assert.equal(DEBUG_FIVE_TOOL_ACTIONS.debug_session.attach.allowed.includes('flash'), false);
  assert.equal(DEBUG_FIVE_TOOL_ACTIONS.debug_session.attach.authorization.grantAction, 'connect');
  assert.equal(DEBUG_FIVE_TOOL_ACTIONS.debug_session.attach.authorization.flashGrantAction, undefined);
  assert.equal(DEBUG_FIVE_TOOL_ACTIONS.debug_session.launch.authorization.flashGrantAction, 'flash');
  assert.equal(DEBUG_FIVE_TOOL_ACTIONS.debug_session.launch.authorization.flashImpact, 'write');
});

test('launch/attach contract: launch reuses PR-1 flash normalization; attach rejects flash', () => {
  const launch = normalizeDebugLaunchAttachRequest({ mode: 'launch', ...OPEN, flash: FLASH });
  assert.equal(launch.ok, true, JSON.stringify(launch));
  assert.equal(launch.value.mode, 'launch');
  assert.equal(launch.value.onClose, 'leave');
  assert.equal(launch.value.flash.planRequest.action, 'plan');
  assert.equal(launch.value.flash.executeRequest.action, 'flash');
  assert.equal(launch.value.flash.planRequest.dryRun, false);
  assert.equal(launch.value.flash.executeRequest.dryRun, false);
  assert.equal(launch.value.flash.executeRequest.backend, 'openocd-jtag');
  assert.equal(launch.value.flash.executeRequest.offset, '0x10000');
  assert.equal(launch.value.flash.executeRequest.sha256, FW_SHA);
  assert.deepEqual(launch.value.flash.executeRequest.probeSerial, launch.value.flash.executeRequest.expectedSerial);

  // PR-1 契约的校验错误原样映射为 flash-request-invalid（没有第二套 offset/format 规则）。
  const missingOffset = normalizeDebugLaunchAttachRequest({
    mode: 'launch', ...OPEN, flash: { ...FLASH, offset: null, firmwarePath: 'C:\\fw\\app.bin' },
  });
  assert.equal(missingOffset.ok, false);
  assert.equal(missingOffset.code, 'invalid_argument');
  assert.equal(missingOffset.reason, 'flash-request-invalid');
  assert.equal(missingOffset.argument, 'flash');
  assert.match(missingOffset.message, /explicit offset/);

  const badFormat = normalizeDebugLaunchAttachRequest({
    mode: 'launch', ...OPEN, flash: { ...FLASH, format: 'hex' },
  });
  assert.equal(badFormat.ok, false);
  assert.equal(badFormat.reason, 'flash-request-invalid');

  const unknownFlashField = normalizeDebugLaunchAttachRequest({
    mode: 'launch', ...OPEN, flash: { ...FLASH, scope: 'other' },
  });
  assert.equal(unknownFlashField.ok, false);
  assert.equal(unknownFlashField.reason, 'flash-request-invalid');

  const wrongFlashAction = normalizeDebugLaunchAttachRequest({
    mode: 'launch', ...OPEN, flash: { ...FLASH, action: 'probe' },
  });
  assert.equal(wrongFlashAction.ok, false);
  assert.equal(wrongFlashAction.reason, 'flash-request-invalid');

  const dryRunFlash = normalizeDebugLaunchAttachRequest({
    mode: 'launch', ...OPEN, flash: { ...FLASH, dryRun: true },
  });
  assert.equal(dryRunFlash.ok, false);
  assert.equal(dryRunFlash.reason, 'flash-request-invalid');

  const spoofedBinding = normalizeDebugLaunchAttachRequest({
    mode: 'launch', ...OPEN, flash: { ...FLASH, sourceElfSha256: ELF_SHA },
  });
  assert.equal(spoofedBinding.ok, false);
  assert.equal(spoofedBinding.reason, 'flash-request-invalid');
  assert.match(spoofedBinding.message, /sourceElfSha256/);

  // 公共字段白名单与 onClose 默认值只从五工具动作表派生。
  const actionFields = DEBUG_FIVE_TOOL_ACTIONS.debug_session.open.allowed;
  for (const field of actionFields) {
    assert.equal(DEBUG_LAUNCH_ATTACH_OPEN_FIELDS.includes(field), true, `open field ${field}`);
  }
  assert.equal(DEBUG_FIVE_TOOL_ACTIONS.debug_session.launch.defaults.onClose, launch.value.onClose);

  const attachWithFlash = normalizeDebugLaunchAttachRequest({ mode: 'attach', ...OPEN, flash: FLASH });
  assert.equal(attachWithFlash.ok, false);
  assert.equal(attachWithFlash.code, 'invalid_argument');
  assert.equal(attachWithFlash.reason, 'attach-never-flashes');
  assert.equal(attachWithFlash.argument, 'flash');

  const attach = normalizeDebugLaunchAttachRequest({ mode: 'attach', ...OPEN });
  assert.equal(attach.ok, true, JSON.stringify(attach));
  assert.equal(attach.value.flash, null);
  assert.equal(attach.value.onClose, 'leave');

  const noElf = normalizeDebugLaunchAttachRequest({ mode: 'attach', ...OPEN, elfRef: undefined });
  assert.equal(noElf.ok, false);
  assert.equal(noElf.code, 'invalid_argument');

  const scopeField = normalizeDebugLaunchAttachRequest({ mode: 'attach', ...OPEN, projectKey: 'other' });
  assert.equal(scopeField.ok, false);
  assert.equal(scopeField.reason, 'unknown-argument');
  assert.equal(scopeField.argument, 'projectKey');

  const badMode = normalizeDebugLaunchAttachRequest({ mode: 'open', ...OPEN });
  assert.equal(badMode.ok, false);
  assert.equal(badMode.reason, 'mode-invalid');
});

test('launch/attach contract: ELF/firmware compare is honest about match, mismatch and unknown', () => {
  const elf = { sha256: ELF_SHA, buildId: BUILD_ID };

  const bySource = compareDebugElfWithFirmware({ elf, firmware: { sourceElfSha256: ELF_SHA } });
  assert.equal(bySource.status, 'match');
  assert.equal(bySource.basis, 'source-elf-sha256');

  const bySourceMismatch = compareDebugElfWithFirmware({ elf, firmware: { sourceElfSha256: OTHER_SHA, buildId: BUILD_ID } });
  assert.equal(bySourceMismatch.status, 'mismatch');
  assert.equal(bySourceMismatch.basis, 'source-elf-sha256');
  assert.equal(bySourceMismatch.reason, 'source-elf-sha256-mismatch');

  const buildIdMatch = compareDebugElfWithFirmware({ elf, firmware: { buildId: BUILD_ID.toUpperCase() } });
  assert.equal(buildIdMatch.status, 'match');
  assert.equal(buildIdMatch.basis, 'build-id');

  const buildIdMismatch = compareDebugElfWithFirmware({ elf, firmware: { buildId: 'fedcba9876543210' } });
  assert.equal(buildIdMismatch.status, 'mismatch');
  assert.equal(buildIdMismatch.basis, 'build-id');
  assert.equal(buildIdMismatch.reason, 'build-id-mismatch');

  const conflicting = compareDebugElfWithFirmware({
    elf, firmware: { sourceElfSha256: ELF_SHA, buildId: 'fedcba9876543210' },
  });
  assert.equal(conflicting.status, 'mismatch');
  assert.equal(conflicting.basis, 'source-elf-sha256+build-id');

  const sameSha = compareDebugElfWithFirmware({ elf, firmware: { sha256: ELF_SHA } });
  assert.equal(sameSha.status, 'match');
  assert.equal(sameSha.basis, 'sha256');

  // ELF 格式的 sha256 归一为 sourceElfSha256；BIN 格式归一为 imageSha256。
  assert.equal(normalizeFirmwareIdentity({ format: 'elf', sha256: ELF_SHA }).sourceElfSha256, ELF_SHA);
  assert.equal(normalizeFirmwareIdentity({ format: 'bin', sha256: FW_SHA }).imageSha256, FW_SHA);

  const plannedBound = compareDebugElfWithFirmware({
    elf,
    firmware: { imageSha256: FW_SHA },
    plannedFirmware: { fingerprint: { sourceElfSha256: ELF_SHA, imageSha256: FW_SHA } },
  });
  assert.equal(plannedBound.status, 'match');
  assert.equal(plannedBound.basis, 'firmware-image-sha256+source-elf-sha256');

  const plannedImageMismatch = compareDebugElfWithFirmware({
    elf,
    firmware: { imageSha256: OTHER_SHA },
    plannedFirmware: { fingerprint: { sourceElfSha256: ELF_SHA, imageSha256: FW_SHA } },
  });
  assert.equal(plannedImageMismatch.status, 'mismatch');
  assert.equal(plannedImageMismatch.basis, 'firmware-image-sha256');
  assert.equal(plannedImageMismatch.reason, 'firmware-image-mismatch');

  const plannedSourceMismatch = compareDebugElfWithFirmware({
    elf,
    firmware: { imageSha256: FW_SHA },
    plannedFirmware: { fingerprint: { sourceElfSha256: OTHER_SHA, imageSha256: FW_SHA } },
  });
  assert.equal(plannedSourceMismatch.status, 'mismatch');
  assert.equal(plannedSourceMismatch.basis, 'planned-source-elf-sha256');

  const unboundImage = compareDebugElfWithFirmware({
    elf,
    firmware: { imageSha256: FW_SHA },
    plannedFirmware: { fingerprint: { sourceElfSha256: null, imageSha256: FW_SHA } },
  });
  assert.equal(unboundImage.status, 'unknown');
  assert.equal(unboundImage.basis, 'firmware-image-sha256');
  assert.equal(unboundImage.reason, 'elf-firmware-binding-unproven');

  const noBoardIdentity = compareDebugElfWithFirmware({ elf, firmware: null });
  assert.equal(noBoardIdentity.status, 'unknown');
  assert.equal(noBoardIdentity.basis, 'no-common-identity');
  assert.equal(noBoardIdentity.reason, 'firmware-identity-insufficient');

  const emptyBoard = compareDebugElfWithFirmware({ elf, firmware: {} });
  assert.equal(emptyBoard.status, 'unknown');

  const differentHashesOnly = compareDebugElfWithFirmware({
    elf,
    firmware: { imageSha256: FW_SHA, sha256: OTHER_SHA },
  });
  assert.equal(differentHashesOnly.status, 'unknown', '不同格式/字段的哈希不直接误判');
});

test('launch/attach contract: attach mismatch warns, match/unknown and launch warnings differ', () => {
  const mismatch = compareDebugElfWithFirmware({
    elf: { sha256: ELF_SHA }, firmware: { sourceElfSha256: OTHER_SHA },
  });
  const mismatchWarnings = debugLaunchAttachWarnings({ mode: 'attach', comparison: mismatch });
  assert.equal(mismatchWarnings.length, 1);
  assert.equal(mismatchWarnings[0].code, DEBUG_LAUNCH_ATTACH_WARNING_CODES.ELF_FIRMWARE_MISMATCH);
  assert.equal(mismatchWarnings[0].severity, 'warning');
  assert.match(mismatchWarnings[0].message, /attach 绝不会烧录/);

  const unknown = compareDebugElfWithFirmware({ elf: { sha256: ELF_SHA }, firmware: null });
  const unknownWarnings = debugLaunchAttachWarnings({ mode: 'attach', comparison: unknown });
  assert.equal(unknownWarnings.length, 1);
  assert.equal(unknownWarnings[0].code, DEBUG_LAUNCH_ATTACH_WARNING_CODES.FIRMWARE_IDENTITY_UNKNOWN);

  const failedWarnings = debugLaunchAttachWarnings({ mode: 'attach', comparison: unknown, readFailed: true });
  assert.equal(failedWarnings[0].code, DEBUG_LAUNCH_ATTACH_WARNING_CODES.FIRMWARE_IDENTITY_READ_FAILED);

  const match = compareDebugElfWithFirmware({ elf: { sha256: ELF_SHA }, firmware: { sourceElfSha256: ELF_SHA } });
  assert.deepEqual(debugLaunchAttachWarnings({ mode: 'attach', comparison: match }), []);

  assert.deepEqual(debugLaunchAttachWarnings({ mode: 'launch', comparison: mismatch }), []);
  const launchReadFail = debugLaunchAttachWarnings({ mode: 'launch', comparison: unknown, readFailed: true });
  assert.equal(launchReadFail.length, 1);
  assert.equal(launchReadFail[0].code, DEBUG_LAUNCH_ATTACH_WARNING_CODES.FIRMWARE_IDENTITY_READ_FAILED);
});

test('launch/attach contract: flash outcome summary omits host paths, output and raw errors', () => {
  const summary = debugFlashOutcomeSummary({
    ok: false,
    error: { code: 'flash/write-failed', message: 'C:\\secret\\fw.bin failed', details: { reason: 'backend-threw' } },
    backend: 'openocd-jtag',
    transport: 'jtag',
    action: 'flash',
    firmwarePath: 'C:\\secret\\fw.bin',
    stdout: 'raw stdout',
    stderr: 'raw stderr',
    executed: true,
    exitCode: 1,
    verification: 'failed',
    device: 'online',
    outcome: 'failed',
    executionPhase: 'committed',
    submitted: true,
    processesStarted: 1,
    flashId: 'flash-1',
    fingerprint: {
      format: 'bin',
      sourceElfSha256: null,
      imageSha256: FW_SHA,
      imageSize: 12,
      offset: '0x10000',
      firmwarePath: 'C:\\secret\\fw.bin',
    },
    cleanup: { ok: false, adapterClosed: true, targetStateUnknown: true, snapshotRemoved: false, path: 'C:\\secret\\fw.bin' },
  });
  assert.equal(summary.ok, false);
  assert.equal(summary.errorCode, 'flash/write-failed');
  assert.equal(summary.reason, 'backend-threw');
  assert.equal(summary.executed, true);
  assert.equal(summary.outcome, 'failed');
  assert.equal(summary.executionPhase, 'committed');
  assert.equal(summary.submitted, true);
  assert.deepEqual(summary.retry, { auto: false });
  assert.equal(summary.flashId, 'flash-1');
  assert.equal(summary.fingerprint.imageSha256, FW_SHA);
  assert.equal(summary.cleanup.ok, false);
  const serialized = JSON.stringify(summary);
  assert.equal(serialized.includes('secret'), false);
  assert.equal(serialized.includes('raw stdout'), false);
  assert.equal(serialized.includes('firmwarePath'), false);
  assert.equal(serialized.includes('C:\\secret\\fw.bin failed'), false, '错误消息不进入对外摘要');
});

test('item271 review P2: 历史无验证 BIN 声明与嵌套 declaredSourceElf 均降为 unknown，保留可信来源正例', () => {
  const elf = { sha256: ELF_SHA };
  const declaredSourceElf = {
    name: 'app.elf',
    sha256: ELF_SHA,
    size: 504,
    relation: 'declared',
    verified: false,
    evidence: 'user-declared',
  };

  // 1) 基线 PR #66 生成的无 sourceElfProvenance 的 serial BIN 历史记录（带 generator / explicit-layout / partition）
  const legacySerialHistoryWithLayout = {
    format: 'bin',
    sourceElfSha256: ELF_SHA,
    sourceElfSize: 504,
    imageSha256: FW_SHA,
    imageSize: 144,
    offset: '0x10000',
    partition: { label: 'factory', offset: '0x10000', size: 0x3e0000 },
    chip: 'esp32s3',
    mapping: { configName: 'explicit-layout', configSha256: '1'.repeat(64), partitionTableName: 'partitions.csv', partitionTableSha256: '2'.repeat(64) },
    generator: { tool: 'espflash', version: '4.7.0', command: 'save-image' },
    flashId: 'flash-legacy-1',
    recordedAt: '2026-12-29T00:00:00.000Z',
  };
  const legacySerialHistoryPartitionOnly = {
    format: 'bin',
    sourceElfSha256: ELF_SHA,
    sourceElfSize: 504,
    imageSha256: FW_SHA,
    imageSize: 144,
    offset: '0x10000',
    partition: { label: 'factory', offset: '0x10000', size: 0x3e0000 },
    chip: 'esp32s3',
    mapping: null,
    generator: { tool: 'espflash', version: '4.7.0', command: 'save-image' },
  };
  const legacyRawProvenance = {
    sourceElfName: 'app.elf',
    sourceElfSha256: ELF_SHA,
    sourceElfSize: 504,
    generator: { tool: 'espflash', command: 'save-image' },
  };

  for (const [label, firmware] of [
    ['legacy-history-with-layout', legacySerialHistoryWithLayout],
    ['legacy-history-partition-only', legacySerialHistoryPartitionOnly],
    ['legacy-raw-provenance', legacyRawProvenance],
    ['nested-firmware', { firmware: declaredSourceElf }],
    ['nested-identity', { identity: declaredSourceElf }],
    ['nested-fingerprint', { fingerprint: declaredSourceElf }],
    ['nested-plan-firmware', { plan: { firmware: declaredSourceElf } }],
    ['nested-plan-fingerprint', { plan: { fingerprint: declaredSourceElf } }],
  ]) {
    const compared = compareDebugElfWithFirmware({ elf, firmware });
    assert.equal(compared.status, 'unknown', `${label}: expected unknown, got ${JSON.stringify(compared)}`);
  }

  // 2) 嵌套在 plannedFirmware 中同样不得判 match
  const plannedLegacy = compareDebugElfWithFirmware({
    elf,
    firmware: { imageSha256: FW_SHA },
    plannedFirmware: { fingerprint: legacySerialHistoryWithLayout },
  });
  assert.equal(plannedLegacy.status, 'unknown');
  assert.equal(plannedLegacy.reason, 'elf-firmware-binding-unproven');

  // 3) 可信来源正例必须保留 match
  const verifiedBinRecord = {
    ...legacySerialHistoryWithLayout,
    sourceElfProvenance: { relation: 'verified', verified: true, evidence: 'trusted-manifest', manifestName: 'flash-manifest.json' },
  };
  assert.equal(compareDebugElfWithFirmware({ elf, firmware: verifiedBinRecord }).status, 'match');
  const elfDirectRecord = { format: 'elf', sourceElfSha256: ELF_SHA, imageSha256: FW_SHA, offset: '0x10000' };
  assert.equal(compareDebugElfWithFirmware({ elf, firmware: elfDirectRecord }).status, 'match');
  const openocdBoundBinRecord = {
    format: 'bin', sourceElfSha256: ELF_SHA, sourceElfSize: 504, imageSha256: FW_SHA, imageSize: 144,
    offset: '0x10000', partition: null, mapping: null,
  };
  assert.equal(compareDebugElfWithFirmware({ elf, firmware: openocdBoundBinRecord }).status, 'match');
  assert.equal(compareDebugElfWithFirmware({ elf, firmware: { sourceElfSha256: ELF_SHA } }).status, 'match');

  // 4) debugFlashOutcomeSummary 白名单保留已净化 sourceElfProvenance / declaredSourceElf，过滤含宿主路径的非法值
  const summaryWithProvenance = debugFlashOutcomeSummary({
    ok: true,
    executed: true,
    exitCode: 0,
    verification: 'passed',
    device: 'online',
    outcome: 'succeeded',
    fingerprint: {
      format: 'bin',
      sourceElfSha256: null,
      sourceElfProvenance: { relation: 'declared', verified: false, evidence: 'user-declared', sourceElfName: 'app.elf' },
      declaredSourceElf,
      imageSha256: FW_SHA,
      imageSize: 144,
      offset: '0x10000',
    },
  });
  assert.deepEqual(summaryWithProvenance.fingerprint.sourceElfProvenance, {
    relation: 'declared',
    verified: false,
    evidence: 'user-declared',
    sourceElfName: 'app.elf',
  });
  assert.deepEqual(summaryWithProvenance.fingerprint.declaredSourceElf, declaredSourceElf);

  const summaryDropsDirtyProvenance = debugFlashOutcomeSummary({
    ok: true,
    executed: true,
    exitCode: 0,
    verification: 'passed',
    device: 'online',
    outcome: 'succeeded',
    fingerprint: {
      format: 'bin',
      sourceElfSha256: null,
      sourceElfProvenance: { relation: 'declared', verified: false, evidence: 'user-declared', sourceElfName: 'C:\\secret\\app.elf' },
      declaredSourceElf: { ...declaredSourceElf, name: 'C:\\secret\\app.elf' },
      imageSha256: FW_SHA,
      imageSize: 144,
      offset: '0x10000',
    },
  });
  assert.equal(summaryDropsDirtyProvenance.fingerprint.sourceElfProvenance, undefined);
  assert.equal(summaryDropsDirtyProvenance.fingerprint.declaredSourceElf, undefined);
  assert.equal(JSON.stringify(summaryDropsDirtyProvenance).includes('secret'), false);
});
