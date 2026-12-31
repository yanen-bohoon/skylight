import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tclScriptFor } from '../host/debug-openocd-adapter.js';

/**
 * 用真实 Tcl 解释器执行适配器生成的包装脚本。
 *
 * Phase B 实机暴露的缺陷：成功分支写了 `$__skylight_ret`，而 Tcl 的
 * `catch script resultVar` 成功时把结果放进 `__skylight_err`，于是第一条 Tcl 命令就在
 * 包装内部报 `can't read "__skylight_ret": no such variable`。假工具此前只正则取内层
 * 命令，因此 Phase A 全绿。这条用例直接跑真 Tcl，旧代码会红。
 *
 * 本机有 C:\Espressif\tools\idf-git\2.44.0\mingw64\bin\tclsh.exe；找不到时跳过，
 * 但 test/fixtures/debug-fake-openocd.mjs 也会忠实执行包装语义作为第二道保险。
 */

const WINDOWS_TCLSH = 'C:\\Espressif\\tools\\idf-git\\2.44.0\\mingw64\\bin\\tclsh.exe';
const WSL_TCLSH = '/mnt/c/Espressif/tools/idf-git/2.44.0/mingw64/bin/tclsh.exe';

function findTclsh() {
  const override = process.env.SKYLIGHT_TCLSH;
  if (typeof override === 'string' && override.trim() !== '' && existsSync(override.trim())) return override.trim();
  const candidate = process.platform === 'win32' ? WINDOWS_TCLSH : WSL_TCLSH;
  if (existsSync(candidate)) return candidate;
  const probe = spawnSync('tclsh', [], { input: 'exit 0\n', encoding: 'utf8', timeout: 5000, windowsHide: true });
  return probe.error === undefined && probe.status === 0 ? 'tclsh' : null;
}

function runTcl(tclsh, script) {
  const result = spawnSync(tclsh, [], {
    input: script,
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
  });
  return {
    status: result.status,
    stdout: String(result.stdout ?? '').replace(/\r/g, ''),
    stderr: String(result.stderr ?? '').replace(/\r/g, ''),
    error: result.error,
  };
}

test('D4 Tcl wrapper: 真 tclsh 执行成功/错误分支，旧 $__skylight_ret 必红', (t) => {
  const tclsh = findTclsh();
  if (tclsh === null) {
    t.skip('tclsh not found; fake-wrapper semantics test still covers the defect');
    return;
  }

  // 白名单只允许适配器真实会发的 OpenOCD 命令；覆盖 Tcl proc 同名命令验证包装语义。
  const ok = runTcl(tclsh, `proc regs {} { return "value-42" }\nputs [${tclScriptFor('regs')}]\n`);
  assert.equal(ok.error, undefined);
  assert.equal(ok.status, 0, `success wrapper exited ${String(ok.status)}: ${ok.stderr}`);
  assert.equal(ok.stdout.trim(), '##SKYLIGHT-OK:value-42');

  const failed = runTcl(tclsh, `proc halt {} { error "boom" }\nputs [${tclScriptFor('halt')}]\n`);
  assert.equal(failed.error, undefined);
  assert.equal(failed.status, 0, `error wrapper exited ${String(failed.status)}: ${failed.stderr}`);
  assert.equal(failed.stdout.trim(), '##SKYLIGHT-ERR:boom');

  // 任意 Tcl 命令不得经 tclScriptFor 进入包装脚本（白名单 fail-closed）。
  assert.throws(() => tclScriptFor('stub_ok'), (error) =>
    error instanceof TypeError && /whitelist/.test(error.message));
  assert.throws(() => tclScriptFor('exec calc.exe'), TypeError);

  // 旧形状在**全新解释器**里必须报错；这是 Phase B 第一条命令的真实场景。
  // tclsh 从 stdin 逐行求值时会把错误打到 stderr 后继续，不能用退出码判断。
  const legacy = 'if {[catch {stub_ok} __skylight_err]} {set __skylight_ret "##SKYLIGHT-ERR:$__skylight_err"} else {set __skylight_ret "##SKYLIGHT-OK:$__skylight_ret"}';
  const old = runTcl(tclsh, `proc stub_ok {} { return "value-42" }\n${legacy}\n`);
  assert.match(old.stderr, /no such variable/, 'legacy wrapper must reference an unset variable');
  assert.match(old.stderr, /__skylight_ret/);
  assert.equal(old.stdout.includes('##SKYLIGHT-OK:'), false, 'legacy wrapper must not produce a success prefix');
});
