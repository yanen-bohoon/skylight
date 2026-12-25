import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SERIAL_LOG_STREAM_PATH, SSH_TERMINAL_STREAM_PATH } from '../host/stream-paths.js';

/**
 * 共享的流路径只许有一个来源（`host/stream-paths.js`）。Host 源码或开发脚本任何
 * 一处把字面量再写一遍，都会在用户看不见的地方各连各的地址。
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = 'host/stream-paths.js';
const STREAM_PATH_LITERAL = /\/serialLog\/(?:ssh\/terminal\/)?stream/g;

function listSource(dir) {
  const found = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) found.push(...listSource(full));
    else if (/\.(?:js|mjs)$/.test(name)) found.push(full);
  }
  return found;
}

test('流路径字面量只出现在 host/stream-paths.js', () => {
  const offenders = [];
  for (const dir of ['host', 'scripts']) {
    for (const file of listSource(path.join(ROOT, dir))) {
      const relative = path.relative(ROOT, file).split(path.sep).join('/');
      if (relative === SOURCE) continue;
      const hits = readFileSync(file, 'utf8').match(STREAM_PATH_LITERAL);
      if (hits !== null) offenders.push(`${relative}: ${hits.join(', ')}`);
    }
  }
  assert.deepEqual(offenders, [], `流路径只能从 ${SOURCE} import；再写一份就是第二条地址`);
});

test('Host 两个流模块导出的路径就是共享常量', async () => {
  const serial = await import('../host/stream.js');
  const ssh = await import('../host/ssh-terminal-stream.js');
  assert.equal(serial.SERIAL_LOG_STREAM_PATH, SERIAL_LOG_STREAM_PATH);
  assert.equal(ssh.SSH_TERMINAL_STREAM_PATH, SSH_TERMINAL_STREAM_PATH);
});
