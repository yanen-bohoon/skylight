#!/usr/bin/env node
/**
 * U-log-persist-retention · item 27 后置：查看器驻留「双闸门」（行数 + UTF-16 字节）实测证据。
 *
 * 复跑（仓库根目录，Windows / Node 24）：
 *   node --expose-gc deliverables/evidence/log-viewer-byte-gate/gate-evidence.mjs
 *
 * 只写 %TEMP%（本脚本其实不写盘）与内存，不碰 `~/.dsh`；界面那两段用仓库自带的
 * `test/client-harness.mjs` 起真实 `client.js`（产品入口），不是手拼字符串。
 */
import { boot, findAll, flattenText, makeRouter, prepare, renderPanel } from '../../../test/client-harness.mjs';
import { zh } from '../../../client-src/lib/i18n.js';
import {
  ArchiveViewerModel,
  MAX_VIEWER_BYTES,
  MAX_VIEWER_LINES,
  estimateViewerLineBytes,
} from '../../../client-src/model/archive-viewer-model.js';

const lines = [];
const say = (text = '') => {
  lines.push(text);
  console.log(text);
};
const pass = (ok, label) => {
  say(`  [${ok ? 'PASS' : 'FAIL'}] ${label}`);
  if (!ok) process.exitCode = 1;
};
const mib = value => `${(value / 1024 / 1024).toFixed(2)} MiB`;

const FIXED_NOW = Date.parse('2025-03-10T08:00:00.000Z');

/** 一条长行的一页：`chars` 个字符的文本，一页一行。 */
function longLineBody(chars, index = 1) {
  return `${JSON.stringify({ t: FIXED_NOW + index, s: 'rx', x: `${'X'.repeat(chars)}\n` })}\n`;
}

/** 假 Host：一条长行一页，按 offset 现算，不把整份样本留在内存里。 */
function longLineHost(chars, pageCount, { eofAtEnd = false } = {}) {
  const first = longLineBody(chars, 1);
  const pageLength = Buffer.byteLength(first, 'utf8');
  const calls = [];
  return {
    calls,
    pageLength,
    pageCount,
    async fetchPage(request) {
      calls.push({ ...request });
      const index = Math.floor(request.offsetBytes / pageLength);
      if (index >= pageCount) {
        return { ok: true, value: { bytes: '', eof: true, badLines: 0, nextOffsetBytes: request.offsetBytes } };
      }
      const body = longLineBody(chars, index + 1);
      return {
        ok: true,
        value: {
          bytes: Buffer.from(body, 'utf8').toString('base64'),
          eof: eofAtEnd === true && index === pageCount - 1,
          badLines: 0,
          nextOffsetBytes: request.offsetBytes + pageLength,
        },
      };
    },
  };
}

/** 页表式假 Host（一行一页），用来逐页记录驻留行号序列。 */
function pagedLineHost(count, chars) {
  const pages = [];
  let offset = 0;
  for (let index = 0; index < count; index += 1) {
    const body = longLineBody(chars, index + 1);
    pages.push({ offset, body });
    offset += body.length;
  }
  return async (request) => {
    const page = pages.find(item => item.offset === request.offsetBytes);
    if (page === undefined) throw new Error(`unexpected offset ${request.offsetBytes}`);
    return {
      ok: true,
      value: {
        bytes: Buffer.from(page.body, 'utf8').toString('base64'),
        eof: false,
        badLines: 0,
        nextOffsetBytes: page.offset + page.body.length,
      },
    };
  };
}

function heapUsed() {
  if (typeof global.gc === 'function') global.gc();
  return process.memoryUsage().heapUsed;
}

// ───────────────────────────────────────────────────────────────────────────
say('== 0. 默认值与字节口径 ==');
say(`MAX_VIEWER_LINES = ${MAX_VIEWER_LINES}`);
say(`MAX_VIEWER_BYTES = ${MAX_VIEWER_BYTES} B (${mib(MAX_VIEWER_BYTES)})`);
say(`估算口径：2 × text.length（UTF-16，每码元 2 B）`);
pass(MAX_VIEWER_LINES === 40000, '行闸门默认值仍是 40000（不动）');
pass(MAX_VIEWER_BYTES === 16 * 1024 * 1024, '字节闸门默认值 16 MiB，真实存在');
pass(estimateViewerLineBytes({ text: '中' }) === 2, '中文 1 字按 2 B（UTF-16），不是 UTF-8 的 3 B');
pass(estimateViewerLineBytes({ text: '中文ab' }) === 8, '4 个码元 = 8 B');
const empty = new ArchiveViewerModel({});
pass(empty.getSnapshot().residentLimit === 40000, '默认快照 residentLimit = 40000');
pass(empty.getSnapshot().residentLimitBytes === MAX_VIEWER_BYTES, '默认快照 residentLimitBytes = 16 MiB');
pass(empty.getSnapshot().residentBytes === 0, '空查看器记账 0 B');

// ───────────────────────────────────────────────────────────────────────────
say('');
say('== 用例① 100 KB 长行连续灌入：必须在上限处停下 ==');
{
  const chars = 100 * 1024;
  const perLine = estimateViewerLineBytes({ text: 'X'.repeat(chars) });
  const pageCount = 90;
  const host = longLineHost(chars, pageCount);
  const viewer = new ArchiveViewerModel({ fetchPage: host.fetchPage });
  const before = heapUsed();
  const t0 = process.hrtime.bigint();
  await viewer.open({ sessionId: 'long-lines', directoryName: 'long-lines' });
  while (viewer.getSnapshot().pagesLoaded < pageCount) await viewer.loadMore();
  const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6;
  const heapAfter = heapUsed();
  const snapshot = viewer.getSnapshot();

  const actualUtf16 = snapshot.lines.reduce((sum, line) => sum + line.text.length * 2, 0);
  say(`  每行文本 ${chars} 码元 → 记账 ${perLine} B（200.00 KiB）`);
  say(`  页数 ${snapshot.pagesLoaded} / ${pageCount}，读页耗时 ${elapsedMs.toFixed(1)} ms`);
  say(`  驻留行数 = ${snapshot.loadedLines}（行闸门 40000 远未到）`);
  say(`  记账驻留字节 = ${snapshot.residentBytes} B (${mib(snapshot.residentBytes)})`);
  say(`  独立复算 2×length 和 = ${actualUtf16} B (${mib(actualUtf16)})`);
  say(`  字节上限 = ${MAX_VIEWER_BYTES} B (${mib(MAX_VIEWER_BYTES)})`);
  say(`  再留一行 = ${snapshot.residentBytes + perLine} B > 上限 → 确实停在边界，不是提前收手`);
  say(`  已丢弃最旧 = ${snapshot.droppedOldest} 行；驻留行号 ${snapshot.lines[0].index}..${snapshot.lines[snapshot.lines.length - 1].index}`);
  const heapDelta = heapAfter - before;
  say(`  【实际 vs 估算】V8 heapUsed 增量 = ${heapDelta} B (${mib(heapDelta)})；其中按口径估算的字符数据 ${snapshot.residentBytes} B，`);
  say(`  差 ${heapDelta - snapshot.residentBytes} B。差额为负是因为样本全是 ASCII：V8 对 Latin-1 文本用 one-byte 表示`);
  say(`  （1 B/码元），口径按 UTF-16 记 2 B，所以对 ASCII 是**保守 2 倍**；中文等非 Latin-1 文本才真的 2 B/码元（①b 按口径验证）。`);
  pass(snapshot.residentBytes === actualUtf16, '记账字节 = 逐行 2×length 独立的实际和');
  pass(snapshot.residentBytes <= MAX_VIEWER_BYTES, '驻留字节 ≤ 上限');
  pass(snapshot.residentBytes + perLine > MAX_VIEWER_BYTES, '再多一行就超限（停在边界）');
  pass(snapshot.loadedLines === 81, `81 行 = floor(16 MiB / 200 KiB)；实际 ${snapshot.loadedLines}`);
  pass(snapshot.coverageLimited === true && snapshot.droppedOldest === 9, '丢弃 9 行并置 coverageLimited');
  pass(snapshot.lines[0].index === 10 && snapshot.lines[snapshot.lines.length - 1].index === 90, '驻留的是最后 81 行（行号 10..90）');
  viewer.close();
}

// ───────────────────────────────────────────────────────────────────────────
say('');
say('== 用例①b 口径对 CJK 同样按 2 B/码元（不是按字符、也不是按文件 UTF-8 字节） ==');
{
  const cap = 90000;
  const measure = async (label, textOfLine) => {
    const chars = textOfLine.length;
    const perLine = estimateViewerLineBytes({ text: textOfLine });
    const host = longLineHost(chars, 10);
    const viewer = new ArchiveViewerModel({ fetchPage: host.fetchPage, maxResidentBytes: cap });
    await viewer.open({ sessionId: label, directoryName: label });
    while (viewer.getSnapshot().pagesLoaded < 10) await viewer.loadMore();
    const snapshot = viewer.getSnapshot();
    const fileBytes = Buffer.byteLength(textOfLine, 'utf8');
    return { label, chars, perLine, fileBytes, cap, snapshot };
  };
  for (const [label, sample] of [['ascii', 'X'.repeat(10000)], ['cjk', '中'.repeat(10000)]]) {
    const item = await measure(label, sample);
    const { snapshot } = item;
    say(`  ${label}: 一行 ${item.chars} 码元；按口径记 ${item.perLine} B/行；文件 UTF-8 ${item.fileBytes} B/行`);
    say(`         上限 ${item.cap} B → 驻留 ${snapshot.loadedLines} 行 (${snapshot.residentBytes} B)，丢 ${snapshot.droppedOldest} 行`);
    pass(snapshot.loadedLines === 4, `${label}：90000 / 20000 = 4 行（按码元计，与文件字节无关）`);
    pass(snapshot.residentBytes === 80000, `${label}：驻留 80000 B = 4 × 2 × 10000`);
    pass(snapshot.residentBytes + item.perLine > item.cap, `${label}：再多一行 100000 > 90000`);
  }
}


// ───────────────────────────────────────────────────────────────────────────
say('');
say('== 用例② 释放顺序：从最旧开始（逐页行号序列） ==');
{
  const fetchPage = pagedLineHost(6, 10);
  const viewer = new ArchiveViewerModel({
    fetchPage,
    maxResidentLines: 4,
    maxResidentBytes: Number.MAX_SAFE_INTEGER,
  });
  await viewer.open({ sessionId: 'order-lines', directoryName: 'order-lines' });
  const sequence = [viewer.getSnapshot().lines.map(line => line.index)];
  while (viewer.getSnapshot().pagesLoaded < 6) {
    await viewer.loadMore();
    sequence.push(viewer.getSnapshot().lines.map(line => line.index));
  }
  say(`  行闸门（上限 4 行）：${JSON.stringify(sequence)}`);
  pass(
    JSON.stringify(sequence) === JSON.stringify([[1], [1, 2], [1, 2, 3], [1, 2, 3, 4], [2, 3, 4, 5], [3, 4, 5, 6]]),
    '每来一条丢最旧一条，保留连续尾段',
  );
  pass(viewer.getSnapshot().droppedOldest === 2, '共丢 2 行（最旧的两行）');

  const fetchPageBytes = pagedLineHost(5, 10);
  const byBytes = new ArchiveViewerModel({
    fetchPage: fetchPageBytes,
    maxResidentLines: 1000,
    maxResidentBytes: 60,
  });
  await byBytes.open({ sessionId: 'order-bytes', directoryName: 'order-bytes' });
  const byteSequence = [byBytes.getSnapshot().lines.map(line => line.index)];
  while (byBytes.getSnapshot().pagesLoaded < 5) {
    await byBytes.loadMore();
    byteSequence.push(byBytes.getSnapshot().lines.map(line => line.index));
  }
  say(`  字节闸门（20 B/行，上限 60 B）：${JSON.stringify(byteSequence)}`);
  pass(
    JSON.stringify(byteSequence) === JSON.stringify([[1], [1, 2], [1, 2, 3], [2, 3, 4], [3, 4, 5]]),
    '字节闸门也是丢最旧，不是丢最新',
  );
  pass(byBytes.getSnapshot().residentBytes === 60 && byBytes.getSnapshot().droppedOldest === 2, '驻留 60 B / 丢 2 行');
}

// ───────────────────────────────────────────────────────────────────────────
say('');
say('== 用例③ 到限提示：与 item 27 同一条文案（真实 client.js 渲染） ==');
{
  const PROJECT_KEY = 'io-workbench-default';
  const storage = (() => {
    const state = new Map();
    const entry = {
      key: 'serial:serial-log-1',
      transport: 'serial',
      origin: 'human',
      label: 'COM18',
      path: 'COM18',
      stableId: 'COM18',
      dshSessionId: '',
      projectKey: PROJECT_KEY,
      lastSessionId: 'serial-log-1',
      createdAt: FIXED_NOW,
      lastUsedAt: FIXED_NOW,
      archivedAt: FIXED_NOW,
      lines: [{ text: 'boot ok', hostTime: FIXED_NOW, source: null, kind: 'rx' }],
    };
    return {
      getItem(key) {
        if (key === 'dsh.serial-log.session-history.v1') return JSON.stringify([entry]);
        return state.has(key) ? state.get(key) : null;
      },
      setItem(key, value) {
        state.set(String(key), String(value));
      },
      removeItem(key) {
        state.delete(key);
      },
      clear() {
        state.clear();
      },
    };
  })();

  const bootViewer = async (page) => {
    const booted = await prepare(boot({
      storage,
      router: makeRouter({
        'serialLog/session/list': { ok: true, value: { projectKey: PROJECT_KEY, sessions: [] } },
        'serialLog/logs/sessions': () => ({ ok: true, value: { sessions: [] } }),
        'serialLog/logs/prune': () => ({ ok: true, value: { deleted: 0, freedBytes: 0, days: 3, errors: [] } }),
        'serialLog/logs/settings': { ok: true, value: { settings: { retentionDays: 3 } } },
        'serialLog/logs/read': page,
      }),
    }));
    booted.logModel.openHistoryBrowser();
    for (let index = 0; index < 12; index += 1) await new Promise(resolve => setTimeout(resolve, 0));
    await booted.logModel.openLogViewer({ sessionId: 'serial-log-1', directoryName: 'serial-log-1' });
    for (let index = 0; index < 4; index += 1) await new Promise(resolve => setTimeout(resolve, 0));
    return booted;
  };

  const hintOf = (booted) => {
    const viewer = findAll(renderPanel(booted).tree, node => node.props?.['data-dsl-log-viewer'] === 'serial-log-1')[0];
    return findAll(viewer, node => node.props?.['data-dsl-log-viewer-coverage'] === 'true');
  };
  const expectedOf = (snapshot) => zh.logViewerCoverageLimited
    .replace('{kept}', String(snapshot.loadedLines))
    .replace('{dropped}', String(snapshot.droppedOldest));

  // ③-a 行闸门：40050 行小行，两页翻完。
  {
    const body = [];
    for (let index = 0; index < 40050; index += 1) body.push(JSON.stringify({ t: FIXED_NOW + index, s: 'rx', x: `line-${index}\n` }));
    const all = Buffer.from(`${body.join('\n')}\n`, 'utf8');
    const firstBreak = all.indexOf(0x0a, Math.floor(all.length / 2)) + 1;
    const chunks = { 0: all.subarray(0, firstBreak), [firstBreak]: all.subarray(firstBreak) };
    const booted = await bootViewer((payload) => {
      const offset = payload?.offsetBytes ?? 0;
      const chunk = chunks[offset];
      if (chunk === undefined) return { ok: true, value: { bytes: '', eof: true, badLines: 0, nextOffsetBytes: offset } };
      return {
        ok: true,
        value: {
          bytes: chunk.toString('base64'),
          eof: offset === firstBreak,
          badLines: 0,
          nextOffsetBytes: offset === 0 ? firstBreak : all.length,
        },
      };
    });
    await booted.logModel.loadMoreLogLines();
    for (let index = 0; index < 4; index += 1) await new Promise(resolve => setTimeout(resolve, 0));
    const snapshot = booted.logModel.getSnapshot().logViewer;
    const hints = hintOf(booted);
    say(`  ③-a 行闸门：loadedLines=${snapshot.loadedLines} dropped=${snapshot.droppedOldest} residentBytes=${snapshot.residentBytes}`);
    say(`       提示文本 = ${hints.length === 1 ? flattenText(hints[0]) : '(缺失)'}`);
    pass(hints.length === 1, '行闸门提示只有一条（不重复）');
    pass(flattenText(hints[0]) === expectedOf(snapshot), '行闸门提示逐字符等于 i18n 模板替换后的文本');
    booted.logModel.dispose();
  }

  // ③-b 字节闸门：12 页 × 1 MiB 长行，8 行即 16 MiB。
  {
    const body = Buffer.from(longLineBody(1024 * 1024, 1), 'utf8');
    const pageLength = body.length;
    const booted = await bootViewer((payload) => {
      const offset = payload?.offsetBytes ?? 0;
      const index = Math.floor(offset / pageLength);
      if (index >= 12) return { ok: true, value: { bytes: '', eof: true, badLines: 0, nextOffsetBytes: offset } };
      return {
        ok: true,
        value: {
          bytes: body.toString('base64'),
          eof: index === 11,
          badLines: 0,
          nextOffsetBytes: offset + pageLength,
        },
      };
    });
    for (let index = 0; index < 11; index += 1) {
      await booted.logModel.loadMoreLogLines();
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    const snapshot = booted.logModel.getSnapshot().logViewer;
    const hints = hintOf(booted);
    say(`  ③-b 字节闸门：loadedLines=${snapshot.loadedLines} dropped=${snapshot.droppedOldest} residentBytes=${snapshot.residentBytes} (上限 ${snapshot.residentLimitBytes})`);
    say(`       提示文本 = ${hints.length === 1 ? flattenText(hints[0]) : '(缺失)'}`);
    pass(hints.length === 1, '字节闸门提示也只有一条（与行闸门统一）');
    pass(snapshot.loadedLines < MAX_VIEWER_LINES && snapshot.residentBytes <= MAX_VIEWER_BYTES, '这一场由字节闸门触发');
    pass(flattenText(hints[0]) === expectedOf(snapshot), '字节闸门提示逐字符等于同一条 i18n 模板');
    pass(
      flattenText(hints[0]) === '仅显示最近 8 行（已丢弃更早的 4 行）；更早的内容请在文件里查看。',
      '文案与 item 27 一致（同一句，只是数字不同）',
    );
    booted.logModel.dispose();
  }
}

// ───────────────────────────────────────────────────────────────────────────
say('');
say('== 用例④ 两道闸门各自单独生效 ==');
{
  const fetchLineOnly = pagedLineHost(8, 10);
  const lineOnly = new ArchiveViewerModel({
    fetchPage: fetchLineOnly,
    maxResidentLines: 5,
    maxResidentBytes: MAX_VIEWER_BYTES,
  });
  await lineOnly.open({ sessionId: 'gate-lines', directoryName: 'gate-lines' });
  while (lineOnly.getSnapshot().pagesLoaded < 8) await lineOnly.loadMore();
  const lineSnapshot = lineOnly.getSnapshot();
  say(`  ④-a 只撞行闸门（上限 5 行 / 字节上限 16 MiB）：loadedLines=${lineSnapshot.loadedLines} residentBytes=${lineSnapshot.residentBytes} dropped=${lineSnapshot.droppedOldest}`);
  pass(lineSnapshot.loadedLines === 5, '停在 5 行 = 行闸门');
  pass(lineSnapshot.residentBytes === 100, '只驻留 100 B，字节闸门离上限极远');
  pass(lineSnapshot.residentBytes * 1000 < MAX_VIEWER_BYTES, '字节闸门不是触发者');

  const fetchByteOnly = pagedLineHost(8, 10);
  const byteOnly = new ArchiveViewerModel({
    fetchPage: fetchByteOnly,
    maxResidentLines: MAX_VIEWER_LINES,
    maxResidentBytes: 100,
  });
  await byteOnly.open({ sessionId: 'gate-bytes', directoryName: 'gate-bytes' });
  while (byteOnly.getSnapshot().pagesLoaded < 8) await byteOnly.loadMore();
  const byteSnapshot = byteOnly.getSnapshot();
  say(`  ④-b 只撞字节闸门（上限 40000 行 / 100 B）：loadedLines=${byteSnapshot.loadedLines} residentBytes=${byteSnapshot.residentBytes} dropped=${byteSnapshot.droppedOldest}`);
  pass(byteSnapshot.loadedLines === 5, '停在 5 行 = 字节闸门（100 B）');
  pass(byteSnapshot.residentBytes === 100, '驻留字节正好到上限');
  pass(byteSnapshot.loadedLines < MAX_VIEWER_LINES, '行闸门不是触发者');
}

say('');
say(process.exitCode === undefined || process.exitCode === 0 ? 'ALL PASS' : 'SOME CHECKS FAILED');
