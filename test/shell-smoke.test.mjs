import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * U40：Electron 真启动冒烟（`scripts/smoke-shell.mjs`）。
 *
 * 这个用例只转发与判定"结果是 PASS 还是带原因的 SKIP"：真窗口的断言在脚本里（PowerShell
 * 读 MainWindowTitle）。没装 Electron / 非 Windows / CI 无交互桌面时脚本打印 SKIP 并退出 0，
 * 用例把它当成**明确的跳过**（`t.diagnostic` 留下原因），不静默。
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function runSmoke(timeoutMs = 110_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'smoke-shell.mjs')], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`smoke-shell.mjs 超过 ${timeoutMs}ms 没有结束\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, timeoutMs);
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

test('smoke: 真 electron shell/main.mjs 开窗，标题 dsh-io-workbench（不可用则明确 skip）', { timeout: 120_000 }, async (t) => {
  const result = await runSmoke();
  assert.equal(result.signal, null, `冒烟进程不能被信号杀掉\nstderr:\n${result.stderr}`);
  assert.equal(result.code, 0, `冒烟必须 PASS 或明确 SKIP\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  if (result.stdout.trimStart().startsWith('SKIP:')) {
    // 跳过不是静默：脚本必须写清原因，这里再把原因带进测试报告。
    assert.match(result.stdout, /^SKIP: \S+/m, `SKIP 必须带原因：${result.stdout}`);
    t.diagnostic(`smoke skipped: ${result.stdout.trim().split(/\r?\n/)[0]}`);
    return;
  }
  assert.match(result.stdout, /"status": "PASS"/, `没装 Electron 时必须 SKIP，装了就必须真开窗：${result.stdout}`);
  const payload = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
  assert.equal(payload.title, 'dsh-io-workbench');
  assert.equal(typeof payload.shellPid, 'number');
  assert.equal(typeof payload.hostPid, 'number', '窗口背后的主机是壳拉起的真进程');
});
