import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  boot,
  byClass,
  findAll,
  flattenText,
  makeRouter,
  prepare,
  renderPanel,
  sessionById,
  sessionList,
} from './client-harness.mjs';

/**
 * 客户端的两个数：`archivedLines`（已归档、可从日志文件补回）与
 * `droppedLines`（真丢、重载也补不回）。0 的那一个不显示；两个都是 0 时
 * 整条不出现——与今天一样，不制造噪声。
 */

const line = (text, hostTime = 1) => ({ text, hostTime });

function socketOf(booted, id = 's1') {
  return booted.sockets.filter(item => item.path.includes(`sessionId=${id}`)).at(-1);
}

function emit(booted, frame, id = 's1') {
  const socket = socketOf(booted, id);
  assert.ok(socket, `missing stream for ${id}`);
  socket.message(frame);
}

const snapshotFrame = ({ lines = [line('kept')], droppedLines = 0, archivedLines = 0, id = 's1' } = {}) => ({
  type: 'snapshot',
  session: { id, path: 'COM18', baudRate: 115200 },
  lines,
  droppedLines,
  archivedLines,
  streamSeq: 1,
  streamLines: lines.length,
  streamDroppedFrames: 0,
  streamDroppedLines: 0,
});

function paneOf(tree, id = 's1') {
  return byClass(tree, 'dsl-pane').find(node => node.props['data-dsl-pane'] === id);
}

function lostNode(booted) {
  const nodes = byClass(paneOf(renderPanel(booted).tree), 'dsl-presence-stream-lost');
  assert.equal(nodes.length <= 1, true, '一条连接最多一条提示');
  return nodes[0] ?? null;
}

/** 提示的标题行（正文固定解释两种口径，不参与「0 不显示」的判断）。 */
function titleOf(node) {
  const bold = findAll(node, child => child.type === 'b');
  return bold.length > 0 ? flattenText(bold[0]) : '';
}

async function bootedPane() {
  const router = makeRouter({ 'serialLog/session/list': { ok: true, value: { sessions: sessionList(['s1']) } } });
  const booted = await prepare(boot({ router }));
  emit(booted, snapshotFrame());
  return booted;
}

test('缓冲两个数：快照同时给出已归档与真丢，视图两个都读', async () => {
  const booted = await bootedPane();
  emit(booted, snapshotFrame({ droppedLines: 5, archivedLines: 3 }));

  const session = sessionById(booted.logModel.getSnapshot(), 's1');
  assert.equal(session.droppedLines, 5, 'droppedLines 只表示「真丢」');
  assert.equal(session.archivedLines, 3, 'archivedLines 只表示「已归档、可补回」');

  const node = lostNode(booted);
  assert.ok(node, '有任一个数就显示提示');
  assert.equal(node.props['data-dsl-stream-lost-lines'], 5);
  assert.equal(node.props['data-dsl-stream-archived-lines'], 3);
  const copy = flattenText(node);
  assert.match(copy, /已归档 3 行/);
  assert.match(copy, /真丢 5 行/);
});

test('缓冲两个数：0 的那一个不显示，两个都 0 时整条不出现', async () => {
  const booted = await bootedPane();

  emit(booted, snapshotFrame({ droppedLines: 5, archivedLines: 0 }));
  let node = lostNode(booted);
  assert.ok(node);
  assert.match(titleOf(node), /真丢 5 行/);
  assert.doesNotMatch(titleOf(node), /已归档/, '0 不许显示成「已归档 0 行」');

  emit(booted, snapshotFrame({ droppedLines: 0, archivedLines: 3 }));
  node = lostNode(booted);
  assert.ok(node, '只有归档数时也要给出「可以从哪里补回」');
  assert.match(titleOf(node), /已归档 3 行/);
  assert.doesNotMatch(titleOf(node), /真丢/, '0 不许显示成「真丢 0 行」');

  emit(booted, snapshotFrame({ droppedLines: 0, archivedLines: 0 }));
  assert.equal(lostNode(booted), null, '两个都 0：整行不出现，不制造噪声');
});

test('缓冲两个数：英文界面同样按口径分两句，0 也不显示', async () => {
  const booted = await bootedPane();
  emit(booted, snapshotFrame({ droppedLines: 5, archivedLines: 3 }));
  const node = byClass(paneOf(renderPanel(booted, 'en').tree), 'dsl-presence-stream-lost')[0];
  assert.ok(node);
  const copy = flattenText(node);
  assert.match(copy, /3 line\(s\) archived/);
  assert.match(copy, /5 truly lost/);
  assert.doesNotMatch(copy, /已归档/, '英文界面不许露出中文');
});

test('缓冲两个数：历史记录/回放界面同样只认这两个数，不再另加一份估算', async () => {
  const booted = await bootedPane();
  emit(booted, snapshotFrame({ droppedLines: 2, archivedLines: 9 }));
  const session = sessionById(booted.logModel.getSnapshot(), 's1');
  assert.equal(session.droppedLines, 2);
  assert.equal(session.archivedLines, 9);
  // 同一帧重复到达：两个数都不变，不累加。
  emit(booted, snapshotFrame({ droppedLines: 2, archivedLines: 9 }));
  const again = sessionById(booted.logModel.getSnapshot(), 's1');
  assert.equal(again.droppedLines, 2);
  assert.equal(again.archivedLines, 9);
});
