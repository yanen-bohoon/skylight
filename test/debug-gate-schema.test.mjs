/**
 * item 268：debug 门禁机器可读 schema、最小合法调用与结构化错误契约测试。
 *
 * 覆盖：
 *  1. DEBUG_GATE_REQUIREMENTS 单一事实源与 tools/list 合法性自洽；
 *  2. debug_session.probes 区分 debug-disabled（未启用未枚举）与 no-probe（已启用已枚举无探针）；
 *  3. 门禁未启用时 open/launch/attach 仍以 unsupported / debug-disabled 拒绝（不放宽、不绕过），
 *     且结构化错误携带 requiredEnv / refs / 对应 action 的 minimalCall；
 *  4. debug_session.capabilities 透出机器可读 gate 要求；
 *  5. profileRef / elfRef / grantRef 缺参、非法值、越权传参的结构化错误与 next 提示。
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TOOLS, toolArgumentFailure, toolArgumentProblem } from '../host/mcp-face.js';
import { createMcpServer } from '../mcp/proxy.mjs';
import { createHostServer } from '../host/host-server.js';
import { ClientRegistry } from '../host/client-registry.js';
import { normalizeDebugLaunchAttachRequest } from '../host/debug-launch-attach-contract.js';
import {
  DEBUG_GATE_REQUIREMENTS,
  DEBUG_PROBE_ENUMERATION_STATES,
  debugFiveToolActionProblem,
} from '../host/debug-tools-contract.js';
import { createDebugToolService } from '../host/debug-tool-service.js';
import { createDeviceService } from '../host/device-service.js';

const PROJECT = 'project-gate-schema';
const T0 = 1_760_000_000_000;
const CTX = Object.freeze({
  scope: { level: 'project', projectKey: PROJECT },
  identity: { actor: 'gate-schema-test', kind: 'mcp' },
  client: { kind: 'mcp', pid: 1 },
});

const debugSessionTool = TOOLS.find((tool) => tool.name === 'debug_session');
const activeServices = [];
const tempDirs = [];

function isolatedEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'skylight-gate-schema-'));
  tempDirs.push(dir);
  return {
    SKYLIGHT_DEBUG_OPENOCD: '1',
    SKYLIGHT_HOME: dir,
    SKYLIGHT_OPENOCD_PATH: process.execPath,
  };
}

after(async () => {
  while (activeServices.length > 0) {
    await activeServices.pop().dispose().catch(() => {});
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

function makeService({ enabled = false, env = {}, enumerateProbes = async () => [], elfRegistry = {} } = {}) {
  const devices = createDeviceService({ now: () => T0 });
  const service = createDebugToolService({
    enabled,
    devices,
    env,
    now: () => T0,
    enumerateProbes,
    elfRegistry,
  });
  activeServices.push(service);
  return {
    session: (action, params = {}) => service.command({
      ctx: CTX,
      action: 'debug.session',
      params: { projectKey: PROJECT, action, ...params },
    }),
  };
}

test('contract: DEBUG_GATE_REQUIREMENTS matches tools/list and stays within 18 KiB budget', () => {
  assert.ok(Buffer.byteLength(JSON.stringify(TOOLS)) <= 18 * 1024, 'TOOLS must stay <= 18432 bytes');
  assert.ok(debugSessionTool, 'debug_session tool must exist');
  assert.match(debugSessionTool.description, /SKYLIGHT_DEBUG_OPENOCD=1/);
  assert.match(debugSessionTool.description, /token-auto/);
  assert.match(debugSessionTool.description, /profileRef/);
  assert.match(debugSessionTool.description, /elfRef/);
  assert.equal(/grantRef/i.test(JSON.stringify(debugSessionTool)), false, 'TOOLS schema must not mention grantRef');
  assert.deepEqual(debugSessionTool.inputSchema.properties.profileRef.enum, ['esp32s3', 'stm32u5a5']);

  assert.equal(DEBUG_GATE_REQUIREMENTS.enabledFlag, 'SKYLIGHT_DEBUG_OPENOCD');
  assert.equal(DEBUG_GATE_REQUIREMENTS.enabledValue, '1');
  assert.equal(DEBUG_GATE_REQUIREMENTS.isolatedHomeEnv, 'SKYLIGHT_HOME');
  assert.equal(DEBUG_GATE_REQUIREMENTS.openOcdPathEnv, 'SKYLIGHT_OPENOCD_PATH');
  assert.equal(DEBUG_GATE_REQUIREMENTS.forbiddenFlag, 'SKYLIGHT_DEBUG_SIM');
  assert.deepEqual(DEBUG_GATE_REQUIREMENTS.requiredEnv, [
    'SKYLIGHT_DEBUG_OPENOCD=1',
    'SKYLIGHT_HOME=<isolated-abs-dir>',
    'SKYLIGHT_OPENOCD_PATH=<abs-path>',
  ]);
  assert.deepEqual(DEBUG_GATE_REQUIREMENTS.refs.grantRef, {
    required: false,
    accepted: false,
    mode: 'host-token-auto',
    note: 'Host auto-authorizes from project token; do not pass grantRef',
  });
  assert.deepEqual(DEBUG_GATE_REQUIREMENTS.refs.profileRef, {
    requiredFor: ['open', 'launch', 'attach'],
    enum: ['esp32s3', 'stm32u5a5'],
  });
  assert.deepEqual(DEBUG_GATE_REQUIREMENTS.refs.elfRef, {
    requiredFor: ['launch', 'attach'],
    optionalFor: ['open'],
    source: 'controlled-elf-registry',
  });

  // Every minimal call shape must itself be valid against tools/list and the L0 contract table.
  for (const [action, call] of Object.entries(DEBUG_GATE_REQUIREMENTS.minimalCalls)) {
    const args = { ...call, project: PROJECT };
    assert.equal(toolArgumentProblem(debugSessionTool, args), null, `minimalCalls.${action} must pass tools/list validation`);
    const { project: _project, ...contractArgs } = args;
    assert.equal(debugFiveToolActionProblem('debug_session', contractArgs), null, `minimalCalls.${action} must pass L0 contract validation`);
  }
});

test('probes: clearly distinguishes debug-disabled from no-probe', async () => {
  const disabled = makeService({ enabled: false, env: {} });
  const rDisabled = await disabled.session('probes');
  assert.equal(rDisabled.ok, true);
  assert.deepEqual(rDisabled.value.probes, []);
  assert.equal(rDisabled.value.unenumerated, 'debug-disabled');
  assert.equal(rDisabled.value.enumeration.executed, false);
  assert.equal(rDisabled.value.enumeration.state, 'debug-disabled');
  assert.equal(rDisabled.value.enumeration.message, DEBUG_PROBE_ENUMERATION_STATES['debug-disabled'].meaning);
  assert.deepEqual(rDisabled.value.enumeration.requiredEnv, DEBUG_GATE_REQUIREMENTS.requiredEnv);
  assert.match(rDisabled.value.enumeration.next ?? '', /SKYLIGHT_DEBUG_OPENOCD=1/);

  const noProbe = makeService({ enabled: true, env: isolatedEnv(), enumerateProbes: async () => [] });
  const rNoProbe = await noProbe.session('probes');
  assert.equal(rNoProbe.ok, true);
  assert.deepEqual(rNoProbe.value.probes, []);
  assert.equal(rNoProbe.value.enumeration.executed, true);
  assert.equal(rNoProbe.value.enumeration.state, 'no-probe');
  assert.equal(rNoProbe.value.enumeration.reason, 'no-debug-probe-enumerated');
  assert.equal(rNoProbe.value.enumeration.requiredEnv, undefined);
  assert.equal(/SKYLIGHT_DEBUG_OPENOCD=1/.test(rNoProbe.value.enumeration.next ?? ''), false);
  assert.ok((rNoProbe.value.enumeration.next ?? '').length > 0);
});

test('gate: stays closed without full isolated env and returns structured guidance', async () => {
  // Only SKYLIGHT_DEBUG_OPENOCD=1 without isolated SKYLIGHT_HOME / SKYLIGHT_OPENOCD_PATH must stay disabled.
  const partialEnv = makeService({ enabled: true, env: { SKYLIGHT_DEBUG_OPENOCD: '1' } });
  const rOpen = await partialEnv.session('open', {
    requestId: 'req-open-1',
    deviceRef: 'dev-1',
    probeRef: 'probe-1',
    profileRef: 'esp32s3',
  });
  assert.equal(rOpen.ok, false);
  assert.equal(rOpen.error.code, 'unsupported');
  assert.equal(rOpen.error.executed, false);
  assert.equal(rOpen.error.details.reason, 'debug-disabled');
  assert.deepEqual(rOpen.error.details.requiredEnv, DEBUG_GATE_REQUIREMENTS.requiredEnv);
  assert.deepEqual(rOpen.error.details.refs, DEBUG_GATE_REQUIREMENTS.refs);
  assert.deepEqual(rOpen.error.details.minimalCall, DEBUG_GATE_REQUIREMENTS.minimalCalls.open);

  const rLaunch = await partialEnv.session('launch', {
    requestId: 'req-launch-1',
    deviceRef: 'dev-1',
    probeRef: 'probe-1',
    profileRef: 'esp32s3',
    elfRef: 'app-elf',
  });
  assert.equal(rLaunch.ok, false);
  assert.equal(rLaunch.error.code, 'unsupported');
  assert.equal(rLaunch.error.details.reason, 'debug-disabled');
  assert.deepEqual(rLaunch.error.details.minimalCall, DEBUG_GATE_REQUIREMENTS.minimalCalls.launch);

  const rAttach = await partialEnv.session('attach', {
    requestId: 'req-attach-1',
    deviceRef: 'dev-1',
    probeRef: 'probe-1',
    profileRef: 'esp32s3',
    elfRef: 'app-elf',
  });
  assert.equal(rAttach.ok, false);
  assert.equal(rAttach.error.code, 'unsupported');
  assert.equal(rAttach.error.details.reason, 'debug-disabled');
  assert.deepEqual(rAttach.error.details.minimalCall, DEBUG_GATE_REQUIREMENTS.minimalCalls.attach);
});

test('capabilities: exposes machine-readable gate requirements', async () => {
  const disabled = makeService({ enabled: false, env: {} });
  const rCap = await disabled.session('capabilities');
  assert.equal(rCap.ok, true);
  assert.deepEqual(rCap.value.gate, DEBUG_GATE_REQUIREMENTS);
});

test('errors: structured details for profileRef, elfRef, and grantRef', async () => {
  const { session } = makeService({ enabled: true, env: isolatedEnv(), elfRegistry: {} });

  // open missing profileRef
  const missingProfileOpen = await session('open', {
    requestId: 'req-1',
    deviceRef: 'dev-1',
    probeRef: 'probe-1',
  });
  assert.equal(missingProfileOpen.ok, false);
  assert.equal(missingProfileOpen.error.code, 'invalid_argument');
  assert.equal(missingProfileOpen.error.details.reason, 'profile-ref-required');
  assert.equal(missingProfileOpen.error.details.argument, 'profileRef');
  assert.deepEqual(missingProfileOpen.error.details.allowed, ['esp32s3', 'stm32u5a5']);
  assert.deepEqual(missingProfileOpen.error.details.minimalCall, DEBUG_GATE_REQUIREMENTS.minimalCalls.open);
  assert.match(missingProfileOpen.error.message, /esp32s3/);

  // launch missing profileRef should name launch, not open
  const missingProfileLaunch = await session('launch', {
    requestId: 'req-2',
    deviceRef: 'dev-1',
    probeRef: 'probe-1',
    elfRef: 'app-elf',
  });
  assert.equal(missingProfileLaunch.ok, false);
  assert.equal(missingProfileLaunch.error.details.reason, 'profile-ref-required');
  assert.match(missingProfileLaunch.error.message, /launch/);
  assert.deepEqual(missingProfileLaunch.error.details.minimalCall, DEBUG_GATE_REQUIREMENTS.minimalCalls.launch);

  // launch / attach missing elfRef
  const missingElfLaunch = await session('launch', {
    requestId: 'req-3',
    deviceRef: 'dev-1',
    probeRef: 'probe-1',
    profileRef: 'esp32s3',
  });
  assert.equal(missingElfLaunch.ok, false);
  assert.equal(missingElfLaunch.error.details.reason, 'elf-ref-required');
  assert.equal(missingElfLaunch.error.details.argument, 'elfRef');
  assert.deepEqual(missingElfLaunch.error.details.minimalCall, DEBUG_GATE_REQUIREMENTS.minimalCalls.launch);
  assert.match(missingElfLaunch.error.message, /launch/);

  const missingElfAttach = await session('attach', {
    requestId: 'req-4',
    deviceRef: 'dev-1',
    probeRef: 'probe-1',
    profileRef: 'esp32s3',
  });
  assert.equal(missingElfAttach.ok, false);
  assert.equal(missingElfAttach.error.details.reason, 'elf-ref-required');
  assert.equal(missingElfAttach.error.details.argument, 'elfRef');
  assert.deepEqual(missingElfAttach.error.details.minimalCall, DEBUG_GATE_REQUIREMENTS.minimalCalls.attach);
  assert.match(missingElfAttach.error.message, /attach/);

  // unsupported profileRef
  const badProfile = await session('open', {
    requestId: 'req-5',
    deviceRef: 'dev-1',
    probeRef: 'probe-1',
    profileRef: 'stm32f4',
  });
  assert.equal(badProfile.ok, false);
  assert.equal(badProfile.error.code, 'unsupported');
  assert.equal(badProfile.error.details.reason, 'profile-unsupported');
  assert.equal(badProfile.error.details.argument, 'profileRef');
  assert.deepEqual(badProfile.error.details.allowed, ['esp32s3', 'stm32u5a5']);
  assert.match(badProfile.error.next ?? '', /esp32s3/);

  // grantRef rejected as unknown-argument with explicit zero-approval guidance
  const withGrant = await session('open', {
    requestId: 'req-6',
    deviceRef: 'dev-1',
    probeRef: 'probe-1',
    profileRef: 'esp32s3',
    grantRef: 'grant-legacy',
  });
  assert.equal(withGrant.ok, false);
  assert.equal(withGrant.error.code, 'invalid_argument');
  assert.equal(withGrant.error.details.reason, 'unknown-argument');
  assert.equal(withGrant.error.details.argument, 'grantRef');
  assert.equal(withGrant.error.details.accepted, false);
  assert.deepEqual(withGrant.error.details.minimalCall, DEBUG_GATE_REQUIREMENTS.minimalCalls.open);
  assert.match(withGrant.error.next ?? '', /grantRef/);

  // uncontrolled elfRef
  const badElf = await session('attach', {
    requestId: 'req-7',
    deviceRef: 'esp32s3:CC:68:C7:8D:B4:0C',
    probeRef: 'usb-jtag:CC:68:C7:8D:B4:0C',
    profileRef: 'esp32s3',
    elfRef: 'missing-elf',
  });
  assert.equal(badElf.ok, false);
  assert.equal(badElf.error.code, 'permission_denied');
  assert.equal(badElf.error.details.reason, 'elf-ref-not-found');
  assert.equal(badElf.error.details.source, 'controlled-elf-registry');
  assert.deepEqual(badElf.error.details.requiredFor, ['launch', 'attach']);
  assert.deepEqual(badElf.error.details.optionalFor, ['open']);
  assert.match(badElf.error.next ?? '', /elfRef/);

  // P2-1: launch/attach must also reject unsupported profileRef before debug-disabled
  for (const mode of ['launch', 'attach']) {
    const args = {
      action: mode,
      requestId: `req-bad-profile-${mode}`,
      deviceRef: 'dev-1',
      probeRef: 'probe-1',
      profileRef: 'stm32f4',
      elfRef: 'app-elf',
    };
    const tableProblem = debugFiveToolActionProblem('debug_session', args);
    assert.equal(tableProblem?.code, 'unsupported', `${mode} table problem code`);
    assert.equal(tableProblem?.reason, 'profile-unsupported', `${mode} table problem reason`);
    assert.deepEqual(tableProblem?.details?.allowed, ['esp32s3', 'stm32u5a5'], `${mode} allowed`);
    assert.deepEqual(tableProblem?.details?.minimalCall, DEBUG_GATE_REQUIREMENTS.minimalCalls[mode], `${mode} minimalCall`);

    const normalized = normalizeDebugLaunchAttachRequest({ mode, ...Object.fromEntries(Object.entries(args).filter(([k]) => k !== 'action')) });
    assert.equal(normalized.ok, false, `${mode} normalize must reject stm32f4`);
    assert.equal(normalized.code, 'unsupported');
    assert.equal(normalized.reason, 'profile-unsupported');
    assert.deepEqual(normalized.details?.allowed, ['esp32s3', 'stm32u5a5']);

    const res = await session(mode, Object.fromEntries(Object.entries(args).filter(([k]) => k !== 'action')));
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'unsupported');
    assert.equal(res.error.details.reason, 'profile-unsupported');
    assert.equal(res.error.details.argument, 'profileRef');
    assert.deepEqual(res.error.details.allowed, ['esp32s3', 'stm32u5a5']);
    assert.deepEqual(res.error.details.minimalCall, DEBUG_GATE_REQUIREMENTS.minimalCalls[mode]);
    assert.match(res.error.next ?? '', /esp32s3/);

    assert.equal(toolArgumentFailure(debugSessionTool, { project: PROJECT, ...args }), null, `${mode} unsupported profileRef delegates to backend`);
  }
});

test('three-path consistency: /mcp, stdio proxy, and service return structured errors', async () => {
  const { session } = makeService({ enabled: false, env: {} });
  const stdioServer = createMcpServer({
    host: {
      callTool: async () => {
        throw new Error('should not hit host for invalid_argument');
      },
    },
  });
  const clients = new ClientRegistry({ rootToken: randomBytes(32).toString('base64url') });
  const granted = clients.register({ kind: 'mcp', projectKey: PROJECT });
  const host = createHostServer({
    clientRegistry: clients,
    dispatcher: {
      dispatch: async () => {
        throw new Error('should not hit dispatcher for invalid_argument');
      },
      handlesDebug: () => true,
      dispatchDebug: async () => {
        throw new Error('should not hit dispatcher for invalid_argument');
      },
    },
  });
  const port = await host.listen();
  try {
    const callMcpHttp = async (args) => {
      const response = await fetch(`http://127.0.0.1:${port}/mcp?token=${encodeURIComponent(granted.token)}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'debug_session', arguments: args },
        }),
      });
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.result.isError, true);
      return JSON.parse(body.result.content[0].text);
    };
    const callStdio = async (args) => {
      const body = await stdioServer({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'debug_session', arguments: args },
      });
      assert.equal(body.result.isError, true);
      return JSON.parse(body.result.content[0].text);
    };

    const cases = [
      {
        name: 'missing profileRef on open',
        action: 'open',
        params: { requestId: 'r1', deviceRef: 'dev-1', probeRef: 'probe-1' },
        reason: 'profile-ref-required',
        argument: 'profileRef',
      },
      {
        name: 'missing elfRef on launch',
        action: 'launch',
        params: { requestId: 'r2', deviceRef: 'dev-1', probeRef: 'probe-1', profileRef: 'esp32s3' },
        reason: 'elf-ref-required',
        argument: 'elfRef',
      },
      {
        name: 'grantRef rejected on open',
        action: 'open',
        params: { requestId: 'r3', deviceRef: 'dev-1', probeRef: 'probe-1', profileRef: 'esp32s3', grantRef: 'g1' },
        reason: 'unknown-argument',
        argument: 'grantRef',
      },
    ];

    for (const entry of cases) {
      const mcpArgs = { project: PROJECT, action: entry.action, ...entry.params };
      const httpErr = await callMcpHttp(mcpArgs);
      const stdioErr = await callStdio(mcpArgs);
      const svcErr = await session(entry.action, entry.params);

      for (const [label, payload] of [['http', httpErr], ['stdio', stdioErr], ['service', svcErr]]) {
        assert.equal(payload.ok, false, `${entry.name} (${label}) ok`);
        assert.equal(payload.error.code, 'invalid_argument', `${entry.name} (${label}) code`);
        assert.equal(payload.error.stage, 'validate', `${entry.name} (${label}) stage`);
        assert.equal(payload.error.executed, false, `${entry.name} (${label}) executed`);
        assert.equal(payload.error.details.reason, entry.reason, `${entry.name} (${label}) reason`);
        assert.equal(payload.error.details.argument, entry.argument, `${entry.name} (${label}) argument`);
        assert.deepEqual(payload.error.details.minimalCall, DEBUG_GATE_REQUIREMENTS.minimalCalls[entry.action], `${entry.name} (${label}) minimalCall`);
        assert.ok(typeof payload.error.next === 'string' && payload.error.next.length > 0, `${entry.name} (${label}) next`);
      }
      assert.deepEqual(httpErr.error.details, stdioErr.error.details, `${entry.name} http vs stdio details`);
      assert.deepEqual(httpErr.error.details, svcErr.error.details, `${entry.name} http vs service details`);
      assert.equal(httpErr.error.next, stdioErr.error.next, `${entry.name} http vs stdio next`);
      assert.equal(httpErr.error.next, svcErr.error.next, `${entry.name} http vs service next`);
    }

    // Re-review P2-1: inherited property name action="toString" must not throw TypeError
    assert.equal(debugFiveToolActionProblem('debug_session', { action: 'toString' }), null);
    const toStringArgs = { project: PROJECT, action: 'toString' };
    const httpToString = await callMcpHttp(toStringArgs);
    const stdioToString = await callStdio(toStringArgs);
    const svcToString = await session('toString');
    assert.equal(httpToString.ok, false);
    assert.equal(httpToString.error.code, 'invalid_argument');
    assert.match(httpToString.error.message, /action.*must be one of/i);
    assert.equal(stdioToString.ok, false);
    assert.equal(stdioToString.error.code, 'invalid_argument');
    assert.match(stdioToString.error.message, /action.*must be one of/i);
    assert.equal(svcToString.ok, false);
    assert.equal(svcToString.error.code, 'invalid_argument');

    // Re-review P2-2: unsupported profileRef must not bypass generic required/type validation
    const missingProjectOther = {
      action: 'open',
      requestId: 'r-no-proj',
      deviceRef: 'esp32s3:CC:68:C7:8D:B4:0C',
      probeRef: 'usb-jtag:CC:68:C7:8D:B4:0C',
      profileRef: 'other',
    };
    assert.match(toolArgumentProblem(debugSessionTool, missingProjectOther) ?? '', /missing required argument project/);
    assert.notEqual(toolArgumentFailure(debugSessionTool, missingProjectOther), null);
    const httpMissingProject = await callMcpHttp(missingProjectOther);
    const stdioMissingProject = await callStdio(missingProjectOther);
    assert.equal(httpMissingProject.ok, false);
    assert.equal(httpMissingProject.error.code, 'invalid_argument');
    assert.match(httpMissingProject.error.message, /missing required argument project/);
    assert.equal(stdioMissingProject.ok, false);
    assert.equal(stdioMissingProject.error.code, 'invalid_argument');
    assert.match(stdioMissingProject.error.message, /missing required argument project/);
    // Valid-shape request with unsupported profileRef still delegates to backend for structured error
    assert.equal(toolArgumentProblem(debugSessionTool, { project: PROJECT, ...missingProjectOther }), null);
    assert.equal(toolArgumentFailure(debugSessionTool, { project: PROJECT, ...missingProjectOther }), null);
    const svcUnsupportedProfile = await session('open', {
      requestId: 'r-other-proj',
      deviceRef: 'esp32s3:CC:68:C7:8D:B4:0C',
      probeRef: 'usb-jtag:CC:68:C7:8D:B4:0C',
      profileRef: 'other',
    });
    assert.equal(svcUnsupportedProfile.ok, false);
    assert.equal(svcUnsupportedProfile.error.code, 'unsupported');
    assert.equal(svcUnsupportedProfile.error.details.reason, 'profile-unsupported');
    assert.deepEqual(svcUnsupportedProfile.error.details.allowed, ['esp32s3', 'stm32u5a5']);
    // Non-string profileRef still fails schema type validation instead of delegating
    const badTypeProfile = { ...missingProjectOther, project: PROJECT, profileRef: 123 };
    assert.notEqual(toolArgumentProblem(debugSessionTool, badTypeProfile), null);
    assert.notEqual(toolArgumentFailure(debugSessionTool, badTypeProfile), null);
  } finally {
    await host.close();
  }
});
