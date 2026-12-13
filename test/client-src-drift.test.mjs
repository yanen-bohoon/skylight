import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLIENT_REGIONS, buildClient, inspectClientBundle } from '../scripts/build-client.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readBundle() {
  return readFileSync(path.join(root, 'client.js'), 'utf8');
}

function describe(violations) {
  return violations.map(violation => `[${violation.check}] ${violation.detail}`).join('\n');
}

test('client.js generated regions match their client-src sources', () => {
  const contents = readBundle();
  const sources = new Map();
  for (const region of CLIENT_REGIONS) {
    sources.set(region.id, readFileSync(path.join(root, region.file), 'utf8'));
  }

  const { changed } = buildClient(contents, sources);

  assert.deepEqual(
    changed,
    [],
    `stale generated regions: ${changed.join(', ')} — run node scripts/build-client.mjs`,
  );
});

test('client.js keeps the generated-region seam one-way', () => {
  const { violations } = inspectClientBundle(readBundle());

  assert.deepEqual(
    violations,
    [],
    `generated regions may not read the hand-written half, and no factory-scope name may be declared twice:\n${describe(violations)}`,
  );
});

test('the seam guard reports a generated region that redeclares a hand-written name', () => {
  const bundle = [
    '  factory() {',
    '    function shared() {}',
    '    // @client-src:demo',
    '    function shared() {}',
    '    // @client-src:end',
    '  }',
  ].join('\n');

  const { violations } = inspectClientBundle(bundle);

  assert.equal(violations.length, 1, describe(violations));
  assert.equal(violations[0].check, 'duplicate-declaration');
  assert.match(violations[0].detail, /shared/);
});

test('the seam guard reports two regions declaring the same name', () => {
  const bundle = [
    '  factory() {',
    '    // @client-src:first',
    '    function shared() {}',
    '    // @client-src:end',
    '    // @client-src:second',
    '    function shared() {}',
    '    // @client-src:end',
    '  }',
  ].join('\n');

  const { violations } = inspectClientBundle(bundle);

  assert.equal(violations.length, 1, describe(violations));
  assert.equal(violations[0].check, 'duplicate-declaration');
});

test('the seam guard reports a generated region that reads a hand-written symbol', () => {
  const bundle = [
    '  factory() {',
    '    function helperOnlyHere() {}',
    '    // @client-src:demo',
    '    function usesIt() { return helperOnlyHere(); }',
    '    // @client-src:end',
    '  }',
  ].join('\n');

  const { violations } = inspectClientBundle(bundle);

  assert.equal(violations.length, 1, describe(violations));
  assert.equal(violations[0].check, 'generated-reads-hand-written');
  assert.match(violations[0].detail, /helperOnlyHere/);
});

test('the seam guard reports a class field whose initializer reads a hand-written symbol', () => {
  // A class field defines a property, not a binding, so the initializer still
  // reads the outer `copyText`. The fix is to rename one of them; that is what
  // `copyLogText` needed on the real bundle.
  const bundle = [
    '  factory() {',
    '    function copyText(value) { return value; }',
    '    // @client-src:demo',
    '    class Model {',
    '      copyText = (value) => copyText(value);',
    '    }',
    '    // @client-src:end',
    '  }',
  ].join('\n');

  const { violations } = inspectClientBundle(bundle);

  assert.equal(violations.length, 1, describe(violations));
  assert.equal(violations[0].check, 'generated-reads-hand-written');
});

test('the seam guard treats the generated esp-log block as generated', () => {
  const bundle = [
    '  factory() {',
    '    // @esp-log:generated src="host/esp-log.js"',
    '    const ESP_LEVELS = Object.freeze([\'I\']);',
    '    // @esp-log:end',
    '    // @client-src:demo',
    '    function levelCount() { return ESP_LEVELS.length; }',
    '    // @client-src:end',
    '  }',
  ].join('\n');

  const { violations } = inspectClientBundle(bundle);

  assert.deepEqual(violations, [], describe(violations));
});

// U32：令牌桥（UI §7.5）进了生成区，且 `client.js` 里真的带着它的产物。
// 只断言"区域存在"不够——若桥被移出生成区，生成区仍然全是新鲜的，漂移测试还是绿的。
test('the token bridge is a registered region and its declarations reach client.js', () => {
  const region = CLIENT_REGIONS.find(entry => entry.id === 'lib/shell-tokens');

  assert.ok(region, 'client-src/lib/shell-tokens.js must stay a generated region');
  assert.equal(region.file, 'client-src/lib/shell-tokens.js');

  const bundle = readBundle();
  const open = bundle.indexOf('    // @client-src:lib/shell-tokens');
  const close = bundle.indexOf('    // @client-src:end', open);
  assert.ok(open >= 0 && close > open, 'the lib/shell-tokens region is missing from client.js');

  const inline = bundle.slice(open, close);
  assert.match(inline, /'--dsw-alias-bg-primary'/, 'the bridge table is inlined, not imported at runtime');
  assert.match(inline, /'--dsw-alias-bg-base', '--sh-bg-0'/);
  assert.match(inline, /'--dsl-log-row-h': '27px'/);
  assert.match(inline, /'--dsl-on-primary': '#FFFFFF'/);
});

// 桥的引入不许破坏生成区：`ui/panel` 读桥的导出，两边都必须是生成区里的名字。
test('ui/panel renders the bridge from a generated symbol, not from the hand-written half', () => {
  // 先断言登记：桥被移出生成区时，`buildClient` 会抛 "missing source"，那条抛错不像一条
  // 断言；这里让它先变成一句可读的失败。
  const panel = CLIENT_REGIONS.find(entry => entry.id === 'ui/panel');
  assert.ok(CLIENT_REGIONS.some(entry => entry.id === 'lib/shell-tokens'), 'lib/shell-tokens must be registered before it is built');

  const sources = new Map();
  for (const region of CLIENT_REGIONS) {
    sources.set(region.id, readFileSync(path.join(root, region.file), 'utf8'));
  }

  const { contents } = buildClient(readBundle(), sources);

  assert.match(sources.get(panel.id), /import \{ SHELL_TOKEN_CSS \} from '\.\.\/lib\/shell-tokens\.js'/);
  assert.match(sources.get('lib/shell-tokens'), /export const SHELL_TOKEN_CSS/);
  assert.ok(contents.includes('SHELL_TOKEN_CSS'), 'the rebuilt bundle keeps the bridge export');
  assert.deepEqual(inspectClientBundle(contents).violations, [], 'importing the bridge must not open the seam');
});
