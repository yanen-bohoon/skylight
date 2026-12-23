/**
 * 结构守卫的公共解析器（测试专用，不参与产品代码）。
 *
 * 判定"别处又在取最新串口会话"时，靠正则扫一行已经两次漏判（括号包一层、
 * 拆成两条语句）。这里改成按语法结构走：括号配平找到调用真正的结束位置，
 * 再顺着后缀链/变量用法看它有没有落到"最后一个元素"。
 *
 * 每种写法一条判据，互不代管（B1：上一版把 `length - 1` 收成"只当下标"，
 * 连带把同语句的 `.at(list.length - 1)` 也放过了；两种位置必须分开判）。
 *
 * 已覆盖（都会红）：
 * - 直接链/跨行链/括号内联/变量中转（`(…).at(-1)`、`const l = …; l.at(-1)`）；
 * - `.at(-1)`、`.at(- 1)`、`?.at?.(-1)`；
 * - `.at(x.length - 1)`（同语句或经变量都算，参数里不套函数调用）；
 * - `.slice(-1)`、单参数 `.slice(x.length - 1)`（`slice(0, n - 1)` 不算）；
 * - `arr[arr.length - 1]` 这类把 `length - 1` 用作下标的写法；
 * - `.pop()`、`.findLast(...)`、`.reverse()[0]` / `.toReversed()[0]` /
 *   `.reverse().at(0)`。
 *
 * 未覆盖（做不到或代价不成比例，别默认它会红）：
 * - 语句边界按仓库风格的 `;` 判断。无分号的 ASI 写法（`const list = byKind(...)`
 *   换行直接 `return list.at(-1)`）不在射程内——当前仓库统一分号。
 * - 先算下标再索引：`const i = list.length - 1; list[i]` 需要数据流分析，
 *   结构上做不到；最近的 `list[list.length - 1]` 已拦。
 * - 先把调用结果包进别的容器再取最后：`[...byKind(…)].at(-1)`、
 *   `Array.from(byKind(…)).at(-1)`——后缀链在 `]` / 外层 `)` 处就断了。
 * - `.at()` 参数里再套函数调用（`.at(getList().length - 1)`）：参数文本按
 *   `[^()]*` 取，跨不过内层括号；写成变量即可覆盖。
 * - `.slice(0).at(-1)` 这类在中间多绕一步的链：不在枚举集内，按需再加。
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 去掉块注释与行注释，**字符串与模板串里的内容一个字节都不动**。
 *
 * 按字符走而不是按正则：`'file:///C:/…'` 里的 `//` 后面紧跟的不是 `:` 或 `\`，正则版本
 * 会把它当行注释吃掉半条说明符——守卫于是看不见 `file:` URL 这种写法。
 */
export const stripJsComments = (source) => {
  let stripped = '';
  let quote = null;
  for (let index = 0; index < source.length;) {
    const char = source[index];
    if (quote !== null) {
      stripped += char;
      if (char === '\\') {
        stripped += source[index + 1] ?? '';
        index += 2;
        continue;
      }
      if (char === quote) quote = null;
      index += 1;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      stripped += char;
      index += 1;
      continue;
    }
    if (char === '/' && source[index + 1] === '/') {
      while (index < source.length && source[index] !== '\n') index += 1;
      continue;
    }
    if (char === '/' && source[index + 1] === '*') {
      const end = source.indexOf('*/', index + 2);
      index = end < 0 ? source.length : end + 2;
      continue;
    }
    stripped += char;
    index += 1;
  }
  return stripped;
};

/** 括号从 `open`（指向 `(`）配平后的参数文本；不配平时返回 ''。 */
export function callArgsOf(source, open) {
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

/** 从 `from` 起跳过空白后的位置。 */
function skipTrivia(source, from) {
  let index = from;
  while (index < source.length && /\s/.test(source[index])) index += 1;
  return index;
}

/** 从 `from` 起向前跳过空白后的位置。 */
function skipTriviaBack(source, from) {
  let index = from;
  while (index >= 0 && /\s/.test(source[index])) index -= 1;
  return index;
}

/** `[` 配平后的 `]` 下标；不配平返回 -1。字符串里的括号不计数。 */
function bracketEnd(source, open) {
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
    if (char === '[') depth += 1;
    else if (char === ']') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/** 后缀链的一跳：`.name(...)` / `[expr]` 的结束位置。 */
function memberEnd(source, nameStart) {
  let index = nameStart;
  while (index < source.length && /[\w$]/.test(source[index])) index += 1;
  if (index === nameStart) return nameStart;
  const open = skipTrivia(source, index);
  if (source[open] === '(') return open + callArgsOf(source, open).length + 2;
  // `at?.(-1)`：可选调用也要吃到参数。
  if (source[open] === '?' && source[open + 1] === '.' && source[open + 2] === '(') {
    return open + 2 + callArgsOf(source, open + 2).length + 2;
  }
  return index;
}

/** 从 `from` 起连续吃掉后缀链（`.name`、`.name(...)`、`[expr]`、`?.name`）后的位置。 */
function postfixEnd(source, from) {
  let index = skipTrivia(source, from);
  for (;;) {
    index = skipTrivia(source, index);
    if (source[index] === '?' && source[index + 1] === '.') {
      index = memberEnd(source, skipTrivia(source, index + 2));
      continue;
    }
    if (source[index] === '.') {
      index = memberEnd(source, skipTrivia(source, index + 1));
      continue;
    }
    if (source[index] === '[') {
      const end = bracketEnd(source, index);
      if (end < 0) return index;
      index = skipTrivia(source, end + 1);
      continue;
    }
    break;
  }
  return index;
}

// 一种写法一条判据：at 的参数、slice 的参数、下标、pop、findLast、reverse。
// `length - 1` 作为 at/slice 的参数同样是"最后一个元素"，不能因为收窄下标
// 判据把它一起丢掉（B1）。
const AT_LAST = /(?:\?\.|\.)\s*at\s*(?:\?\.)?\s*\(\s*(?:-\s*1|[^()]*\.\s*length\s*-\s*1)\s*\)/;
// slice 单参数 `x.length - 1` 取最后一个；`slice(0, x.length - 1)` 是"去掉最后一个"，
// 逗号把两者分开。
const SLICE_LAST = /(?:\?\.|\.)\s*slice\s*(?:\?\.)?\s*\(\s*(?:-\s*1|[^,()]*\.\s*length\s*-\s*1)\s*\)/;
const INDEX_LAST = /\[\s*[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*\s*\.\s*length\s*-\s*1\s*\]/;
const POP_LAST = /(?:\?\.|\.)\s*pop\s*(?:\?\.)?\s*\(\s*\)/;
// findLast 后面必须直接是调用括号；`findLastIndex` 返回的是下标，不算。
const FIND_LAST = /(?:\?\.|\.)\s*findLast\s*(?:\?\.)?\s*\(/;
const REVERSE_FIRST = /(?:\?\.|\.)\s*(?:reverse|toReversed)\s*\(\s*\)\s*(?:\[\s*0\s*\]|\.\s*at\s*\(\s*0\s*\))/;

/** 取最后一个元素的结构写法。 */
function isLatestIdiom(text) {
  return AT_LAST.test(text)
    || SLICE_LAST.test(text)
    || INDEX_LAST.test(text)
    || POP_LAST.test(text)
    || FIND_LAST.test(text)
    || REVERSE_FIRST.test(text);
}

/** 语句结束位置：括号/字符串之外的第一个 `;`，或收住本层的 `)` `]` `}`。 */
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

/** 包含 `index` 的最近一层 `{...}` 范围。 */
function enclosingBlock(source, index) {
  const stack = [];
  let quote = null;
  for (let cursor = 0; cursor < source.length; cursor += 1) {
    const char = source[cursor];
    if (quote !== null) {
      if (char === '\\') cursor += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      continue;
    }
    if (char === '{') stack.push(cursor);
    else if (char === '}') {
      const start = stack.pop();
      if (start < index && index < cursor) return { start, end: cursor };
    }
  }
  return { start: 0, end: source.length };
}

/** 从表达式起点向前跨过成员访问（`this.#registry.`），返回根表达式的起点。 */
function expressionRoot(source, callStart) {
  let index = callStart;
  for (;;) {
    const dot = skipTriviaBack(source, index - 1);
    if (source[dot] !== '.') break;
    let nameEnd = skipTriviaBack(source, dot - 1);
    if (source[nameEnd] === '?') nameEnd = skipTriviaBack(source, nameEnd - 1);
    const nameStart = (() => {
      let cursor = nameEnd;
      while (cursor >= 0 && /[\w$#]/.test(source[cursor])) cursor -= 1;
      return cursor + 1;
    })();
    if (nameStart > nameEnd) break;
    index = nameStart;
  }
  return index;
}

/** 根表达式外面若包着分组括号（不是函数调用的实参括号），就吃进来。 */
function unwrapGrouping(source, start, end) {
  const KEYWORDS_BEFORE_GROUP = new Set([
    'await', 'case', 'delete', 'do', 'else', 'in', 'instanceof', 'new', 'of', 'return',
    'throw', 'typeof', 'void', 'yield',
  ]);
  let rootStart = start;
  let rootEnd = end;
  for (;;) {
    const open = skipTriviaBack(source, rootStart - 1);
    if (open < 0 || source[open] !== '(') break;
    const beforeOpen = skipTriviaBack(source, open - 1);
    if (beforeOpen >= 0 && /[\w$)\]}]/.test(source[beforeOpen])) {
      // 标识符/右括号后面跟 `(` 是函数调用；只有关键字（`return (…)`）后面是分组。
      let wordStart = beforeOpen;
      while (wordStart >= 0 && /[\w$]/.test(source[wordStart])) wordStart -= 1;
      const word = source.slice(wordStart + 1, beforeOpen + 1);
      if (!KEYWORDS_BEFORE_GROUP.has(word)) break;
    }
    const close = skipTrivia(source, rootEnd);
    if (source[close] !== ')') break;
    rootStart = open;
    rootEnd = close + 1;
  }
  return { start: rootStart, end: rootEnd };
}

/** 变量赋值左侧的名字；不是赋值语句返回 null。 */
function assignedName(source, expressionStart) {
  const window = source.slice(Math.max(0, expressionStart - 200), expressionStart);
  const declaration = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*$/.exec(window);
  if (declaration !== null) return declaration[1];
  const assignment = /(?:^|[^\w$.])([A-Za-z_$][\w$]*)\s*=\s*$/.exec(window);
  return assignment === null ? null : assignment[1];
}

/** 变量在 `from`..`to` 之间的取最新用法。 */
function variableLatestUses(source, name, from, to) {
  const pattern = new RegExp(`\\b${name}\\b`, 'g');
  const hits = [];
  let match;
  while ((match = pattern.exec(source)) !== null) {
    const nameEnd = match.index + name.length;
    if (match.index < from || nameEnd > to) continue;
    const next = skipTrivia(source, nameEnd);
    // 重新赋值后变量已不是 byKind 的结果，停止追踪。
    if (source[next] === '=' && source[next + 1] !== '=' && source[next + 1] !== '>') return hits;
    const end = postfixEnd(source, nameEnd);
    if (isLatestIdiom(source.slice(nameEnd, end))) hits.push(name);
  }
  return hits;
}

/**
 * 返回 `byKind(SESSION_KINDS.SERIAL, ...)` 被用来取"最新一条"的位置说明。
 * 空数组表示这条源码没有第二个「哪个串口会话」入口。
 *
 * @param {string} source 已去注释的源码
 * @returns {string[]}
 */
export function latestSerialSessionViolations(source) {
  const offenders = [];
  const callStartPattern = /byKind\(\s*SESSION_KINDS\.SERIAL/g;
  for (const match of source.matchAll(callStartPattern)) {
    const callStart = match.index;
    const open = callStart + match[0].indexOf('(');
    const args = callArgsOf(source, open);
    const callEnd = open + args.length + 2;
    const root = unwrapGrouping(source, expressionRoot(source, callStart), callEnd);
    const end = postfixEnd(source, root.end);
    const chain = source.slice(root.end, end);
    if (isLatestIdiom(chain)) {
      offenders.push('latest serial session outside findSerialSession');
      continue;
    }
    const name = assignedName(source, root.start);
    if (name === null) continue;
    const block = enclosingBlock(source, callStart);
    const uses = variableLatestUses(source, name, statementEnd(source, root.end), block.end);
    if (uses.length > 0) offenders.push(`latest serial session outside findSerialSession (${name})`);
  }
  return [...new Set(offenders)];
}

/* ══════════════════════════════════════════════════════════════════════════════
 * 依赖方向守卫（§2.3 G1–G4）与分层表（§2.1）的公共解码器。
 *
 * 判据以「源码里真正的模块说明符 / 名字是什么」为准，不以「它长什么样」为准：
 * 同一个模块可以写成 `import x from 'y'`、`import('y')`、`require('y')`、
 * `createRequire(...)('y')`、`getBuiltinModule('y')`、`import(new URL('y'))`，名字里可以插
 * `\u`/`\x` 转义、模板插值或相邻字面量拼接。守卫先解码再判方向，换写法不会绕过。
 *
 * 边界（做不到或代价不成比例，别默认它会红）：
 * - 说明符不是常量（变量、函数返回值、运行期拼字符串）：静态分析没有数据流，看不见；
 *   真正的「绕过动作面直接碰设备」还要靠反向检查（服务模块对外的依赖点）补。
 * - 名字按「一段连续字面量拼接」折叠，跨变量的拼接（`const A='Sess'; A+'ion'`）不折叠。
 * ══════════════════════════════════════════════════════════════════════════════ */

const ROOT = path.resolve(import.meta.dirname, '..');
const toPosix = (value) => value.split(path.sep).join('/');

/** 顶层的五个交付目录（§2.1）。`scripts/`、`test/` 与根文件不在这张分层表里。 */
export const LAYER_DIRS = Object.freeze(['app', 'host', 'mcp', 'shell', 'client-src']);

/**
 * 分层表（§2.1 §2.2）：目录 → **允许 import 的目录**。
 *
 * 允许列表，不是禁用列表：新目录不登记就没有调用方可以 import 它，未登记的相对 import
 * 一律算越界；本表之外的例外逐条写进 `LAYER_EDGE_EXEMPTIONS`，加一格就是一次显式声明。
 *
 * `app/` 是 L5 组合根，按定义「什么都可以 import」；其余四层按层序单向依赖。
 */
export const LAYERS = Object.freeze({
  'app/': Object.freeze(['app/', 'host/', 'mcp/', 'shell/', 'client-src/']),
  'host/': Object.freeze(['host/']),
  'mcp/': Object.freeze(['mcp/', 'host/', 'app/']),
  'shell/': Object.freeze(['shell/', 'host/', 'app/']),
  'client-src/': Object.freeze(['client-src/', 'host/']),
});

/**
 * 已登记的反向边：每一格都是「为什么这一条可以逆着层序走」的一句话，不是默许。
 *
 * 两条都是**数据单源**（宁可多一条 import 边，也不抄第二份常量），代价是层序出现反向边；
 * 因此记在这里销账：条目必须真实存在（不存在就是忘了销账），且只对写死的那个文件对生效。
 */
export const LAYER_EDGE_EXEMPTIONS = Object.freeze({
  // 令牌形状（32 字节 → 43 字符 base64url）只在 root token 的产地 `app/announce.mjs` 写一次；
  // `host/client-registry.js` import 它，而不是抄第二份 43。层序上这是 host(L4) → app(L5) 的回边，
  // 记为债：要么把形状常量下沉到 L0，要么让 announce 反过来从 host/ 取。
  'host/ -> app/': Object.freeze(['host/client-registry.js -> app/announce.mjs']),
  // 壳令牌表是 `--sh-*` 的唯一取值来源（UI 规格 §7.5），桥必须读它而不是抄一份色值。
  // 只许这一条边：`client-src` 的其他任何模块都不许碰 `shell/main.mjs`（那是 Electron 主进程）。
  'client-src/ -> shell/': Object.freeze(['client-src/lib/shell-tokens.js -> shell/tokens.mjs']),
  // item 82：开发期热加载的监听集必须与 `client.js` 的构建输入同源：watcher 直接读
  // `scripts/build-client.mjs` 导出的 `CLIENT_REGIONS` 生成监听目标，不手抄一份区域文件表。
  // `scripts/` 不在五层表里（layerOf 为 null），所以按目标文件登记这一条边。
  'shell/ -> scripts/build-client.mjs': Object.freeze(['shell/dev-hot-reload.mjs -> scripts/build-client.mjs']),
});

const SIMPLE_ESCAPES = Object.freeze({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0' });

/** 还原字面量里的转义：`'\u0068ost/x.js'` 与 `'host/x.js'` 是同一个模块。 */
export function decodeStringLiteral(raw) {
  return raw.replace(
    /\\(?:u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|(\r?\n)|([\s\S]))/g,
    (match, braced, unicode, hex, newline, single) => {
      if (braced !== undefined) return String.fromCodePoint(Number.parseInt(braced, 16));
      if (unicode !== undefined) return String.fromCharCode(Number.parseInt(unicode, 16));
      if (hex !== undefined) return String.fromCharCode(Number.parseInt(hex, 16));
      if (newline !== undefined) return '';
      return SIMPLE_ESCAPES[single] ?? single;
    },
  );
}

/** `{` 配平后的 `}`；字符串里的括号不计数。 */
function braceEnd(source, open) {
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
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/**
 * 从 `start`（指向引号）读一个字面量，返回解码后的值与结束位置。
 *
 * 模板串的插值只接受**本身是常量**的那种（`` `../host/${'serial'}-service.js` ``）：
 * 拼出来仍是静态说明符，照判。插值是变量时保留原文——那一类静态判不了，边界见本节文件头。
 */
function readLiteralAt(source, start) {
  const quote = source[start];
  if (quote !== "'" && quote !== '"' && quote !== '`') return null;
  let raw = '';
  for (let index = start + 1; index < source.length; index += 1) {
    const char = source[index];
    if (char === '\\') {
      raw += char + (source[index + 1] ?? '');
      index += 1;
      continue;
    }
    if (quote === '`' && char === '$' && source[index + 1] === '{') {
      const close = braceEnd(source, index + 1);
      if (close < 0) return null;
      const innerStart = skipTrivia(source, index + 2);
      const inner = readLiteralAt(source, innerStart);
      // 常量插值把原文续进 raw（只解码一次），变量插值保留 `${…}` 原文。
      raw += inner !== null && skipTrivia(source, inner.end) === close
        ? source.slice(innerStart + 1, inner.end - 1)
        : source.slice(index, close + 1);
      index = close;
      continue;
    }
    if (char === quote) return { value: decodeStringLiteral(raw), end: index + 1 };
    if (char === '\n' && quote !== '`') return null;
    raw += char;
  }
  return null;
}

/**
 * 源码里的全部字面量（已解码），外加「一段相邻字面量拼接」的每个前缀合成值。
 *
 * `'Sess' + 'ionRegistry'`、`'serial.' + 'erase'` 与直接写成一个字面量是同一件事；
 * 只认拼接的完整结果会漏掉更细的切法，所以 `A+B+C` 也产出 `A+B`。
 */
export function stringLiterals(source) {
  return literalTokens(stripJsComments(source)).values;
}

/** 字面量扫描：位置 + 值；`masked` 里每个字面量被换成等长空白（名字只按真实标识符判）。 */
function literalTokens(text) {
  const tokens = [];
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char !== "'" && char !== '"' && char !== '`') continue;
    const literal = readLiteralAt(text, index);
    if (literal === null) continue;
    tokens.push({ end: literal.end, start: index, value: literal.value });
    index = literal.end - 1;
  }
  const values = tokens.map((token) => token.value);
  // 相邻字面量拼接：`A + B + C` 产出 A+B 与 A+B+C（切得更细的写法同样落网）。
  for (let first = 0; first < tokens.length - 1; first += 1) {
    let joined = tokens[first].value;
    let cursor = tokens[first].end;
    for (let next = first + 1; next < tokens.length; next += 1) {
      if (!/^\s*\+\s*$/.test(text.slice(cursor, tokens[next].start))) break;
      joined += tokens[next].value;
      values.push(joined);
      cursor = tokens[next].end;
    }
  }
  return { masked: maskRanges(text, tokens), values };
}

/** 把字面量区间换成空格：位置不变，字符串里的散文不会被当成标识符。 */
function maskRanges(text, tokens) {
  let masked = '';
  let cursor = 0;
  for (const token of tokens) {
    masked += text.slice(cursor, token.start) + ' '.repeat(token.end - token.start);
    cursor = token.end;
  }
  return masked + text.slice(cursor);
}

/** 说明符字面量的起点：跳过空白与多余的外层括号；`new URL('…')` 的 URL 才是说明符。 */
function specifierAt(source, from) {
  let index = skipTrivia(source, from);
  if (source.startsWith('new URL(', index)) index = skipTrivia(source, index + 'new URL('.length);
  // `import(('../host/x.js'))`：多包的一层括号不改变说明符，顺手剥掉。
  while (source[index] === '(') index = skipTrivia(source, index + 1);
  let literal = readLiteralAt(source, index);
  if (literal === null) return null;
  let value = literal.value;
  // `'../host/' + 'serial-service.js'`：说明符本身也能拼，拼完仍是静态的
  for (;;) {
    const plus = skipTrivia(source, literal.end);
    if (source[plus] !== '+' || source[plus + 1] === '+' || source[plus + 1] === '=') break;
    const joined = readLiteralAt(source, skipTrivia(source, plus + 1));
    if (joined === null) break;
    value += joined.value;
    literal = joined;
  }
  return value;
}

// 静态 `… from 'x'`、裸 `import 'x'`，以及「拿模块的调用」。
const STATIC_FROM = /\bfrom\s*([`'"])/g;
const BARE_IMPORT = /(?:^|[;\s{(])import\s*([`'"])/g;
const MODULE_CALL = /(?:^|[^.\w$])(?:import|require)\s*\(\s*/g;
// `process.getBuiltinModule('serialport')` 前面有个点，不能按「裸 import」那条判
const GET_BUILTIN_CALL = /(?:\b(?:process|module)\s*\.\s*)?\bgetBuiltinModule\s*\(\s*/g;

/**
 * 解码**代码区**里的标识符转义（字符串/模板串里的内容原样保留）。
 *
 * `createRequire(...)` 与 `createRequire(...)` 是同一个标识符；`import` 关键字也能这样写。
 * 只解 `\u{…}` / `\uXXXX` / `\xXX` 三种合法标识符转义；其它反斜杠原样保留。
 */
export function decodeCodeEscapes(source) {
  let decoded = '';
  let quote = null;
  for (let index = 0; index < source.length;) {
    const char = source[index];
    if (quote !== null) {
      decoded += char;
      if (char === '\\') {
        decoded += source[index + 1] ?? '';
        index += 2;
        continue;
      }
      if (char === quote) quote = null;
      index += 1;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      decoded += char;
      index += 1;
      continue;
    }
    if (char === '\\') {
      const rest = source.slice(index);
      const braced = /^\\u\{([0-9a-fA-F]+)\}/.exec(rest);
      if (braced !== null) {
        decoded += String.fromCodePoint(Number.parseInt(braced[1], 16));
        index += braced[0].length;
        continue;
      }
      const unicode = /^\\u([0-9a-fA-F]{4})/.exec(rest);
      if (unicode !== null) {
        decoded += String.fromCharCode(Number.parseInt(unicode[1], 16));
        index += 6;
        continue;
      }
      const hex = /^\\x([0-9a-fA-F]{2})/.exec(rest);
      if (hex !== null) {
        decoded += String.fromCharCode(Number.parseInt(hex[1], 16));
        index += 4;
        continue;
      }
    }
    decoded += char;
    index += 1;
  }
  return decoded;
}

/** `(` 配平后的 `)`；字符串/模板串里的括号不计数。 */
function parenEnd(source, open) {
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
      if (depth === 0) return index;
    }
  }
  return -1;
}

/**
 * `createRequire(arg)('spec')` 的说明符。
 *
 * 第一段实参里可能嵌任意括号（`createRequire(new URL('.', import.meta.url))`），
 * 所以按配平找第一个调用的收尾，而不是用 `[^)]*` 的正则——那个写法在第一个内层
 * `)` 就断了，于是整条 import 看不见。
 */
function createRequireSpecifiers(text) {
  const specs = [];
  for (const match of text.matchAll(/\bcreateRequire\b/g)) {
    let index = skipTrivia(text, match.index + match[0].length);
    if (text[index] !== '(') continue;
    const firstClose = parenEnd(text, index);
    if (firstClose < 0) continue;
    index = skipTrivia(text, firstClose + 1);
    if (text[index] !== '(') continue;
    const value = specifierAt(text, index + 1);
    if (value !== null) specs.push(value);
  }
  return specs;
}

/**
 * 一个源码里真正会去加载的模块说明符（已解码；`file:` URL 原样保留，由解析器判断）。
 *
 * 先解标识符转义（`createRequire`/`import`），再跑各条判据；字符串字面量
 * 的内容在解码阶段原样保留，仍由 `readLiteralAt` 统一解码。
 *
 * 已知边界（文件头已声明）：说明符来自变量（`const p='../host/x.js'; import(p)`）时这里
 * 只看得见那个字面量本身；调用方另有一条“字面量里出现已删模块路径”的兜底检查。
 *
 * @param {string} source 源码
 * @returns {string[]}
 */
export function importSpecifiers(source) {
  const text = decodeCodeEscapes(stripJsComments(source));
  const specs = [];
  const collect = (pattern, quoteAtEnd) => {
    for (const match of text.matchAll(pattern)) {
      const from = quoteAtEnd ? match.index + match[0].length - 1 : match.index + match[0].length;
      const value = specifierAt(text, from);
      if (value !== null) specs.push(value);
    }
  };
  collect(STATIC_FROM, true);
  collect(BARE_IMPORT, true);
  collect(MODULE_CALL, false);
  specs.push(...createRequireSpecifiers(text));
  collect(GET_BUILTIN_CALL, false);
  return specs;
}

/** item 86 已删除的两个旧驱动面模块。 */
export const RETIRED_RPC_MODULES = Object.freeze(['host/rpc.js', 'host/serial-cli-bridge.js']);

/** 旧扁平 RPC 的 26 个端点方法名（`serialLog/<method>`），只认精确整串。 */
const RETIRED_RPC_METHOD = /^serialLog\/(?:ports\/list|session\/(?:open|close|current|list|write)|ssh\/(?:terminal\/(?:open|input|resize|active|archive|archive-now)|guard\/(?:get|set)|profiles\/(?:list|create|update|delete|repair|rotate|audit)|host-key\/changes)|logs\/(?:prune|read|sessions|settings))$/;

/**
 * 旧扁平 RPC 表面（item 86）不得回到生产代码。
 *
 * 三条判据，全部走解码后的字面量/说明符：
 * 1. 路由字面量：`stringLiterals()` 解码 `\u`/`\x`/`\u{}`、相邻拼接与常量模板后，
 *    任一值含 `/api/serialLog`；
 * 2. 方法方言：`scanMethods` 打开时，整串命中旧端点名（`serialLog/session/list` 等）；
 * 3. 已删模块：import/require/createRequire 解析到 `host/rpc.js` / `host/serial-cli-bridge.js`，
 *    或任意字面量本身就是这两个模块的路径（覆盖「先把说明符放进变量」的写法）。
 *
 * 已知边界：动态拼出来的方法名（`const m = 'session/' + verb` 且 verb 是变量）静态
 * 判不了；这类写法在 B2 修完后不应存在，评审看代码仍可发现。`scripts/` 不在扫描集：
 * 那里的旧方法名只做本地开发/基准/截图 harness 的 mock（`bench-*`、`u36/capture`、
 * `generate-prototypes`），不是进程入口，Electron 打包也只收 `scripts/build-client.mjs`；
 * 见调用方 `architecture.test.mjs` 的同类注释。
 *
 * @param {string} source
 * @param {string} relativePath 用于报错与解析 import 目标
 * @param {{ scanMethods?: boolean }} [options]
 * @returns {string[]}
 */
export function retiredRpcSurfaceViolations(source, relativePath, { scanMethods = false } = {}) {
  const offenders = [];
  for (const value of stringLiterals(source)) {
    if (value.includes('/api/serialLog')) {
      offenders.push(`${relativePath}: 旧扁平 RPC 路由字面量 ${JSON.stringify(value)}`);
    }
    if (scanMethods && RETIRED_RPC_METHOD.test(value)) {
      offenders.push(`${relativePath}: 旧 RPC 方法方言 ${JSON.stringify(value)}`);
    }
    if (RETIRED_RPC_MODULES.some((modulePath) => value === modulePath || value.endsWith(`/${modulePath}`))) {
      offenders.push(`${relativePath}: 引用已删除模块 ${JSON.stringify(value)}`);
    }
  }
  for (const spec of importSpecifiers(source)) {
    const target = resolveImportTarget(spec, relativePath);
    if (target !== null && RETIRED_RPC_MODULES.includes(target)) {
      offenders.push(`${relativePath} -> ${target}`);
    }
  }
  return [...new Set(offenders)];
}

/** 源码属于哪一层；`null` 表示不在这张分层表里。 */
export function layerOf(relativePath) {
  if (typeof relativePath !== 'string') return null;
  const [head] = toPosix(relativePath).replace(/^\.\//, '').split('/');
  return LAYER_DIRS.includes(head) ? `${head}/` : null;
}

/** 说明符 → 仓库相对路径；npm 包与 Node 内置返回 `null`（不是文件依赖）。 */
export function resolveImportTarget(specifier, importerFile) {
  if (typeof specifier !== 'string' || typeof importerFile !== 'string') return null;
  if (specifier.startsWith('file:')) {
    try {
      return toPosix(path.relative(ROOT, fileURLToPath(specifier)));
    } catch {
      return null;
    }
  }
  if (!specifier.startsWith('.')) return null;
  return toPosix(path.relative(ROOT, path.resolve(ROOT, path.dirname(importerFile), specifier)));
}

/** 分层：文件的每条相对 import 只能落到本层声明过的目标层。 */
export function layerViolations(source, importerFile) {
  const from = layerOf(importerFile);
  if (from === null) return [];
  const allowed = LAYERS[from];
  const offenders = [];
  for (const specifier of importSpecifiers(source)) {
    const target = resolveImportTarget(specifier, importerFile);
    if (target === null) continue;
    const to = layerOf(target);
    if (to !== null && allowed.includes(to)) continue;
    const exempt = LAYER_EDGE_EXEMPTIONS[`${from} -> ${to}`]
      ?? LAYER_EDGE_EXEMPTIONS[`${from} -> ${target}`]
      ?? [];
    if (exempt.includes(`${importerFile} -> ${target}`)) continue;
    offenders.push(`${importerFile} -> ${target}`);
  }
  return offenders;
}

/** G1 前半：壳只许读两张纯数据表，其余一律走 `shell/bridge.mjs`。 */
export const SHELL_HOST_IMPORTS = Object.freeze(['host/protocol.js', 'host/operation-result.js']);

export function shellHostImportViolations(source, importerFile = 'shell/main.mjs') {
  const offenders = [];
  for (const specifier of importSpecifiers(source)) {
    const target = resolveImportTarget(specifier, importerFile);
    if (target === null || !target.startsWith('host/')) continue;
    if (!SHELL_HOST_IMPORTS.includes(target)) offenders.push(`${importerFile} -> ${target}`);
  }
  return offenders;
}

/** G1 后半：设备能力不许出现在壳里（原生包 + 任何 `host/*transport*` 模块）。 */
const NATIVE_DEVICE_PACKAGES = Object.freeze(['serialport', 'ssh2', 'koffi']);
const DEVICE_MODULE = /(^|\/)[^/]*transport[^/]*\.(js|mjs)$/;

export function shellDeviceImportViolations(source, importerFile = 'shell/main.mjs') {
  const offenders = [];
  for (const specifier of importSpecifiers(source)) {
    const bare = specifier.replace(/^node:/, '');
    if (NATIVE_DEVICE_PACKAGES.some((name) => bare === name || bare.startsWith(`${name}/`))) {
      offenders.push(`${importerFile} -> ${specifier}`);
      continue;
    }
    const target = resolveImportTarget(specifier, importerFile);
    if (target !== null && target.startsWith('host/') && DEVICE_MODULE.test(target)) {
      offenders.push(`${importerFile} -> ${target}`);
    }
  }
  return offenders;
}

/** G2：代理只认识工具面与两张纯数据表，绕过它就没有第二条去服务层的路。 */
export const MCP_HOST_IMPORTS = Object.freeze(['host/mcp-face.js', 'host/protocol.js', 'host/operation-result.js']);

export function mcpHostImportViolations(source, importerFile = 'mcp/proxy.mjs') {
  const offenders = [];
  for (const specifier of importSpecifiers(source)) {
    const target = resolveImportTarget(specifier, importerFile);
    if (target === null || !target.startsWith('host/')) continue;
    if (!MCP_HOST_IMPORTS.includes(target)) offenders.push(`${importerFile} -> ${target}`);
  }
  return offenders;
}

/**
 * G3：三个服务类只许在组合根里被构造。
 *
 * 判据是「这个名字说不说得出来」而不是「new 后面跟什么」：别名（`const S = SessionRegistry`）、
 * 跨行 `new\n  SessionRegistry(`、动态 import 后的 `.SessionRegistry`、`'Session'+'Registry'`
 * 拼接，都要先把类名说出来，说出名字这一步就是缺口。
 *
 * `COMPOSITION_ROOT_DEBT` 是已登记的第二处构造（不是默许）：每一格登记「文件 + 类名 +
 * 构造次数」，销账断言按次数比对——多构造一处与少构造一处都要红，不能靠人记还剩几处。
 */
const COMPOSITION_ROOT_CLASSES = Object.freeze({
  SerialLogService: 'host/serial-service.js',
  SshConnectService: 'host/ssh-connect.js',
  SessionRegistry: 'host/session-registry.js',
});

/** 债的计数单位是 `new X(` 构造点（不是"名字出现过"）。 */
const constructionPattern = (className) => new RegExp(`\\bnew\\s+${className}\\s*\\(`, 'g');
const constructionCountOf = (source, className) => [...source.matchAll(constructionPattern(className))].length;

export const COMPOSITION_ROOT_DEBT = Object.freeze({
  // 服务自带一个默认注册表，好让 `new SerialLogService()` 在没有装配方时也能用（大量单测这么造）；
  // 组合根注入的仍是同一张表。销账条件：U38 删默认值、改为构造注入（或显式 `requireRegistry`），
  // 同时删掉这一格；本守卫按构造次数比对，文件内再多一处（或删掉这一处）都会红。
  'host/serial-service.js': Object.freeze([{ className: 'SessionRegistry', count: 1 }]),
});

export function compositionRootViolations(source, importerFile) {
  if (importerFile === undefined) return [];
  const offenders = [];
  const { masked, values } = literalTokens(stripJsComments(source));
  const literals = new Set(values);
  const debt = COMPOSITION_ROOT_DEBT[importerFile] ?? [];
  const inApp = layerOf(importerFile) === 'app/';
  for (const [className, declaringFile] of Object.entries(COMPOSITION_ROOT_CLASSES)) {
    const constructions = constructionCountOf(masked, className);
    const registered = debt.find((entry) => entry.className === className) ?? null;
    if (constructions > 0 && !inApp && registered === null) {
      offenders.push(`${importerFile}: new ${className}(…)`);
    }
    // 已登记的构造点必须恰好是登记的次数：多一处 = 新的第二组合根，少一处 = 该销账了。
    if (registered !== null && constructions !== registered.count) {
      offenders.push(`${importerFile}: new ${className}(…) ×${constructions}，登记 ×${registered.count}`);
    }
    if (importerFile === declaringFile || inApp || registered !== null) continue;
    // 名字出现在标识符位置，或**整串就是这个名字**（`x['SessionRegistry']`）都算；
    // 散文里提到类名（工具描述那类长句）不算——那不是拿类的手柄。
    const named = new RegExp(`\\b${className}\\b`).test(masked) || literals.has(className);
    if (named) offenders.push(`${importerFile}: ${className}`);
  }
  return offenders;
}

/** §4.4/§4.5 的冻结数量：动作 41（A3+B6+C7+D8+E6+F11）、事件 15（E1–E15）。 */
export const ACTION_COUNT = 41;
export const EVENT_COUNT = 15;

/**
 * G4 的表这一半：登记表与协议表一一对应，数量不增不减，名字无重复。
 *
 * 悄悄加第 42 个动作有两条路：改协议表（数量对不上）或只加登记表（`extra` 非空）。
 */
export function nameTableViolations({ actionNames, eventNames, registryNames }) {
  const offenders = [];
  if (new Set(actionNames).size !== actionNames.length) offenders.push('动作名有重复');
  if (new Set(eventNames).size !== eventNames.length) offenders.push('事件名有重复');
  if (actionNames.length !== ACTION_COUNT) offenders.push(`动作数 ${actionNames.length} ≠ ${ACTION_COUNT}`);
  if (eventNames.length !== EVENT_COUNT) offenders.push(`事件数 ${eventNames.length} ≠ ${EVENT_COUNT}`);
  const registered = [...registryNames];
  if (new Set(registered).size !== registered.length) offenders.push('登记表有重复行');
  for (const name of actionNames) if (!registered.includes(name)) offenders.push(`登记表缺 ${name}`);
  for (const name of registered) if (!actionNames.includes(name)) offenders.push(`登记表多 ${name}`);
  return offenders;
}

/**
 * G4 的名字这一半：`<族>.<成员>` 形状的字面量必须来自协议表。
 *
 * 族从表本身推出来（`host` / `sessions` / `serial` / `ssh` / `logs` / `ports` / `session`），
 * 所以「在现有族内新造第 42 个动作名」写成字面量会红；**全新族**（如 `device.reboot`）
 * 静态守卫看不见——`families` 里没有这个前缀，这是明示的边界，别当成「任何新名字都红」。
 * 文件名（`host.lock.json` 这类以扩展名结尾的）不算名字，否则守卫会被路径常量淹没。
 */
const FILE_EXTENSION = /\.(json|ndjson|gz|js|mjs|css|html|htm|txt|md|svg|png|dll|exe|yml|yaml|lock|node)$/;

export function protocolNameViolations(source, importerFile, { actionNames, eventNames, shellActionNames = [] }) {
  // 壳专用能力（`action: null, entries: ['shell']`）不是公开 41 动作，但它们的名字
  // 同样只能来自能力声明；调用方传入后允许这些名字，避免 `serial.configure` 这类
  // 与公开族同前缀的壳动作被误判为“私造公开动作”。
  const known = new Set([...actionNames, ...eventNames, ...shellActionNames]);
  const families = [...new Set([...known].map((name) => name.slice(0, name.indexOf('.'))))];
  const shape = new RegExp(`^(?:${families.join('|')})\\.[a-z][a-z0-9-]*(?:\\.[a-z][a-z0-9-]*)*$`);
  const offenders = [];
  for (const value of stringLiterals(source)) {
    if (!shape.test(value) || FILE_EXTENSION.test(value) || known.has(value)) continue;
    offenders.push(`${importerFile}: ${value}`);
  }
  return offenders;
}
