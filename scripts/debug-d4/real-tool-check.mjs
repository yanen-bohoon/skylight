#!/usr/bin/env node
/**
 * D4 真工具离线只读检查：只做 `--version` 与固定脚本的 SHA256。
 *
 * 不执行 `init`/`examine`/`reset`/`halt`/`resume`/`shutdown`，不连接探针/目标，
 * 不枚举 USB/COM，不下载/安装工具或驱动，不改 PATH/注册表。找不到候选时如实记
 * `available:false`，不把它写成通过。
 *
 * 用法：
 *   "C:\Program Files\nodejs\node.exe" scripts/debug-d4/real-tool-check.mjs
 *   node scripts/debug-d4/real-tool-check.mjs --openocd /path/to/openocd
 */

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEBUG_OPENOCD_EXPECTED_VERSION } from '../../host/debug-openocd-adapter.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = join(ROOT, 'deliverables', 'evidence', 'debug-d4');
const args = process.argv.slice(2);
const argOf = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};

const DEFAULT_OPENOCD = process.platform === 'win32'
  ? 'C:\\Espressif\\tools\\openocd-esp32\\v0.12.0-esp32-20240318\\openocd-esp32\\bin\\openocd.exe'
  : '/mnt/c/Espressif/tools/openocd-esp32/v0.12.0-esp32-20240318/openocd-esp32/bin/openocd.exe';
const command = resolve(argOf('openocd', DEFAULT_OPENOCD));
const scriptRoot = join(dirname(dirname(command)), 'share', 'openocd', 'scripts');

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const scripts = [
  'board/esp32s3-builtin.cfg',
  'interface/esp_usb_jtag.cfg',
  'target/esp32s3.cfg',
  'target/esp_common.cfg',
  'target/xtensa-core-esp32s3.cfg',
].map((relative) => {
  const file = join(scriptRoot, relative);
  const exists = existsSync(file);
  return {
    relative,
    exists,
    bytes: exists ? statSync(file).size : null,
    sha256: exists ? sha256(file) : null,
  };
});

const evidence = {
  schema: 'skylight-debug-d4-real-tool-check/1',
  generatedAt: new Date().toISOString(),
  platform: process.platform,
  command,
  available: existsSync(command),
  bytes: existsSync(command) ? statSync(command).size : null,
  sha256: existsSync(command) ? sha256(command) : null,
  expectedVersion: DEBUG_OPENOCD_EXPECTED_VERSION,
  version: { attempted: false, ok: false, matchesExpected: false, output: null, error: null },
  scripts,
  scriptsRoot: scriptRoot,
  tclProtocol: {
    framing: '0x1A (ASCII SUB) terminates both command and response',
    tclPort: 'tcl_port 0 is auto-assign, not disabled; actual port parsed from "Listening on port <n> for tcl connections"',
    gdbPort: 'disabled',
    telnetPort: 'disabled',
    bindTo: '127.0.0.1',
  },
  executed: [],
  notExecuted: ['init', 'examine', 'reset', 'halt', 'resume', 'shutdown', 'read_memory', 'load', 'flash'],
  boardConnected: false,
  boundary: '只读版本/配置存在性与 SHA256；未连接探针/目标、未枚举 USB/COM、未安装/下载/改驱动。',
};

if (evidence.available) {
  evidence.version.attempted = true;
  evidence.executed.push('--version');
  const result = spawnSync(command, ['--version'], {
    encoding: 'utf8',
    timeout: 15_000,
    windowsHide: true,
  });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
  const actual = /Open On-Chip Debugger ([^\s(]+)/.exec(output)?.[1] ?? null;
  evidence.version.ok = result.status === 0;
  evidence.version.actual = actual;
  evidence.version.matchesExpected = actual === DEBUG_OPENOCD_EXPECTED_VERSION;
  evidence.version.exitCode = result.status;
  evidence.version.output = output.slice(0, 4000);
  evidence.version.error = result.error === undefined ? null : String(result.error?.message ?? result.error);
}

writeFileSync(join(OUT, 'real-tool-check.json'), `${JSON.stringify(evidence, null, 2)}\n`);
console.log(JSON.stringify({
  available: evidence.available,
  versionOk: evidence.version.ok,
  matchesExpected: evidence.version.matchesExpected,
  scriptsPresent: scripts.filter((script) => script.exists).length,
  scripts: scripts.length,
  file: join(OUT, 'real-tool-check.json'),
}));
process.exitCode = 0; // 工具缺失是"未验"，不是脚本失败
