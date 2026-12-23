import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  COMPOSITION_ROOT_DEBT,
  LAYER_DIRS,
  LAYER_EDGE_EXEMPTIONS,
  LAYERS,
  MCP_HOST_IMPORTS,
  SHELL_HOST_IMPORTS,
  callArgsOf,
  compositionRootViolations,
  importSpecifiers,
  layerOf,
  layerViolations,
  latestSerialSessionViolations,
  mcpHostImportViolations,
  nameTableViolations,
  protocolNameViolations,
  resolveImportTarget,
  retiredRpcSurfaceViolations,
  shellDeviceImportViolations,
  shellHostImportViolations,
  stringLiterals,
  stripJsComments,
} from './architecture-guards.mjs';
import { renderRegion } from '../scripts/build-client.mjs';
import { ACTION_LIST, ACTION_NAMES, EVENT_NAMES } from '../host/protocol.js';
import { ACTION_PARAMS } from '../host/actions.js';
import { DRIVER_REGISTRY } from '../host/driver-catalog.js';

/**
 * Structural guards for docs/ARCHITECTURE.md.
 *
 * These are the rules a reviewer would otherwise have to remember. Each one is
 * cheap to check and expensive to notice by eye, which is exactly why it lives
 * here and not in a style guide.
 */

const ROOT = path.resolve(import.meta.dirname, '..');

/** The stable core: no npm packages, no Node builtins, no adapters. */
const L0_MODULES = Object.freeze([
  'host/line-assembler.js',
  'host/log-ring-buffer.js',
  'host/esp-log.js',
  'host/operation-result.js',
  'host/ssh-failure.js',
  'host/ssh-options.js',
  'host/project-scope.js',
  'host/terminal-keys.js',
  'host/terminal-text.js',
  'host/text.js',
  'host/terminal-wait.js',
  'host/terminal-shell-integration.js',
  'host/terminal-input-arbiter.js',
  'host/serial-open-options.js',
  'host/write-data.js',
  'host/device-wait.js',
  'host/stream-paths.js',
  // U34（§2.2）：动作/事件/信封/版本常量的唯一一份（L0 纯数据），以及内部状态 → 公开状态的
  // 唯一映射表。两者都零外部依赖，装进这份名单就意味着它们也被"L0 只 import L0"这条守住了。
  'host/protocol.js',
  'host/session-state.js',
  // MCP v3 第一批：烧录参数表与行/在线事件投影，都是零依赖纯数据/纯函数。
  'host/flash-parameters.js',
  'host/serial-event.js',
  // 阶段 4：壳只读设备动作名（devices.list / devices.state）。Host 的 F7 能力声明与
  // 渲染层设备状态模型共读同一份名字；它不是公开 41 动作表。
  'host/device-read-actions.js',
]);

/**
 * Host modules the Client half is allowed to import by source path. Growing
 * this list is an architecture decision: update docs/ARCHITECTURE.md with it.
 *
 * `host/terminal-keys.js` is here because it is a generated region, not a Host
 * module the Client reaches into: the build inlines it into `client.js`, so the
 * import is stripped exactly like a `client-src` one.
 */
const SHARED_KERNEL = Object.freeze([
  'host/esp-log.js',
  'host/terminal-keys.js',
  'host/project-scope.js',
  'host/stream-paths.js',
  // U23：传输接缝与壳桥接共读冻结常量（动作名/事件名/信封/端点），见 §2.1 §2.2。
  'host/protocol.js',
  // 阶段 4：壳侧设备读取动作名与 Host 能力声明共读（L0 纯数据；不是公开动作表）。
  'host/device-read-actions.js',
]);

const toPosix = (value) => value.split(path.sep).join('/');
const relOf = (absolute) => toPosix(path.relative(ROOT, absolute));

function listSource(dir, extensions = /\.(js|mjs)$/) {
  const found = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) found.push(...listSource(full, extensions));
    else if (extensions.test(name)) found.push(full);
  }
  return found;
}

/**
 * 一个文件真正会去加载的模块说明符。
 *
 * 判据在 `architecture-guards.mjs`（与变异夹具共用同一条路径）：注释先剥掉，说明符先解码
 * （`\u`/`\x` 转义、常量模板插值、相邻字面量拼接、`createRequire` / `getBuiltinModule` /
 * `file:` URL），所以"换个写法"不会从这条缝里溜过去。
 */
const importsOf = (file) => importSpecifiers(readFileSync(file, 'utf8'));

const hostFiles = () => listSource(path.join(ROOT, 'host'));
const clientFiles = () => listSource(path.join(ROOT, 'client-src'));
const scriptFiles = () => listSource(path.join(ROOT, 'scripts'));
/** U24：壳的四个文件（§2.1）。G1 守的是这半边的依赖方向。 */
const shellFiles = () => listSource(path.join(ROOT, 'shell'));
/** U20：stdio 代理（§2.1）。G2 守的是这半边不许绕过动作面。 */
const mcpFiles = () => listSource(path.join(ROOT, 'mcp'));

test('architecture: host/ never imports client-src/', () => {
  const offenders = [];
  for (const file of hostFiles()) {
    for (const spec of importsOf(file)) {
      if (!spec.startsWith('.')) continue;
      const target = relOf(path.resolve(path.dirname(file), spec));
      if (target.startsWith('client-src/')) offenders.push(`${relOf(file)} -> ${target}`);
    }
  }
  assert.deepEqual(offenders, [], 'the Host half owns the capability and must not depend on the UI');
});

test('architecture: client-src/ reaches host/ only through the shared kernel', () => {
  const offenders = [];
  for (const file of clientFiles()) {
    for (const spec of importsOf(file)) {
      if (!spec.startsWith('.')) continue;
      const target = relOf(path.resolve(path.dirname(file), spec));
      if (!target.startsWith('host/')) continue;
      if (!SHARED_KERNEL.includes(target)) offenders.push(`${relOf(file)} -> ${target}`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `allowed shared kernel: ${SHARED_KERNEL.join(', ')}; add to the list and to docs/ARCHITECTURE.md if this is deliberate`,
  );
});

test('architecture: the L0 core imports only other L0 modules', () => {
  const offenders = [];
  for (const modulePath of L0_MODULES) {
    for (const spec of importsOf(path.join(ROOT, modulePath))) {
      if (!spec.startsWith('.')) {
        offenders.push(`${modulePath} -> ${spec} (external package)`);
        continue;
      }
      const target = relOf(path.resolve(ROOT, path.dirname(modulePath), spec));
      if (!L0_MODULES.includes(target)) offenders.push(`${modulePath} -> ${target} (outside L0)`);
    }
  }
  assert.deepEqual(offenders, [], 'a core that knows an adapter is no longer a core');
});

test('architecture: scripts/ never imports client-src/', () => {
  const offenders = [];
  for (const file of scriptFiles()) {
    for (const spec of importsOf(file)) {
      if (!spec.startsWith('.')) continue;
      const target = relOf(path.resolve(path.dirname(file), spec));
      if (target.startsWith('client-src/')) offenders.push(`${relOf(file)} -> ${target}`);
    }
  }
  assert.deepEqual(offenders, [], 'build scripts read files; they do not link the two halves');
});

test('architecture: every client-src module is registered in the build REGIONS table', () => {
  const buildScript = readFileSync(path.join(ROOT, 'scripts/build-client.mjs'), 'utf8');
  const unregistered = clientFiles()
    .map(relOf)
    .filter((modulePath) => !buildScript.includes(`'${modulePath}'`));
  assert.deepEqual(unregistered, [], 'a module that is not registered never reaches client.js');
});

/**
 * U23：传输接缝是 C 层的普通生成区（依据是 `scripts/build-client.mjs` 的 `CLIENT_REGIONS`，
 * 不是模块自己说了算）。登记了却没人重建 `client.js` 时两半会各跑各的——生成区守卫
 * （`test/client-src-drift`）发现不了的正是"源码有了、产物没有"这一步。
 */
test('REGIONS: client-src/lib/transport.js is registered and client.js is regenerated', () => {
  const buildScript = readFileSync(path.join(ROOT, 'scripts/build-client.mjs'), 'utf8');
  const regions = [...buildScript.matchAll(/id: '([^']+)',\s*\n\s*file: '([^']+)'/g)]
    .map((match) => ({ id: match[1], file: match[2] }));
  const seam = regions.filter((region) => region.file === 'client-src/lib/transport.js');
  assert.equal(seam.length, 1, 'client-src/lib/transport.js must be a build region exactly once');

  const bundle = readFileSync(path.join(ROOT, 'client.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(
    bundle.includes(`    // @client-src:${seam[0].id}\n`),
    `client.js has no open marker for ${seam[0].id}: run node scripts/build-client.mjs`,
  );
  // 重建的判据是体积不是形状：生成区里必须真的装着接缝的实现，而不只是一个空壳。
  const rendered = renderRegion(readFileSync(path.join(ROOT, seam[0].file), 'utf8'));
  assert.ok(rendered.length > 40, 'the seam must be a real module, not a stub');
  for (const line of rendered) {
    assert.ok(bundle.includes(`${line}\n`), `client.js is stale: missing "${line.trim().slice(0, 60)}"`);
  }
});

/**
 * U23：`host/protocol.js` 是壳、代理、主机、渲染层共读的唯一一份常量表，进 `SHARED_KERNEL`
 * 是这次唯一的放宽。第二条断言守的是"放宽只有这一格"：`client-src` 对 `host/` 的 import
 * 恰好是内核全集，且每个都被构建内联——再长出第二个 `host/` 依赖就会红。
 */
test('SHARED_KERNEL: host/protocol.js added, client-src imports nothing else from host/', () => {
  assert.ok(SHARED_KERNEL.includes('host/protocol.js'), 'add host/protocol.js to SHARED_KERNEL');

  const imported = new Set();
  for (const file of clientFiles()) {
    for (const spec of importsOf(file)) {
      if (!spec.startsWith('.')) continue;
      const target = relOf(path.resolve(path.dirname(file), spec));
      if (target.startsWith('host/')) imported.add(target);
    }
  }
  // host/ 必须恰好等于内核：多一格就是第二个依赖；少一格说明 import 被剥掉、符号从
  // 别处借来的（导出下游误判），那种情况这里直接点名。
  // `host/stream-paths.js` 是唯一例外：`host/protocol.js` 原样转出它，且是唯一入口——
  // 两边共读同一份路径（§2.1），任何 client-src 模块写的都是 `from '../host/protocol.js'`。
  const KERNEL_ENTRY = new Set(['host/protocol.js']);
  const missing = SHARED_KERNEL.filter((modulePath) => !imported.has(modulePath) && ![...KERNEL_ENTRY]
    .some((entry) => imported.has(entry) && importsOf(path.join(ROOT, entry)).some((spec) => relOf(path.resolve(ROOT, path.dirname(entry), spec)) === modulePath)));
  assert.deepEqual(missing, [], `these kernel modules are in SHARED_KERNEL but nobody imports them: ${missing.join(', ')}`);
  const extra = [...imported].filter((modulePath) => !SHARED_KERNEL.includes(modulePath));
  assert.deepEqual(extra, [], 'client-src reaches host/ only through the shared kernel');
  assert.ok(imported.has('host/protocol.js'), 'the seam must reach the kernel through host/protocol.js');
});

test('architecture: host/ never imports scripts/', () => {
  const offenders = [];
  for (const file of hostFiles()) {
    for (const spec of importsOf(file)) {
      if (!spec.startsWith('.')) continue;
      const target = relOf(path.resolve(path.dirname(file), spec));
      if (target.startsWith('scripts/')) offenders.push(`${relOf(file)} -> ${target}`);
    }
  }
  assert.deepEqual(offenders, [], 'product code must not depend on development scripts');
});

/**
 * The Client half shares one factory scope, so a region can read another
 * region's symbol without importing it and nothing complains. This rebuilds the
 * dependency graph from the sources and requires every borrowed name to be
 * imported, which is what makes the graph readable and the modules testable on
 * their own.
 */
const AMBIENT_REGION = 'client-src/lib/ui-runtime.js';

/**
 * U23：生成区里「看起来像这个名字、其实不是这个名字」的用法。
 *
 * 守卫按裸词判借名，而会话记录本来就有 `transport` 字段（`record.transport === 'ssh'`），
 * 于是接缝一旦导出一个叫 `transport` 的函数，这些字段就会记到它头上。这里删掉的是
 * **属性/键用法**（`.transport`、`{ transport: … }`、`'data-dsl-transport'`），留下的
 * 才是真引用；任何一处真的把接缝函数当变量用，仍然会被判为"没 import"。
 */
const NOT_A_REFERENCE = Object.freeze({
  'lib/transport': new Set(['transport']),
  'model/serial-log-history-store': new Set(['transport']),
  'model/serial-log-device-store': new Set(['transport']),
  'model/serial-log-model': new Set(['transport']),
  // 阶段 4：设备模型里的 `transport` 只出现在既有错误码字面量 `transport/rpc-failed`。
  'model/device-status-model': new Set(['transport']),
});

const KEYWORDS = new Set(('await async break case catch class const continue debugger default delete do else export ' +
  'extends false finally for from function get if import in instanceof let new null of return set static super switch ' +
  'this throw true try typeof undefined var void while with yield').split(' '));

const GLOBALS = new Set(('Array ArrayBuffer BigInt Boolean Buffer CustomEvent DataView Date Error Event Float64Array ' +
  'Function Headers Infinity Intl JSON KeyboardEvent Map Math MouseEvent MutationObserver NaN Number Object Promise Proxy ' +
  'RangeError Reflect RegExp Request ResizeObserver Response Set String Symbol TextDecoder TextEncoder TypeError URL ' +
  'URLSearchParams Uint8Array WeakMap WeakSet WebSocket alert atob btoa cancelAnimationFrame clearInterval clearTimeout ' +
  'confirm console crypto decodeURIComponent document encodeURIComponent fetch getComputedStyle globalThis isFinite ' +
  'isNaN localStorage matchMedia navigator parseFloat parseInt performance process prompt queueMicrotask ' +
  'requestAnimationFrame require sessionStorage setInterval setTimeout structuredClone window').split(' '));

const DECLARATION = /^(?:export\s+)?(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/;

function clientRegions() {
  const buildScript = readFileSync(path.join(ROOT, 'scripts/build-client.mjs'), 'utf8');
  return [...buildScript.matchAll(/id: '([^']+)',\s*\n\s*file: '([^']+)'/g)]
    .map((match) => ({ id: match[1], file: match[2] }));
}

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

/**
 * 生成区之间合法的一次"借名"：`host/protocol.js` 把流路径原样转出（§2.1 要求两边共读同一
 * 份），所以它引用 `stream-paths` 声明的名字却不 import——名字就在 re-export 那一行上。
 * 键是**生成区 id**，不是文件路径（符号图的键是 id）。
 */
const RE_EXPORTS = Object.freeze({
  'host/protocol': new Set(['SERIAL_LOG_STREAM_PATH', 'SSH_TERMINAL_STREAM_PATH']),
});

test('architecture: a client-src module imports every symbol it borrows', () => {
  const regions = clientRegions();
  const owner = new Map();
  const declaredBy = new Map();
  for (const region of regions) {
    const names = new Set();
    for (const line of stripComments(readFileSync(path.join(ROOT, region.file), 'utf8')).split('\n')) {
      const match = DECLARATION.exec(line);
      if (match) names.add(match[1]);
    }
    declaredBy.set(region.id, names);
    for (const name of names) if (!owner.has(name)) owner.set(name, region.id);
  }
  const ambient = declaredBy.get('lib/ui-runtime') ?? new Set();

  const offenders = [];
  for (const region of regions) {
    const text = stripComments(readFileSync(path.join(ROOT, region.file), 'utf8'));
    const imported = new Set([...text.matchAll(/^import\s*\{([^}]*)\}\s*from/gm)]
      .flatMap((match) => match[1].split(',').map((part) => part.trim().split(/\s+as\s+/).pop()))
      .filter(Boolean));
    const local = declaredBy.get(region.id);
    const notAReference = NOT_A_REFERENCE[region.id] ?? new Set();
    // `x.y` is a property, `{ x: ... }` is a key — neither is a binding. A field that
    // shares its name with a seam export (`record.transport`) is the reason the bare-word
    // pass cannot be taken at face value; those uses are dropped before matching.
    const masked = text
      .replace(/[A-Za-z0-9_$-]*-[A-Za-z0-9_$-]*/g, ' ')
      .replace(/\.[A-Za-z_$][\w$]*/g, '.')
      .replace(/([A-Za-z_$][\w$]*)\s*:/g, ':')
      .replace(/^\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/gm, ' ');
    for (const match of masked.matchAll(/\b([A-Za-z_$][\w$]*)\b/g)) {
      const name = match[1];
      if (KEYWORDS.has(name) || GLOBALS.has(name) || local.has(name) || imported.has(name)) continue;
      if (ambient.has(name)) continue;
      if (RE_EXPORTS[region.id]?.has(name)) continue;
      if (notAReference.has(name)) continue;
      const target = owner.get(name);
      if (target === undefined || target === region.id) continue;
      offenders.push(`${region.file} uses "${name}" from ${target} without importing it`);
    }
  }
  assert.deepEqual([...new Set(offenders)], [], 'add the import (the build strips it; the graph needs it)');
});

test('architecture: the loader boundary is the only ambient module', () => {
  const regions = clientRegions();
  const ambientCandidates = regions.filter((region) => region.file === AMBIENT_REGION);
  assert.equal(ambientCandidates.length, 1, 'lib/ui-runtime must be a build region');
});

test('architecture: the project-scope rule lives only in project-scope.js', () => {
  const offenders = [];
  for (const file of hostFiles()) {
    const relative = relOf(file);
    if (relative === 'host/project-scope.js') continue;
    const source = readFileSync(file, 'utf8');
    if (source.includes("'io-workbench-default'")) offenders.push(`${relative} repeats DEFAULT_PROJECT_KEY`);
    if (source.includes('RESERVED_PROJECT_KEYS')) offenders.push(`${relative} repeats the reserved-key set`);
    // The "a lookup needs a scope" rule has one sentence and one implementation;
    // a second copy in another module is how the two drift apart.
    if (source.includes('lookups need a scope descriptor')) offenders.push(`${relative} repeats the scope-required rule`);
  }
  assert.deepEqual(
    offenders,
    [],
    'import from host/project-scope.js instead of restating what a project key or a scope is',
  );
});

test('architecture: session kind is asked of the registry, never sniffed off a session', () => {
  const source = readFileSync(path.join(ROOT, 'host/serial-service.js'), 'utf8');
  assert.ok(
    source.includes("from './session-registry.js'"),
    'SerialLogService must own its sessions through SessionRegistry',
  );
  const banned = /#is\w*Session\s*\(/g;
  const found = [...source.matchAll(banned)].map((match) => match[0]);
  assert.deepEqual(
    found,
    [],
    'a per-call-site "is this an SSH session?" predicate is what SessionRegistry replaced; add a kind instead',
  );
});

/**
 * Every lookup against the session registry is written as one direct call whose
 * argument list names its scope.
 *
 * 这条规则是**允许列表**，不是禁用列表：唯一合法写法就是
 * `this.#registry.<method>(...)`。禁用列表拦不住绕行——把注册表别名出去
 * （`const r = this.#registry; r.get(id)`) 就把判断挪到了看不见的地方，而一个
 * 名单里没有的新方法会自动继承「不需要 scope」。所以整段形状都查：解引用必须
 * 是直接点出来的方法调用，查找方法必须带 scope，而确实带不了 scope 的方法
 * （改写法、按 id 存取的名字族）单列在 `REGISTRY_SCOPE_EXEMPT` 里显式豁免，
 * 免得新方法默默算作「不用 scope」。
 *
 * Host-internal "all" is spelled out as `GLOBAL_SCOPE`.
 */
const REGISTRY = '#registry';
/** 查找方法：必须带 scope。 */
const REGISTRY_LOOKUPS = Object.freeze(['get', 'ofKind', 'session', 'sessionOfKind', 'entries', 'byKind', 'active']);
/**
 * 免 scope 检查的方法：**已授权**的方法与没有 scope 可带的改写法。
 *
 * 名单里没有的方法一律按「查找」处理并强制带 scope，所以这里每加一个名字都是
 * 一次显式的豁免声明，不是「顺手放行」。加进这里的前提是：调用方在同一路径上
 * 已经用带 scope 的查找确认过这个 id 属于自己。
 */
const REGISTRY_SCOPE_EXEMPT = Object.freeze([
  // 改写法：没有 scope 可带（写的是「加一个」还是「删这个 id」）。
  'add', 'remove', 'clear', 'uniqueId',
  // 名字与兜底序号是运行期内存、按 id 存取，与 entry/meta 一样不参与作用域过滤
  // （§3.1 归属说明 B6）。`nameOf(id)` 为什么必须在这里而不是 LOOKUPS：它的签名
  // 里没有 scope 位，硬塞一个也没人会读，塞了反而让守卫看起来「查过了」。
  // 它真正的授权点在调用方——`serial-service.listSessions` 先用带 scope 的
  // `entries({scope})` 滤出条目，再对滤出来的 id 读名字：读得到的 id 一定是
  // 调用方本来就看得见的那些，所以 nameOf 本身不需要、也没法再判一次作用域。
  'nameOf', 'setName', 'nextFallbackName',
]);

test('architecture: every session-registry lookup carries a scope', () => {
  const offenders = [];
  for (const file of hostFiles()) {
    const source = stripJsComments(readFileSync(file, 'utf8'));
    for (let index = source.indexOf(REGISTRY); index !== -1; index = source.indexOf(REGISTRY, index + 1)) {
      const owner = source.slice(Math.max(0, index - 'this.'.length), index);
      const rest = source.slice(index + REGISTRY.length);
      // 允许列表里的非调用写法只有赋值：字段声明 `#registry = new SessionRegistry()`
      // 和构造里的 `this.#registry = ...`。别名（读）不在这条里。
      if (/^\s*=(?!=)/.test(rest)) continue;
      const call = owner === 'this.' ? /^\s*\.([A-Za-z]+)\s*\(/.exec(rest) : null;
      if (call === null) {
        offenders.push(`${relOf(file)}: #registry 只能写成 this.#registry.<method>(...)，别名/括号/二级属性都不在允许列表里`);
        continue;
      }
      const method = call[1];
      if (!REGISTRY_LOOKUPS.includes(method) && !REGISTRY_SCOPE_EXEMPT.includes(method)) {
        offenders.push(`${relOf(file)}: #registry.${method}(...) 不在允许列表里；登记它，并说明要不要 scope`);
        continue;
      }
      if (REGISTRY_SCOPE_EXEMPT.includes(method)) continue;
      const args = callArgsOf(source, index + REGISTRY.length + call[0].length - 1);
      if (!/\bscope\b/.test(args)) {
        offenders.push(`${relOf(file)}: #registry.${method}(${args.trim().slice(0, 60)})`);
      }
    }
  }
  assert.deepEqual(
    [...new Set(offenders)],
    [],
    "pass a scope descriptor; use GLOBAL_SCOPE where the Host really means every project",
  );
});

test('architecture: nothing else may answer "which serial session?"', () => {
  const bannedName = /\b\w*Active\w*Serial\w*\b|\b\w*Serial\w*Active\w*\b/g;
  const offenders = [];
  for (const file of hostFiles()) {
    const source = stripJsComments(readFileSync(file, 'utf8'));
    // A differently named helper is the bypass a name-specific guard misses;
    // any identifier mixing "Active" and "Serial" is a second entry point.
    for (const match of source.matchAll(bannedName)) offenders.push(`${relOf(file)}: ${match[0]}`);
    // "The latest serial session" may only be asked for in findSerialSession,
    // i.e. never by sorting/plucking `byKind(SESSION_KINDS.SERIAL)` yourself.
    // 判定按语法结构走（test/architecture-guards.mjs）：括号包一层、拆成两条
    // 语句、`.at (-1)` 带空格都算；`length - 1` 只在**用作下标**时才算，不再把
    // `slice(0, n - 1)` 这类合法用法一起误伤。
    for (const violation of latestSerialSessionViolations(source)) {
      offenders.push(`${relOf(file)}: ${violation}`);
    }
  }
  const serialService = readFileSync(path.join(ROOT, 'host/serial-service.js'), 'utf8');
  assert.ok(serialService.includes('findSerialSession('), 'findSerialSession is the serial lookup funnel');
  assert.ok(
    !serialService.includes('getActiveSession'),
    'a second "which serial session?" entry point is how a lookup forgets its scope; use findSerialSession({ scope })',
  );
  const latestSerialLookups = [...serialService.matchAll(/#registry\.active\(SESSION_KINDS\.SERIAL/g)];
  assert.equal(
    latestSerialLookups.length,
    1,
    'only findSerialSession may ask the registry for "the latest serial session"',
  );
  assert.deepEqual(
    [...new Set(offenders)],
    [],
    'findSerialSession({ scope }) is the one way to ask; delete the second helper or sorting',
  );
});

/**
 * SSH 存储的装配只有一处入口（`host/ssh-storage.js` 的 `createSshStorage`）。
 * 别的模块一旦自己接 `dataDir`、自己拼文件名、自己“传存储还是传目录”三选一，
 * 状态到底存在哪就有了第二个答案——文件名散落比逻辑重复更难发现。
 */
test('architecture: only ssh-storage.js turns a dataDir into stored state', () => {
  const STORAGE_ENTRY = 'host/ssh-storage.js';
  const ASSEMBLY_ONLY = /\bdataDir\b|\bnew\s+JsonFile(?:Document|Secret)Store\b|requires a documentStore or dataDir\b/gu;
  const offenders = [];
  for (const file of hostFiles()) {
    const relative = relOf(file);
    if (relative === STORAGE_ENTRY) continue;
    const source = stripJsComments(readFileSync(file, 'utf8'));
    for (const match of source.matchAll(ASSEMBLY_ONLY)) {
      offenders.push(`${relative}: ${match[0]}`);
    }
  }
  assert.deepEqual(
    [...new Set(offenders)],
    [],
    'take the assembled dependency from createSshStorage({ dataDir }) instead of joining a path yourself',
  );
});

/**
 * 打开串口的入参只有一个词汇表（`host/serial-open-options.js`）：校验、默认值、
 * 归一与 framing 枚举都在那里。入口一旦自己再写一份 `115200` 或枚举数组，规则
 * 就会重新漂移；下面同时正向要求三个适配器真的调用词汇表。
 */
test('architecture: serial open request rules live only in serial-open-options.js', () => {
  const VOCABULARY = 'host/serial-open-options.js';
  // 旧扁平 RPC（host/rpc.js）与旧 CLI 桥（host/serial-cli-bridge.js）已删除；
  // 活着且能打开串口的入口只剩动作面与 Agent 工具，两个都必须走同一份词汇表。
  const ENTRY_FILES = ['host/actions.js', 'host/session-tool.js'];
  for (const file of ENTRY_FILES) {
    const source = readFileSync(path.join(ROOT, file), 'utf8');
    assert.ok(
      source.includes("from './serial-open-options.js'"),
      `${file} must import the one open vocabulary`,
    );
    assert.ok(
      source.includes('parseSerialOpenOptions('),
      `${file} must validate open requests through parseSerialOpenOptions`,
    );
  }

  const banned = [
    [/\b115200\b/, 'a second baud default'],
    [/\[\s*5\s*,\s*6\s*,\s*7\s*,\s*8\s*\]/, 'a second dataBits enum'],
    [/\[\s*'none'\s*,\s*'even'\s*,\s*'odd'\s*\]/, 'a second parity enum'],
    [/\[\s*'none'\s*,\s*'rtscts'\s*\]/, 'a second flow enum'],
    [/\[\s*'native'\s*,\s*'bridge'\s*,\s*'unknown'\s*\]/, 'a second kind enum'],
    [/\[\s*'strict'\s*,\s*'intermittent'\s*\]/, 'a second presencePolicy enum'],
  ];
  const offenders = [];
  for (const file of hostFiles()) {
    const relative = relOf(file);
    if (relative === VOCABULARY) continue;
    const source = stripJsComments(readFileSync(file, 'utf8'));
    for (const [pattern, reason] of banned) {
      const match = source.match(pattern);
      if (match !== null) offenders.push(`${relative}: ${reason} (${match[0]})`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    'import the default/enums from host/serial-open-options.js instead of restating the open request',
  );
});

/**
 * 「这个码属于谁」只有一个答案（`host/operation-result.js` 的
 * `ERROR_CODE_FAMILIES`）。RPC 与烧录工具以前各自内联 `code.startsWith('ssh/')`
 * 之类的判断，于是「一次 SSH 终端操作认哪几族」有了第二、第三个版本。
 *
 * 守卫的边界写在这里：它只认**字面量前缀**，而且只认 `startsWith` 这一种判法——
 * 单引号、双引号、无插值的模板串都算，`startsWith` 之外写成变量再比较、正则或
 * `slice`/`indexOf` 组合的不在它看得见的范围里。要拦的是「把同一句前缀再抄一遍」，
 * 不是给前端做语法分析；真出现别的判法，评审那一关还在。
 */
test('architecture: the error-code family boundary lives only in operation-result.js', () => {
  const FAMILY_ENTRIES = ['host/actions.js', 'host/flash-tool.js'];
  // 三种引号形态等价：只认单引号等于只拦一种拼法。
  const INLINE_FAMILY_PREFIX = /startsWith\(\s*(['"`])(ssh|session|device)\/\1\s*\)/g;
  const offenders = [];
  for (const file of FAMILY_ENTRIES) {
    const source = stripJsComments(readFileSync(path.join(ROOT, file), 'utf8'));
    assert.ok(
      source.includes('ERROR_CODE_FAMILIES') || source.includes('SSH_TERMINAL_CODE_FAMILIES'),
      `${file} must take its code families from operation-result.js`,
    );
    for (const match of source.matchAll(INLINE_FAMILY_PREFIX)) {
      offenders.push(`${file}: 又内联了 ${match[2]}/ 前缀判断（${match[0]}）`);
    }
  }
  assert.deepEqual(offenders, [], 'import ERROR_CODE_FAMILIES / SSH_TERMINAL_CODE_FAMILIES instead of deciding the family at the call site');
});

/**
 * 「等设备」只有一个判定口（`host/device-wait.js`）。三个入口的等待时长与文案
 * 本来就不一样，但「什么状态算不在线」「不在线/超时/歧义各报哪个码」不是三种
 * 说法——它们只能是同一张表。
 *
 * 守卫的边界写在这里：它拦的是**写死的码**（`'device/offline'` 这类字面量）。
 * 谁要是绕成 `const CODE = ...; failure(CODE, ...)` 或从别处 import 一份字符串，
 * 这条守卫看不见——它治的是「同一个码在三处各抄一遍」这种病，不是「禁止一切间接」。
 * 「哪些状态算不在线」这一半由 `device-wait.js` 的表负责叫名字，入口里残留的状态
 * 字面量（帧状态、`state: 'connected'` 这类响应字段）不在这里拦。
 */
test('architecture: waiting for a device is decided only in device-wait.js', () => {
  const ENTRIES = ['host/session-tool.js', 'host/flash-tool.js', 'host/agent-tool.js'];
  const offenders = [];
  for (const file of ENTRIES) {
    const source = stripJsComments(readFileSync(path.join(ROOT, file), 'utf8'));
    assert.ok(source.includes("from './device-wait.js'"), `${file} must use the one device-wait verdict`);
    for (const code of ['device/offline', 'device/timeout', 'device/ambiguous']) {
      if (source.includes(`'${code}'`)) offenders.push(`${file}: 又写死了 ${code}`);
    }
  }
  assert.deepEqual(offenders, [], 'import DEVICE_WAIT_CODES / deviceWaitStatus instead of restating the verdict and the code');
});

/**
 * 打开请求的规则只有一处（`host/serial-open-options.js`）。四个入口已经全部走词汇表，
 * 但会话服务、传输层与烧录工具里仍各留着一份同规则副本：四个入口都到不了，也不是
 * 本卡引入的。删掉它们要连带改调用契约，另开卡——所以这里记的是**债**，不是「无债」：
 * 名单之外的第二份会红，销掉一份也要在这里销账，「还剩几份」不能只靠人记。
 */
const KNOWN_OPEN_RULE_COPIES = Object.freeze({
  'host/serial-service.js': Object.freeze([
    "presencePolicy must be 'strict' or 'intermittent'",
    'session/open requires a non-empty path',
    'session/open reconnectDelaysMs must be a non-empty array',
    'session/open reconnectDelaysMs must contain non-negative integers',
  ]),
  'host/serial-transport.js': Object.freeze(['Number.isInteger(dataBits)']),
  'host/flash-tool.js': Object.freeze(['baudRate must be a positive integer']),
});

test('architecture: a serial-open rule has exactly one home', () => {
  const VOCABULARY = 'host/serial-open-options.js';
  const signatures = new Set(Object.values(KNOWN_OPEN_RULE_COPIES).flat());
  const vocabularySource = readFileSync(path.join(ROOT, VOCABULARY), 'utf8');
  // 词汇表里的固定文案。债务名单驱动不了"新抄一句"——名单里没有的句子
  // 永远不会被搜到，所以逐字副本单独由词汇表反向发现，未登记就红。
  const vocabularyMessages = [...new Set(
    [...vocabularySource.matchAll(/(['"])(session\/open [^'"\n]+)\1/g)].map((match) => match[2]),
  )];
  const found = {};
  const unregistered = [];
  for (const file of hostFiles()) {
    const relative = relOf(file);
    if (relative === VOCABULARY) continue;
    const source = readFileSync(file, 'utf8');
    const hits = [...signatures].filter((needle) => source.includes(needle)).sort();
    if (hits.length > 0) found[relative] = hits;
    for (const message of vocabularyMessages) {
      if (!signatures.has(message) && (source.includes(`'${message}'`) || source.includes(`"${message}"`))) {
        unregistered.push(`${relative}: ${message}`);
      }
    }
  }
  const declared = Object.fromEntries(
    Object.entries(KNOWN_OPEN_RULE_COPIES).map(([file, needles]) => [file, [...needles].sort()]),
  );
  assert.deepEqual(
    found,
    declared,
    '删掉副本要在这里销账；新出现的一份说明规则又长出了第二个家',
  );
  assert.deepEqual(
    unregistered,
    [],
    '词汇表里的文案被逐字抄到了别处：先登记进 KNOWN_OPEN_RULE_COPIES，或改为 import 规则',
  );
});

/**
 * G1（§2.3）：壳是客户端，不是主机。它只许读两张纯数据表（`host/protocol.js`、
 * `host/operation-result.js`），其余一律走 `shell/bridge.mjs` 与 `app/`。壳一旦能 import
 * 一个服务模块，就多出一条"壳自己也能开设备"的路，F10 立刻失守。
 *
 * 两条判据都在 `architecture-guards.mjs`（`shellHostImportViolations` /
 * `shellDeviceImportViolations`）：说明符先解码再解析成仓库路径，所以 `\u`/`\x` 转义、
 * 常量模板插值、`createRequire`/`getBuiltinModule`、静态 `file:` URL 换写法不会绕过。
 */
test('G1 shell isolation: shell/ imports only protocol.js and operation-result.js from host/', () => {
  const offenders = shellFiles().flatMap((file) => shellHostImportViolations(readFileSync(file, 'utf8'), relOf(file)));
  assert.deepEqual(
    offenders,
    [],
    `the shell reaches the host through shell/bridge.mjs; only ${SHELL_HOST_IMPORTS.join(', ')} may be imported directly`,
  );
});

/**
 * 同一条 G1 的第二半：设备能力不许出现在壳里。按**路径里的一段**判，不只认 prefix——
 * `host/serial-transport.js` 与 `host/ssh-backend-transport.js` 都得落网。
 */
test('G1 shell isolation: shell/ never imports serialport, ssh2, koffi or host/*transport*', () => {
  const offenders = shellFiles().flatMap((file) => shellDeviceImportViolations(readFileSync(file, 'utf8'), relOf(file)));
  assert.deepEqual(offenders, [], 'a device path in the shell is a second session path (F10/G1)');
});

/**
 * G2（§2.3）：stdio 代理是客户端，只许读工具面与两张纯数据表。代理一旦能 import 一个
 * 服务模块，就绕过动作面直接碰设备——`host/mcp-face.js` 是它认识主机的唯一入口。
 * `app/` 不在守卫里：`app/lock.mjs` / `app/launch.mjs` / `app/announce.mjs` 是“拉主机”的
 * 共用实现（§5），壳与代理都等它，不算第二条设备路径。
 */
test('G2 mcp isolation: mcp/ imports only mcp-face, protocol and operation-result', () => {
  const files = mcpFiles();
  assert.ok(files.length > 0, 'mcp/ must contain the stdio proxy');
  const offenders = files.flatMap((file) => mcpHostImportViolations(readFileSync(file, 'utf8'), relOf(file)));
  assert.deepEqual(
    offenders,
    [],
    `the proxy reaches the host through the action surface; only ${MCP_HOST_IMPORTS.join(', ')} may be imported directly`,
  );
});

/** U34：`app/` 是组合根（§2.1 L5）。G3 扫的就是这半边。 */
const appFiles = () => listSource(path.join(ROOT, 'app'));

/**
 * item 86：旧扁平 RPC 已整体退役。
 *
 * `/api/serialLog/*` 那 26 条 Fetch 路由（以及 `/api/ports.list` 别名）与
 * `host/rpc.js`、`host/serial-cli-bridge.js` 都没有生产调用方，已删除。它们一旦
 * 被 import 回来或重新挂上路由，主机就多出第二条驱动面——绕过动作面的校验、作用域
 * 与错误码。
 *
 * 判据全部走解码后的字面量/说明符（`retiredRpcSurfaceViolations`）：
 * `\u`/`\x`/`\u{}`、相邻拼接、常量模板插值、`createRequire(...)(...)`（含嵌套括号）
 * 与转义标识符都能还原；打包面（`client-src/` + `client.js`）额外禁止旧方法方言
 * （`serialLog/session/list` 等 26 个旧端点名）。
 *
 * 扫描面：`app/`、`host/`、`shell/`、`mcp/`、`client-src/` 与 `client.js`。
 * **不含** `scripts/`：那里出现的旧方法名只在本地开发/基准/截图 harness 的 mock 路由表里
 * （`bench-*`、`u36/capture`、`generate-prototypes`）；它们不是进程入口，Electron 打包也只收
 * `scripts/build-client.mjs`。把 `scripts/` 纳入扫描只会把“基准脚本的假宿主”当成生产调用方，
 * 对“旧协议不得回生产”这条红线没有增量。变量说明符是静态分析边界：字面量若
 * 以已删模块路径出现仍会被兜底判红，但 `const m='session/'+verb` 这类动态拼接判不了。
 */
test('architecture: the retired flat /api/serialLog RPC surface stays out of production', () => {
  const files = [...appFiles(), ...hostFiles(), ...shellFiles(), ...mcpFiles(), path.join(ROOT, 'client.js')];
  const offenders = [];
  for (const file of files) {
    const relative = relOf(file);
    offenders.push(...retiredRpcSurfaceViolations(readFileSync(file, 'utf8'), relative));
  }
  assert.deepEqual(
    [...new Set(offenders)],
    [],
    '旧扁平 RPC（host/rpc.js）/ 旧 CLI 桥是死端点：生产入口不许再 import 或重挂路由',
  );
});

/**
 * 同一条红线的打包面：`client-src/` 与 `client.js` 是随安装包发布的渲染层。
 *
 * 它们不许再出现旧方法方言（`serialLog/session/list`、`serialLog/ssh/terminal/*`、
 * `serialLog/logs/*` 等）——这些字符串经 DSH 的 `rpc.call('/api', method)` 会拼出
 * 已删除的 `/api/serialLog/*` 路由。路由字面量与已删模块同样按解码后的值判。
 */
test('architecture: the packaged client carries no retired serialLog method dialect', () => {
  const files = [...clientFiles(), path.join(ROOT, 'client.js')];
  const offenders = [];
  for (const file of files) {
    const relative = relOf(file);
    offenders.push(...retiredRpcSurfaceViolations(readFileSync(file, 'utf8'), relative, { scanMethods: true }));
  }
  assert.deepEqual(
    [...new Set(offenders)],
    [],
    '渲染层只许说冻结动作名；旧方法方言会拼出已删除的 /api/serialLog 路由',
  );
});

/**
 * G3（§2.3）：三个服务只许在组合根里被构造。组合根分裂成两个的后果是两份会话表、两套活动
 * 指针——界面看到 A 的会话、动作面写进 B 的。
 *
 * 判据是「类名说不说得出来」，不是「new 后面跟什么」：别名（`const S = SessionRegistry`）、
 * 跨行 `new\n  SessionRegistry(`、动态 import 后的 `.SessionRegistry`、`'Session'+'Registry'`
 * 拼接，都要先把名字说出来。已登记的第二处构造（串口服务的默认注册表）记在
 * `COMPOSITION_ROOT_DEBT`，每格登记「文件 + 类名 + 构造次数」，条目必须真实
 * 存在且次数一致——多一处是新的第二组合根，少一处是忘了销账。
 *
 * 扫描集是**产品入口与五层**（app/ host/ mcp/ shell/ client-src/），
 * `scripts/` 下的开发基准 harness 不在内（ARCHITECTURE.md 已明示该范围）。
 */
test('G3 single composition root: only app/ constructs SerialLogService, SshConnectService and SessionRegistry', () => {
  const files = [
    ...appFiles(), ...hostFiles(), ...mcpFiles(), ...shellFiles(), ...clientFiles(),
  ];
  const offenders = files.flatMap((file) => compositionRootViolations(readFileSync(file, 'utf8'), relOf(file)));
  assert.deepEqual(offenders, [], '两个组合根 = 两份会话表；这三个服务只许在 app/ 里 new');

  const stale = Object.entries(COMPOSITION_ROOT_DEBT).flatMap(([file, entries]) => {
    const source = stripJsComments(readFileSync(path.join(ROOT, file), 'utf8'));
    return entries
      .filter(({ className, count }) => [...source.matchAll(new RegExp(`\\bnew\\s+${className}\\s*\\(`, 'g'))].length !== count)
      .map(({ className, count }) => `${file}: ${className} ×≠${count}`);
  });
  assert.deepEqual(stale, [], '这一格债的构造次数变了：还了就销账，多出来就是新的第二组合根');
});

/** G4 扫的产品代码：五层加开发脚本（`client.js` 是生成物，源在 `client-src/`）。 */
const PROTOCOL_NAME_SOURCES = () => [
  ...hostFiles(), ...appFiles(), ...mcpFiles(), ...shellFiles(), ...clientFiles(), ...scriptFiles(),
];

/**
 * G4（§2.3）：动作名与事件名只有一份来源（`host/protocol.js`），登记表与 §4.4 一一对应。
 *
 * 「悄悄加第 41 个动作」只有两条路：改协议表（数量对不上）或只加登记表（登记表多一行），
 * 两条都红。名字写成字面量散落在别处同样红——`<族>.<成员>` 的**族是从表本身推出来的**，
 * 所以新造的名字没有「看起来像不像」的余地，`'serial.' + 'erase'` 这种拼法也一样。
 */
test('G4 action names from protocol: registry equals protocol, no name retyped elsewhere', () => {
  assert.deepEqual(
    nameTableViolations({
      actionNames: [...ACTION_LIST],
      eventNames: [...EVENT_NAMES],
      registryNames: Object.keys(ACTION_PARAMS),
    }),
    [],
    '41 个动作 / 15 个事件：登记表与协议表一一对应，不增不减、不重名',
  );
  // §4.4 的族分布 A3 + B6 + C7 + D8 + E6 + F11，与协议表里的声明顺序一致
  assert.deepEqual(
    Object.keys(ACTION_NAMES).map((family) => ACTION_NAMES[family].length),
    [3, 6, 7, 8, 6, 11],
    '动作族分布偏了：§4.4 的 A–F 六段',
  );
  // 登记表按协议表的顺序落，动作名一个字都不在 actions.js 里重写
  assert.deepEqual(Object.keys(ACTION_PARAMS), [...ACTION_LIST], 'host/actions.js 的登记顺序必须与 protocol.js 一致');
  const retyped = stringLiterals(readFileSync(path.join(ROOT, 'host/actions.js'), 'utf8'))
    .filter((value) => ACTION_LIST.includes(value));
  assert.deepEqual(retyped, [], 'host/actions.js 不许把动作名写成字面量：按族按下标取 protocol.js 的表');

  // 壳专用能力名（action:null, entries:['shell']）同样由能力声明提供唯一来源；
  // 把它们列为已知名字，避免与公开族同前缀的壳动作（如 serial.configure）被误报。
  const shellActionNames = DRIVER_REGISTRY.capabilities
    .filter((capability) => capability.action === null
      && Array.isArray(capability.entries)
      && capability.entries.length === 1
      && capability.entries[0] === 'shell')
    .map((capability) => capability.name);
  const offenders = PROTOCOL_NAME_SOURCES()
    .flatMap((file) => protocolNameViolations(readFileSync(file, 'utf8'), relOf(file), {
      actionNames: ACTION_LIST,
      eventNames: EVENT_NAMES,
      shellActionNames,
    }));
  assert.deepEqual([...new Set(offenders)], [], '动作名/事件名只能来自 host/protocol.js 的常量表');
});

/** §2.2 的 8 个新 host 模块与 §2.1 的 3 个顶层目录：文档必须逐个登记（与 L0 清单同样的口径）。 */
const DOCUMENTED_HOST_MODULES = Object.freeze([
  'host/protocol.js',
  'host/session-state.js',
  'host/host-events.js',
  'host/actions.js',
  'host/host-server.js',
  'host/mcp-face.js',
  'host/host-audit.js',
  'host/client-registry.js',
]);
const DOCUMENTED_TOP_DIRS = Object.freeze(['app/', 'mcp/', 'shell/']);

/**
 * 分层（§2.1 §2.2）：五个顶层目录各自能依赖谁，写在一张**允许列表**里，例外逐条登记。
 *
 * 与 G1/G2 不重复：G1/G2 是"某个目标文件"的白名单（壳只许读两张表、代理只许读工具面），
 * 本条是"层与层之间的方向"——壳不许回指 `client-src/`、渲染层不许碰 `shell/main.mjs`、
 * 主机层不许反向依赖客户端。表与例外都在 `architecture-guards.mjs`，夹具走同一条路径。
 */
test('LAYERS: app/ host/ mcp/ shell/ client-src/ documented and enforced', () => {
  const files = LAYER_DIRS.flatMap((dir) => listSource(path.join(ROOT, dir)));
  const layersWithFiles = new Set(files.map(relOf).filter((file) => layerOf(file) !== null).map((file) => file.split('/')[0]));
  assert.deepEqual([...layersWithFiles].sort(), [...LAYER_DIRS].sort(), '五个层都要有文件，否则这一层没被守住');

  const offenders = files.flatMap((file) => layerViolations(readFileSync(file, 'utf8'), relOf(file)));
  assert.deepEqual(
    offenders,
    [],
    `层序只按文档里的允许列表走（${Object.keys(LAYERS).join(' / ')}）；例外逐条登记，不默许`,
  );

  // 销账：登记的每条反向边都必须真实存在，否则说明债还了、名单没缩
  const edges = new Set();
  for (const file of files) {
    const importer = relOf(file);
    for (const spec of importSpecifiers(readFileSync(file, 'utf8'))) {
      const target = resolveImportTarget(spec, importer);
      if (target !== null) edges.add(`${importer} -> ${target}`);
    }
  }
  for (const [edge, exempt] of Object.entries(LAYER_EDGE_EXEMPTIONS)) {
    for (const pair of exempt) {
      assert.ok(edges.has(pair), `${edge} 的豁免 ${pair} 已经不存在：从 LAYER_EDGE_EXEMPTIONS 销账`);
    }
  }

  // 文档：分层表、8 个新 host 模块、3 个顶层目录、四条守卫都得在 ARCHITECTURE.md 里
  const doc = readFileSync(path.join(ROOT, 'docs/ARCHITECTURE.md'), 'utf8');
  for (const dir of LAYER_DIRS) assert.ok(doc.includes(`\`${dir}/\``), `docs/ARCHITECTURE.md 没写 \`${dir}/\` 是哪一层`);
  for (const modulePath of DOCUMENTED_HOST_MODULES) {
    assert.ok(doc.includes(`\`${modulePath}\``), `docs/ARCHITECTURE.md 没登记新模块 ${modulePath}`);
  }
  for (const dir of DOCUMENTED_TOP_DIRS) assert.ok(doc.includes(`\`${dir}\``), `docs/ARCHITECTURE.md 没登记顶层目录 ${dir}`);
  for (const guard of ['G1', 'G2', 'G3', 'G4']) assert.ok(doc.includes(guard), `docs/ARCHITECTURE.md 没写守卫 ${guard}`);
});

test('architecture: the documented L0 list matches the real core', () => {
  const doc = readFileSync(path.join(ROOT, 'docs/ARCHITECTURE.md'), 'utf8');
  const missing = L0_MODULES
    .map((modulePath) => path.basename(modulePath, '.js'))
    .filter((name) => !doc.includes(`\`${name}\``));
  assert.deepEqual(missing, [], 'docs/ARCHITECTURE.md must list every L0 module');
});

/**
 * 「打开 SSH」只有一个装配入口（host/ssh-connect.js）。下面三条守卫各盯一段旧接缝，
 * 任何一个回来都会把顺序重新劈成两半：
 *  - 会话服务重新认识档案服务 → 它又能自己决定去查档案还是建会话；
 *  - 那个「已经解析过」的回流标志回来 → 说明解析器又在回调会话服务；
 *  - 工具自己判 profileId → 同一个打开又有了第二个决策入口。
 */
test('architecture: serial-service never references the profile service', () => {
  const file = path.join(ROOT, 'host/serial-service.js');
  const source = readFileSync(file, 'utf8');
  const banned = ['sshProfileService', 'SshProfileService', 'openTerminal', 'bootstrapAndOpen'];
  const found = banned.filter((name) => source.includes(name));
  assert.deepEqual(found, [], 'opening a profile belongs to host/ssh-connect.js; the session service builds sessions from resolved parameters');
  const profileImports = importsOf(file).filter((spec) => /ssh-profile|ssh-bootstrap/.test(spec));
  assert.deepEqual(profileImports, [], 'no profile module may be reachable from the session service');
});

test('architecture: the session-service loopback flag is gone from the whole repo', () => {
  // 拼出来而不是写字面量：这条守卫扫 test/，自己不能成为唯一的命中。
  const token = 'profile' + 'Resolved';
  const files = [
    ...hostFiles(),
    ...listSource(path.join(ROOT, 'test')),
    ...scriptFiles(),
    ...clientFiles(),
    path.join(ROOT, 'client.js'),
  ];
  const offenders = files.filter((file) => readFileSync(file, 'utf8').includes(token)).map(relOf);
  assert.deepEqual(offenders, [], 'the resolver must not callback the session service; there is nothing left to mark as already resolved');
});

test('architecture: ssh-tool opens sessions only through the assembly module', () => {
  const source = readFileSync(path.join(ROOT, 'host/ssh-tool.js'), 'utf8');
  const secondDoors = ['openTerminal(', 'openSshTerminal(', 'sshProfileService.open'];
  const found = secondDoors.filter((needle) => source.includes(needle));
  assert.deepEqual(found, [], 'the tool must not pick between the profile service and the session service');
  assert.ok(source.includes('sshConnect.open('), 'every open goes through the one assembly entry');
  assert.ok(!source.includes('service?.sshProfileService'), 'the session service no longer carries a profile service to reach through');
});
