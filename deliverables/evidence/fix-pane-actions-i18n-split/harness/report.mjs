// 量测结果的小报告器（只读 measure.mjs 产出的 json，不做任何量测）。
// 用法：node _selftest/report.mjs <json> [过滤子串] [--children]
import fs from 'node:fs';

const [, , file, filter = '', mode = ''] = process.argv;
const all = JSON.parse(fs.readFileSync(file, 'utf8'));
for (const [key, value] of Object.entries(all)) {
  if (!key.includes(filter)) continue;
  const pane = value.pane;
  const rows = value.paneRows ?? [];
  const row = rows[0] ?? null;
  const parts = [
    key.padEnd(36),
    `paneW=${pane === null ? '-' : pane.width}`,
    `cardW=${value.card === null ? '-' : value.card.width}`,
    `outside=${value.paneActionsOutsideCount}`,
    `clip=${rows.reduce((sum, entry) => sum + entry.clippedIcons, 0)}`,
    `rows=${rows.map(entry => `${entry.flexWrap}/h${entry.height}`).join(',')}`,
    `hOverflow=${value.horizontalOverflow}`,
    `overlap=${value.overlappingControls}`,
    `errors=${(value.pageErrors?.length ?? 0) + (value.consoleErrors?.length ?? 0)}`,
  ];
  if (row !== null) {
    parts.push(`client=${row.clientWidth}`);
    parts.push(`scroll=${row.scrollWidth}`);
    parts.push(row.icons.map(icon => `${icon.action}:${icon.left}..${icon.right}`).join('|'));
  }
  console.log(parts.join(' '));
  if (mode === '--children' && row !== null) {
    for (const child of row.children) {
      console.log(`    ${String(child.cls).padEnd(34)} w=${String(child.width).padStart(7)} mc=${String(child.minContent).padStart(7)} flex=${child.flex}`);
    }
  }
}
