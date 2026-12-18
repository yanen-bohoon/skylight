import { test } from 'node:test';
import assert from 'node:assert/strict';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEV_MCP_SERVER_NAME,
  DEV_MCP_TOOL,
  DEV_MCP_TOOL_NAME,
  devMcpEnabled,
} from '../scripts/debug-d1/dev-mcp-server.mjs';
import { TOOL_NAMES } from '../host/mcp-face.js';
import { ACTION_LIST } from '../host/protocol.js';

/**
 * B1：隔离开发用 MCP 入口是测试脚本，不是产品 MCP 面。
 * 这里只验证门禁与声明；真实请求/响应由 run-d1-e2e.mjs 对真实 Host 验证。
 */

test('B1 dev MCP: 门禁与产品公开面分离', () => {
  const isolatedHome = join(tmpdir(), 'skylight-debug-gate');
  assert.equal(devMcpEnabled({}), false);
  assert.equal(devMcpEnabled({ SKYLIGHT_DEBUG_SIM: '1' }), false, '没有隔离 SKYLIGHT_HOME 不启用');
  assert.equal(devMcpEnabled({ SKYLIGHT_HOME: isolatedHome }), false, '没有 SKYLIGHT_DEBUG_SIM 不启用');
  assert.equal(devMcpEnabled({ SKYLIGHT_DEBUG_SIM: '1', SKYLIGHT_HOME: isolatedHome }), true);
  assert.equal(devMcpEnabled({ SKYLIGHT_DEBUG_SIM: '1', SKYLIGHT_HOME: homedir() }), false, '拒绝真实用户数据根');
  assert.equal(DEV_MCP_SERVER_NAME, 'skylight-debug-dev-mcp');
  assert.equal(DEV_MCP_TOOL.name, DEV_MCP_TOOL_NAME);
  assert.equal(DEV_MCP_TOOL_NAME, 'debug');
  assert.equal(TOOL_NAMES.includes(DEV_MCP_TOOL_NAME), false, '不在产品 12 工具里');
  assert.equal(ACTION_LIST.length, 41);
  assert.equal(TOOL_NAMES.length, 12);
  const command = DEV_MCP_TOOL.inputSchema.properties.command;
  assert.deepEqual([...command.enum], ['probe', 'open', 'state', 'read', 'cancel', 'close', 'run', 'stats']);
  assert.deepEqual([...DEV_MCP_TOOL.inputSchema.required], ['projectKey', 'command']);
  assert.equal(DEV_MCP_TOOL.inputSchema.properties.operationId.type, 'string', 'dev-only operation id 参数');
});
