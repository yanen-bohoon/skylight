import { test } from 'node:test';
import assert from 'node:assert/strict';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEV_MCP_ACTION,
  DEV_MCP_OPENOCD_TOOL,
  DEV_MCP_SERVER_NAME,
  DEV_MCP_TOOL_NAME,
  devMcpOpenOcdEnabled,
  devMcpOpenOcdProblem,
} from '../scripts/debug-d4/dev-mcp-openocd.mjs';
import { TOOLS, TOOL_NAMES } from '../host/mcp-face.js';
import { ACTION_LIST } from '../host/protocol.js';

/**
 * D4：隔离开发用 MCP 入口是测试脚本，不是产品 MCP 面。
 * 这里只验证门禁与声明；真实请求/响应由 run-d4-e2e.mjs 对真实 Host 验证。
 */

test('D4 dev MCP: 门禁、动作名与产品公开面分离', () => {
  const isolatedHome = join(tmpdir(), 'skylight-debug-gate');
  const env = {
    SKYLIGHT_DEBUG_OPENOCD: '1',
    SKYLIGHT_HOME: isolatedHome,
    SKYLIGHT_OPENOCD_PATH: process.execPath,
  };
  assert.equal(devMcpOpenOcdEnabled({}), false);
  assert.equal(devMcpOpenOcdEnabled({ SKYLIGHT_DEBUG_OPENOCD: '1' }), false, '缺隔离根/工具路径不启用');
  assert.equal(devMcpOpenOcdEnabled({ ...env, SKYLIGHT_OPENOCD_PATH: 'relative/openocd.exe' }), false, '相对工具路径不启用');
  assert.equal(devMcpOpenOcdEnabled({ ...env, SKYLIGHT_HOME: homedir() }), false, '拒绝真实用户数据根');
  assert.equal(devMcpOpenOcdEnabled({ ...env, SKYLIGHT_DEBUG_SIM: '1' }), false, '与 sim 互斥');
  assert.equal(devMcpOpenOcdEnabled(env), true);
  assert.match(devMcpOpenOcdProblem({}), /SKYLIGHT_DEBUG_OPENOCD/);

  assert.equal(DEV_MCP_SERVER_NAME, 'skylight-debug-openocd-dev-mcp');
  assert.equal(DEV_MCP_TOOL_NAME, 'debug');
  assert.equal(DEV_MCP_ACTION, 'debug.openocd');
  assert.deepEqual(
    [...DEV_MCP_OPENOCD_TOOL.inputSchema.properties.command.enum],
    ['open', 'state', 'read', 'cancel', 'close', 'run', 'stats'],
  );
  assert.deepEqual([...DEV_MCP_OPENOCD_TOOL.inputSchema.required], ['projectKey', 'command']);
  assert.equal(TOOL_NAMES.includes(DEV_MCP_TOOL_NAME), false, '不在产品 12 工具里');
  assert.equal(TOOLS.length, 12);
  assert.equal(ACTION_LIST.length, 41);
});
