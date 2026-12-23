// 改前/改后逐键对比（只读两份 measure json），给自测记录出数字。
// 用法：node _selftest/compare.mjs <before.json> <after.json> [过滤子串]
import fs from 'node:fs';

const [, , beforeFile, afterFile, filter = ''] = process.argv;
const before = JSON.parse(fs.readFileSync(beforeFile, 'utf8'));
const after = JSON.parse(fs.readFileSync(afterFile, 'utf8'));
const fmt = value => (value === null || value === undefined ? '-' : String(value));
const icons = value => (value.paneRows ?? []).map(row => row.icons.map(icon => `${icon.action}:${icon.left}..${icon.right}`).join('|')).join(' / ');

for (const key of Object.keys(after)) {
  if (!key.includes(filter)) continue;
  const a = before[key];
  const b = after[key];
  if (a === undefined) {
    console.log(`${key.padEnd(36)} (no before)`);
    continue;
  }
  const rowsA = (a.paneRows ?? []).reduce((sum, row) => sum + row.clippedIcons, 0);
  const rowsB = (b.paneRows ?? []).reduce((sum, row) => sum + row.clippedIcons, 0);
  const same = icons(a) === icons(b);
  console.log([
    key.padEnd(36),
    `pane=${fmt(a.pane?.width)}`,
    `outside ${a.paneActionsOutsideCount}->${b.paneActionsOutsideCount}`,
    `clip ${rowsA}->${rowsB}`,
    `rowH ${(a.paneRows ?? []).map(r => r.height).join(',')}->${(b.paneRows ?? []).map(r => r.height).join(',')}`,
    `wrap ${(a.paneRows ?? []).map(r => r.flexWrap).join(',')}->${(b.paneRows ?? []).map(r => r.flexWrap).join(',')}`,
    `log ${fmt(a.logArea?.height)}->${fmt(b.logArea?.height)}`,
    `overflow ${a.horizontalOverflow}->${b.horizontalOverflow}`,
    `overlap ${a.overlappingControls}->${b.overlappingControls}`,
    `errors ${(a.pageErrors ?? []).length + (a.consoleErrors ?? []).length}->${(b.pageErrors ?? []).length + (b.consoleErrors ?? []).length}`,
    same ? 'icons 一致' : `icons 变了 [${icons(a)}] -> [${icons(b)}]`,
  ].join(' '));
}
