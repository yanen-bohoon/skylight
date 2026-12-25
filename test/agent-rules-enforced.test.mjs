import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as face from '../host/mcp-face.js';
import * as protocol from '../host/protocol.js';
import { mcpProjectKeyProblem } from '../host/project-scope.js';
import { SSH_GUARD_RULES } from '../host/ssh-command-guard.js';
import { CONNECTION_ERROR_INFO } from '../client-src/lib/error-copy.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * 由文档文字转成可执行判据的规则集合（替代原先靠记忆与评审核对的条款）：
 * 1. SSH 守卫规则 ID 唯一、类别合法，且文档 SSH-COMMAND-GUARD.md 规则表与代码一一对应；
 * 2. docs/ARCHITECTURE.md 分层表登记的模块在代码中真实存在（防旧模块名残留）；
 * 3. MCP 工具面 17 个工具与动作面 41 个动作与代码冻结契约一致，所有工具必填 project；
 * 4. docs/MCP-TOOLS.md 中 12 个核心工具小节的参数表与 schema 参数集合一致（参数名不漂移）；
 * 5. 会话/作用域等用户可见标准错误码在客户端 CONNECTION_ERROR_INFO 中有专门条目；
 * 6. README.md 不再宣称已被移除的 presencePolicy / autoReconnect 开关仍生效；
 * 7. 12KB 工具描述预算下 serial_open 的关键语义词不被压缩丢失（盲法消融中 3 个样本出现该回归）。
 */

test('enforced: SSH guard rules are unique and SSH-COMMAND-GUARD.md matches code classes and IDs', () => {
  const ids = SSH_GUARD_RULES.map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length, 'SSH guard rule IDs must be unique');
  for (const r of SSH_GUARD_RULES) {
    assert.ok(['A', 'B', 'C'].includes(r.class), `invalid class on ${r.id}`);
    assert.ok(typeof r.match === 'function', `rule ${r.id} must have match()`);
    assert.ok(r.id.startsWith(r.class), `rule ${r.id} class must match its prefix`);
  }
  const doc = readFileSync(path.join(ROOT, 'docs/SSH-COMMAND-GUARD.md'), 'utf8');
  const docRules = new Map();
  for (const line of doc.split('\n')) {
    const m = line.match(/^\|\s*([ABC]\d+)\s*\|/);
    if (m) docRules.set(m[1], true);
  }
  assert.deepEqual([...docRules.keys()].sort(), [...ids].sort(), '文档规则表 ID 集合必须与代码 SSH_GUARD_RULES 完全一致');
  const secB = doc.slice(doc.indexOf('## 2. B 档'), doc.indexOf('## 3. C 档'));
  for (const line of secB.split('\n')) {
    const m = line.match(/^\|\s*([ABC]\d+)\s*\|/);
    if (m) assert.equal(m[1][0], 'B', `${m[1]} 出现在 B 档小节，代码 class 必须一致`);
  }
});

test('enforced: ARCHITECTURE.md L0/layer tables reference only real modules', () => {
  const doc = readFileSync(path.join(ROOT, 'docs/ARCHITECTURE.md'), 'utf8');
  for (const line of doc.split('\n')) {
    if (!line.startsWith('| **L0 领域核心**')) continue;
    const lastCell = line.split('|').at(-2) ?? '';
    const names = [...lastCell.matchAll(/`([^`]+)`/g)].map((m) => m[1]).filter((n) => /^[a-z0-9-]+$/.test(n));
    for (const name of names) {
      assert.ok(existsSync(path.join(ROOT, `host/${name}.js`)), `L0 行登记的 host/${name}.js 不存在`);
    }
    assert.ok(names.length >= 20, 'L0 行应列出核心模块清单');
  }
  // L4/L3/L2/L1 行中列举的模块也必须真实存在（退役模块不得继续留在分层表）
  const allowedDirs = ['host', 'app', 'mcp', 'shell', 'client-src'];
  for (const line of doc.split('\n')) {
    if (!/^\| \*\*L[0-5] /.test(line)) continue;
    const lastCell = line.split('|').at(-2) ?? '';
    for (const m of lastCell.matchAll(/`([a-z][a-z0-9-]+)`/g)) {
      const name = m[1];
      const exists = allowedDirs.some((d) => existsSync(path.join(ROOT, `${d}/${name}.js`)) || existsSync(path.join(ROOT, `${d}/${name}.mjs`)));
      assert.ok(exists, `分层表登记的模块 ${name} 在 app/host/mcp/shell/client-src 下均不存在（陈旧文档）`);
    }
  }
});

test('enforced: MCP tool surface and action surface match the frozen code contract', () => {
  assert.equal(face.TOOLS.length, 17, 'MCP 工具数固定为 17（12 核心 + 5 debug）');
  assert.deepEqual(face.TOOLS.slice(0, 12).map((t) => t.name), [
    'serial_status', 'serial_list', 'serial_open', 'serial_write', 'serial_read', 'serial_close',
    'ssh_open', 'ssh_exec', 'ssh_close', 'serial_flash', 'serial_wait', 'serial_raw_read',
  ]);
  assert.equal(protocol.ACTION_LIST.length, 41, '动作面固定 41 个动作');
  assert.ok(face.TOOLS.every((t) => t.inputSchema.required.includes('project')), '所有工具必填 project');
  assert.equal(mcpProjectKeyProblem('uncategorized') !== null, true);
});

test('enforced: MCP-TOOLS.md parameter tables for the 12 core tools match inputSchema keys', () => {
  const doc = readFileSync(path.join(ROOT, 'docs/MCP-TOOLS.md'), 'utf8');
  for (const tool of face.TOOLS.filter((t) => !t.name.startsWith('debug_'))) {
    const start = doc.indexOf(`### ${tool.name}\n`);
    assert.ok(start >= 0, `MCP-TOOLS.md 缺少 ### ${tool.name} 小节`);
    const end = doc.indexOf('\n### ', start + 5);
    const section = doc.slice(start, end > 0 ? end : undefined);
    const docParams = new Set();
    for (const line of section.split('\n')) {
      if (!line.startsWith('| `')) continue;
      const firstCol = line.split('|')[1];
      for (const m of firstCol.matchAll(/`([^`]+)`/g)) docParams.add(m[1]);
    }
    const schemaParams = new Set(Object.keys(tool.inputSchema.properties));
    const missing = [...schemaParams].filter((p) => !docParams.has(p));
    assert.deepEqual(missing, [], `MCP-TOOLS.md ${tool.name} 参数表缺少 schema 参数：${missing.join(', ')}`);
  }
});

test('enforced: canonical user-facing error codes have panel copy entries', () => {
  const info = CONNECTION_ERROR_INFO;
  for (const code of [
    'session/open-failed', 'session/close-failed', 'session/close-timeout', 'session/closed',
    'device/offline', 'device/timeout', 'device/ambiguous',
    'ssh/auth-failed', 'ssh/host-not-found', 'ssh/connection-failed', 'ssh/terminal-open-failed',
    'ssh/validation-failed', 'terminal/command-blocked',
  ]) {
    assert.ok(info[code], `标准错误码 ${code} 必须出现在 CONNECTION_ERROR_INFO，避免退化通用横幅`);
  }
  assert.ok(protocol.ACTION_LIST.length > 0 && face.TOOLS.every((t) => t.inputSchema.required.includes('project')));
  assert.equal(mcpProjectKeyProblem('uncategorized') !== null, true);
});

test('enforced: README does not advertise removed per-session presencePolicy switch', () => {
  const readme = readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  assert.doesNotMatch(readme, /\|\s*`presencePolicy`\s*\|/);
  assert.doesNotMatch(readme, /`autoReconnect`\s*\|\s*`?true/);
  assert.equal(existsSync(path.join(ROOT, 'host/serial-open-options.js')), true);
});

test('enforced: serial_open description keeps key semantics when trimming for the 12KB budget', () => {
  const tool = face.TOOLS.find((t) => t.name === 'serial_open');
  for (const word of ['reuse', 'persistent', 'name', 'warnings', 'offline', 'stableId']) {
    assert.match(tool.description, new RegExp(word, 'i'), `serial_open 描述不得在压缩预算时丢失语义: ${word}`);
  }
  assert.ok(Buffer.byteLength(JSON.stringify(face.TOOLS)) <= 12 * 1024, 'tools/list 仍须守住 12KB 预算');
});
