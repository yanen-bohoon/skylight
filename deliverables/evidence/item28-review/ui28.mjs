/**
 * item 28 评审：真实 client.js 渲染树上的「到限提示」与行号（自写，不引用开发脚本）。
 * 运行：node ui28.mjs
 */
const WS = 'C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist';
const H = await import(`file:///${WS}/test/client-harness.mjs`);
const { boot, findAll, flattenText, makeRouter, prepare, renderPanel } = H;
const I18N = await import(`file:///${WS}/client-src/lib/i18n.js`);
const zh = I18N.zh;
const MV = await import(`file:///${WS}/client-src/model/archive-viewer-model.js`);

const say = (...args) => console.log(...args);
const section = title => { say(''); say(`===== ${title} =====`); };

const PROJECT_KEY = 'io-workbench-default';

function serialHistoryEntry() {
  return {
    key: 'serial:serial-log-1', transport: 'serial', origin: 'human', label: 'COM18', path: 'COM18',
    stableId: 'COM18', dshSessionId: '', projectKey: PROJECT_KEY, lastSessionId: 'serial-log-1',
    createdAt: Date.parse('2025-03-10T08:00:00.000Z'),
    lastUsedAt: Date.parse('2025-03-10T08:05:00.000Z'),
    archivedAt: Date.parse('2025-03-10T08:06:00.000Z'),
    lines: [{ text: 'boot ok', hostTime: Date.parse('2025-03-10T08:00:01.000Z'), source: null, kind: 'rx' }],
  };
}
function storageWithHistory() {
  const state = new Map();
  return {
    getItem(key) { return key === 'dsh.serial-log.session-history.v1' ? JSON.stringify([serialHistoryEntry()]) : (state.has(key) ? state.get(key) : null); },
    setItem(key, value) { state.set(String(key), String(value)); },
    removeItem(key) { state.delete(key); },
    clear() { state.clear(); },
  };
}
function routerWithLogs({ page }) {
  return makeRouter({
    'serialLog/session/list': { ok: true, value: { projectKey: PROJECT_KEY, sessions: [] } },
    'serialLog/logs/sessions': () => ({ ok: true, value: { sessions: [] } }),
    'serialLog/logs/prune': () => ({ ok: true, value: { deleted: 0, freedBytes: 0, days: 3, errors: [] } }),
    'serialLog/logs/settings': () => ({ ok: true, value: { settings: { retentionDays: 3 } } }),
    'serialLog/logs/read': payload => page(payload),
  });
}
async function bootWithHistory(options) {
  const booted = await prepare(boot({ router: routerWithLogs(options), storage: storageWithHistory() }));
  booted.logModel.openHistoryBrowser();
  for (let i = 0; i < 12; i += 1) await new Promise(resolve => setTimeout(resolve, 0));
  return booted;
}

/** 用一串 ndjson 记录造一个「一次一页」的 Host。 */
function pagedFromRecords(records, pagesOf) {
  const all = Buffer.from(`${records.join('\n')}\n`, 'utf8');
  const breaks = [];
  let cursor = 0;
  while (cursor < all.length) {
    const next = Math.min(all.length, cursor + pagesOf);
    // 必须切在换行之后，保证一页只含完整行
    let cut = all.indexOf(0x0a, next - 1);
    if (cut < 0) cut = all.length - 1;
    cut += 1;
    breaks.push({ start: cursor, end: cut });
    cursor = cut;
  }
  return payload => {
    const offset = payload?.offsetBytes ?? 0;
    const page = breaks.find(item => item.start === offset);
    if (!page) return { ok: true, value: { bytes: '', eof: true, badLines: 0, nextOffsetBytes: offset } };
    return {
      ok: true,
      value: {
        bytes: all.subarray(page.start, page.end).toString('base64'),
        eof: page.end === all.length,
        badLines: 0,
        nextOffsetBytes: page.end,
      },
    };
  };
}

async function loadUntilEof(booted, max = 3000) {
  for (let i = 0; i < max; i += 1) {
    if (booted.logModel.getSnapshot().logViewer.eof === true) return i;
    await booted.logModel.loadMoreLogLines();
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  return max;
}
function numAfter(text, marker, suffix) {
  const match = text.match(new RegExp(`${marker} (\\d+) ${suffix}`));
  return match === null ? null : Number(match[1]);
}
function viewerNode(tree) {
  return findAll(tree, node => node.props?.['data-dsl-log-viewer'] === 'serial-log-1')[0];
}
function coverageHints(node) {
  return findAll(node, item => item.props?.['data-dsl-log-viewer-coverage'] === 'true');
}

// ---------------------------------------------------------------- C1 行闸门提示
section('C1 行闸门提示（真实 client.js 渲染树）');
{
  const records = [];
  for (let i = 1; i <= 40050; i += 1) records.push(JSON.stringify({ t: 1700000000000 + i, s: 'rx', x: `line-${i}\n` }));
  const booted = await bootWithHistory({ page: pagedFromRecords(records, 20000) });
  await booted.logModel.openLogViewer({ sessionId: 'serial-log-1', directoryName: 'serial-log-1' });
  await loadUntilEof(booted);
  const view = booted.logModel.getSnapshot().logViewer;
  const tree = renderPanel(booted).tree;
  const viewer = viewerNode(tree);
  const hints = coverageHints(viewer);
  const text = flattenText(hints[0]);
  const rows = findAll(viewer, node => node.props?.['data-dsl-line'] !== undefined);
  const indexes = rows.map(row => Number(row.props['data-dsl-line']));
  const expected = zh.logViewerCoverageLimited.replace('{kept}', String(view.loadedLines)).replace('{dropped}', String(view.droppedOldest));
  say(`loadedLines=${view.loadedLines} droppedOldest=${view.droppedOldest} residentBytes=${view.residentBytes} residentLimit=${view.residentLimit}`);
  say(`提示节点数=${hints.length}  提示文本=「${text}」`);
  say(`期望模板=「${expected}」`);
  say(`逐字符相等=${text === expected}`);
  say(`DOM 行数=${rows.length}（应等于 loadedLines=${view.loadedLines}）  行号 ${indexes[0]}..${indexes.at(-1)} 唯一=${new Set(indexes).size === indexes.length} 升序=${indexes.every((v, i, a) => i === 0 || v > a[i - 1])}`);
  say(`提示里的 N=${numAfter(text, '最近', '行')}，与真实驻留行数相等=${numAfter(text, '最近', '行') === view.loadedLines}；上限 residentLimit=${view.residentLimit}`);
  say(`丢弃计数 K=${numAfter(text, '丢弃更早的', '行')}，独立计数（喂 40050 行 − 驻留 ${view.loadedLines}）=${40050 - view.loadedLines}`);
}

// ---------------------------------------------------------------- C2 字节闸门提示
section('C2 字节闸门提示（真实 client.js 渲染树，1 MiB/行 × 12 行）');
{
  const lineText = 'X'.repeat(1024 * 1024);
  const one = `${JSON.stringify({ t: 1700000000000, s: 'rx', x: `${lineText}\n` })}\n`;
  const pageBytes = Buffer.byteLength(one, 'utf8');
  const page = payload => {
    const offset = payload?.offsetBytes ?? 0;
    const index = Math.floor(offset / pageBytes);
    if (index >= 12) return { ok: true, value: { bytes: '', eof: true, badLines: 0, nextOffsetBytes: offset } };
    return {
      ok: true,
      value: { bytes: Buffer.from(one, 'utf8').toString('base64'), eof: index === 11, badLines: 0, nextOffsetBytes: offset + pageBytes },
    };
  };
  const booted = await bootWithHistory({ page });
  await booted.logModel.openLogViewer({ sessionId: 'serial-log-1', directoryName: 'serial-log-1' });
  await loadUntilEof(booted);
  const view = booted.logModel.getSnapshot().logViewer;
  const tree = renderPanel(booted).tree;
  const viewer = viewerNode(tree);
  const hints = coverageHints(viewer);
  const text = flattenText(hints[0]);
  const rows = findAll(viewer, node => node.props?.['data-dsl-line'] !== undefined);
  const indexes = rows.map(row => Number(row.props['data-dsl-line']));
  say(`每行 1024×1024 码元 → 每行估算 ${1024 * 1024 * 2} B；上限 ${view.residentLimitBytes} B`);
  say(`loadedLines=${view.loadedLines} droppedOldest=${view.droppedOldest} residentBytes=${view.residentBytes} pagesLoaded=${view.pagesLoaded}`);
  say(`提示节点数=${hints.length}  提示文本=「${text}」`);
  const expectedText = '仅显示最近 8 行（已丢弃更早的 4 行）；更早的内容请在文件里查看。';
  say(`应逐字符等于=「${expectedText}」→ ${text === expectedText}`);
  say(`DOM 行数=${rows.length} 行号=${JSON.stringify(indexes)} 唯一=${new Set(indexes).size === indexes.length} 升序=${indexes.every((v, i, a) => i === 0 || v > a[i - 1])}`);
  say(`提示里的 N=${numAfter(text, '最近', '行')} == 真实驻留 ${view.loadedLines}？ ${numAfter(text, '最近', '行') === view.loadedLines}（不拿上限 ${view.residentLimit} 冒充）`);
  say(`丢弃计数 K=${numAfter(text, '丢弃更早的', '行')}；独立计数 12 页 − 驻留 8 行 = 4 → ${numAfter(text, '丢弃更早的', '行') === 4}`);
  // 两处提示都只在同一节点出现一次（没有第二句互相打架的提示）
  const allWarnings = findAll(viewer, node => String(node.props?.className ?? '').includes('dsl-log-viewer-warning'));
  say(`查看器里 warning 节点数=${allWarnings.length}（过滤提示 + 覆盖提示；本场无过滤应为 1）`);
}

// ---------------------------------------------------------------- C3 行号与文件行号对齐
section('C3 行号是否等于文件里的真实行号（丢弃之后不重新从 1 编号）');
{
  // 文件里第 1..90 行，每行 100 KB → 字节闸门只留最后 81 行，行号必须仍然是 10..90
  const lineText = 'Y'.repeat(100 * 1024);
  const one = `${JSON.stringify({ t: 1700000000000, s: 'rx', x: `${lineText}\n` })}\n`;
  const pageBytes = Buffer.byteLength(one, 'utf8');
  const page = payload => {
    const offset = payload?.offsetBytes ?? 0;
    const index = Math.floor(offset / pageBytes);
    if (index >= 90) return { ok: true, value: { bytes: '', eof: true, badLines: 0, nextOffsetBytes: offset } };
    return {
      ok: true,
      value: { bytes: Buffer.from(one, 'utf8').toString('base64'), eof: index === 89, badLines: 0, nextOffsetBytes: offset + pageBytes },
    };
  };
  const booted = await bootWithHistory({ page });
  await booted.logModel.openLogViewer({ sessionId: 'serial-log-1', directoryName: 'serial-log-1' });
  await loadUntilEof(booted);
  const view = booted.logModel.getSnapshot().logViewer;
  const rows = findAll(viewerNode(renderPanel(booted).tree), node => node.props?.['data-dsl-line'] !== undefined);
  const indexes = rows.map(row => Number(row.props['data-dsl-line']));
  say(`90 行 × 100 KB，字节闸门后 loadedLines=${view.loadedLines} dropped=${view.droppedOldest}`);
  say(`DOM 行号 = ${JSON.stringify(indexes)}（文件真实行号是 1..90 里的最后 ${view.loadedLines} 行）`);
  say(`等于 ${90 - view.loadedLines + 1}..90？${indexes[0] === 90 - view.loadedLines + 1 && indexes.at(-1) === 90}`);
}

console.log('\n<<<DONE>>>');
