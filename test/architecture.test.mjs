import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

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
  'host/terminal-wait.js',
  'host/terminal-shell-integration.js',
  'host/terminal-input-arbiter.js',
  'host/serial-open-options.js',
  'host/write-data.js',
  'host/device-wait.js',
]);

/**
 * Host modules the Client half is allowed to import by source path. Growing
 * this list is an architecture decision: update docs/ARCHITECTURE.md with it.
 *
 * `host/terminal-keys.js` is here because it is a generated region, not a Host
 * module the Client reaches into: the build inlines it into `client.js`, so the
 * import is stripped exactly like a `client-src` one.
 */
const SHARED_KERNEL = Object.freeze(['host/esp-log.js', 'host/terminal-keys.js', 'host/project-scope.js']);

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

const IMPORT_RE = /^\s*(?:import|export)\s[^;]*?from\s+['"]([^'"]+)['"]/gm;
const BARE_IMPORT_RE = /^\s*import\s+['"]([^'"]+)['"]/gm;
const DYNAMIC_IMPORT_RE = /import\(\s*['"]([^'"]+)['"]\s*\)/g;

/** Import specifiers of one file, with block comments removed first. */
function importsOf(file) {
  const text = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const specs = [];
  for (const re of [IMPORT_RE, BARE_IMPORT_RE, DYNAMIC_IMPORT_RE]) {
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(text)) !== null) specs.push(match[1]);
  }
  return specs;
}

const hostFiles = () => listSource(path.join(ROOT, 'host'));
const clientFiles = () => listSource(path.join(ROOT, 'client-src'));
const scriptFiles = () => listSource(path.join(ROOT, 'scripts'));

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
    // `x.y` is a property, `{ x: ... }` is a key — neither is a binding.
    const masked = text.replace(/\.[A-Za-z_$][\w$]*/g, '.').replace(/([A-Za-z_$][\w$]*)\s*:/g, ':');
    for (const match of masked.matchAll(/\b([A-Za-z_$][\w$]*)\b/g)) {
      const name = match[1];
      if (KEYWORDS.has(name) || GLOBALS.has(name) || local.has(name) || imported.has(name)) continue;
      if (ambient.has(name)) continue;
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
 * 是直接点出来的方法调用，查找方法必须带 scope，改写法（`add`/`remove`/`clear`/
 * `uniqueId`）没有 scope 可带，单独列出，免得新方法默默算作「不用 scope」。
 *
 * Host-internal "all" is spelled out as `GLOBAL_SCOPE`.
 */
const stripJsComments = (source) => source
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');

/** The argument text of the call whose '(' sits at `open`, parens balanced. */
function callArgsOf(source, open) {
  let depth = 0;
  let quote = null;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (quote !== null) {
      if (char === '\\') index += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      continue;
    }
    if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, index);
    }
  }
  return '';
}

/**
 * Where the statement that starts at `from` ends: the first `;` (or the
 * enclosing `)` / `]` / `}`) that is not nested inside brackets or a string.
 *
 * 用来取「一次调用之后、本条语句之内」的整段文本。按行截断和按定长截断都会漏：
 * 调用链可以换行，也可以在 `.at(-1)` 之前多挂一跳。
 */
function statementEnd(source, from) {
  let depth = 0;
  let quote = null;
  for (let index = from; index < source.length; index += 1) {
    const char = source[index];
    if (quote !== null) {
      if (char === '\\') index += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      continue;
    }
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') {
      if (depth === 0) return index;
      depth -= 1;
    } else if (char === ';' && depth === 0) return index;
  }
  return source.length;
}

const REGISTRY = '#registry';
/** 查找方法：必须带 scope。 */
const REGISTRY_LOOKUPS = Object.freeze(['get', 'ofKind', 'session', 'sessionOfKind', 'entries', 'byKind', 'active']);
/** 改写法：没有 scope 可带。两者都不在的方法要先在这里登记。 */
const REGISTRY_MUTATORS = Object.freeze(['add', 'remove', 'clear', 'uniqueId']);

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
      if (!REGISTRY_LOOKUPS.includes(method) && !REGISTRY_MUTATORS.includes(method)) {
        offenders.push(`${relOf(file)}: #registry.${method}(...) 不在允许列表里；登记它，并说明要不要 scope`);
        continue;
      }
      if (REGISTRY_MUTATORS.includes(method)) continue;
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
    // 判的是**整条链**，不是紧跟调用的那一段：`.filter(...).at(-1)`、
    // `.sort(...).slice(-1)[0]` 与跨行写法都是「取最新会话」，中间多挂一跳不能让它
    // 溜过去。改前（单行匹配）这三类都能拦，改成一个只有行首的判据反而漏，所以这里
    // 取到语句结尾为止、不再有行/长度锚点。
    for (const match of source.matchAll(/byKind\(\s*SESSION_KINDS\.SERIAL/g)) {
      const open = match.index + match[0].indexOf('(');
      const args = callArgsOf(source, open);
      const afterCall = open + args.length + 2;
      const chain = source.slice(afterCall, statementEnd(source, afterCall));
      if (/\.(?:at|slice)\(\s*-1\s*\)|length\s*-\s*1/.test(chain)) {
        offenders.push(`${relOf(file)}: latest serial session outside findSerialSession`);
      }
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
  for (const file of [...hostFiles(), path.join(ROOT, 'index.js')]) {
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
  const ENTRY_FILES = ['host/rpc.js', 'host/session-tool.js', 'host/serial-cli-bridge.js'];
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
  for (const file of [...hostFiles(), path.join(ROOT, 'index.js')]) {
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
  const FAMILY_ENTRIES = ['host/rpc.js', 'host/flash-tool.js'];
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
  ]),
  'host/serial-transport.js': Object.freeze(['Number.isInteger(dataBits)']),
  'host/flash-tool.js': Object.freeze(['baudRate must be a positive integer']),
});

test('architecture: a serial-open rule has exactly one home', () => {
  const signatures = new Set(Object.values(KNOWN_OPEN_RULE_COPIES).flat());
  const found = {};
  for (const file of hostFiles()) {
    const relative = relOf(file);
    if (relative === 'host/serial-open-options.js') continue;
    const source = readFileSync(file, 'utf8');
    const hits = [...signatures].filter((needle) => source.includes(needle)).sort();
    if (hits.length > 0) found[relative] = hits;
  }
  const declared = Object.fromEntries(
    Object.entries(KNOWN_OPEN_RULE_COPIES).map(([file, needles]) => [file, [...needles].sort()]),
  );
  assert.deepEqual(
    found,
    declared,
    '删掉副本要在这里销账；新出现的一份说明规则又长出了第二个家',
  );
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
    path.join(ROOT, 'index.js'),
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
