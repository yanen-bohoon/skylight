import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DRIVER_REGISTRY, DRIVERS } from '../host/driver-catalog.js';
import { TOOL_NAMES } from '../host/mcp-face.js';
import { actionHarness } from './action-harness.mjs';

/**
 * F7 演示（item 103）：模拟驱动经 `defineDriver` 注册，默认不暴露给 MCP / Agent /
 * 前端；只有契约级 `invoke()` 可达。这个文件也是"新增同类驱动只动 ≤3 个公共触点"
 * 里的测试部分（测试文件不计入手写公共触点）。
 */

test('demo driver: registered through the contract, default-hidden from every public entry', async () => {
  const capability = DRIVER_REGISTRY.getCapability('sim.probe');
  assert.ok(capability !== null, '模拟驱动必须经契约注册');
  assert.deepEqual([...capability.entries], [], '没有声明任何外部入口');
  assert.equal(capability.action, null, '不占 41 个公开动作');
  assert.equal(capability.mcp, null, '不占五个 v2.0 调试工具之外的新工具');
  assert.equal(capability.front, null, '不改前端调用面');
  assert.equal(DRIVER_REGISTRY.actionRowFor('sim.probe'), null, '动作面没有它的行');
  assert.ok(DRIVERS.some((driver) => driver.id === 'demo-probe'), '装配清单里包含演示驱动');

  // 没有公开动作：/rpc 的动作面不认识它，回的是未知动作的 host/internal。
  const { call } = actionHarness();
  const viaRpc = await call('sim.probe', {});
  assert.equal(viaRpc.ok, false);
  assert.equal(viaRpc.error.code, 'host/internal');

  // MCP 工具表里没有它。
  assert.equal(TOOL_NAMES.includes('sim_probe'), false);
  assert.equal(TOOL_NAMES.some((tool) => tool.includes('sim')), false);
  assert.deepEqual(DRIVER_REGISTRY.mcpMapping(), []);
});

test('demo driver: reachable through the contract with its own command vocabulary', async () => {
  const invoked = await DRIVER_REGISTRY.invoke('sim.probe', {
    params: { command: 'echo', message: 'hello' },
    now: () => 42,
  });
  assert.deepEqual(invoked, {
    ok: true,
    value: { simulated: true, command: 'echo', message: 'hello', at: 42 },
  });

  // 驱动特有的安全检查仍在驱动里：公共契约层不认识 probe/echo 词表。
  const rejected = await DRIVER_REGISTRY.invoke('sim.probe', { params: { command: 'erase' } });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, 'session/validation-failed');
  assert.match(rejected.error.message, /probe\/echo/);

  const tooLong = await DRIVER_REGISTRY.invoke('sim.probe', {
    params: { command: 'echo', message: 'x'.repeat(65) },
  });
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.error.code, 'session/validation-failed');
});
