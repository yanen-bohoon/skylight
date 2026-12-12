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

/** 去掉块注释与行注释（保留字符串里的 `//`）。 */
export const stripJsComments = (source) => source
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');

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
