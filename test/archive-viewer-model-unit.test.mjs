// U30 的模型侧验收：未分类的显示名只有一份，P9 分组不把原始键名画出去。
//
// UI §4.10 / §4.8：`uncategorized` 的显示名是「未分类」，历史面板（P9）按
// 「未分类 / COM / SSH」三组渲染，过滤只影响分组可见性，不影响删除语义。
// 名称与切分住在模型层（`archiveKeyLabel` / `historyGroupsOf`），界面照抄。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UNCATEGORIZED_PROJECT_KEY } from '../host/project-scope.js';
import { archiveKeyLabel } from '../client-src/model/archive-viewer-model.js';
import { HistoryBrowserModel, historyGroupsOf } from '../client-src/model/history-browser-model.js';

function entry(overrides = {}) {
  return {
    key: 'k1',
    transport: 'serial',
    name: 'COM3 #1',
    path: 'COM3',
    projectKey: UNCATEGORIZED_PROJECT_KEY,
    lastSessionId: 's1',
    lastUsedAt: 1000,
    ...overrides,
  };
}

test('archive: uncategorized renders as 未分类, never the raw key', () => {
  // 显示名的唯一出口：模型层这一份，界面不许自己再拼一次。
  assert.equal(archiveKeyLabel(UNCATEGORIZED_PROJECT_KEY), '未分类');
  assert.equal(archiveKeyLabel('dsh-io-workbench'), 'dsh-io-workbench', '普通项目名原样透传');

  // P9 分组：uncategorized 键（以及空键/缺键——与树同一口径）都进「未分类」组，
  // 组名是「未分类」，原始键名不出现在任何组的显示名里。
  const groups = historyGroupsOf([
    entry({ key: 'a', projectKey: UNCATEGORIZED_PROJECT_KEY }),
    entry({ key: 'b', projectKey: '' }),
    entry({ key: 'c', transport: 'ssh', projectKey: UNCATEGORIZED_PROJECT_KEY }),
    entry({ key: 'd', projectKey: 'dsh-io-workbench' }),
    entry({ key: 'e', transport: 'ssh', projectKey: 'dsh-io-workbench' }),
  ]);
  assert.deepEqual(groups.map((group) => group.label), ['未分类', 'COM', 'SSH']);
  assert.deepEqual(groups[0].entries.map((item) => item.key), ['a', 'b', 'c'], '空键也算未分类');
  assert.deepEqual(groups[1].entries.map((item) => item.key), ['d']);
  assert.deepEqual(groups[2].entries.map((item) => item.key), ['e']);
  for (const group of groups) {
    assert.notEqual(group.label, UNCATEGORIZED_PROJECT_KEY, '原始键名不许当组名');
  }

  // 过滤：只影响分组可见性，不影响删除语义（`filter` 只剩「未分类」一组）。
  const filtered = historyGroupsOf([
    entry({ key: 'a', projectKey: UNCATEGORIZED_PROJECT_KEY }),
    entry({ key: 'd', projectKey: 'dsh-io-workbench' }),
  ], UNCATEGORIZED_PROJECT_KEY);
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].key, UNCATEGORIZED_PROJECT_KEY);
  assert.equal(filtered[0].label, '未分类');
  assert.deepEqual(filtered[0].entries.map((item) => item.key), ['a']);
});

test('archive: HistoryBrowserModel.open accepts a project filter and [显示全部] clears it', () => {
  const entries = [
    entry({ key: 'a', projectKey: UNCATEGORIZED_PROJECT_KEY }),
    entry({ key: 'd', projectKey: 'dsh-io-workbench' }),
  ];
  const model = new HistoryBrowserModel({
    entries: () => entries,
    onChange: () => {},
  });

  model.open({ projectFilter: UNCATEGORIZED_PROJECT_KEY });
  let snapshot = model.getSnapshot();
  assert.equal(snapshot.historyBrowser.open, true);
  assert.equal(snapshot.historyBrowser.filter, UNCATEGORIZED_PROJECT_KEY);
  assert.deepEqual(model.historyGroups().map((group) => group.key), [UNCATEGORIZED_PROJECT_KEY],
    '过滤中只看得见「未分类」一组');

  // [显示全部]：清过滤，三组都回来；删除语义不受影响。
  model.clearProjectFilter();
  snapshot = model.getSnapshot();
  assert.equal(snapshot.historyBrowser.filter, null);
  assert.deepEqual(model.historyGroups().map((group) => group.key), [UNCATEGORIZED_PROJECT_KEY, 'com', 'ssh']);

  // 不带过滤打开：全部三组（默认视图不变）。
  model.close();
  model.open();
  assert.equal(model.getSnapshot().historyBrowser.filter, null);
  assert.equal(model.historyGroups().length, 3);
});
