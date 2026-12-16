#!/usr/bin/env node
/**
 * item 27 返工三（优先序文档 + 0/负数文案 + dryRun 口径）的实跑证据脚本。
 *
 * 用法（工作区根目录）：
 *   node deliverables/evidence/log-viewer-item27-rework3-evidence.mjs
 *
 * 全部在 `%TEMP%` 的临时目录里跑，不碰真实 `~/.dsh`。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SerialLogArchive } from '../../host/log-archive.js';
import { boot, prepare, renderPanel, findAll, flattenText, makeRouter } from '../../test/client-harness.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const FIXED_NOW = Date.parse('2025-03-10T08:00:00.000Z');
const say = text => console.log(text);
const pass = (ok, label) => {
  say(`  [${ok ? 'PASS' : 'FAIL'}] ${label}`);
  if (!ok) process.exitCode = 1;
};

function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dsh-log27-r3-${label}-`));
}

async function settle(times = 12) {
  for (let index = 0; index < times; index += 1) {
    await new Promise(resolve => setTimeout(resolve, 0));
  }
}

function seed(archive, { projectKey, sessionId, ageDays, lines = 2 }) {
  const directory = path.join(archive.projectDirectory(projectKey), sessionId);
  fs.mkdirSync(directory, { recursive: true });
  const body = Array.from({ length: lines }, (_, index) => `${JSON.stringify({ t: FIXED_NOW + index, s: 'rx', x: `${sessionId}-${index}\n` })}\n`).join('');
  fs.writeFileSync(path.join(directory, 'lines.ndjson'), body, 'utf8');
  const closedAt = ageDays > 0 ? FIXED_NOW - ageDays * DAY_MS : FIXED_NOW;
  fs.writeFileSync(path.join(directory, 'meta.json'), `${JSON.stringify({
    sessionId, kind: 'serial', path: 'COM18', baudRate: 115200, createdAt: FIXED_NOW, closedAt,
  })}\n`, 'utf8');
  if (ageDays > 0) {
    const when = new Date(FIXED_NOW - ageDays * DAY_MS);
    fs.utimesSync(directory, when, when);
  }
  return directory;
}

function makeCrash(directory, ageDays) {
  const metaPath = path.join(directory, 'meta.json');
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  meta.closedAt = null;
  fs.writeFileSync(metaPath, `${JSON.stringify(meta)}\n`, 'utf8');
  const when = new Date(FIXED_NOW - ageDays * DAY_MS);
  fs.utimesSync(directory, when, when);
}

const bytesOf = dir => fs.readdirSync(dir)
  .filter(name => fs.statSync(path.join(dir, name)).isFile())
  .reduce((sum, name) => sum + fs.statSync(path.join(dir, name)).size, 0);
const reasonMap = summary => Object.fromEntries(summary.removed.map(item => [item.directoryName, item.reason]));

// ── 1. 优先序：retention 赢 + 对照 ─────────────────────────────────────────
async function priority() {
  say('=== 1. 同时命中保留期与容量顺序：retention 赢 ===');
  const directory = tempDir('priority');
  try {
    const projectKey = 'proj-priority';
    const archive = new SerialLogArchive({ directory, now: () => FIXED_NOW, compressOnClose: false });
    seed(archive, { projectKey, sessionId: 'both-oldest', ageDays: 5 });
    const keep = seed(archive, { projectKey, sessionId: 'keep-today', ageDays: 0 });
    const maxBytes = bytesOf(keep);
    const summary = await archive.prune({ projectKey, days: 3, maxBytes });
    say(`  days=3 maxBytes=${maxBytes}（刚好只容得下 keep-today）`);
    say(`  removed=${JSON.stringify(summary.removed)}  evicted=${summary.evicted} deleted=${summary.deleted}`);
    pass(JSON.stringify(reasonMap(summary)) === JSON.stringify({ 'both-oldest': 'retention' }), '同时命中两层 → retention');
    pass(summary.evicted === 0, '容量没有抢保留期的目录');
    pass(fs.existsSync(keep), 'keep-today 还在');

    // 对照：关掉保留期（days=0），同一个目录才被容量淘汰——证明它确实在容量顺序里。
    seed(archive, { projectKey, sessionId: 'both-oldest', ageDays: 5 });
    const control = await archive.prune({ projectKey, days: 0, maxBytes });
    say(`  对照 days=0：removed=${JSON.stringify(control.removed)}  evicted=${control.evicted} deleted=${control.deleted}`);
    pass(JSON.stringify(reasonMap(control)) === JSON.stringify({ 'both-oldest': 'capacity' }), '保留期关闭后才轮到 capacity');
    pass(control.deleted === control.removed.length, 'deleted 与 removed.length 自洽');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

// ── 2. 容量只在存活目录里淘汰 + 崩溃先清 ───────────────────────────────────
async function capacitySurvivors() {
  say('');
  say('=== 2. 崩溃残留先清；容量只在存活（未超保留期）的已收尾会话里淘汰 ===');
  const directory = tempDir('capacity');
  try {
    const projectKey = 'proj-cap';
    const archive = new SerialLogArchive({ directory, now: () => FIXED_NOW, compressOnClose: false });
    const crash = seed(archive, { projectKey, sessionId: 'crash-old', ageDays: 4 });
    makeCrash(crash, 4);
    seed(archive, { projectKey, sessionId: 'expired-5d', ageDays: 5 });
    seed(archive, { projectKey, sessionId: 'mid-2d', ageDays: 2 });
    const fresh = seed(archive, { projectKey, sessionId: 'fresh-1d', ageDays: 1 });
    const maxBytes = bytesOf(fresh);
    const summary = await archive.prune({ projectKey, days: 3, maxBytes });
    say(`  removed=${JSON.stringify(summary.removed)}  evicted=${summary.evicted} crashed=${summary.crashed} deleted=${summary.deleted}`);
    pass(JSON.stringify(reasonMap(summary)) === JSON.stringify({
      'crash-old': 'crash-residue', 'expired-5d': 'retention', 'mid-2d': 'capacity',
    }), '崩溃先清 → 保留期 → 容量，逐目录正确');
    pass(summary.evicted === 1, '容量只淘汰了存活目录里最旧的 mid-2d');
    pass(summary.deleted === summary.removed.length, 'deleted 与 removed.length 自洽');
    pass(fs.existsSync(fresh), '最年轻的存活目录留下');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

// ── 3. dryRun 口径 ─────────────────────────────────────────────────────────
async function dryRunCaliber() {
  say('');
  say('=== 3. dryRun：deleted 含容量候选（口径变化，写进 README 与响应说明） ===');
  const directory = tempDir('dryrun');
  try {
    const projectKey = 'proj-dry';
    const archive = new SerialLogArchive({ directory, now: () => FIXED_NOW, compressOnClose: false });
    seed(archive, { projectKey, sessionId: 'ret-5d', ageDays: 5 });
    seed(archive, { projectKey, sessionId: 'cap-2d', ageDays: 2 });
    const fresh = seed(archive, { projectKey, sessionId: 'fresh-1d', ageDays: 1 });
    const maxBytes = bytesOf(fresh);
    const dry = await archive.prune({ projectKey, days: 3, maxBytes, dryRun: true });
    say(`  dryRun：deleted=${dry.deleted} removed=${JSON.stringify(dry.removed)} evicted=${dry.evicted} dryRun=${dry.dryRun}`);
    pass(dry.deleted === 2 && dry.deleted === dry.removed.length, 'dryRun 的 deleted 含容量候选，且与 removed.length 一致');
    pass(dry.removed.some(item => item.reason === 'capacity'), '容量候选也在 dryRun 的 removed 里');
    pass(fs.existsSync(path.join(archive.projectDirectory(projectKey), 'ret-5d')), 'dryRun 不删保留期目录');
    pass(fs.existsSync(path.join(archive.projectDirectory(projectKey), 'cap-2d')), 'dryRun 不删容量候选');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

// ── 4. 0 / 负数文案 ────────────────────────────────────────────────────────
async function zeroCopy() {
  say('');
  say('=== 4. 保留天数 0 / 负数：文案不拼数字 ===');
  for (const days of [0, -1]) {
    const storage = {
      getItem() { return null; },
      setItem() {},
      removeItem() {},
      clear() {},
    };
    const booted = await prepare(boot({
      storage,
      router: makeRouter({
        'serialLog/session/list': { ok: true, value: { projectKey: 'io-workbench-default', sessions: [] } },
        'serialLog/logs/sessions': { ok: true, value: { sessions: [] } },
        'serialLog/logs/prune': { ok: true, value: { deleted: 0, evicted: 0, crashed: 0, freedBytes: 0, days, errors: [] } },
        'serialLog/logs/settings': { ok: true, value: { settings: { retentionDays: days } } },
      }),
    }));
    booted.logModel.openHistoryBrowser();
    await settle();
    const tree = renderPanel(booted).tree;
    const notice = findAll(tree, node => node.props?.['data-dsl-prune'] === 'done')[0];
    const text = notice === undefined ? '' : flattenText(notice);
    say(`  days=${days} 提示：${text}`);
    pass(text.includes('不按天删除（仍受容量上限约束）'), `days=${days} 写清「不按天删除」`);
    pass(!text.includes(`按 ${days} 天保留`), `days=${days} 不写「按 ${days} 天保留」`);
    booted.logModel.dispose();
  }
}

await priority();
await capacitySurvivors();
await dryRunCaliber();
await zeroCopy();
say('');
say(`结论：${process.exitCode === 1 ? '有 FAIL（见上）' : '全部 PASS'}`);
