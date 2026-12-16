// 变异验证驱动：逐条改源码 → 跑 client.test.mjs → 逐字节还原并校验 sha256。
// 只用于自测，不进仓库（_selftest/ 交付前删除）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const fileOf = {
  css: 'client-src/lib/panel-css.js',
  view: 'client-src/ui/terminal-view.js',
  panel: 'client-src/ui/panel.js',
};
const sha = file => crypto.createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex');

function apply(file, from, to, global) {
  const full = path.join(root, file);
  const text = fs.readFileSync(full, 'utf8');
  const crlf = text.includes('\r\n');
  const anchor = crlf ? from.replace(/\n/g, '\r\n') : from;
  const replacement = crlf ? to.replace(/\n/g, '\r\n') : to;
  if (!text.includes(anchor)) throw new Error(`anchor not found in ${file}: ${from.slice(0, 48)}`);
  const next = global ? text.split(anchor).join(replacement) : text.replace(anchor, replacement);
  fs.writeFileSync(full, next);
}

function runTests() {
  const result = spawnSync(process.execPath, ['--test', '--test-isolation=none', 'test/client.test.mjs'], {
    cwd: root, encoding: 'utf8',
  });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const failing = [...new Set(output.split('\n')
    .filter(line => line.trimStart().startsWith('✖'))
    .map(line => line.trim().replace(/✖\s*/, '').replace(/\s*\(\d.*$/, ''))
    .filter(name => name !== ''))];
  const totals = output.split('\n').filter(line => /^ℹ (tests|pass|fail) /.test(line))
    .map(line => line.trim()).join(' | ');
  return { status: result.status, failing, totals };
}

const mutations = [
  {
    id: 'MA',
    note: 'ref 不返回 cleanup（B1 回归）',
    file: fileOf.view,
    from: '  actionRowWatch.set(node, cleanup);\n  return cleanup;',
    to: '  actionRowWatch.set(node, cleanup);\n  return undefined;',
  },
  {
    id: 'MB',
    note: 'cleanup 只 disconnect、不删表条目',
    file: fileOf.view,
    from: '    state.observer.disconnect();\n    actionRowWatch.delete(node);',
    to: '    state.observer.disconnect();',
  },
  {
    id: 'MC',
    note: '量之前不摘旧标记（等价于评审 M5a 死代码）',
    file: fileOf.view,
    from: '  if (node.hasAttribute(ACTION_ROW_WRAP)) node.removeAttribute(ACTION_ROW_WRAP);',
    to: '  if (false) node.removeAttribute(ACTION_ROW_WRAP);',
  },
  {
    id: 'MD',
    note: '观察器永不启用（等价于评审 M9）',
    file: fileOf.view,
    from: '  if (typeof ResizeObserver !== \'function\') return undefined;',
    to: '  if (true) return undefined;',
  },
  {
    id: 'ME',
    note: '面板每次渲染后不重量（等价于评审 M8）',
    file: fileOf.panel,
    from: '    syncPaneActionRows(panelRootRef.current);',
    to: '    void 0;',
    rebuild: true,
  },
  {
    id: 'MF',
    note: '删掉面板根 ref（等价于评审 M7）',
    file: fileOf.panel,
    from: '    ref: node => { panelRootRef.current = node; },',
    to: '    ref: undefined,',
    rebuild: true,
  },
  {
    id: 'ML',
    note: '给「每次渲染后重量」的 effect 加 [] 依赖（评审点名的真实 bug：切语言包不再重量）',
    file: fileOf.panel,
    from: '  useEffectSafe(() => {\n    syncPaneActionRows(panelRootRef.current);\n  });',
    to: '  useEffectSafe(() => {\n    syncPaneActionRows(panelRootRef.current);\n  }, []);',
    rebuild: true,
  },
  {
    id: 'MG',
    note: '等价重命名 ACTION_ROW_WRAP → WRAP_ATTR（评审 M6，必须保持绿）',
    file: fileOf.view,
    from: 'ACTION_ROW_WRAP',
    to: 'WRAP_ATTR',
    global: true,
  },
  {
    id: 'MH',
    note: '判据退回常量 439（等价于评审 M3）',
    file: fileOf.view,
    from: '  if (node.scrollWidth > node.clientWidth) node.setAttribute(ACTION_ROW_WRAP, \'true\');',
    to: '  if (node.scrollWidth > 439) node.setAttribute(ACTION_ROW_WRAP, \'true\');',
  },
  {
    id: 'MI',
    note: 'CSS 标记规则去掉 flex-wrap（等价于评审 M1）',
    file: fileOf.css,
    from: '.dsl-pane-actions[data-dsl-pane-actions-wrap="true"] {\n  flex-wrap: wrap;\n  height: auto;\n}',
    to: '.dsl-pane-actions[data-dsl-pane-actions-wrap="true"] {\n  height: auto;\n}',
  },
];

const clientSha = () => sha('client.js');
for (const mutation of mutations) {
  const full = path.join(root, mutation.file);
  const backup = fs.readFileSync(full);
  const restoredSha = sha(mutation.file);
  const clientBefore = clientSha();
  let outcome;
  try {
    apply(mutation.file, mutation.from, mutation.to, mutation.global === true);
    if (mutation.rebuild === true) spawnSync(process.execPath, ['scripts/build-client.mjs'], { cwd: root, stdio: 'ignore' });
    outcome = runTests();
  } finally {
    fs.writeFileSync(full, backup);
    if (mutation.rebuild === true) spawnSync(process.execPath, ['scripts/build-client.mjs'], { cwd: root, stdio: 'ignore' });
  }
  const restored = sha(mutation.file) === restoredSha && clientSha() === clientBefore;
  const verdict = mutation.id === 'MG'
    ? (outcome.status === 0 ? '绿（符合预期：等价改名不该红）' : '红（不符合预期！）')
    : (outcome.status === 0 ? '绿（不符合预期！）' : `红（符合预期）`);
  console.log(`${mutation.id}  ${mutation.note}\n    ${outcome.totals}\n    ${verdict}  失败项: ${outcome.failing.join(' / ') || '无'}\n    还原逐字节一致=${restored}`);
}
