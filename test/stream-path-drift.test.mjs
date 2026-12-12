import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SERIAL_LOG_STREAM_PATH, SSH_TERMINAL_STREAM_PATH } from '../host/stream-paths.js';

/**
 * 跨半共享的流路径只许有一个来源（`host/stream-paths.js`）。任何一半把字面量
 * 再写一遍，都会在用户看不见的地方各连各的地址：Host 注册了一条路由、Client
 * 连另一条，测试若也各写一份就一起绿。
 *
 * 这条守卫盯的是「改错一侧」：Host 源码、Client 源码、构建/基准脚本或生成后
 * 的 client.js 任一处在 `stream-paths.js` 之外出现流路径字面量，都会红。
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = 'host/stream-paths.js';
const STREAM_PATH_LITERAL = /\/serialLog\/(?:ssh\/terminal\/)?stream/g;
const PATHS = Object.freeze([SERIAL_LOG_STREAM_PATH, SSH_TERMINAL_STREAM_PATH]);

function listSource(dir) {
  const found = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) found.push(...listSource(full));
    else if (/\.(?:js|mjs)$/.test(name)) found.push(full);
  }
  return found;
}

test('流路径字面量只出现在 host/stream-paths.js（两半都不许再抄一份）', () => {
  const offenders = [];
  for (const dir of ['host', 'client-src', 'scripts']) {
    for (const file of listSource(path.join(ROOT, dir))) {
      const relative = path.relative(ROOT, file).split(path.sep).join('/');
      if (relative === SOURCE) continue;
      const hits = readFileSync(file, 'utf8').match(STREAM_PATH_LITERAL);
      if (hits !== null) offenders.push(`${relative}: ${hits.join(', ')}`);
    }
  }
  assert.deepEqual(offenders, [], `流路径只能从 ${SOURCE} import；再写一份就是第二条地址`);
});

test('client.js 的生成副本与 host/stream-paths.js 逐字一致', () => {
  const client = readFileSync(path.join(ROOT, 'client.js'), 'utf8');
  for (const constant of ['SERIAL_LOG_STREAM_PATH', 'SSH_TERMINAL_STREAM_PATH']) {
    const declarations = [...client.matchAll(new RegExp(`const ${constant} = '([^']*)';`, 'g'))];
    assert.equal(declarations.length, 1, `client.js 里 ${constant} 必须恰好有一份生成副本`);
    assert.equal(
      declarations[0][1],
      constant === 'SERIAL_LOG_STREAM_PATH' ? SERIAL_LOG_STREAM_PATH : SSH_TERMINAL_STREAM_PATH,
      `${constant} 的生成副本必须来自 host/stream-paths.js（改错一侧或忘了构建都会红）`,
    );
  }
  // 反方向：源码改了两半都认，却忘了重新构建，client.js 里还是旧值。
  for (const value of PATHS) {
    const occurrences = client.split(`'${value}'`).length - 1;
    assert.equal(occurrences, 1, `client.js 应只有一处 '${value}'（生成区），实际 ${occurrences} 处`);
  }
});

test('Host 两个流模块导出的路径就是共享常量', async () => {
  const serial = await import('../host/stream.js');
  const ssh = await import('../host/ssh-terminal-stream.js');
  assert.equal(serial.SERIAL_LOG_STREAM_PATH, SERIAL_LOG_STREAM_PATH);
  assert.equal(ssh.SSH_TERMINAL_STREAM_PATH, SSH_TERMINAL_STREAM_PATH);
});
