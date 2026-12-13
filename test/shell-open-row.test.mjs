// N3（U26 L2 半修）：新建会话的乐观 opening 行必须在树里看得见（UI §9.1 先画后确认）。
//
// 这里守的是「渲染消费者」：控制器把乐观行放进快照之后，树组件真的把它画成一行
// （「打开中」pill、70% 不透明、opening 的黄点），而不是只留一个没人读的字段。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RESET_EVENT_NAME } from '../host/protocol.js';
import { createSessionTreeView } from '../client-src/ui/tree.js';

function fakeReact() {
  const state = [];
  const cleanups = [];
  let index = 0;
  return {
    React: {
      useState(initial) {
        const slot = index;
        if (state.length <= slot) state[slot] = typeof initial === 'function' ? initial() : initial;
        index += 1;
        return [state[slot], (next) => { state[slot] = typeof next === 'function' ? next(state[slot]) : next; }];
      },
      // 树的事件订阅在 effect 里：测试里同步跑一次，才能收到首帧 reset。
      useEffect(effect) {
        const cleanup = effect();
        if (typeof cleanup === 'function') cleanups.push(cleanup);
        return undefined;
      },
    },
    reset() {
      while (cleanups.length > 0) cleanups.pop()();
      index = 0;
    },
  };
}

let keySeq = 0;
function render(type, props, ...children) {
  keySeq += 1;
  return { key: props?.key ?? keySeq, type, props: { ...(props ?? {}), children: children.flat(Infinity) } };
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

const optimisticRow = (overrides = {}) => ({
  type: 'optimistic-open',
  opId: 'new:1:serial:COM3 · 115200',
  sessionType: 'serial',
  name: 'COM3 · 115200 #1',
  project: 'uncategorized',
  agent: '',
  openedBy: 'human',
  state: 'opening',
  path: 'COM3',
  baudRate: 115200,
  hint: '',
  reason: '',
  failed: false,
  ...overrides,
});

const realRow = (overrides = {}) => ({
  id: 's1',
  sessionType: 'serial',
  name: 'COM3 · 115200 #1',
  project: 'uncategorized',
  agent: '',
  openedBy: 'human',
  openedAt: 1,
  state: 'connected',
  active: true,
  unread: false,
  path: 'COM3',
  baudRate: 115200,
  ...overrides,
});

/** 真树组件 + 一条假事件连接：可以先画首帧 reset 再画乐观行。 */
function mountTree({ optimistic = [], sessions = null } = {}) {
  const listeners = new Set();
  const socket = {
    addEventListener(type, listener) { if (type === 'message') listeners.add(listener); },
    removeEventListener(type, listener) { listeners.delete(listener); },
    close() {},
  };
  const fake = fakeReact();
  const View = createSessionTreeView({ React: fake.React, render });
  const props = { connectionSeam: { events: () => ({ socket }) }, optimistic };
  fake.reset();
  View(props);
  if (sessions !== null) {
    for (const listener of [...listeners]) {
      listener({ data: JSON.stringify({ type: RESET_EVENT_NAME, seq: 0, data: { sessions, projectKey: null, head: 0 } }) });
    }
  }
  fake.reset();
  return View(props);
}

test('N3: an optimistic opening row has a visible consumer in the tree', () => {
  const node = mountTree({ optimistic: [optimisticRow()] });

  const row = walk(node).find((item) => item.props?.['data-sh-tree-row'] === 's:new:1:serial:COM3 · 115200');
  assert.ok(row, '乐观 opening 行真的落在树里');
  assert.equal(row.props.style.opacity, '0.7', '未确认前 70% 不透明（§9.1）');
  assert.match(row.props.className, /sh-tree-opening/, 'opening 行有自己的样式钩子');

  const pill = walk(node).find((item) => item.props?.['data-sh-tree-opening'] === 'new:1:serial:COM3 · 115200');
  assert.ok(pill, '「打开中」pill 是可见消费者');
  assert.match(textOf(pill), /打开中/);

  const dot = walk(row).find((item) => item.props?.className === 'sh-tree-dot');
  assert.equal(dot.props.style.background, 'var(--sh-warn)', 'opening 黄点');
});

test('N3: the 15s hint and a failed opening row are visible too', () => {
  const hinted = mountTree({ optimistic: [optimisticRow({ hint: '仍在打开…' })] });
  const hintPill = walk(hinted).find((item) => item.props?.['data-sh-tree-opening'] !== undefined);
  assert.match(textOf(hintPill), /打开中 · 仍在打开…/);

  const failed = mountTree({ optimistic: [optimisticRow({ state: 'error', failed: true, reason: 'serial/open-failed · 端口被占用' })] });
  const errorPill = walk(failed).find((item) => item.props?.['data-sh-tree-open-error'] !== undefined);
  assert.ok(errorPill, '失败行就地转错（不消失）');
  assert.match(textOf(errorPill), /端口被占用/);
});

test('N3: a confirmed (open) or already-real row is not drawn twice', () => {
  const confirmed = mountTree({ optimistic: [optimisticRow({ state: 'open' })] });
  assert.equal(walk(confirmed).some((item) => item.props?.['data-sh-tree-opening'] !== undefined), false, 'open 交给事件面真行');

  // 真行已经同 project+agent+name 出现：乐观行不重复画。
  const node = mountTree({ optimistic: [optimisticRow()], sessions: [realRow()] });
  const rows = walk(node).filter((item) => item.props?.['data-sh-tree-row'] === 's:new:1:serial:COM3 · 115200'
    || item.props?.['data-sh-tree-row'] === 's:s1');
  assert.deepEqual(rows.map((item) => item.props['data-sh-tree-row']), ['s:s1'], '只剩主机给的真行');
});
