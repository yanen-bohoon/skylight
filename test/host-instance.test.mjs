// 第四批：Host 实例标识的最小改动回归。
//
// 默认（无 --instance）必须与契约 §4.1/§4.3 的管道名逐字节一致；实例后缀只改变管道名，
// 存储/发现文件目录仍由 SKYLIGHT_HOME（resolveHostDirectory）决定。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { instanceFrom } from '../app/main.mjs';
import { pipePathFor, resolveLockPaths } from '../app/announce.mjs';

const HOME = 'C:\\Users\\Administrator';

test('instanceFrom: 缺省为空，支持两种写法，拒绝非法字符', () => {
  assert.equal(instanceFrom([]), '');
  assert.equal(instanceFrom(['--shell=never']), '');
  assert.equal(instanceFrom(['--instance=p4']), 'p4');
  assert.equal(instanceFrom(['--instance', 'p4-fixture']), 'p4-fixture');
  assert.equal(instanceFrom(['--shell=never', '--instance=a.b_c-1']), 'a.b_c-1');
  assert.equal(instanceFrom(['--instance=' + 'x'.repeat(64)]), 'x'.repeat(64));
  assert.throws(() => instanceFrom(['--instance=']), /--instance/);
  assert.throws(() => instanceFrom(['--instance=bad/name']), /--instance/);
  assert.throws(() => instanceFrom(['--instance=' + 'x'.repeat(65)]), /--instance/);
});

test('instanceFrom: 只认精确形式，近似前缀不吞后面的参数', () => {
  // 第五批收紧（评审⑤）：此前 startsWith('--instance') 会把 `--instancefoo bar` 的
  // `bar` 当实例名；现在近似前缀直接报错，且不会消费下一个 token。
  assert.throws(() => instanceFrom(['--instancefoo', 'bar']), /only knows --instance=NAME or --instance NAME/);
  assert.throws(() => instanceFrom(['--instancefoo=bar']), /only knows --instance=NAME or --instance NAME/);
  assert.throws(() => instanceFrom(['--instancex=1']), /only knows --instance=NAME or --instance NAME/);
  // 无关参数不看（只匹配完整前缀 `--instance` 开头的参数）。
  assert.equal(instanceFrom(['--xinstance=p4']), '');
  assert.throws(() => instanceFrom(['--instance-ish=p4']), /only knows --instance=NAME or --instance NAME/);
  // 空格形式缺值/后面跟开关：报错，而不是把开关当值。
  assert.throws(() => instanceFrom(['--instance']), /needs a value/);
  assert.throws(() => instanceFrom(['--instance', '--shell=never']), /needs a value/);
  assert.throws(() => instanceFrom(['--instance', '-x']), /needs a value/);
  // 单独的 `.`/`..` 不是实例名（避免看起来像路径分量）。
  assert.throws(() => instanceFrom(['--instance=..']), /--instance/);
  assert.throws(() => instanceFrom(['--instance', '.']), /--instance/);
  // 两种形式都合法，后者覆盖前者（与旧行为一致：最后一个实例参数生效）。
  assert.equal(instanceFrom(['--instance=p4', '--instance', 'q5']), 'q5');
  assert.equal(instanceFrom(['--instance', 'p4', '--instance=q5']), 'q5');
  // 值里允许 `.`/`-`/`_`，但不允许空白（空格形式天然不可能含空白，等号形式会被拒）。
  assert.equal(instanceFrom(['--instance=a.b-c_d']), 'a.b-c_d');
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

function findPowerShell() {
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
    const full = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return existsSync(full) ? full : 'powershell.exe';
  }
  // WSL/容器里若挂了 Windows 盘，可调用 Windows PowerShell 跑纯字符串自测。
  const wsl = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
  return existsSync(wsl) ? wsl : null;
}

function toWindowsPath(target) {
  if (process.platform === 'win32') return target;
  const converted = spawnSync('wslpath', ['-w', target], { encoding: 'utf8' });
  return converted.status === 0 ? converted.stdout.trim() : target;
}

test('host-isolated.ps1 纯字符串单测：p4 与 p4-other 精确匹配（不启 Host 进程）', {
  skip: !existsSync(path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'deliverables/rune-prototype/scripts/host-isolated.ps1')) && 'Rune 脚本只在 split/c-rune-ci 层提供',
}, () => {
  const ps = findPowerShell();
  assert.ok(ps !== null, '找不到 PowerShell，无法运行 host-isolated.ps1 -Action selftest');
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const script = toWindowsPath(path.join(root, 'deliverables', 'rune-prototype', 'scripts', 'host-isolated.ps1'));
  const result = spawnSync(
    ps,
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Action', 'selftest'],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.equal(result.status, 0, `selftest 失败：\n${result.stdout ?? ''}\n${result.stderr ?? ''}`);
  assert.match(result.stdout ?? '', /SELFTEST_OK \d+/);
});
