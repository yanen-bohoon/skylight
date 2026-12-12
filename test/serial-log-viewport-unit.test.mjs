import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SerialLogViewport, followsLogTail } from '../client-src/model/serial-log-viewport.js';
import { LOG_ROW_HEIGHT } from '../client-src/lib/model-constants.js';

/**
 * 串口视口对象的单元测试：不建 DOM，测量与写回都是假函数。
 *
 * 视口对象只做几何决策（该滚到哪、该不该补偿、token 是否失效），所以这里喂
 * 合成几何、断言注入的写回被调了几次、带了什么值。面板的 React 接线不在这里，
 * 由 test/log-render-budget.test.mjs 的源级守门看住。
 */
function makeViewport(options = {}) {
  const io = {
    rowHeight: options.rowHeight ?? null,
    scrollHeight: options.scrollHeight ?? 1080,
    clientHeight: options.clientHeight ?? 400,
    scrollTop: options.scrollTop ?? 0,
    writes: [],
    measured: [],
  };
  const viewport = new SerialLogViewport({
    measureRowHeight(element) {
      io.measured.push(element);
      return typeof io.rowHeight === 'function' ? io.rowHeight(element) : io.rowHeight;
    },
    readScrollState() {
      return { scrollTop: io.scrollTop, height: io.clientHeight, scrollHeight: io.scrollHeight };
    },
    writeScrollTop(element, top) {
      if (element === null || element === undefined) return false;
      io.writes.push(top);
      // 浏览器会把位置夹进内容范围；element 本身保留原始写入值，断言各取所需。
      io.scrollTop = Math.max(0, Math.min(top, io.scrollHeight - io.clientHeight));
      element.scrollTop = top;
      return true;
    },
  });
  return { viewport, io };
}

test('跟随判据只有一处：自动滚动关掉或暂停都不贴尾', () => {
  assert.equal(followsLogTail({}), true);
  assert.equal(followsLogTail({ autoScroll: false }), false);
  assert.equal(followsLogTail({ paused: true }), false);
  assert.equal(followsLogTail({ follow: false }), false);

  const { viewport } = makeViewport();
  assert.equal(viewport.following(), true);
  assert.equal(viewport.following({ paused: true }), false);
  viewport.report({ following: false });
  assert.equal(viewport.following(), false);
});

test('追加时锚定：跟随时写到底部，上滚后原地不动，暂停/关自动滚动不写', () => {
  const { viewport, io } = makeViewport({ scrollHeight: 1080 });
  const element = { scrollTop: 0 };

  // 跟随：新行到达后的提交把滚动条钉到内容末尾（写的是注入测量出的 scrollHeight）。
  assert.equal(viewport.pinToTail(element, { autoScroll: true, paused: false }), true);
  assert.deepEqual(io.writes, [1080]);

  // 上滚：阅读位置不动，新行只增长下方内容。
  assert.equal(viewport.report({ scrollTop: 5400, height: 400, following: false }), true);
  assert.equal(viewport.scrollTop, 5400);
  assert.equal(viewport.pinToTail(element), false);
  assert.deepEqual(io.writes, [1080], '上滚后贴尾不再写 DOM');

  // 暂停：可见行不增长，即使自动滚动还开着也不许动。
  const paused = makeViewport().viewport;
  assert.equal(paused.pinToTail({ scrollTop: 0 }, { autoScroll: true, paused: true }), false);
  // 关掉自动滚动同理：只保留用户的滚动位置。
  assert.equal(paused.pinToTail({ scrollTop: 0 }, { autoScroll: false, paused: false }), false);
});

test('暂停时不滚：追加提交的 sync 既不补偿也不贴尾', () => {
  const { viewport, io } = makeViewport({ scrollHeight: 2700 });
  viewport.report({ scrollTop: 1350, height: 400, following: true });
  assert.deepEqual(
    viewport.sync({ scrollTop: 1350 }, { autoScroll: true, paused: true }),
    { writtenBack: false, pinned: false },
  );
  assert.deepEqual(io.writes, []);
  assert.equal(viewport.scrollTop, 1350);

  // 恢复后同一提交重新贴尾。
  assert.equal(viewport.sync({ scrollTop: 1350 }, { autoScroll: true, paused: false }).pinned, true);
  assert.deepEqual(io.writes, [2700]);
});

test('裁切补偿：非跟随时往回挪 k 行，跟随时只递增 token', () => {
  const { viewport } = makeViewport();
  viewport.report({ scrollTop: 5400, height: 400, rowHeight: LOG_ROW_HEIGHT, following: false });
  assert.equal(viewport.noteTrimmed(30), true);
  assert.equal(viewport.scrollTop, 5400 - 30 * LOG_ROW_HEIGHT);
  assert.equal(viewport.trimToken, 1);

  // 跟随时位置由贴尾决定，补偿不在这里做，但 token 仍要失效。
  viewport.report({ following: true });
  const top = viewport.scrollTop;
  viewport.noteTrimmed(30);
  assert.equal(viewport.scrollTop, top);
  assert.equal(viewport.trimToken, 2);

  // 不会挪成负数；非正数 dropped 不产生 token。
  const low = makeViewport().viewport;
  low.report({ scrollTop: 100, rowHeight: LOG_ROW_HEIGHT, following: false });
  low.noteTrimmed(30);
  assert.equal(low.scrollTop, 0);
  assert.equal(low.noteTrimmed(0), false);
  assert.equal(low.trimToken, 1);
});

test('行高变化：实测优先，分数保留，0.01px 死区', () => {
  const { viewport, io } = makeViewport({ rowHeight: 30 });
  const element = {};
  assert.equal(viewport.report({ scrollTop: 3000, height: 400, element }), true);
  assert.deepEqual(io.measured, [element], '上报元素时由视口调注入的测量函数');
  assert.equal(viewport.rowHeight, 30);

  io.rowHeight = 27.4;
  viewport.report({ scrollTop: 3000, element });
  assert.equal(viewport.rowHeight, 27.4, '分数行高必须被采纳');

  io.rowHeight = 27.401;
  viewport.report({ scrollTop: 3000, element });
  assert.equal(viewport.rowHeight, 27.4, '0.01px 以内是浮点噪声');

  // 显式 rowHeight 走同一条采纳规则（面板尺寸观察器与测试直调仍可用）。
  const explicit = makeViewport().viewport;
  assert.equal(explicit.report({ scrollTop: 0, rowHeight: 30 }), true);
  assert.equal(explicit.rowHeight, 30);
  explicit.report({ scrollTop: 3000, following: false });
  explicit.noteTrimmed(10);
  assert.equal(explicit.scrollTop, 3000 - 10 * 30, '补偿用实测行高');
});

test('上报无效值不覆盖已记录的几何，有效值取整', () => {
  const { viewport } = makeViewport();
  viewport.report({ scrollTop: 1234.6, height: 400.4, rowHeight: 27 });
  assert.equal(viewport.scrollTop, 1235, 'scrollTop 四舍五入');
  assert.equal(viewport.viewportHeight, 400, '视口高度四舍五入');
  assert.equal(viewport.report({ scrollTop: Number.NaN, height: Number.NaN }), false);
  assert.equal(viewport.scrollTop, 1235);
  assert.equal(viewport.viewportHeight, 400);
  viewport.report({ scrollTop: -50 });
  assert.equal(viewport.scrollTop, 0, '负位置夹到 0');
});

test('token 失效：只有 token 变了才写回一次，元素缺失留待重试', () => {
  const { viewport, io } = makeViewport();
  const element = { scrollTop: 0 };
  viewport.report({ scrollTop: 5400, height: 400, rowHeight: LOG_ROW_HEIGHT, following: false });
  assert.equal(viewport.writeBack(element), false, '没有裁行就不碰滚动条');
  assert.equal(io.writes.length, 0);

  viewport.noteTrimmed(30);
  assert.equal(viewport.writeBack(element), true);
  assert.equal(element.scrollTop, 5400 - 30 * LOG_ROW_HEIGHT);
  assert.deepEqual(io.writes, [5400 - 30 * LOG_ROW_HEIGHT]);
  assert.equal(viewport.writeBack(element), false, '同一 token 不重复写');

  // 后台 pane 还没挂载：不能消费 token，等元素挂上来再补。
  viewport.noteTrimmed(30);
  assert.equal(viewport.writeBack(null), false);
  assert.equal(viewport.writeBack(element), true);
  assert.equal(element.scrollTop, 5400 - 60 * LOG_ROW_HEIGHT);

  // 跟随时 token 也失效，但位置由贴尾负责，补偿不写。
  viewport.report({ following: true });
  viewport.noteTrimmed(30);
  const writes = io.writes.length;
  assert.equal(viewport.writeBack(element), false);
  assert.equal(io.writes.length, writes, '跟随状态下不做补偿写入');
  assert.equal(viewport.writeBack(element), false, 'token 已被消费');
});

test('跳到底部：恢复跟随、读到夹回后的位置，待写 token 作废', () => {
  const { viewport, io } = makeViewport({ scrollHeight: 2000, clientHeight: 400 });
  const element = { scrollTop: 0 };
  viewport.report({ scrollTop: 5400, height: 400, following: false });
  viewport.noteTrimmed(30);

  assert.equal(viewport.jumpToTail(element), true);
  assert.equal(io.writes.at(-1), 2000);
  assert.equal(viewport.follow, true);
  assert.equal(viewport.scrollTop, 1600, '写回后读到浏览器夹回的位置');
  assert.equal(viewport.viewportHeight, 400);
  assert.equal(viewport.writeBack(element), false, '跳到底后裁行补偿作废');
});

test('快照夹回与清空复位', () => {
  const { viewport } = makeViewport();
  viewport.report({ scrollTop: 5000, height: 400, rowHeight: 27, following: false });
  assert.equal(viewport.clampToBuffer(100), true);
  assert.equal(viewport.scrollTop, 100 * 27 - 400, '位置夹进新缓冲');
  assert.equal(viewport.clampToBuffer(1000), false, '位置仍在新缓冲内时不动');

  viewport.reset();
  assert.equal(viewport.scrollTop, 0);
  assert.equal(viewport.follow, true);
});
