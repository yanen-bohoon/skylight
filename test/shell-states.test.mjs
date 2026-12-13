// U33 B3 验收：八种画面状态各画什么（UI §8 状态矩阵 + §11.8 崩溃 / §4.3 重连）。
//
// 断言的是**渲染输出**，不是快照字段：一份总装快照 → `shellViewOf` → 树/横幅真的画出来。
// 树用 `buildSessionTree` + `renderSessionTree`（生产同一份渲染器），横幅用面板导出的
// `renderShellStatusBanner`；`h` 是纯对象构造器，便于逐节点检查。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SHELL_WIRING_PHASE,
  SHELL_STATUS_TEXT,
  shellViewOf,
} from '../client-src/ui/shell-wiring.js';
import { buildSessionTree, renderSessionTree } from '../client-src/ui/tree.js';
import { renderShellStatusBanner } from '../client-src/ui/panel.js';

function h(type, props, ...children) {
  return { type, props: { ...(props ?? {}), children: children.flat(Infinity) } };
}

function walk(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out;
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(node);
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) walk(child, out);
    return out;
  }
  if (typeof node !== 'object') return out;
  out.push(node);
  walk(node.props?.children ?? [], out);
  return out;
}

const textOf = (node) => walk(node)
  .filter((item) => typeof item === 'string' || typeof item === 'number')
  .map(String)
  .join('');

const projection = (overrides = {}) => ({
  id: 's1',
  sessionType: 'serial',
  kind: 'native',
  name: 'COM3 #1',
  project: 'p',
  agent: 'Claude Code',
  openedBy: 'human',
  openedAt: 1000,
  state: 'connected',
  active: true,
  unread: false,
  path: 'COM3',
  baudRate: 115200,
  ...overrides,
});

/** 生产同一份树渲染器：一份投影 + 画面状态 → 节点。 */
function renderTree(view, sessions) {
  const tree = buildSessionTree(sessions, {});
  return renderSessionTree(h, tree, {
    hostRunning: view.hostRunning,
    skeleton: view.skeleton,
    readOnly: view.readOnly,
    onNewSession: () => {},
    onSelect: () => {},
    onToggle: () => {},
  });
}

const snapshotFor = (phase, extra = {}) => ({
  phase,
  reconnectAttempt: 0,
  maxReconnectAttempts: 3,
  banner: null,
  droppedSessions: [],
  ...extra,
});

const CASES = [
  {
    name: 'loading → 树 6 行骨架，不是空态卡；chip「正在启动主机…」',
    snapshot: snapshotFor(SHELL_WIRING_PHASE.loading),
    check(view) {
      assert.equal(view.skeleton, true);
      assert.equal(view.readOnly, false);
      assert.equal(view.chipState, 'starting');
      assert.equal(view.chipLabel, SHELL_STATUS_TEXT.starting);
      const tree = renderTree(view, []);
      assert.equal(walk(tree).filter((item) => item.props?.['data-sh-tree-skeleton-row'] !== undefined).length, 6, '6 行骨架');
      assert.equal(walk(tree).some((item) => item.props?.className === 'sh-tree-empty'), false, '不画空态卡');
      assert.equal(walk(tree).find((item) => item.props?.['data-sh-tree-action'] === 'new-session').props.disabled, true);
    },
  },
  {
    name: 'empty → 只画空态卡（主机在、没有会话）',
    snapshot: snapshotFor(SHELL_WIRING_PHASE.empty),
    check(view) {
      assert.equal(view.skeleton, false);
      assert.equal(view.chipLabel, SHELL_STATUS_TEXT.running);
      const tree = renderTree(view, []);
      assert.equal(walk(tree).some((item) => item.props?.['data-sh-tree-skeleton-row'] !== undefined), false);
      assert.ok(walk(tree).some((item) => item.props?.className === 'sh-tree-empty'), '空态卡');
    },
  },
  {
    name: 'open → 会话行与运行中 chip',
    snapshot: snapshotFor(SHELL_WIRING_PHASE.open),
    check(view) {
      assert.equal(view.hostRunning, true);
      assert.equal(view.readOnly, false);
      const tree = renderTree(view, [projection()]);
      assert.ok(walk(tree).some((item) => item.props?.['data-sh-tree-row'] === 's:s1'), '会话行');
      assert.equal(walk(tree).find((item) => item.props?.['data-sh-tree-action'] === 'new-session').props.disabled, false);
    },
  },
  {
    name: 'reconnecting → chip/横幅「正在重连（1/3）」，不提供重试出口',
    snapshot: snapshotFor(SHELL_WIRING_PHASE.reconnecting, { reconnectAttempt: 1 }),
    check(view) {
      assert.equal(view.chipState, 'reconnecting');
      assert.equal(view.chipLabel, '正在重连（1/3）');
      const banner = renderShellStatusBanner(h, view, { onRetry: () => {} });
      assert.equal(banner.props['data-sh-reconnect-banner'], '1/3');
      assert.match(textOf(banner), /正在重连（1\/3）/);
      assert.equal(walk(banner).some((item) => item.props?.['data-sh-crash-retry'] !== undefined), false, '重连横幅没有第二个出口');
      assert.equal(view.readOnly, false);
    },
  },
  {
    name: 'disconnected → 与 reconnecting 同一幅画面（N/3）',
    snapshot: snapshotFor(SHELL_WIRING_PHASE.disconnected, { reconnectAttempt: 2 }),
    check(view) {
      assert.equal(view.chipLabel, '正在重连（2/3）');
      const banner = renderShellStatusBanner(h, view, {});
      assert.equal(banner.props['data-sh-reconnect-banner'], '2/3');
    },
  },
  {
    name: 'crashed → chip「主机异常」、整树只读、全部写操作禁用、横幅带 [重试]',
    snapshot: snapshotFor(SHELL_WIRING_PHASE.crashed, {
      banner: '主机已停止',
      droppedSessions: [{ id: 's1', name: 'COM3 温控' }],
    }),
    check(view) {
      assert.equal(view.chipState, 'error');
      assert.equal(view.chipLabel, SHELL_STATUS_TEXT.error);
      assert.equal(view.readOnly, true);
      assert.equal(view.hostRunning, false);
      const banner = renderShellStatusBanner(h, view, { onRetry: () => {} });
      assert.equal(banner.props['data-sh-crash-banner'], '1');
      assert.ok(walk(banner).some((item) => item.props?.['data-sh-crash-retry'] !== undefined), '[重试]');
      const tree = renderTree(view, [projection()]);
      const dot = walk(tree).find((item) => item.props?.className === 'sh-tree-dot');
      assert.equal(dot.props.style.background, 'var(--sh-border-3)', '灰点');
      assert.equal(walk(tree).find((item) => item.props?.['data-sh-tree-menu'] === 's:s1').props.disabled, true, '菜单禁用');
      assert.equal(walk(tree).find((item) => item.props?.['data-sh-tree-close'] === 's1').props.disabled, true, '关闭禁用');
      assert.equal(walk(tree).find((item) => item.props?.['data-sh-tree-action'] === 'new-session').props.disabled, true, '新建禁用');
    },
  },
  {
    name: 'crashed（多会话）→ 横幅点名被断开的会话数',
    snapshot: snapshotFor(SHELL_WIRING_PHASE.crashed, {
      banner: '主机已停止：2 个会话已断开',
      droppedSessions: [{ id: 's1', name: 'COM3 温控' }, { id: 's2', name: 'SSH 网关' }],
    }),
    check(view) {
      const banner = renderShellStatusBanner(h, view, { onRetry: () => {} });
      assert.equal(banner.props['data-sh-crash-banner'], '2');
      assert.match(textOf(banner), /主机已停止：2 个会话已断开/);
      assert.match(textOf(banner), /COM3 温控、SSH 网关/);
    },
  },
  {
    name: 'host-stopped → chip「已停止」、P12 只读、无重连横幅',
    snapshot: snapshotFor(SHELL_WIRING_PHASE.hostStopped),
    check(view) {
      assert.equal(view.chipState, 'stopped');
      assert.equal(view.chipLabel, SHELL_STATUS_TEXT.stopped);
      assert.equal(view.readOnly, true);
      assert.equal(view.banner, null);
      assert.equal(renderShellStatusBanner(h, view, {}), null);
      const tree = renderTree(view, [projection()]);
      assert.equal(walk(tree).find((item) => item.props?.['data-sh-tree-close'] === 's1').props.disabled, true);
    },
  },
];

for (const item of CASES) {
  test(`state: ${item.name}`, () => {
    const view = shellViewOf(item.snapshot);
    item.check(view);
  });
}
