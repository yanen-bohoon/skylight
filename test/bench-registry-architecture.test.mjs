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
/* ─────────────────────────── 结构化反射/模块加载扫描（复审 P2） ───────────────────────────
 * 连续标识符正则会被拆分字符串的计算属性绕过：
 *   globalThis['pro' + 'cess']['getBuiltin' + 'Module']('node:' + 'child_process')
 * 这里按词法结构扫描（跳过注释、解码字面量、跳过正则，模板插值 `${...}` 按真正的 JS
 * 表达式递归出 token），登记并拒绝以下反射面：所有禁用词、禁用成员、模块加载调用与
 * 说明符都只从这同一份 token 流判定，字符串/模板文本/正则字面量里的形似文本不会误报：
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

// 花括号上下文：`closeAllowsRegex` 决定闭合 `}` 之后 `/` 是否按正则读（语句起点），
// `openStatementStart` 决定 `{` 之后是否处于语句起点（块/函数体内是语句，对象/类体不是）。
// 块语句与声明体的 `}` 之后可以出现正则字面量；对象/表达式（箭头函数体、函数/类表达式）
// 的 `}` 之后 `/` 仍是除法。
const BRACE_KINDS = Object.freeze({
  block: Object.freeze({ openStatementStart: true, closeAllowsRegex: true }),
  functionDeclaration: Object.freeze({ openStatementStart: true, closeAllowsRegex: true }),
  functionExpression: Object.freeze({ openStatementStart: true, closeAllowsRegex: false }),
  object: Object.freeze({ openStatementStart: false, closeAllowsRegex: false }),
  classDeclaration: Object.freeze({ openStatementStart: false, closeAllowsRegex: true }),
  classExpression: Object.freeze({ openStatementStart: false, closeAllowsRegex: false }),
});
const CONTROL_HEADER_KEYWORDS = new Set(['if', 'while', 'for', 'with', 'switch', 'catch']);
const STATEMENT_PREFIX_KEYWORDS = new Set(['else', 'do', 'try', 'finally', 'catch']);
const CLASS_BODY_KINDS = new Set(['classDeclaration', 'classExpression']);
const PROPERTY_MODIFIERS = new Set(['get', 'set', 'async', 'static']);

/** 根据 `{` 之前的 token 与语句起点状态判断它打开的是块语句、函数体、类体还是对象字面量。 */
function classifyBraceOpen(prev, atStatementStart) {
  if (atStatementStart) return 'block';
  if (prev === undefined) return 'block';
  if (prev.type === 'keyword') {
    if (STATEMENT_PREFIX_KEYWORDS.has(prev.value)) return 'block';
    return 'object';
  }
  if (prev.type === 'punct') {
    if (prev.value === ')') {
      if (prev.closesControlHeader === true) return 'block';
      if (prev.closesFunctionParams === true) {
        return prev.functionIsDeclaration === true ? 'functionDeclaration' : 'functionExpression';
      }
      return 'functionExpression';
    }
    if (prev.value === '=>') return 'functionExpression';
    return 'object';
  }
  if (prev.type === 'identifier') {
    // 类体里的 `static { ... }` 静态初始化块。
    if (prev.value === 'static' && CLASS_BODY_KINDS.has(prev.braceKind)) return 'block';
    return 'object';
  }
  return 'object';
}

/**
 * JS 词法扫描器（守卫专用）：
 * - 注释（行/块）直接跳过，不依赖 stripJsComments（后者不认识正则与模板插值）；
 * - 字符串/数字/标点/正则按 token 输出；正则与除法的判定是词法目标（lexical goal）：
 *   前一个 token 决定下一处 `/` 是正则还是除法，`}` 之后是否允许正则取决于它配对的 `{`
 *   是块语句/声明体（`}` 后是语句起点）还是对象/表达式（`}` 后仍继续表达式）。正则字面量
 *   整段作为一个正则 token 消费，其中的 `}` 绝不参与模板插值深度计算；
 * - 花括号 token 带 `braceKind`（块/函数体/类体/对象）注释，供属性名语法位置判定使用；
 * - 模板字面量用递归模式栈处理：发出一个 template token 后，`${` 进入真正的表达式
 *   扫描（嵌套字符串、注释、正则、嵌套模板都递归处理），配平 `}` 回到模板文本，
 *   插值里的标识符/成员/调用全部进入同一 token 流参与结构检查。
 */
function tokenizeJs(source) {
  const code = source;
  const tokens = [];
  let index = 0;
  const skipTrivia = () => {
    while (index < code.length) {
      const char = code[index];
      if (/\s/u.test(char)) {
        index += 1;
        continue;
      }
      if (char === '/' && code[index + 1] === '/') {
        while (index < code.length && code[index] !== '\n') index += 1;
        continue;
      }
      if (char === '/' && code[index + 1] === '*') {
        const end = code.indexOf('*/', index + 2);
        index = end < 0 ? code.length : end + 2;
        continue;
      }
      break;
    }
  };

  // 从反引号起读一个模板：发出一个 template token，插值表达式递归进 scanSequence(true)。
  const readTemplate = () => {
    const start = index;
    const templateToken = {
      type: 'template',
      value: null,
      hasInterpolation: false,
      start,
      end: code.length,
      atStatementStart: false,
      braceKind: null,
    };
    tokens.push(templateToken);
    let raw = '';
    index += 1;
    while (index < code.length) {
      const char = code[index];
      if (char === '\\') {
        raw += char + (code[index + 1] ?? '');
        index += 2;
        continue;
      }
      if (char === '`') {
        index += 1;
        templateToken.end = index;
        if (!templateToken.hasInterpolation) templateToken.value = decodeStringLiteral(raw);
        return;
      }
      if (char === '$' && code[index + 1] === '{') {
        templateToken.hasInterpolation = true;
        index += 2;
        scanSequence(true);
        continue;
      }
      raw += char;
      index += 1;
    }
    templateToken.end = code.length;
  };

  // insideTemplateExpression 为 true 时：顶层 `{`/`}` 计深度，深度 0 的 `}` 结束插值。
  const scanSequence = (insideTemplateExpression) => {
    let braceDepth = 0;
    let atExpressionStart = insideTemplateExpression;
    let statementStart = !insideTemplateExpression;
    let delimiterDepth = 0;
    const braceStack = [];
    const pendingClasses = [];
    const parenStack = [];
    const currentBraceKind = () => (braceStack.length > 0 ? braceStack[braceStack.length - 1] : null);
    const regexAllowed = () => {
      const prev = tokens[tokens.length - 1];
      if (prev === undefined) return true;
      if (prev.type === 'punct') {
        // `if (x) /re/` 这类控制语句头闭合后、块语句 `}` 闭合后，下一个 token 是语句起点。
        if (prev.value === ')') return prev.closesControlHeader === true;
        if (prev.value === '}') return prev.closesBlock === true;
        return ![']', '++', '--'].includes(prev.value);
      }
      if (prev.type === 'keyword') return EXPRESSION_PREFIX_KEYWORDS.has(prev.value);
      return false;
    };
    while (index < code.length) {
      skipTrivia();
      if (index >= code.length) return;
      const char = code[index];
      if (insideTemplateExpression && char === '}' && braceDepth === 0) {
        index += 1;
        return;
      }
      if (char === "'" || char === '"') {
        const end = readQuotedEnd(code, index);
        const raw = code.slice(index + 1, Math.max(index + 1, end - 1));
        tokens.push({
          type: 'string',
          value: decodeStringLiteral(raw),
          start: index,
          end,
          atStatementStart: statementStart,
          braceKind: currentBraceKind(),
        });
        index = end;
        atExpressionStart = false;
        statementStart = false;
        continue;
      }
      if (char === '`') {
        atExpressionStart = false;
        readTemplate();
        statementStart = false;
        continue;
      }
      if (char === '/' && (atExpressionStart || regexAllowed())) {
        const end = readRegexEnd(code, index);
        tokens.push({
          type: 'regex',
          value: code.slice(index, end),
          start: index,
          end,
          atStatementStart: statementStart,
          braceKind: currentBraceKind(),
        });
        index = end;
        atExpressionStart = false;
        statementStart = false;
        continue;
      }
      const identifier = readIdentifier(code, index);
      if (identifier !== null) {
        const keyword = JS_KEYWORDS.has(identifier.value);
        const before = tokens[tokens.length - 1];
        const token = {
          type: keyword ? 'keyword' : 'identifier',
          value: identifier.value,
          escaped: identifier.escaped,
          start: index,
          end: identifier.end,
          atStatementStart: statementStart,
          braceKind: currentBraceKind(),
        };
        if (keyword && identifier.value === 'function') {
          let declaration = statementStart;
          if (before !== undefined) {
            if (before.type === 'keyword' && (before.value === 'export' || before.value === 'default')) {
              declaration = true;
            } else if (before.type === 'identifier' && before.value === 'async' && before.atStatementStart === true) {
              declaration = true;
            }
          }
          token.declaration = declaration;
        }
        if (keyword && identifier.value === 'class') {
          pendingClasses.push({ depth: delimiterDepth, declaration: statementStart });
        }
        tokens.push(token);
        index = identifier.end;
        atExpressionStart = false;
        if (keyword && (STATEMENT_PREFIX_KEYWORDS.has(identifier.value) || identifier.value === 'export')) {
          statementStart = true;
        } else if (keyword && identifier.value === 'default') {
          statementStart = before !== undefined && before.type === 'keyword' && before.value === 'export';
        } else {
          statementStart = false;
        }
        continue;
      }
      if (/[0-9]/u.test(char)) {
        let end = index + 1;
        while (end < code.length && /[\w.]/u.test(code[end])) end += 1;
        tokens.push({
          type: 'number',
          value: code.slice(index, end),
          start: index,
          end,
          atStatementStart: statementStart,
          braceKind: currentBraceKind(),
        });
        index = end;
        atExpressionStart = false;
        statementStart = false;
        continue;
      }
      if (char === '{') {
        let pendingClass = null;
        if (pendingClasses.length > 0 && pendingClasses[pendingClasses.length - 1].depth === delimiterDepth) {
          pendingClass = pendingClasses.pop();
        }
        const kind = pendingClass !== null
          ? (pendingClass.declaration ? 'classDeclaration' : 'classExpression')
          : classifyBraceOpen(tokens[tokens.length - 1], statementStart);
        braceStack.push(kind);
        braceDepth += 1;
        delimiterDepth += 1;
        tokens.push({
          type: 'punct',
          value: '{',
          start: index,
          end: index + 1,
          atStatementStart: statementStart,
          braceKind: kind,
        });
        index += 1;
        atExpressionStart = false;
        statementStart = BRACE_KINDS[kind].openStatementStart;
        continue;
      }
      if (char === '}') {
        const kind = braceStack.pop() ?? 'object';
        if (braceDepth > 0) braceDepth -= 1;
        if (delimiterDepth > 0) delimiterDepth -= 1;
        const definition = BRACE_KINDS[kind];
        tokens.push({
          type: 'punct',
          value: '}',
          start: index,
          end: index + 1,
          atStatementStart: statementStart,
          braceKind: currentBraceKind(),
          closedBraceKind: kind,
          closesBlock: definition.closeAllowsRegex,
        });
        index += 1;
        atExpressionStart = false;
        statementStart = definition.closeAllowsRegex;
        continue;
      }
      if (char === '(') {
        const prev = tokens[tokens.length - 1];
        const beforePrev = tokens[tokens.length - 2];
        const prevKeyword = prev !== undefined && prev.type === 'keyword' ? prev.value : null;
        const closesControlHeader = (prevKeyword !== null && CONTROL_HEADER_KEYWORDS.has(prevKeyword))
          || (prevKeyword === 'await' && beforePrev !== undefined
            && beforePrev.type === 'keyword' && beforePrev.value === 'for');
        let functionKeyword = null;
        if (prev !== undefined) {
          if (prev.type === 'keyword' && prev.value === 'function') {
            functionKeyword = prev;
          } else if (prev.type === 'identifier' && beforePrev !== undefined
            && beforePrev.type === 'keyword' && beforePrev.value === 'function') {
            functionKeyword = beforePrev;
          } else if (prev.type === 'punct' && prev.value === '*') {
            const starPrev = beforePrev;
            const starPrev2 = tokens[tokens.length - 3];
            if (starPrev !== undefined && starPrev.type === 'keyword' && starPrev.value === 'function') {
              functionKeyword = starPrev;
            } else if (starPrev !== undefined && starPrev.type === 'identifier'
              && starPrev2 !== undefined && starPrev2.type === 'keyword' && starPrev2.value === 'function') {
              functionKeyword = starPrev2;
            }
          }
        }
        parenStack.push({
          closesControlHeader,
          functionParams: functionKeyword !== null,
          functionIsDeclaration: functionKeyword !== null && functionKeyword.declaration === true,
        });
        delimiterDepth += 1;
        tokens.push({
          type: 'punct',
          value: '(',
          start: index,
          end: index + 1,
          atStatementStart: statementStart,
          braceKind: currentBraceKind(),
        });
        index += 1;
        atExpressionStart = false;
        statementStart = false;
        continue;
      }
      if (char === ')') {
        const paren = parenStack.pop();
        if (delimiterDepth > 0) delimiterDepth -= 1;
        const closesControlHeader = paren !== undefined && paren.closesControlHeader === true;
        const token = {
          type: 'punct',
          value: ')',
          start: index,
          end: index + 1,
          atStatementStart: statementStart,
          braceKind: currentBraceKind(),
          closesControlHeader,
        };
        if (paren !== undefined && paren.functionParams === true) {
          token.closesFunctionParams = true;
          token.functionIsDeclaration = paren.functionIsDeclaration === true;
        }
        tokens.push(token);
        index += 1;
        atExpressionStart = false;
        statementStart = closesControlHeader;
        continue;
      }
      if (char === '[') delimiterDepth += 1;
      else if (char === ']' && delimiterDepth > 0) delimiterDepth -= 1;
      let labelColon = false;
      if (char === ':') {
        const prev = tokens[tokens.length - 1];
        labelColon = prev !== undefined && (
          (prev.type === 'identifier' && prev.atStatementStart === true)
          || (prev.type === 'keyword' && prev.value === 'default' && prev.atStatementStart === true)
        );
      }
      const multi = MULTI_PUNCTUATORS.find((punct) => code.startsWith(punct, index));
      if (multi !== undefined) {
        tokens.push({
          type: 'punct',
          value: multi,
          start: index,
          end: index + multi.length,
          atStatementStart: statementStart,
          braceKind: currentBraceKind(),
        });
        index += multi.length;
      } else {
        tokens.push({
          type: 'punct',
          value: char,
          start: index,
          end: index + 1,
          atStatementStart: statementStart,
          braceKind: currentBraceKind(),
        });
        index += 1;
      }
      atExpressionStart = false;
      statementStart = char === ';' || labelColon;
    }
  };

  scanSequence(false);
  return tokens;
}

/**
 * 非计算属性定义位置判定：对象字面量/解构模式（`braceKind === 'object'`）与类体
 * （`classDeclaration`/`classExpression`）里的属性名、方法名、类字段名只声明属性，不读取同名
 * 全局或函数。判据：后继是 `:`（属性）、`(`（方法）或类体里的 `=`（字段），且位于成员起始边界
 * （`{`、`,`、类成员 `;`/`}`、`*` 或 `get`/`set`/`async`/`static` 修饰符之后）。
 * 对象简写 `{ process }`、解构默认值、计算键 `[process]`、成员访问/真实调用都不是该位置。
 */
function isPropertyDefinitionName(tokens, index) {
  const token = tokens[index];
  if (token === undefined || token.type !== 'identifier') return false;
  const kind = token.braceKind;
  const inObject = kind === 'object';
  const inClass = CLASS_BODY_KINDS.has(kind);
  if (!inObject && !inClass) return false;
  const next = tokens[index + 1];
  const nextIsPropertyOperator = isPunctToken(next, ':')
    || isPunctToken(next, '(')
    || (inClass && isPunctToken(next, '='));
  if (!nextIsPropertyOperator) return false;
  let cursor = index - 1;
  while (cursor >= 0) {
    const previous = tokens[cursor];
    if (isPunctToken(previous, '{') && previous.braceKind === kind) return true;
    if (inObject && isPunctToken(previous, ',')) return true;
    if (inClass && (isPunctToken(previous, ';') || isPunctToken(previous, '}'))) {
      return previous.braceKind === kind;
    }
    if (isPunctToken(previous, '*')) {
      cursor -= 1;
      continue;
    }
    if (previous.type === 'identifier' && PROPERTY_MODIFIERS.has(previous.value)
      && previous.braceKind === kind) {
      cursor -= 1;
      continue;
    }
    return false;
  }
  return false;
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

/** 同一 token 流上的模块加载写法检查（替代旧的全源码正则）。 */
function moduleLoadingViolationsFromTokens(tokens, modulePath = MODULE) {
  const offenders = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const next = tokens[index + 1];
    const afterDot = (cursor) => isPunctToken(tokens[cursor], '.') || isPunctToken(tokens[cursor], '?.');
    if (token.type === 'keyword' && token.value === 'import') {
      if (isPunctToken(next, '(') || (isPunctToken(next, '?.') && isPunctToken(tokens[index + 2], '('))) {
        offenders.push(`${modulePath}: dynamic import()`);
      }
      continue;
    }
    if (token.type !== 'identifier') continue;
    // 属性名/方法名只声明属性，不是对同名加载函数的调用。
    if (isPropertyDefinitionName(tokens, index)) continue;
    if (token.value === 'require' && isPunctToken(next, '(')) {
      offenders.push(`${modulePath}: require()`);
    } else if (token.value === 'createRequire') {
      offenders.push(`${modulePath}: createRequire`);
    } else if (token.value === 'getBuiltinModule') {
      offenders.push(`${modulePath}: getBuiltinModule`);
    } else if (token.value === 'process' && afterDot(index + 1) && isIdentifierToken(tokens[index + 2], 'binding')) {
      offenders.push(`${modulePath}: process.binding`);
    } else if (token.value === 'eval' && isPunctToken(next, '(')) {
      offenders.push(`${modulePath}: eval()`);
    } else if (token.value === 'Function' && isPunctToken(next, '(')) {
      offenders.push(`${modulePath}: Function()`);
    } else if (token.value === 'module' && afterDot(index + 1) && isIdentifierToken(tokens[index + 2], 'constructor')) {
      offenders.push(`${modulePath}: module.constructor`);
    }
  }
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.type === 'keyword' && token.value === 'new' && isIdentifierToken(tokens[index + 1], 'Function')) {
      offenders.push(`${modulePath}: new Function`);
    }
  }
  return [...new Set(offenders)];
}

/** 返回该源码里结构化检查发现的反射/间接加载违规（空数组表示通过）。 */
function structuralModuleLoadViolations(source, modulePath = MODULE) {
  return structuralModuleLoadViolationsFromTokens(tokenizeJs(source), modulePath);
}

function structuralModuleLoadViolationsFromTokens(tokens, modulePath = MODULE) {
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
    // 对象/类定义位置的非计算属性名与方法名只创建属性，不读取同名全局、函数或 process。
    if (isPropertyDefinitionName(tokens, index)) continue;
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

const isStaticLiteralToken = (token) => token !== undefined && (
  token.type === 'string' || (token.type === 'template' && token.value !== null)
);

function matchingParenToken(tokens, openIndex) {
  if (!isPunctToken(tokens[openIndex], '(')) return -1;
  let depth = 0;
  for (let cursor = openIndex; cursor < tokens.length; cursor += 1) {
    if (isPunctToken(tokens[cursor], '(')) depth += 1;
    else if (isPunctToken(tokens[cursor], ')')) {
      depth -= 1;
      if (depth === 0) return cursor;
    }
  }
  return -1;
}

/**
 * 调用/声明的说明符实参（token 级）：跳过 `new URL(` 与外层括号，接受相邻字面量拼接。
 * 只认真正的字面量 token；普通字符串/模板文本/正则里的形似文本不是 token，不会被误判。
 */
function staticSpecifierTokenAt(tokens, start) {
  let cursor = start;
  if (tokens[cursor] !== undefined && tokens[cursor].type === 'keyword' && tokens[cursor].value === 'new'
    && isIdentifierToken(tokens[cursor + 1], 'URL') && isPunctToken(tokens[cursor + 2], '(')) {
    cursor += 3;
  }
  while (isPunctToken(tokens[cursor], '(')) cursor += 1;
  if (!isStaticLiteralToken(tokens[cursor])) return null;
  let value = tokens[cursor].value;
  let last = cursor;
  while (isPunctToken(tokens[last + 1], '+') && isStaticLiteralToken(tokens[last + 2])) {
    value += tokens[last + 2].value;
    last += 2;
  }
  return value;
}

/**
 * 真正会加载模块的说明符（token 流）：
 * - 静态 `import … from 'x'` / `export … from 'x'` / 裸 `import 'x'`；
 * - 动态 `import('x')`（含 `import?.('x')`）；
 * - `require('x')` / `getBuiltinModule('x')` / `createRequire(… )('x')` 调用节点。
 * 与旧 importSpecifiers 不同：不扫描字符串/模板文本/正则字面量里的形似调用文本。
 */
function tokenImportSpecifiersFromTokens(tokens) {
  const specs = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const next = tokens[index + 1];
    if (token.type === 'identifier' && isPropertyDefinitionName(tokens, index)) continue;
    if (token.type === 'keyword' && token.value === 'import') {
      if (isPunctToken(next, '(')) {
        const value = staticSpecifierTokenAt(tokens, index + 2);
        if (value !== null) specs.push(value);
      } else if (isPunctToken(next, '?.') && isPunctToken(tokens[index + 2], '(')) {
        const value = staticSpecifierTokenAt(tokens, index + 3);
        if (value !== null) specs.push(value);
      } else if (isStaticLiteralToken(next)) {
        specs.push(next.value);
      }
      continue;
    }
    if (token.type === 'identifier' && token.value === 'from') {
      if (isStaticLiteralToken(next)) specs.push(next.value);
      continue;
    }
    if (token.type === 'identifier' && (token.value === 'require' || token.value === 'getBuiltinModule')) {
      if (isPunctToken(next, '(')) {
        const value = staticSpecifierTokenAt(tokens, index + 2);
        if (value !== null) specs.push(value);
      }
      continue;
    }
    if (token.type === 'identifier' && token.value === 'createRequire' && isPunctToken(next, '(')) {
      const close = matchingParenToken(tokens, index + 1);
      if (close >= 0 && isPunctToken(tokens[close + 1], '(')) {
        const value = staticSpecifierTokenAt(tokens, close + 2);
        if (value !== null) specs.push(value);
      }
    }
  }
  return specs;
}

const tokenImportSpecifiers = (source) => tokenImportSpecifiersFromTokens(tokenizeJs(source));

/** 合并 L1 全部静态检查（加载写法 + 结构反射 + 说明符白名单），供变异/负控回归使用。 */
function l1GuardViolations(source, modulePath = MODULE) {
  const tokens = tokenizeJs(source);
  const offenders = [
    ...moduleLoadingViolationsFromTokens(tokens, modulePath),
    ...structuralModuleLoadViolationsFromTokens(tokens, modulePath),
  ];
  const allowedBuiltins = ALLOWED_BUILTINS_BY_MODULE[modulePath] ?? ALLOWED_BUILTINS;
  const allowedRelative = modulePath === MODULE ? ALLOWED_RELATIVE_TARGETS : ALLOWED_IMPORT_GRAPH;
  for (const spec of tokenImportSpecifiersFromTokens(tokens)) {
    if (spec.startsWith('.')) {
      const target = resolveImportTarget(spec, modulePath);
      if (target === null || !allowedRelative.includes(target)) offenders.push(`${modulePath} -> ${target ?? spec}`);
      continue;
    }
    if (!allowedBuiltins.includes(spec)) offenders.push(`${modulePath} -> ${spec}`);
  }
  return [...new Set(offenders)];
}

test('architecture: bench registry imports only node fs/path and P1 bench-contract', () => {
  const specs = tokenImportSpecifiers(source);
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
  const specs = tokenImportSpecifiers(source);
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
  // never be loaded as a dependency through require()/dynamic import()/getBuiltinModule().
  assert.equal(
    tokenImportSpecifiers(source).includes('serialport'),
    false,
    `${MODULE} must never load serialport through require()/import()/getBuiltinModule()`,
  );
});

test('architecture: bench registry path is injected only; no hidden default root, SSH storage or claims coupling', () => {
  assert.equal(code.includes("'benches.json'"), true, 'the document filename is owned by this module');
  // 模块路径/文件名类引用本来就以字符串出现，按注释剥离后的源码查。
  for (const token of ['storage-paths', 'device-claims', 'projects.json']) {
    assert.equal(code.includes(token), false, `${MODULE} must not depend on ${token}`);
  }
  // 标识符/成员/调用只按 token 流判：普通字符串、模板文本与正则字面量里的同名单词不算依赖。
  const tokens = tokenizeJs(source);
  const identifiers = new Set(
    tokens.filter((token) => token.type === 'identifier').map((token) => token.value),
  );
  for (const name of [
    'createSshStorage', 'JsonFileDocumentStore', 'resolveStorageRoot', 'resolveHostDirectory',
    'homedir', 'localStorage', 'dataDir',
  ]) {
    assert.equal(identifiers.has(name), false, `${MODULE} must not depend on ${name}`);
  }
  // 中文注释可能提概念；代码区必须没有隐式根目录/旧存储调用。
  assert.equal(
    tokens.some((token, index) => isIdentifierToken(token, 'process')
      && (isPunctToken(tokens[index + 1], '.') || isPunctToken(tokens[index + 1], '?.'))
      && isIdentifierToken(tokens[index + 2], 'env')),
    false,
    `${MODULE} must not read process.env`,
  );
  assert.equal(
    tokens.some((token, index) => isIdentifierToken(token, 'homedir') && isPunctToken(tokens[index + 1], '(')),
    false,
    `${MODULE} must not call homedir()`,
  );
  assert.equal(
    tokens.some((token, index) => token.type === 'keyword' && token.value === 'new'
      && isIdentifierToken(tokens[index + 1], 'JsonFileDocumentStore')),
    false,
    `${MODULE} must not construct JsonFileDocumentStore`,
  );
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
 * L1 静态边界说明：说明符、禁用词、禁用成员与加载调用全部从同一份 token 流判定（模板插值
 * 按真正的表达式出 token；普通字符串、模板文本、正则字面量与注释里的形似文本不算代码）；
 * 本测试额外禁止所有动态/间接模块加载写法（import()/require()/createRequire/
 * getBuiltinModule/process.binding/eval/Function/module.constructor），并用传递静态导入闭包
 * 钉住运行时依赖集合。
 * 仍未覆盖的边界：原生扩展加载、外部进程/宿主注入模块或在字符串里拼装后交给未列入
 * 检查的反射入口（当前模块没有这类入口）——出现新反射面时必须先在此登记。
 */
test('architecture: bench registry forbids computed or dynamic module loading', () => {
  assert.deepEqual(
    moduleLoadingViolationsFromTokens(tokenizeJs(source), MODULE),
    [],
    'bench registry must not load modules dynamically or indirectly',
  );
  assert.deepEqual(
    structuralModuleLoadViolations(source, MODULE),
    [],
    'bench registry must not reach reflection/loaded-entry surfaces (computed members, Reflect.get, globalThis process access, function constructors)',
  );
  // 变异红证：数组拼接出的动态 import 也必须从 token 流被守卫识别。
  const mutation = "const name = ['node', 'child_process'].join(':');\nconst mod = await import(name);";
  assert.ok(
    moduleLoadingViolationsFromTokens(tokenizeJs(mutation), MODULE).includes(`${MODULE}: dynamic import()`),
    'dynamic import() must be detected from the token stream',
  );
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
  // 反例本身没有连续的禁用加载标识符（证明必须靠结构扫描而不是碰巧命中）。
  const contiguousForbiddenNames = new Set(['require', 'createRequire', 'getBuiltinModule', 'eval', 'Function']);
  const contiguousOffenders = tokenizeJs(reviewerMutation)
    .filter((token) => token.type === 'identifier' && contiguousForbiddenNames.has(token.value));
  assert.deepEqual(contiguousOffenders, [], 'split-string computed mutation has no contiguous forbidden identifier');

  // 同模块传递闭包中的每个文件都过结构化扫描（bench-contract 只登记 Reflect.get/ownKeys）。
  for (const modulePath of ALLOWED_IMPORT_GRAPH) {
    const fileSource = readFileSync(path.join(ROOT, modulePath), 'utf8');
    assert.deepEqual(
      structuralModuleLoadViolations(fileSource, modulePath),
      [],
      `${modulePath} must stay free of reflection/indirect loading`,
    );
    assert.deepEqual(l1GuardViolations(fileSource, modulePath), [], `${modulePath} must pass the L1 token guard`);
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

test('P2 变异红证：模板插值 ${…} 里的转义/拆分/可选链/计算属性加载必须被扫描（不得整体跳过）', () => {
  // 评审反例 1：评审在模块末尾注入的真实加载片段，插值里是 `\u0070rocess`（实际加载 node:child_process）。
  const interpolationProcessMutation = [
    "const loaderProperty = ['getBuiltin', 'Module'].join('');",
    'const hidden = `${(() => {',
    "  const cp = \\u0070rocess[loaderProperty]('node:' + 'child_process');",
    "  if (typeof cp.execFileSync === 'function') throw new Error('CHILD_PROCESS_LOADED');",
    "  return 'ok';",
    '})()}`;',
    'void hidden;',
  ].join('\n');
  // 评审反例 2：`\u{67}lobalThis` + 拆分计算属性藏在插值里。
  const interpolationGlobalThisMutation = [
    'const hidden = `${(() => {',
    "  const cp = \\u{67}lobalThis['pro' + 'cess']['getBuiltin' + 'Module']('node:' + 'child_process');",
    "  return 'ok';",
    '})()}`;',
    'void hidden;',
  ].join('\n');
  // 评审反例 3：可选链 + 计算属性藏在插值里。
  const interpolationOptionalMutation = [
    'const hidden = `${(() => {',
    "  const cp = globalThis?.['pro' + 'cess']?.['getBuiltin' + 'Module']?.('node:' + 'child_process');",
    "  return 'ok';",
    '})()}`;',
    'void hidden;',
  ].join('\n');
  // 括号包裹的 process + 计算属性藏在插值里。
  const interpolationParenMutation = [
    'const hidden = `${(() => {',
    "  const cp = (\\u0070rocess)['getBuiltin' + 'Module']('node:' + 'child_process');",
    "  return 'ok';",
    '})()}`;',
    'void hidden;',
  ].join('\n');
  // 插值内嵌套字符串、注释、正则与嵌套模板（含 `}`），扫描器不得提前结束插值。
  const interpolationNestedLexicalMutation = [
    'const hidden = `${(() => {',
    '  const text = "} not the end";',
    '  // } still a line comment',
    '  /* } still a block comment */',
    '  const re = /}/u;',
    '  if (text) /}/u.test(text);',
    "  const nested = `inner ${'}'}`;",
    "  const cp = \\u0070rocess['getBuiltin' + 'Module']('node:' + 'child_process');",
    "  return `${text}${re.source}${nested}${cp ? 'ok' : ''}`;",
    '})()}`;',
    'void hidden;',
  ].join('\n');
  const templateMutations = [
    ['interpolation-process', interpolationProcessMutation, /process accessed indirectly/u],
    ['interpolation-globalThis', interpolationGlobalThisMutation, /forbidden global\/loader identifier globalThis/u],
    ['interpolation-optional-computed', interpolationOptionalMutation, /forbidden global\/loader identifier globalThis|computed member access with string\/template key/u],
    ['interpolation-paren-process', interpolationParenMutation, /process accessed indirectly/u],
    ['interpolation-nested-lexical', interpolationNestedLexicalMutation, /process accessed indirectly/u],
  ];
  for (const [label, mutation, expected] of templateMutations) {
    const offenders = structuralModuleLoadViolations(mutation, MODULE);
    assert.ok(offenders.length > 0, `${label}: template interpolation mutation must be rejected: ${mutation}`);
    assert.ok(
      offenders.some((entry) => expected.test(entry)),
      `${label}: expected ${expected} in ${JSON.stringify(offenders)}`,
    );
    assert.ok(l1GuardViolations(mutation, MODULE).length > 0, `${label}: combined L1 guard must reject the mutation`);
    // 整段注入真实模块源码后同样转红。
    const injectedOffenders = structuralModuleLoadViolations(`${source}\n${mutation}\n`, MODULE);
    assert.ok(
      injectedOffenders.some((entry) => expected.test(entry)),
      `${label}: injected mutation into module must trip the guard: ${JSON.stringify(injectedOffenders)}`,
    );
    assert.ok(l1GuardViolations(`${source}\n${mutation}\n`, MODULE).length > 0, `${label}: injected mutation must fail L1`);
  }
  // 插值表达式 token 真正进入同一 token 流：转义已被解码为 process。
  const interpolationTokens = tokenizeJs(interpolationProcessMutation);
  assert.ok(
    interpolationTokens.some((token) => token.type === 'identifier' && token.value === 'process'),
    'template interpolation tokens must be emitted as normal identifiers',
  );
  // 正控：同一段转义写在模板外仍然是红的（不能靠放宽模板外规则换取通过）。
  for (const outsideMutation of [
    'const proc = \\u0070rocess;',
    'const loader = \\u0070rocess.getBuiltinModule;',
    "const loader = \\u{67}lobalThis['pro' + 'cess']['getBuiltin' + 'Module'];",
  ]) {
    assert.ok(
      structuralModuleLoadViolations(outsideMutation, MODULE).length > 0,
      `outside-template escape control must stay red: ${outsideMutation}`,
    );
  }
});

test('P2 负控：普通字符串、模板文本、正则字面量与注释里的形似加载文本不得误报', () => {
  const baselineSpecs = tokenImportSpecifiers(source);
  assert.deepEqual(
    baselineSpecs,
    ['node:fs/promises', 'node:path', './bench-contract.js'],
    'bench registry static specifiers come from real import declarations only',
  );
  const negativeControls = [
    [
      'comment-only',
      "// process.getBuiltinModule('node:child_process') and constructor\n/* \\u0070rocess.getBuiltinModule('node:child_process') */",
    ],
    ['string-only', "const note = \"process.getBuiltinModule('node:child_process')\";"],
    ['template-text-only', 'const note = `process.getBuiltinModule and constructor are text`;'],
    ['regex-only', 'const pattern = /\\u0070rocess\\.getBuiltinModule|constructor/u;'],
  ];
  for (const [label, control] of negativeControls) {
    const injected = `${source}\n${control}\n`;
    assert.deepEqual(
      structuralModuleLoadViolations(injected, MODULE),
      [],
      `${label}: string/template-text/regex/comment text must not be flagged as reflection or loading code`,
    );
    assert.deepEqual(
      moduleLoadingViolationsFromTokens(tokenizeJs(injected), MODULE),
      [],
      `${label}: lookalike text must not be flagged as a module loading call`,
    );
    assert.deepEqual(
      tokenImportSpecifiers(injected),
      baselineSpecs,
      `${label}: lookalike text must not add module specifiers`,
    );
    assert.deepEqual(l1GuardViolations(injected, MODULE), [], `${label}: combined L1 guard must stay green`);
  }
  // 合法模板插值表达式不误伤：允许的 process 成员照常通过。
  for (const legitTemplate of [
    'const label = `${process.platform}:${process.pid}`;',
    'const cwd = `${process.cwd()}`;',
    'const text = `${entries.map(([key, child]) => `${key}:${child}`).join("\\n")}`;',
  ]) {
    assert.deepEqual(
      structuralModuleLoadViolations(legitTemplate, MODULE),
      [],
      `legit template expression must stay green: ${legitTemplate}`,
    );
  }
});

test('P2 变异红证：块语句后的正则字面量不得提前结束模板插值扫描（正则里的 `}` 不调整插值深度）', () => {
  // 复审阻断项 1 原文：块语句 `}` 后的 `/}\}/u` 若被当成除法，正则里的第一个 `}` 会减深度、
  // 第二个 `}` 提前结束插值，后面的真实加载代码被吞成模板文本，架构测试仍全绿。
  const blockStatementRegexMutation = [
    'const hidden = `${(() => {',
    '  { const marker = 1; void marker; }',
    "  /\\}\\}/u.test('}}');",
    "  const cp = \\u0070rocess['getBuiltin' + 'Module']('node:' + 'child_process');",
    "  if (typeof cp.execFileSync === 'function') throw new Error('CHILD_PROCESS_LOADED');",
    "  return 'ok';",
    '})()}`;',
    'void hidden;',
  ].join('\n');
  const loadTail = [
    "  const cp = \\u0070rocess['getBuiltin' + 'Module']('node:' + 'child_process');",
    "  if (typeof cp.execFileSync === 'function') throw new Error('CHILD_PROCESS_LOADED');",
  ];
  const wrapInterpolation = (body) => [
    'const hidden = `${(() => {',
    ...body,
    ...loadTail,
    "  return 'ok';",
    '})()}`;',
    'void hidden;',
  ].join('\n');
  const variants = [
    ['block-statement', blockStatementRegexMutation],
    ['if-block', wrapInterpolation([
      '  const flag = true;',
      '  if (flag) { const marker = 1; void marker; }',
      "  /\\}\\}/u.test('}}');",
    ])],
    ['nested-block', wrapInterpolation([
      '  { { const marker = 1; void marker; } }',
      "  /\\}\\}/u.test('}}');",
    ])],
    ['try-catch-block', wrapInterpolation([
      '  try { const marker = 1; void marker; } catch { /* empty */ }',
      "  /\\}\\}/u.test('}}');",
    ])],
    ['for-block', wrapInterpolation([
      '  for (let i = 0; i < 1; i += 1) { void i; }',
      "  /\\}\\}/u.test('}}');",
    ])],
    ['switch-block', wrapInterpolation([
      '  switch (1) { case 1: break; default: break; }',
      "  /\\}\\}/u.test('}}');",
    ])],
    ['function-declaration-block', wrapInterpolation([
      '  function helper() { return 1; }',
      "  /\\}\\}/u.test('}}');",
    ])],
    ['class-declaration-block', wrapInterpolation([
      '  class Helper { value() { return 1; } }',
      "  /\\}\\}/u.test('}}');",
    ])],
    ['label-block', wrapInterpolation([
      '  label: { const marker = 1; void marker; }',
      "  /\\}\\}/u.test('}}');",
    ])],
    ['do-while-block', wrapInterpolation([
      '  do { const marker = 1; void marker; } while (false);',
      "  /\\}\\}/u.test('}}');",
    ])],
  ];
  for (const [label, mutation] of variants) {
    const tokens = tokenizeJs(mutation);
    assert.ok(
      tokens.some((token) => token.type === 'regex' && token.value === '/\\}\\}/u'),
      `${label}: /}\\}/u after a block statement must tokenize as a regex literal`,
    );
    assert.ok(
      tokens.some((token) => token.type === 'identifier' && token.value === 'process'),
      `${label}: load code after the regex must stay in the token stream, not template text`,
    );
    const offenders = structuralModuleLoadViolations(mutation, MODULE);
    assert.ok(
      offenders.some((entry) => /process accessed indirectly/u.test(entry)),
      `${label}: block-statement regex mutation must be rejected: ${JSON.stringify(offenders)}`,
    );
    assert.ok(l1GuardViolations(mutation, MODULE).length > 0, `${label}: combined L1 guard must reject the mutation`);
    const injectedOffenders = structuralModuleLoadViolations(`${source}\n${mutation}\n`, MODULE);
    assert.ok(
      injectedOffenders.some((entry) => /process accessed indirectly/u.test(entry)),
      `${label}: injected mutation into module must trip the guard: ${JSON.stringify(injectedOffenders)}`,
    );
    assert.ok(l1GuardViolations(`${source}\n${mutation}\n`, MODULE).length > 0, `${label}: injected mutation must fail L1`);
  }
  // 反向控制：对象/表达式（箭头体、函数/类表达式、方法体）的 `}` 之后 `/` 仍是除法，不能读成正则。
  for (const divisionControl of [
    'const ratio = { valueOf() { return 2; } } / 2;\nvoid ratio;',
    'const half = (() => { return 4; })() / 2;\nvoid half;',
    'const scaled = class { } / 2;\nvoid scaled;',
    'const method = { value() { return 1; } };\nconst quotient = method.value() / 2;\nvoid quotient;',
  ]) {
    assert.equal(
      tokenizeJs(divisionControl).some((token) => token.type === 'regex'),
      false,
      `division after an expression } must not be read as a regex literal: ${divisionControl}`,
    );
    assert.deepEqual(
      structuralModuleLoadViolations(divisionControl, MODULE),
      [],
      `division control must stay green: ${divisionControl}`,
    );
    assert.deepEqual(l1GuardViolations(divisionControl, MODULE), [], `division control must pass L1: ${divisionControl}`);
  }
});

test('P2 负控与正控：未加引号属性键/方法名不误报，简写/解构默认值/计算键/真实调用仍转红', () => {
  const baselineSpecs = tokenImportSpecifiers(source);
  const greenControls = [
    ['unquoted-object-property-keys', "const keys = { constructor: 'text', getBuiltinModule: 'text', process: 'text' }; void keys;"],
    ['quoted-object-property-keys', "const keys = { 'constructor': 'text', 'getBuiltinModule': 'text', 'process': 'text' }; void keys;"],
    ['object-method-names', 'const keys = { constructor() { return 1; }, process() { return 2; }, getBuiltinModule() { return 3; } }; void keys;'],
    ['object-accessor-method-names', 'const keys = { get process() { return 2; }, set process(value) { void value; }, get getBuiltinModule() { return 3; } }; void keys;'],
    ['class-method-names', 'class Keys { constructor() {} process() { return 1; } getBuiltinModule() { return 2; } static create() { return new Keys(); } } void Keys;'],
    ['class-field-names', "class Keys { process = 'text'; getBuiltinModule = 'text'; } void Keys;"],
    ['destructuring-renamed-key', 'const record = {}; const { process: localProcess } = record; void localProcess;'],
  ];
  for (const [label, control] of greenControls) {
    const injected = `${source}\n${control}\n`;
    assert.deepEqual(
      structuralModuleLoadViolations(injected, MODULE),
      [],
      `${label}: property/method names must not be flagged as executable references`,
    );
    assert.deepEqual(
      moduleLoadingViolationsFromTokens(tokenizeJs(injected), MODULE),
      [],
      `${label}: property/method names must not be flagged as loading calls`,
    );
    assert.deepEqual(
      tokenImportSpecifiers(injected),
      baselineSpecs,
      `${label}: property names must not add module specifiers`,
    );
    assert.deepEqual(l1GuardViolations(injected, MODULE), [], `${label}: combined L1 guard must stay green`);
  }
  const redControls = [
    ['keys-then-real-getBuiltinModule-call', "const keys = { process: 1 }; process.getBuiltinModule('node:' + 'child_process');", /process accessed indirectly|forbidden member \.getBuiltinModule/u],
    ['keys-then-real-process-reference', "const keys = { process: 'text' }; const proc = process;", /process accessed indirectly/u],
    ['keys-then-real-loader-identifier', "const keys = { getBuiltinModule: 'text' }; const loader = getBuiltinModule;", /forbidden global\/loader identifier getBuiltinModule/u],
    ['keys-then-real-constructor-identifier', "const keys = { constructor: 'text' }; const Ctor = constructor;", /constructor identifier outside method definition/u],
    ['keys-then-real-require-call', "const keys = { require: 1 }; require('node:' + 'child_process');", /require/u],
    ['object-shorthand-process', 'const keys = { process }; void keys;', /process accessed indirectly/u],
    ['object-shorthand-getBuiltinModule', 'const keys = { getBuiltinModule }; void keys;', /forbidden global\/loader identifier getBuiltinModule/u],
    ['object-shorthand-constructor', 'const keys = { constructor }; void keys;', /constructor identifier outside method definition/u],
    ['destructuring-default-value', 'const record = {}; const { key = process } = record; void key;', /process accessed indirectly/u],
    ['destructuring-shorthand', 'const record = {}; const { process } = record; void process;', /process accessed indirectly/u],
    ['computed-key-process', 'const keys = { [process]: 1 }; void keys;', /process accessed indirectly/u],
    ['computed-method-key-getBuiltinModule', 'const keys = { [getBuiltinModule]() {} }; void keys;', /forbidden global\/loader identifier getBuiltinModule/u],
    ['member-access-forbidden-getBuiltinModule', 'const keys = { process: 1 }; const loader = keys.process.getBuiltinModule;', /forbidden member \.getBuiltinModule/u],
  ];
  for (const [label, mutation, expected] of redControls) {
    const offenders = structuralModuleLoadViolations(mutation, MODULE);
    assert.ok(offenders.length > 0, `${label}: same-name real reference must be rejected: ${mutation}`);
    const combined = l1GuardViolations(mutation, MODULE);
    assert.ok(
      combined.some((entry) => expected.test(entry)),
      `${label}: expected ${expected} in ${JSON.stringify(combined)}`,
    );
    const injectedOffenders = structuralModuleLoadViolations(`${source}\n${mutation}\n`, MODULE);
    assert.ok(
      injectedOffenders.some((entry) => expected.test(entry)),
      `${label}: injected mutation into module must trip the guard: ${JSON.stringify(injectedOffenders)}`,
    );
    assert.ok(l1GuardViolations(`${source}\n${mutation}\n`, MODULE).length > 0, `${label}: injected mutation must fail L1`);
  }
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
    const fileTokens = tokenizeJs(fileSource);
    for (const violation of moduleLoadingViolationsFromTokens(fileTokens, modulePath)) {
      offenders.push(violation);
    }
    for (const violation of structuralModuleLoadViolationsFromTokens(fileTokens, modulePath)) {
      offenders.push(violation);
    }
    const allowedBuiltins = ALLOWED_BUILTINS_BY_MODULE[modulePath] ?? [];
    for (const spec of tokenImportSpecifiersFromTokens(fileTokens)) {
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
