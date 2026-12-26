import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as face from '../host/mcp-face.js';
import * as protocol from '../host/protocol.js';
import { mcpProjectKeyProblem } from '../host/project-scope.js';
import { SSH_GUARD_RULES } from '../host/ssh-command-guard.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * 由文档文字转成可执行判据的规则集合（机制留在代码测试中）：
 * 1. SSH 守卫规则 ID 唯一、类别合法、类前缀与 match() 一致；
 * 2. MCP 工具面 17 个工具与动作面 30 个动作与代码冻结契约一致，所有工具必填 project；
 * 3. 每个工具的 inputSchema 自洽（属性集合覆盖 required，无未知必填项）；
 * 4. serial-open-options 拒绝已移除的 presencePolicy / autoReconnect 开关；
 * 5. 18KB 工具描述预算下 serial_open 的关键语义词不被压缩丢失。
 */

test('enforced: SSH guard rules are unique and carry valid classes and match() functions', () => {
  const ids = SSH_GUARD_RULES.map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length, 'SSH guard rule IDs must be unique');
  for (const r of SSH_GUARD_RULES) {
    assert.ok(['A', 'B', 'C'].includes(r.class), `invalid class on ${r.id}`);
    assert.ok(typeof r.match === 'function', `rule ${r.id} must have match()`);
    assert.ok(r.id.startsWith(r.class), `rule ${r.id} class must match its prefix`);
  }
  assert.ok(ids.length > 0, 'SSH_GUARD_RULES 不得为空');
});

test('enforced: MCP tool surface and action surface match the frozen code contract', () => {
  assert.equal(face.TOOLS.length, 17, 'MCP 工具数固定为 17（12 核心 + 5 debug）');
  assert.deepEqual(face.TOOLS.slice(0, 12).map((t) => t.name), [
    'serial_status', 'serial_list', 'serial_open', 'serial_write', 'serial_read', 'serial_close',
    'ssh_open', 'ssh_exec', 'ssh_close', 'serial_flash', 'serial_wait', 'serial_raw_read',
  ]);
  assert.equal(protocol.ACTION_LIST.length, 30, '动作面固定 30 个动作');
  assert.ok(face.TOOLS.every((t) => t.inputSchema.required.includes('project')), '所有工具必填 project');
  assert.equal(mcpProjectKeyProblem('uncategorized') !== null, true);
});

test('enforced: MCP inputSchema required keys exist in properties and serial-open-options rejects legacy switches', async () => {
  for (const tool of face.TOOLS) {
    const props = new Set(Object.keys(tool.inputSchema.properties ?? {}));
    for (const key of tool.inputSchema.required ?? []) {
      assert.ok(props.has(key), `${tool.name} required 中的 ${key} 必须出现在 inputSchema.properties`);
    }
  }
  const { parseSerialOpenOptions } = await import('../host/serial-open-options.js');
  assert.equal(parseSerialOpenOptions({ path: 'COM1', presencePolicy: 'intermittent' }).ok, false);
  assert.equal(parseSerialOpenOptions({ path: 'COM1', autoReconnect: true }).ok, false);
  assert.equal(existsSync(path.join(ROOT, 'host/serial-open-options.js')), true);
});

test('enforced: serial_open description keeps key semantics when trimming for the 18KB budget', () => {
  const tool = face.TOOLS.find((t) => t.name === 'serial_open');
  for (const word of ['reuse', 'persistent', 'name', 'warnings', 'offline', 'stableId']) {
    assert.match(tool.description, new RegExp(word, 'i'), `serial_open 描述不得在压缩预算时丢失语义: ${word}`);
  }
  assert.ok(Buffer.byteLength(JSON.stringify(face.TOOLS)) <= 18 * 1024, 'tools/list 仍须守住 18KB 预算');
});
