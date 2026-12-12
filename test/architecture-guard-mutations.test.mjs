import { test } from 'node:test';
import assert from 'node:assert/strict';
import { latestSerialSessionViolations } from './architecture-guards.mjs';

/**
 * 「取最新串口会话」守卫的变异红证。
 *
 * item 42 复评留下的四条缺口各给一个必须报红的写法；复评 B1/N1/N2 再把
 * `.at(x.length - 1)`、`- 1` 空白、pop/findLast/reverse 这几类补成用例。
 * 同时钉住 `length - 1` 收紧后的边界：只有「取最后一个元素」才算，
 * `slice(0, n - 1)` 这类合法用法不许误伤。
 */
const wrapped = (body) => `class Demo {\n  run(scope) {\n${body}\n  }\n}`;
const violations = (body) => latestSerialSessionViolations(wrapped(body));

test('缺口 1：括号包一层 `(…byKind(…)).at(-1)` 也红', () => {
  const found = violations('return (this.#registry.byKind(SESSION_KINDS.SERIAL, { scope })).at(-1);');
  assert.equal(found.length, 1, '括号不是隐身衣');
});

test('缺口 2：把 byKind 拆成两条语句也红', () => {
  const found = violations(`
    const sessions = this.#registry.byKind(SESSION_KINDS.SERIAL, { scope });
    return sessions.at(-1);
  `);
  assert.equal(found.length, 1, '先赋值再取最后一条，仍是第二个「哪个串口会话」入口');
});

test('缺口 3：`.at (-1)` 带空格也红', () => {
  const found = violations('return this.#registry.byKind(SESSION_KINDS.SERIAL, { scope }).at (-1);');
  assert.equal(found.length, 1, '方法名和括号之间的空格不该让判据退一步');
});

test('缺口 4：`length - 1` 只在下标位置算，合法用法不误伤', () => {
  assert.equal(
    violations(`
      const sessions = this.#registry.byKind(SESSION_KINDS.SERIAL, { scope });
      return sessions[sessions.length - 1];
    `).length,
    1,
    'arr[arr.length - 1] 就是取最后一个元素',
  );
  for (const body of [
    'const sessions = this.#registry.byKind(SESSION_KINDS.SERIAL, { scope });\nreturn sessions.slice(0, sessions.length - 1);',
    'const sessions = this.#registry.byKind(SESSION_KINDS.SERIAL, { scope });\nreturn sessions.length - 1;',
    'const sessions = this.#registry.byKind(SESSION_KINDS.SERIAL, { scope });\nreturn Math.min(3, sessions.length - 1);',
  ]) {
    assert.equal(violations(body).length, 0, `不是取最新会话：${body.split('\n')[1]}`);
  }
});

test('复评 B1：同语句 `.at(list.length - 1)` 必须红（收紧下标时不许连带丢掉）', () => {
  const direct = violations('return this.#registry.byKind(SESSION_KINDS.SERIAL, { scope }).at(list.length - 1);');
  assert.equal(direct.length, 1, 'at 的参数是 length - 1，取的仍是最后一条');
  const split = violations(`
    const list = this.#registry.byKind(SESSION_KINDS.SERIAL, { scope });
    return list.at(list.length - 1);
  `);
  assert.equal(split.length, 1, '换成变量中转也一样');
  const slice = violations('return this.#registry.byKind(SESSION_KINDS.SERIAL, { scope }).slice(list.length - 1);');
  assert.equal(slice.length, 1, '单参数 slice(length - 1) 也是最后一个元素');
});

test('复评 N1：减号与数字之间可以有空白（`.at(- 1)` / `.slice(- 1)`）', () => {
  for (const body of [
    'return this.#registry.byKind(SESSION_KINDS.SERIAL, { scope }).at(- 1);',
    'return this.#registry.byKind(SESSION_KINDS.SERIAL, { scope }).at( - 1 );',
    'return this.#registry.byKind(SESSION_KINDS.SERIAL, { scope }).slice(- 1)[0];',
  ]) {
    assert.equal(violations(body).length, 1, body);
  }
});

test('复评 N2：pop / findLast / reverse()[0] 都是同一语义，不能漏', () => {
  for (const body of [
    'return this.#registry.byKind(SESSION_KINDS.SERIAL, { scope }).pop();',
    'return this.#registry.byKind(SESSION_KINDS.SERIAL, { scope }).findLast(item => item.session);',
    'return this.#registry.byKind(SESSION_KINDS.SERIAL, { scope }).reverse()[0];',
    'return this.#registry.byKind(SESSION_KINDS.SERIAL, { scope }).toReversed()[0];',
    'return this.#registry.byKind(SESSION_KINDS.SERIAL, { scope }).reverse().at(0);',
    'const list = this.#registry.byKind(SESSION_KINDS.SERIAL, { scope });\nreturn list.findLast(item => item.session);',
  ]) {
    assert.equal(violations(body).length, 1, body);
  }
  // findLastIndex 返回下标，不是"最后一条会话"，不许误伤。
  assert.equal(
    violations('const list = this.#registry.byKind(SESSION_KINDS.SERIAL, { scope });\nreturn list.findLastIndex(item => item.session);').length,
    0,
    'findLastIndex 返回下标，不是会话对象',
  );
});

test('原本就拦得住的写法继续拦：链式、跨行、slice(-1)[0]', () => {
  for (const body of [
    'return this.#registry.byKind(SESSION_KINDS.SERIAL, { scope }).filter(item => item.session).at(-1);',
    'return this.#registry.byKind(SESSION_KINDS.SERIAL, { scope })\n      .sort(byPath)\n      .slice(-1)[0];',
    'return this.#registry.byKind(SESSION_KINDS.SERIAL, { scope })?.at?.(-1);',
  ]) {
    assert.equal(violations(body).length, 1, body);
  }
});

test('正常遍历整张列表不红：for-of、传参、按 path 查找', () => {
  for (const body of [
    'for (const { session } of this.#registry.byKind(SESSION_KINDS.SERIAL, { scope })) { if (session) return session; }',
    'return pick(this.#registry.byKind(SESSION_KINDS.SERIAL, { scope }));',
    'const all = this.#registry.byKind(SESSION_KINDS.SERIAL, { scope });\nreturn all.filter(item => item.session);',
  ]) {
    assert.equal(violations(body).length, 0, body);
  }
});
