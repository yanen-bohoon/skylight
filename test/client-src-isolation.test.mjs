import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { splitClientBundle } from '../scripts/build-client.mjs';

/**
 * Every `client-src` module must be a real ES module that loads and runs
 * outside `client.js`. The build inlines these files into one factory scope,
 * so a module can accidentally depend on a symbol that only the hand-written
 * half declares — it then works in the bundle and explodes the moment anyone
 * imports it directly. `inspectClientBundle` catches that statically; this
 * file catches it for real.
 */
const sourceRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'client-src');

function modulesIn(directory) {
  return readdirSync(path.join(sourceRoot, directory))
    .filter(file => file.endsWith('.js'))
    .sort()
    .map(file => `${directory}/${file}`);
}

/**
 * `lib/ui-runtime.js` is the loader boundary. It is the one module that calls
 * the DSH loader's `require` to obtain React, so it cannot be imported as a
 * plain ES module. Everything else must still load on its own.
 */
const LOADER_BOUNDARY = new Set(['lib/ui-runtime.js']);

const ALL_MODULES = [...modulesIn('lib'), ...modulesIn('model'), ...modulesIn('ui')];
const MODULES = ALL_MODULES.filter(relative => !LOADER_BOUNDARY.has(relative));

test('client-src: the loader boundary is a real module', () => {
  for (const relative of LOADER_BOUNDARY) {
    assert.ok(ALL_MODULES.includes(relative), `stale LOADER_BOUNDARY entry: ${relative}`);
  }
});

test('client-src: every module imports on its own', async () => {
  assert.ok(MODULES.length > 0, 'no client-src modules found');
  for (const relative of MODULES) {
    const module = await import(new URL(`../client-src/${relative}`, import.meta.url));
    assert.equal(typeof module, 'object', relative);
  }
});

/**
 * One call per function that exercises the seam. `normalizeLine`,
 * `normalizeSessionState` and `sessionFilterCount` are
 * here because they used to read hand-written symbols and threw
 * `ReferenceError` outside the bundle.
 */
const CALLS = [
  ['lib/values.js', 'textValue', ['  x  ']],
  ['lib/values.js', 'splitFilterTerms', ['a, B ,, c']],
  ['lib/model-helpers.js', 'normalizeSource', ['serial']],
  ['lib/model-helpers.js', 'normalizeSource', ['user']],
  ['lib/model-helpers.js', 'normalizeLine', [{ text: 'hi', source: 'serial' }]],
  ['lib/model-helpers.js', 'normalizeLines', [[{ text: 'hi' }]]],
  ['lib/model-helpers.js', 'filterLogLines', [[{ text: 'boot' }], { includeFilter: 'boot' }]],
  ['lib/model-helpers.js', 'plainText', ['\u001b[31mred\u001b[0m']],
  ['lib/model-helpers.js', 'formatHostTime', [0, '']],
  ['lib/model-helpers.js', 'capLines', [[]]],
  ['lib/model-normalizers.js', 'normalizeSessionState', ['connected']],
  ['lib/model-normalizers.js', 'normalizeSessionState', ['waiting-device']],
  ['lib/model-normalizers.js', 'sessionFilterCount', [{
    levelFilter: new Set(),
    tagFilter: '',
    includeFilter: 'a',
    excludeFilter: '',
  }]],
  ['lib/model-normalizers.js', 'normalizePresencePolicy', [undefined]],
  ['lib/model-normalizers.js', 'presenceAttempt', ['3']],
  ['lib/model-normalizers.js', 'draftSendState', []],
  ['lib/model-normalizers.js', 'normalizeSshProfile', [{}]],
  ['lib/errors.js', 'normalizeError', [{ ok: false, error: { code: 'x', message: 'y' } }]],
  ['lib/errors.js', 'normalizePort', [{ path: 'COM1' }]],
  ['lib/settings-helpers.js', 'errorMessage', [new Error('boom')]],
  ['lib/theme.js', 'isDshDarkTheme', []],
];

test('client-src: pure functions run without the Client bundle', async () => {
  const loaded = new Map();
  for (const [relative, name, args] of CALLS) {
    if (!loaded.has(relative)) {
      loaded.set(relative, await import(new URL(`../client-src/${relative}`, import.meta.url)));
    }
    const module = loaded.get(relative);
    assert.equal(typeof module[name], 'function', `${relative} should export ${name}()`);
    assert.doesNotThrow(() => module[name](...args), `${relative} → ${name}() must not throw`);
  }
});

test('client-src: no module reads a symbol it neither declares nor imports', async () => {
  // A cheap, direct assertion for the four symbols that used to leak in from
  // the hand-written half. If any of them reappears as a free reference the
  // call above throws, but this names the regression.
  const helpers = await import(new URL('../client-src/lib/model-helpers.js', import.meta.url));
  const normalizers = await import(new URL('../client-src/lib/model-normalizers.js', import.meta.url));
  const values = await import(new URL('../client-src/lib/values.js', import.meta.url));

  assert.equal(typeof helpers.normalizeSource, 'function');
  assert.equal(typeof values.splitFilterTerms, 'function');
  assert.ok(Array.isArray(helpers.normalizeLines([{ text: 'ok' }])));
});

/**
 * U23：模型层与宿主之间只有一条路——`lib/transport.js`。它以前是三条（面板注入的
 * `openWebSocket`、`ctx.connection.rpc.call('/api', …)`、以及一条取 RPC 的间接引用），
 * 于是"模型不认识 URL/令牌/宿主"只能靠人记。这里把三条都变成可判定的：
 *  ① 模型文件不许自己碰 fetch / WebSocket / /api；
 *  ② 模型只许经接缝的注入面拿传输，不许自己构造一个；
 *  ③ 手写半把传输交给模型时，交的必须是接缝本身（注入键面就是那份注入面）。
 */
const MODEL_ROOT = path.join(sourceRoot, 'model');

function modelFiles() {
  return readdirSync(MODEL_ROOT).filter(file => file.endsWith('.js')).sort()
    .map(file => path.join(MODEL_ROOT, file));
}

function codeOf(file) {
  return readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

/**
 * 模块级接缝的单例（`transport()`），没有实现时它是「什么也不能连」的那一份——正是这里
 * 要的：接口面存在、但模型没有别的路可走。
 */
async function seamTransport() {
  const module = await import(new URL('../client-src/lib/transport.js', import.meta.url));
  return module.transport();
}

test('transport: model files only reach the host through lib/transport.js', async () => {
  const offenders = [];
  for (const file of modelFiles()) {
    const relative = path.basename(file);
    const source = codeOf(file);
    // ① 一条都不许有：模型自己连宿主的痕迹。
    for (const [pattern, why] of [
      [/\bfetch\s*\(/, 'a direct fetch'],
      [/\bnew\s+WebSocket\b/, 'a directly constructed WebSocket'],
      [/\bopenWebSocket\b/, 'a host WebSocket handed in outside the seam'],
      [/connection\s*\.\s*rpc\b/, "a reach into ctx.connection.rpc"],
      [/'\/api'/, "the Host's RPC channel name"],
      [/\bWebSocket\s*\(/, 'a WebSocket call'],
    ]) {
      if (pattern.test(source)) offenders.push(`${relative}: ${why}`);
    }
    // ② 注入面只能从接缝取（把它自己又实现一遍就是第二条路径）。
    if (/^[ \t]*export[ \t]+(?:async[ \t]+)?function[ \t]+\w*(?:rpc|events|stream)\w*/m.test(source)) {
      offenders.push(`${relative}: declares its own transport entry point`);
    }
  }
  assert.deepEqual([...new Set(offenders)], [], 'model files reach the host only through client-src/lib/transport.js');

  // 接缝的三能力都在，且模型注入面的键就是这三个名——同一个词两端都认。
  const seam = await seamTransport();
  assert.deepEqual(Object.keys(seam).filter(key => ['rpc', 'events', 'stream'].includes(key)).sort(),
    ['events', 'rpc', 'stream']);
  for (const name of ['rpc', 'events', 'stream']) {
    assert.equal(typeof seam[name], 'function', `transport() must expose ${name}()`);
  }
  const model = await import(new URL('../client-src/model/serial-log-model.js', import.meta.url));
  assert.deepEqual([...model.SERIAL_LOG_TRANSPORT_KEYS].sort(), ['events', 'rpc', 'stream'],
    'the model asks for exactly the seam keys it has to declare');
});

test('transport: the hand-written half hands the model the seam, not a carrier', () => {
  // client.js 是构建产物：这里查的是它的手写半（生成区之外），也就是装配处。生成区里的
  // `lib/transport` 正是唯一允许碰 `connection.rpc` / 开流原语的那份实现，所以把它排除；
  // 留在这里的守卫仍然逐字约束装配处（它只能递接缝，不能自己发 RPC 或开第二条连接）。
  const raw = readFileSync(path.join(sourceRoot, '..', 'client.js'), 'utf8').replace(/\r\n/g, '\n');
  const { hand: handLines, generated } = splitClientBundle(raw);
  const hand = handLines.join('\n');
  // 冻结常量先内联，接缝才读得到它（反过来是 TDZ：`Cannot access before initialization`）。
  const contractAt = raw.indexOf('    // @client-src:host/protocol\n');
  const seamAt = raw.indexOf('    // @client-src:lib/transport\n');
  assert.ok(contractAt >= 0 && seamAt > contractAt, 'host/protocol must be inlined before lib/transport');
  assert.ok(hand.includes('new SerialLogModel({'), 'the assembly point must still construct the model by name');
  const assembly = hand.slice(hand.indexOf('new SerialLogModel({'));
  const seamOption = assembly.slice(0, assembly.indexOf('});'));
  assert.match(seamOption, /^[ \t]*transport[ \t]*:[ \t]*transportSeam[ \t]*,[ \t]*$/m,
    'the assembly must pass the seam as `transport`');
  // 壳模式（U33 B1/B4）：从 preload 的 `connect()` 内核建 **lib/transport 那份 seam**
  // （信封、首帧、游标、每会话一条都在那里判），不是把内核原样递给模型。
  assert.ok(
    /transportSeam = transport\(ctx\.connection\.kernel\);\s*\n\s*transportSeam\.connect\(\);/.test(hand),
    'the shell seam is rebuilt from the preload kernel through lib/transport.js',
  );
  // DSH 0.2 宿主：接缝来自 host bridge 的 connection.transport；只有它确实带 rpc 时才原样用。
  assert.ok(
    /const seamTransport = ctx\.connection !== null && typeof ctx\.connection === 'object'\s*\n\s*\? ctx\.connection\.transport : undefined;/.test(hand),
    'the DSH 0.2 carrier is read from connection.transport',
  );
  assert.match(hand, /transportSeam = seamTransport;/,
    'a ready-made DSH 0.2 seam is used as the seam');
  // DSH 0.3 宿主：没有 connection.transport 时，从 rpc.call / openWebSocket 原语补内核。
  assert.match(hand, /transportSeam = transport\(connectionKernel\(ctx\.connection\)\);/,
    'the DSH 0.3 primitives are wrapped into the seam through connectionKernel()');
  assert.match(hand, /if \(typeof ctx\.connection\?\.rpc\?\.call === 'function'\)/,
    'the DSH 0.3 branch is selected by the rpc.call primitive');
  for (const banned of ['openWebSocket', "rpc.call('/api'", 'rpc.call("/api"']) {
    assert.ok(!hand.includes(banned), `the hand-written half still carries ${banned}`);
  }
  // 传输只有一个来源：手写半不许再自己调 RPC，也不许去开第二条连接。
  // 可选链写法也是一条直接调用，所以按「调用点」判，而不是只认点号形态；
  // `typeof ctx.connection?.rpc?.call === 'function'` 这种特性探测没有 `(`，不在此列。
  assert.ok(!/ctx\s*\.\s*connection\s*\.\s*rpc\b/.test(hand), 'the hand-written half must not call connection.rpc directly');
  assert.ok(
    !/ctx\s*\.\s*connection\s*\??\.\s*rpc\s*\??\.\s*call\s*\(/.test(hand),
    'the hand-written half must not call connection.rpc.call directly (optional chaining included)',
  );
  assert.ok(!/ctx\s*\.\s*connection\s*\.\s*openWebSocket\b/.test(hand), 'no second socket path may remain');
  // 而生成区里的那一份必须真的持有这两条原语：上面排除它是因为它是唯一的实现，
  // 不是因为那里可以随便写。历史空标记也可能叫 `lib/transport`，所以只认
  // 「非空且声明了 connectionKernel」的那一个，避免守卫对着空区域空转。
  const kernel = generated
    .filter(region => region.id === 'lib/transport')
    .find((region) => region.lines.join('\n').includes('connectionKernel'));
  const kernelSource = kernel === undefined ? '' : kernel.lines.join('\n');
  assert.ok(
    kernelSource.trim() !== '' && kernelSource.includes('connectionKernel'),
    'lib/transport must be a non-empty generated region that declares connectionKernel',
  );
  assert.match(kernelSource, /connection\.rpc\.call\(/, 'the DSH 0.3 kernel calls the connection RPC primitive');
  assert.match(kernelSource, /connection\.openWebSocket\(/, 'the DSH 0.3 kernel opens streams through the connection primitive');
});
