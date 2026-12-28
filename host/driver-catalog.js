/**
 * 生产驱动清单（F7，item 103）。
 *
 * 这是 `host/drivers/` 之外**唯一**因新增同类驱动而需要改动的公共文件：装配器、
 * 动作面与 MCP 映射都从这里取注册表，不为每个驱动各开一条接缝。装配期校验
 * （重复驱动 id / 重复能力名 / 重复动作 / 非法入口 / 冻结动作表之外的名字 /
 * 不存在的 MCP 工具）全部在 `assembleDriverRegistry()` 里完成。
 *
 * 默认不新增 MCP 工具：注册表把 `TOOL_ACTIONS` 的**既有**工具名与动作映射（v2.0 五工具不占驱动映射）
 * 交给装配器，任何能力声明的 `mcp.tool` 必须已经存在且指向同一个动作，否则装配失败。
 */

import { ACTION_LIST } from './protocol.js';
import { TOOL_ACTIONS } from './mcp-face.js';
import { assembleDriverRegistry } from './driver-contract.js';
import { serialPortCatalogDriver } from './drivers/serial-port-catalog.js';
import { demoProbeDriver } from './drivers/demo-probe.js';
import { deviceProjectionDriver } from './drivers/device-projection.js';
import { projectRegistryDriver } from './drivers/project-registry.js';
import { serialConfigureDriver } from './drivers/serial-configure.js';
import { shellSshDriver } from './drivers/shell-ssh.js';
import { persistentSessionsDriver } from './drivers/persistent-sessions.js';
import { debugTakeoverDriver } from './drivers/debug-takeover.js';

/** 参与 Host 装配的驱动。新增驱动只在这里加一行（测试/生成文件另列）。 */
export const DRIVERS = Object.freeze([
  serialPortCatalogDriver,
  demoProbeDriver,
  // 阶段 4：devices.list / devices.state 的壳只读入口（action: null，entries: ['shell']）。
  deviceProjectionDriver,
  // owner 2026-12-22：projects.list/create/delete/rename 的壳入口（action: null，entries: ['shell']）。
  projectRegistryDriver,
  // owner 2026-12-23：serial.configure 的壳入口（action: null，entries: ['shell']）。
  serialConfigureDriver,
  // 明确壳能力表：SSH 档案列表与守卫快照只读入口。
  shellSshDriver,
  // 明窗 PR-1：持久会话轮次/时间线懒加载与命名主题创建（仅壳入口，零 MCP 预算增量）。
  persistentSessionsDriver,
  // PR-B：已由 Agent 打开的调试会话，本机人类经壳入口暂停/恢复/断开/交还。
  debugTakeoverDriver,
  // v1.3 起旧 D1 sim.debug / D4 debug.openocd 壳能力已删除；真实调试只经 v2.0 五工具。
]);

export const DRIVER_REGISTRY = assembleDriverRegistry({
  drivers: DRIVERS,
  actionNames: ACTION_LIST,
  toolNames: Object.keys(TOOL_ACTIONS),
  toolActions: TOOL_ACTIONS,
});
