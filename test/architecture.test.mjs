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
 * argument list names its scope. Two bypasses a name-based guard would miss are
 * covered on purpose: aliasing the registry (`const r = this.#registry`) moves
 * the check out of sight, and a multi-line argument list hides it on a later
 * line — so the arguments are read with a paren matcher, not a single-line regex.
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

test('architecture: every session-registry lookup carries a scope', () => {
  const offenders = [];
  for (const file of hostFiles()) {
    const source = stripJsComments(readFileSync(file, 'utf8'));
    // `#registry` may only be dereferenced as `#registry.method(...)`. An alias
    // like `const r = this.#registry` is how a scope check gets moved away from
    // the one place this guard can see.
    for (const match of source.matchAll(/#registry(?!\s*=[^=])(?!\.[A-Za-z]+\()/g)) {
      void match;
      offenders.push(`${relOf(file)}: #registry is dereferenced somewhere other than #registry.method(...)`);
    }
    for (const match of source.matchAll(/#registry\.(get|ofKind|session|sessionOfKind|entries|byKind|active)\(/g)) {
      const args = callArgsOf(source, match.index + match[0].length - 1);
      if (!/\bscope\b/.test(args)) {
        offenders.push(`${relOf(file)}: #registry.${match[1]}(${args.trim().slice(0, 60)})`);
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
    for (const match of source.matchAll(/byKind\(SESSION_KINDS\.SERIAL[^\n]*/g)) {
      if (/\.at\(-1\)|\.slice\(-1\)|length\s*-\s*1/.test(match[0])) {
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
