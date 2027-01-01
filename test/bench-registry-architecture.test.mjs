/**
 * item350 P2（B8）架构守卫：bench 注册表存储模块必须保持 L4 内部存储边界——
 * 不依赖 MCP/工具面、设备适配器、原生模块、Rune、SSH/项目存储装配或隐式默认路径。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  decodeStringLiteral,
  importSpecifiers,
  resolveImportTarget,
  stripJsComments,
  stringLiterals,
} from './architecture-guards.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const MODULE = 'host/bench-registry.js';
const source = readFileSync(path.join(ROOT, MODULE), 'utf8');
const code = stripJsComments(source);

const ALLOWED_BUILTINS = Object.freeze([
  'node:fs/promises',
  'node:path',
]);
const ALLOWED_RELATIVE_TARGETS = Object.freeze(['host/bench-contract.js']);
// 静态 import 闭包只允许这四个 L0/存储模块；bench-contract 只依赖 project-scope 与只读证据登记表。
const ALLOWED_IMPORT_GRAPH = Object.freeze([
  'host/bench-registry.js',
  'host/bench-contract.js',
  'host/bench-host-evidence.js',
  'host/project-scope.js',
]);
const ALLOWED_BUILTINS_BY_MODULE = Object.freeze({
  'host/bench-registry.js': ALLOWED_BUILTINS,
  'host/bench-contract.js': [],
  'host/bench-host-evidence.js': [],
  'host/project-scope.js': [],
});
const FORBIDDEN_MODULE_LOADING_PATTERNS = Object.freeze([
  [/\bimport\s*\(/u, 'dynamic import()'],
  [/\brequire\s*\(/u, 'require()'],
  [/\bcreateRequire\b/u, 'createRequire'],
  [/\bgetBuiltinModule\b/u, 'getBuiltinModule'],
  [/\bprocess\s*\.\s*binding\b/u, 'process.binding'],
  [/\beval\s*\(/u, 'eval()'],
  [/\bnew\s+Function\b/u, 'new Function'],
  [/\bFunction\s*\(/u, 'Function()'],
  [/\bmodule\s*\.\s*constructor\b/u, 'module.constructor'],
]);

/* ─────────────────────────── 结构化反射/模块加载扫描（复审 P2） ───────────────────────────
 * 连续标识符正则会被拆分字符串的计算属性绕过：
 *   globalThis['pro' + 'cess']['getBuiltin' + 'Module']('node:' + 'child_process')
 * 这里按词法结构扫描（先去掉注释、解码字面量、跳过正则/模板），登记并拒绝以下反射面：
 * - 全局/加载入口：globalThis / global / window / self / Function / AsyncFunction /
 *   GeneratorFunction / eval / require / createRequire / getBuiltinModule / Proxy；
 * - `process` 只允许直接读取 `.platform` / `.cwd` / `.pid`；其它用法（拼接、取值、解构、
 *   计算属性、`.getBuiltinModule` / `.binding` 等）一律拒绝；
 * - `Reflect` 按模块白名单：bench-registry 完全禁止；bench-contract 只允许 `.get` / `.ownKeys`；
 * - 计算属性成员（`x[...]`、`x?.[...]`）的方括号里出现字符串/模板字面量（含 `'a' + 'b'`
 *   拼接或模板插值）一律拒绝；
 * - 成员名 `constructor` / `__proto__` / `getBuiltinModule` / `require` / `createRequire` /
 *   `binding` / `mainModule` / `eval` 拒绝；`constructor` 标识符只允许出现在方法定义位置
 *   （`{ constructor(...)`）；
 * - 动态 `import(` 拒绝；静态 import 声明与 `import.meta` 不受影响。
 * 已知边界：运行期数据流（把函数/对象作为参数传来传去）无法静态判定；这里覆盖评审反例
 * 使用的反射面，出现新反射面时必须先在此登记。 */
// 只把真正的保留字算关键字；`get` / `set` / `from` / `as` / `of` / `async` / `static`
// 在属性访问和成员位置也可以是普通名字（例如 `Reflect.get`、`.binding`），按标识符处理。
const JS_KEYWORDS = new Set([
  'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default',
  'delete', 'do', 'else', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if',
  'import', 'in', 'instanceof', 'let', 'new', 'null', 'of', 'return', 'super', 'switch', 'this',
  'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield',
]);
// ECMAScript IdentifierStart / IdentifierPart（含 `$`、`_` 与 ZWNJ/ZWJ）。
const IDENTIFIER_START = /[\p{ID_Start}_$]/u;
const IDENTIFIER_PART = /[\p{ID_Continue}$\u200c\u200d]/u;
const HEX_ESCAPE = /^[0-9A-Fa-f]+$/u;
const EXPRESSION_PREFIX_KEYWORDS = new Set([
  'return', 'typeof', 'void', 'delete', 'in', 'instanceof', 'new', 'throw', 'case', 'do',
  'else', 'yield', 'await', 'of', 'extends', 'default',
]);
const MULTI_PUNCTUATORS = Object.freeze([
  '>>>=', '===', '!==', '**=', '>>>', '<<=', '>>=', '&&=', '||=', '??=',
  '...', '?.', '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '++', '--',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<', '>>', '**',
].sort((left, right) => right.length - left.length));
const STRUCTURAL_FORBIDDEN_IDENTIFIERS = new Set([
  'globalThis', 'global', 'window', 'self', 'Function', 'AsyncFunction', 'GeneratorFunction',
  'eval', 'require', 'createRequire', 'getBuiltinModule', 'Proxy',
]);
const STRUCTURAL_FORBIDDEN_MEMBERS = new Set([
  'constructor', '__proto__', 'getBuiltinModule', 'require', 'createRequire', 'mainModule', 'eval',
]);
const PROCESS_ALLOWED_MEMBERS = new Set(['platform', 'cwd', 'pid']);
const REFLECT_ALLOWED_MEMBERS = Object.freeze({
  'host/bench-registry.js': Object.freeze([]),
  'host/bench-contract.js': Object.freeze(['get', 'ownKeys']),
  'host/bench-host-evidence.js': Object.freeze([]),
  'host/project-scope.js': Object.freeze([]),
});

function readQuotedEnd(code, start) {
  let index = start + 1;
  while (index < code.length) {
    if (code[index] === '\\') {
      index += 2;
      continue;
    }
    if (code[index] === code[start]) return index + 1;
    index += 1;
  }
  return code.length;
}

function skipTemplateExpression(code, openBraceIndex) {
  let depth = 0;
  let index = openBraceIndex;
  while (index < code.length) {
    const char = code[index];
    if (char === "'" || char === '"') {
      index = readQuotedEnd(code, index);
      continue;
    }
    if (char === '`') {
      index = readTemplateEnd(code, index);
      continue;
    }
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
    index += 1;
  }
  return code.length;
}

function readTemplateEnd(code, start) {
  let index = start + 1;
  while (index < code.length) {
    const char = code[index];
    if (char === '\\') {
      index += 2;
      continue;
    }
    if (char === '`') return index + 1;
    if (char === '$' && code[index + 1] === '{') {
      index = skipTemplateExpression(code, index + 1);
      continue;
    }
    index += 1;
  }
  return code.length;
}

function readTemplateToken(code, start) {
  let index = start + 1;
  let raw = '';
  let hasInterpolation = false;
  while (index < code.length) {
    const char = code[index];
    if (char === '\\') {
      raw += char + (code[index + 1] ?? '');
      index += 2;
      continue;
    }
    if (char === '`') {
      return {
        end: index + 1,
        hasInterpolation,
        value: hasInterpolation ? null : decodeStringLiteral(raw),
      };
    }
    if (char === '$' && code[index + 1] === '{') {
      hasInterpolation = true;
      index = skipTemplateExpression(code, index + 1);
      continue;
    }
    raw += char;
    index += 1;
  }
  return { end: code.length, hasInterpolation: true, value: null };
}

function readRegexEnd(code, start) {
  let index = start + 1;
  let inClass = false;
  while (index < code.length) {
    const char = code[index];
    if (char === '\\') {
      index += 2;
      continue;
    }
    if (char === '\n') return index;
    if (char === '[') inClass = true;
    else if (char === ']') inClass = false;
    else if (char === '/' && !inClass) {
      index += 1;
      while (index < code.length && /[a-z]/iu.test(code[index])) index += 1;
      return index;
    }
    index += 1;
  }
  return index;
}

/**
 * 解码标识符位置上的 Unicode 转义（`\uXXXX` 与 `\u{...}`）；返回 null 表示不是合法转义。
 * ECMAScript 允许标识符里出现转义，`\u0070rocess` 在运行期就是 `process`，tokenizer 必须
 * 先解码再分类，否则转义写法可以绕过所有按标识符名匹配的守卫。
 */
function readIdentifierEscape(code, start) {
  if (code[start] !== '\\' || code[start + 1] !== 'u') return null;
  if (code[start + 2] === '{') {
    const close = code.indexOf('}', start + 3);
    if (close < 0) return null;
    const hex = code.slice(start + 3, close);
    if (hex.length === 0 || hex.length > 6 || !HEX_ESCAPE.test(hex)) return null;
    const codePoint = Number.parseInt(hex, 16);
    if (codePoint > 0x10ffff) return null;
    return { value: String.fromCodePoint(codePoint), end: close + 1 };
  }
  const hex = code.slice(start + 2, start + 6);
  if (hex.length !== 4 || !HEX_ESCAPE.test(hex)) return null;
  return { value: String.fromCharCode(Number.parseInt(hex, 16)), end: start + 6 };
}

/** 读取一个 IdentifierName（含转义），返回解码后的名字与原始跨度；不是标识符返回 null。 */
function readIdentifier(code, start) {
  let end = start;
  let value = '';
  let escaped = false;
  let first = true;
  while (end < code.length) {
    const char = code[end];
    if (char === '\\') {
      const escape = readIdentifierEscape(code, end);
      if (escape === null) return null;
      if (first ? !IDENTIFIER_START.test(escape.value) : !IDENTIFIER_PART.test(escape.value)) return null;
      value += escape.value;
      escaped = true;
      end = escape.end;
      first = false;
      continue;
    }
    if (first ? IDENTIFIER_START.test(char) : IDENTIFIER_PART.test(char)) {
      value += char;
      end += 1;
      first = false;
      continue;
    }
    break;
  }
  if (first) return null;
  return { value, end, escaped };
}

function tokenizeJs(source) {
  const code = stripJsComments(source);
  const tokens = [];
  const regexAllowed = () => {
    const prev = tokens[tokens.length - 1];
    if (prev === undefined) return true;
    if (prev.type === 'punct') return ![')', ']', '}', '++', '--'].includes(prev.value);
    if (prev.type === 'keyword') return EXPRESSION_PREFIX_KEYWORDS.has(prev.value);
    return false;
  };
  let index = 0;
  while (index < code.length) {
    const char = code[index];
    if (/\s/u.test(char)) {
      index += 1;
      continue;
    }
    if (char === "'" || char === '"') {
      const end = readQuotedEnd(code, index);
      const raw = code.slice(index + 1, Math.max(index + 1, end - 1));
      tokens.push({ type: 'string', value: decodeStringLiteral(raw), start: index, end });
      index = end;
      continue;
    }
    if (char === '`') {
      const template = readTemplateToken(code, index);
      tokens.push({ type: 'template', value: template.value, hasInterpolation: template.hasInterpolation, start: index, end: template.end });
      index = template.end;
      continue;
    }
    if (char === '/' && regexAllowed()) {
      const end = readRegexEnd(code, index);
      tokens.push({ type: 'regex', value: code.slice(index, end), start: index, end });
      index = end;
      continue;
    }
    const identifier = readIdentifier(code, index);
    if (identifier !== null) {
      tokens.push({
        type: JS_KEYWORDS.has(identifier.value) ? 'keyword' : 'identifier',
        value: identifier.value,
        escaped: identifier.escaped,
        start: index,
        end: identifier.end,
      });
      index = identifier.end;
      continue;
    }
    if (/[0-9]/u.test(char)) {
      let end = index + 1;
      while (end < code.length && /[\w.]/u.test(code[end])) end += 1;
      tokens.push({ type: 'number', value: code.slice(index, end), start: index, end });
      index = end;
      continue;
    }
    const multi = MULTI_PUNCTUATORS.find((punct) => code.startsWith(punct, index));
    if (multi !== undefined) {
      tokens.push({ type: 'punct', value: multi, start: index, end: index + multi.length });
      index += multi.length;
      continue;
    }
    tokens.push({ type: 'punct', value: char, start: index, end: index + 1 });
    index += 1;
  }
  return tokens;
}

const isPunctToken = (token, value) => token !== undefined && token.type === 'punct' && token.value === value;
const isIdentifierToken = (token, value = undefined) => token !== undefined && token.type === 'identifier'
  && (value === undefined || token.value === value);
const endsExpression = (token) => token !== undefined && (
  token.type === 'identifier' || token.type === 'string' || token.type === 'template'
  || token.type === 'number' || token.type === 'regex'
  || (token.type === 'keyword' && ['this', 'super', 'true', 'false', 'null'].includes(token.value))
  || (token.type === 'punct' && [')', ']', '}'].includes(token.value))
);

/** 返回该源码里结构化检查发现的反射/间接加载违规（空数组表示通过）。 */
function structuralModuleLoadViolations(source, modulePath = MODULE) {
  const tokens = tokenizeJs(source);
  const offenders = [];
  const reflectAllowed = REFLECT_ALLOWED_MEMBERS[modulePath] ?? [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const prev = tokens[index - 1];
    const next = tokens[index + 1];
    if (token.type === 'keyword' && token.value === 'import') {
      if (isPunctToken(next, '(') || isPunctToken(next, '?.')) {
        offenders.push(`${modulePath}: dynamic import via keyword`);
      }
      continue;
    }
    if (token.type === 'punct' && token.value === '[') {
      const computed = endsExpression(prev)
        || (isPunctToken(prev, '?.') && endsExpression(tokens[index - 2]));
      if (!computed) continue;
      let depth = 0;
      let hasStringKey = false;
      for (let cursor = index; cursor < tokens.length; cursor += 1) {
        const inner = tokens[cursor];
        if (isPunctToken(inner, '[')) depth += 1;
        else if (isPunctToken(inner, ']')) {
          depth -= 1;
          if (depth === 0) break;
        } else if (cursor > index && (inner.type === 'string' || inner.type === 'template')) {
          hasStringKey = true;
        }
      }
      if (hasStringKey) {
        offenders.push(`${modulePath}: computed member access with string/template key`);
      }
      continue;
    }
    if (token.type !== 'identifier') continue;
    // 私有字段（`this.#fs`）：`#` 后的名字不是全局标识符。
    if (isPunctToken(prev, '#')) continue;
    const afterMemberDot = isPunctToken(prev, '.') || isPunctToken(prev, '?.');
    if (afterMemberDot) {
      if (STRUCTURAL_FORBIDDEN_MEMBERS.has(token.value)) {
        offenders.push(`${modulePath}: forbidden member .${token.value}`);
      }
      continue;
    }
    if (token.value === 'constructor') {
      const definitionBoundary = isPunctToken(prev, '{') || isPunctToken(prev, ';') || isPunctToken(prev, '}');
      if (!(definitionBoundary && isPunctToken(next, '('))) {
        offenders.push(`${modulePath}: constructor identifier outside method definition`);
      }
      continue;
    }
    if (token.value === 'process') {
      const member = isPunctToken(next, '.') && isIdentifierToken(tokens[index + 2])
        ? tokens[index + 2].value
        : null;
      if (member === null || !PROCESS_ALLOWED_MEMBERS.has(member)) {
        offenders.push(`${modulePath}: process accessed indirectly (${member ?? 'non-direct'})`);
      }
      continue;
    }
    if (token.value === 'Reflect') {
      const member = isPunctToken(next, '.') && isIdentifierToken(tokens[index + 2])
        ? tokens[index + 2].value
        : null;
      if (member === null || !reflectAllowed.includes(member)) {
        offenders.push(`${modulePath}: Reflect.${member ?? '<computed/invalid>'} is not an allowed reflection surface`);
      }
      continue;
    }
    if (STRUCTURAL_FORBIDDEN_IDENTIFIERS.has(token.value)) {
      offenders.push(`${modulePath}: forbidden global/loader identifier ${token.value}`);
    }
  }
  return [...new Set(offenders)];
}

test('architecture: bench registry imports only node fs/path and P1 bench-contract', () => {
  const specs = importSpecifiers(source);
  assert.ok(specs.length > 0, 'bench registry should import its explicit dependencies');
  const offenders = [];
  for (const spec of specs) {
    if (spec.startsWith('.')) {
      const target = resolveImportTarget(spec, MODULE);
      if (target === null || !ALLOWED_RELATIVE_TARGETS.includes(target)) {
        offenders.push(`${MODULE} -> ${target ?? spec}`);
      }
      continue;
    }
    if (!ALLOWED_BUILTINS.includes(spec)) offenders.push(`${MODULE} -> ${spec}`);
  }
  assert.deepEqual(offenders, [], 'bench registry must stay free of MCP, adapters, native modules, Rune and other storage assembly');
  assert.ok(specs.includes('./bench-contract.js'), 'reuses the merged P1 contract instead of forking types/validation');
});

test('architecture: bench registry never imports MCP face, device adapters, native modules or Rune', () => {
  const specs = importSpecifiers(source);
  const forbiddenPatterns = [
    [/^\.\/mcp-face\.js$/u, 'MCP face'],
    [/^mcp\//u, 'MCP proxy'],
    [/mcp-face/u, 'MCP face'],
    [/^\.\/protocol\.js$/u, 'public action/event table'],
    [/^\.\/actions\.js$/u, 'action dispatcher'],
    [/^\.\/(?:serial|debug|power|logic|flash|ssh)-/u, 'device/service adapter'],
    [/^\.\/device-/u, 'device service/adapter'],
    [/^\.\/drivers\//u, 'driver adapters'],
    [/serialport|koffi|ssh2|winusb|node-gyp/u, 'native module'],
    [/rune|deliverables/u, 'Rune prototype'],
    [/client-src|app\//u, 'UI/composition root'],
  ];
  const offenders = [];
  for (const spec of specs) {
    for (const [pattern, reason] of forbiddenPatterns) {
      if (pattern.test(spec)) offenders.push(`${MODULE} -> ${spec} (${reason})`);
    }
  }
  assert.deepEqual(offenders, []);
  for (const token of [
    'mcp-face', 'mcp/proxy', 'registerHostEvidenceSnapshot', 'bench-host-evidence.js',
    'bench-host-issuer.js', 'koffi', 'ssh2', 'deliverables/rune-prototype',
  ]) {
    assert.equal(code.includes(token), false, `${MODULE} must not reference ${token}`);
  }
  // 'serialport' appears only as a rejected persisted runtime field name; it must
  // never be loaded as a dependency through require()/dynamic import().
  assert.equal(/\brequire\s*\(\s*['"]serialport['"]/u.test(code), false);
  assert.equal(/\bimport\s*\(\s*['"]serialport['"]/u.test(code), false);
});

test('architecture: bench registry path is injected only; no hidden default root, SSH storage or claims coupling', () => {
  assert.equal(code.includes("'benches.json'"), true, 'the document filename is owned by this module');
  const forbiddenTokens = [
    'createSshStorage', 'JsonFileDocumentStore', 'resolveStorageRoot', 'resolveHostDirectory',
    'storage-paths', 'device-claims', 'projects.json', 'homedir', 'process.env', 'localStorage',
    'dataDir', 'createSshStorage',
  ];
  for (const token of forbiddenTokens) {
    assert.equal(code.includes(token), false, `${MODULE} must not depend on ${token}`);
  }
  // 中文注释可能提概念；代码区必须没有隐式根目录/旧存储调用。
  assert.equal(/\bprocess\s*\.\s*env\b/u.test(code), false);
  assert.equal(/\bhomedir\s*\(/u.test(code), false);
  assert.equal(/\bnew\s+JsonFileDocumentStore\b/u.test(code), false);
});

test('architecture: bench registry exposes no MCP tool surface or dotted action literals', () => {
  // 该模块只暴露存储 API/文档守卫；动作名/工具面仍只来自 protocol.js / mcp-face.js。
  const literals = stringLiterals(source);
  const actionShape = /^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/u;
  const filenameLike = /\.(?:json|js|mjs)$/u;
  const offenders = literals.filter((value) => actionShape.test(value) && !filenameLike.test(value));
  assert.deepEqual([...new Set(offenders)], [], 'bench registry must not mint tool/action names');
  for (const exportedName of ['bench_registry', 'bench_list', 'bench_create', 'bench_delete']) {
    assert.equal(code.includes(exportedName), false, `${exportedName} is not part of this storage module`);
  }
});


/**
 * L1 静态边界说明：上面的 importSpecifiers 只能看静态可提取说明符；本测试额外禁止所有
 * 动态/间接模块加载写法（import()/require()/createRequire/getBuiltinModule/process.binding/
 * eval/Function/module.constructor），并用传递静态导入闭包钉住运行时依赖集合。
 * 仍未覆盖的边界：原生扩展加载、外部进程/宿主注入模块或在字符串里拼装后交给未列入
 * 检查的反射入口（当前模块没有这类入口）——出现新反射面时必须先在此登记。
 */
test('architecture: bench registry forbids computed or dynamic module loading', () => {
  const offenders = [];
  for (const [pattern, label] of FORBIDDEN_MODULE_LOADING_PATTERNS) {
    if (pattern.test(code)) offenders.push(`${MODULE}: ${label}`);
  }
  assert.deepEqual(offenders, [], 'bench registry must not load modules dynamically or indirectly');
  assert.deepEqual(
    structuralModuleLoadViolations(source, MODULE),
    [],
    'bench registry must not reach reflection/loaded-entry surfaces (computed members, Reflect.get, globalThis process access, function constructors)',
  );
  // 变异红证：数组拼接出的动态 import 也必须被守卫识别。
  const mutation = "const name = ['node', 'child_process'].join(':');\nconst mod = await import(name);";
  assert.equal(/\bimport\s*\(/u.test(stripJsComments(mutation)), true);
});

test('P2 变异红证：拆分字符串计算属性/Reflect/globalThis/函数构造器加载必须转红，正常写法不误伤', () => {
  // 评审反例原文：没有任何连续禁止标识符，旧正则 6/6 放行；结构化扫描必须转红。
  const reviewerMutation = [
    "const indirectBuiltinLoader = globalThis['pro' + 'cess']['getBuiltin' + 'Module'];",
    "const forbiddenBuiltin = typeof indirectBuiltinLoader === 'function'",
    "  ? indirectBuiltinLoader('node:' + 'child_process')",
    '  : null;',
    'void forbiddenBuiltin;',
  ].join('\n');
  for (const mutation of [
    reviewerMutation,
    "const mod = globalThis['pro' + 'cess']['getBuiltin' + 'Module']('node:child_process');",
    "const loader = globalThis.process.getBuiltinModule;",
    "const loader = globalThis['process']['getBuiltinModule'];",
    "const proc = Reflect.get(globalThis, 'pro' + 'cess');",
    "const loader = Reflect.get(process, 'getBuiltin' + 'Module');",
    "const loader = process['getBuiltin' + 'Module'];",
    "const loader = process.getBuiltinModule;",
    'const proc = process;',
    "const { getBuiltinModule } = process;",
    "const load = []['con' + 'structor']('return process')();",
    "const load = (() => {}).constructor('return process')();",
    "const load = [].constructor.constructor('return process')();",
    "const load = ({}).__proto__.constructor;",
    "const load = Function('return process')();",
    "const load = globalThis['Function']('return process')();",
    "const load = eval('process');",
    "const load = require('node:child_process');",
    "const load = createRequire(import.meta.url)('node:child_process');",
    "const load = module.constructor._load('child_process');",
    "const load = globalThis['mod' + 'ule'].constructor;",
    "await import('node:' + 'child_process');",
    "const load = self['process'];",
    "const load = window['process'];",
  ]) {
    const offenders = structuralModuleLoadViolations(mutation, MODULE);
    assert.ok(offenders.length > 0, `mutation must be rejected: ${mutation}`);
  }

  // 评审用的定向变异：把反例原样注入真实模块导出之后，整份模块源码也必须转红。
  const injected = `${source}\n${reviewerMutation}\n`;
  const injectedOffenders = structuralModuleLoadViolations(injected, MODULE);
  assert.ok(
    injectedOffenders.some((entry) => /globalThis|computed member access with string\/template key/u.test(entry)),
    `injected reviewer mutation must trip the guard: ${JSON.stringify(injectedOffenders)}`,
  );
  // 旧正则本身看不到该拆分写法（证明必须靠结构化扫描而不是碰巧命中）。
  const regexOffenders = FORBIDDEN_MODULE_LOADING_PATTERNS
    .filter(([pattern]) => pattern.test(stripJsComments(reviewerMutation)))
    .map(([, label]) => label);
  assert.deepEqual(regexOffenders, [], 'split-string computed mutation has no contiguous forbidden identifier');

  // 同模块传递闭包中的每个文件都过结构化扫描（bench-contract 只登记 Reflect.get/ownKeys）。
  for (const modulePath of ALLOWED_IMPORT_GRAPH) {
    const fileSource = readFileSync(path.join(ROOT, modulePath), 'utf8');
    assert.deepEqual(
      structuralModuleLoadViolations(fileSource, modulePath),
      [],
      `${modulePath} must stay free of reflection/indirect loading`,
    );
  }

  // 不误伤：当前模块合法的写法（process.platform/cwd/pid、方法定义 constructor、动态键下标）。
  const legit = [
    'class Demo { constructor(options) { this.#fs = options.fs; } }',
    "const platform = process.platform;",
    'const cwd = process.cwd();',
    'const id = process.pid.toString(36);',
    'const value = record[field];',
    'const item = list[index + 1];',
    'const byte = bytes[(chunk >> 18) & 0x3f];',
    'const proto = Object.prototype;',
    'const ok = Reflect.get(item, key);',
    'const keys = Reflect.ownKeys(value);',
    "const text = entries.map(([key, child]) => `${key}:${child}`).join('\\n');",
    "const pattern = /^[A-Za-z]:/u.test(path);",
  ].join('\n');
  // bench-contract 的白名单里允许 Reflect.get/ownKeys；换成 bench-registry 就必须拒绝 Reflect。
  assert.deepEqual(structuralModuleLoadViolations(legit, 'host/bench-contract.js'), []);
  assert.ok(
    structuralModuleLoadViolations(legit, MODULE).some((entry) => entry.includes('Reflect.get')),
    'bench-registry has no Reflect allowlist entry',
  );
});

test('P2 变异红证：Unicode 标识符转义必须先解码再分类（转义 process/globalThis/getBuiltinModule/constructor）', () => {
  const escapedCases = [
    // 评审反例：`\u0070rocess` 在运行期就是 `process`，配合拼接属性名真实加载 node:child_process。
    ['escaped-process-computed', 'const indirectBuiltinLoader = \\u0070rocess[loaderProperty];', /process accessed indirectly/u],
    ['escaped-process-brace', 'const proc = \\u{70}rocess;', /process accessed indirectly/u],
    ['escaped-process-non-direct', 'const loader = \\u0070rocess.getBuiltinModule;', /process accessed indirectly|getBuiltinModule/u],
    ['escaped-globalThis', 'const loader = \\u0067lobalThis;', /forbidden global\/loader identifier globalThis/u],
    ['escaped-globalThis-mixed', "const loader = gl\\u006fbalThis['process'];", /forbidden global\/loader identifier globalThis/u],
    ['escaped-globalThis-brace', 'const loader = \\u{67}lobalThis;', /forbidden global\/loader identifier globalThis/u],
    ['escaped-getBuiltinModule-identifier', 'const loader = \\u0067etBuiltinModule;', /forbidden global\/loader identifier getBuiltinModule/u],
    ['escaped-getBuiltinModule-member', 'const loader = process.getBuiltin\\u004dodule;', /forbidden member \.getBuiltinModule/u],
    ['escaped-getBuiltinModule-brace', 'const loader = process.getBuiltin\\u{4d}odule;', /forbidden member \.getBuiltinModule/u],
    ['escaped-constructor-identifier', 'const ctor = \\u0063onstructor;', /constructor identifier outside method definition/u],
    ['escaped-constructor-member', "const load = [].c\\u006fnstructor('return process')();", /forbidden member \.constructor/u],
    ['escaped-constructor-brace', 'const load = \\u{63}onstructor;', /constructor identifier outside method definition/u],
  ];
  for (const [label, mutation, expected] of escapedCases) {
    const offenders = structuralModuleLoadViolations(mutation, MODULE);
    assert.ok(offenders.length > 0, `${label}: escaped identifier mutation must be rejected: ${mutation}`);
    assert.ok(
      offenders.some((entry) => expected.test(entry)),
      `${label}: expected ${expected} in ${JSON.stringify(offenders)}`,
    );
  }

  // 评审原文整段注入真实模块源码后必须转红，且真实模块本身保持零违规。
  const reportMutation = [
    "const loaderProperty = ['getBuiltin', 'Module'].join('');",
    'const indirectBuiltinLoader = \\u0070rocess[loaderProperty];',
    'const forbiddenBuiltin = typeof indirectBuiltinLoader === \'function\'',
    "  ? indirectBuiltinLoader('node:' + 'child_process')",
    '  : null;',
    'if (forbiddenBuiltin && typeof forbiddenBuiltin.execFileSync === \'function\') {',
    "  throw new Error('CHILD_PROCESS_LOADED');",
    '}',
  ].join('\n');
  assert.deepEqual(structuralModuleLoadViolations(source, MODULE), []);
  const injectedOffenders = structuralModuleLoadViolations(`${source}\n${reportMutation}\n`, MODULE);
  assert.ok(
    injectedOffenders.some((entry) => /process accessed indirectly/u.test(entry)),
    `injected escaped-process mutation must trip the guard: ${JSON.stringify(injectedOffenders)}`,
  );

  // 不误伤：转义后是普通名字、或转义的方法名仍处于方法定义位置时保持通过。
  const legitEscaped = [
    'const gr\\u006fup = 1;',
    'const \\u0070latform = process.platform;',
    'class Demo { c\\u006fnstructor(options) { this.#fs = options.fs; } }',
  ].join('\n');
  assert.deepEqual(structuralModuleLoadViolations(legitEscaped, MODULE), []);
});

test('architecture: transitive static import graph stays inside the bench storage closure', () => {
  const allowedSet = new Set(ALLOWED_IMPORT_GRAPH);
  const seen = new Set();
  const queue = [MODULE];
  const offenders = [];
  while (queue.length > 0) {
    const modulePath = queue.shift();
    if (seen.has(modulePath)) continue;
    seen.add(modulePath);
    if (!allowedSet.has(modulePath)) {
      offenders.push(`unexpected module ${modulePath}`);
      continue;
    }
    const fileSource = readFileSync(path.join(ROOT, modulePath), 'utf8');
    const fileCode = stripJsComments(fileSource);
    for (const [pattern, label] of FORBIDDEN_MODULE_LOADING_PATTERNS) {
      if (pattern.test(fileCode)) offenders.push(`${modulePath}: ${label}`);
    }
    for (const violation of structuralModuleLoadViolations(fileSource, modulePath)) {
      offenders.push(violation);
    }
    const allowedBuiltins = ALLOWED_BUILTINS_BY_MODULE[modulePath] ?? [];
    for (const spec of importSpecifiers(fileSource)) {
      if (spec.startsWith('.')) {
        const target = resolveImportTarget(spec, modulePath);
        if (target === null || !allowedSet.has(target)) offenders.push(`${modulePath} -> ${target ?? spec}`);
        else queue.push(target);
        continue;
      }
      if (!allowedBuiltins.includes(spec)) offenders.push(`${modulePath} -> ${spec}`);
    }
  }
  assert.deepEqual(offenders, []);
  assert.deepEqual([...seen].sort(), [...ALLOWED_IMPORT_GRAPH].sort());
});
