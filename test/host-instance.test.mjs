// 第四批：Host 实例标识的最小改动回归。
//
// 默认（无 --instance）必须与契约 §4.1/§4.3 的管道名逐字节一致；实例后缀只改变管道名，
// 存储/发现文件目录仍由 SKYLIGHT_HOME（resolveHostDirectory）决定。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { instanceFrom } from '../app/main.mjs';
import { pipePathFor, resolveLockPaths } from '../app/announce.mjs';

const HOME = 'C:\\Users\\Administrator';

test('instanceFrom: 缺省为空，支持两种写法，拒绝非法字符', () => {
  assert.equal(instanceFrom([]), '');
  assert.equal(instanceFrom(['--shell=never']), '');
  assert.equal(instanceFrom(['--instance=p4']), 'p4');
  assert.equal(instanceFrom(['--instance', 'p4-fixture']), 'p4-fixture');
  assert.equal(instanceFrom(['--shell=never', '--instance=a.b_c-1']), 'a.b_c-1');
  assert.throws(() => instanceFrom(['--instance=']), /--instance/);
  assert.throws(() => instanceFrom(['--instance=bad/name']), /--instance/);
  assert.throws(() => instanceFrom(['--instance=' + 'x'.repeat(65)]), /--instance/);
});

test('默认管道名/存储路径不变；实例只加后缀', () => {
  const base = resolveLockPaths({ directory: 'D:\\host-home', platform: 'win32', home: HOME });
  const empty = resolveLockPaths({ directory: 'D:\\host-home', platform: 'win32', home: HOME, instance: '' });
  const inst = resolveLockPaths({ directory: 'D:\\host-home', platform: 'win32', home: HOME, instance: 'p4' });
  assert.equal(base.pipe, empty.pipe);
  assert.equal(base.lockFile, empty.lockFile);
  assert.equal(base.directory, empty.directory);
  assert.equal(inst.pipe, `${base.pipe}.p4`);
  assert.equal(inst.lockFile, base.lockFile);
  assert.equal(inst.directory, base.directory);
  // POSIX 侧同理：默认 <tmp>/skylight.<hash>.sock，实例加 .p4.sock。
  const posix = resolveLockPaths({ directory: '/tmp/host-home', platform: 'linux', home: '/home/user', instance: 'p4' });
  assert.match(posix.pipe, /skylight\.[0-9a-f]{12}\.p4\.sock$/);
  assert.equal(pipePathFor({ platform: 'win32', home: HOME, instance: 'p4' }), `${pipePathFor({ platform: 'win32', home: HOME })}.p4`);
});
