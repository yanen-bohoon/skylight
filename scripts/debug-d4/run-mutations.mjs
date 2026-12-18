#!/usr/bin/env node
/**
 * D4 变异红证：对生产实现做受控破坏，确认新用例真的会变红，然后恢复。
 *
 * 覆盖：probe 必须 resume、命令超时必须有终态、晚到/畸形响应不能当成功、进程树回收、
 * gdb/telnet 必须 disabled、Tcl 端口必须从日志解析、版本必须核对、身份必须用 MAC、
 * 门禁不能被构造参数绕过、sim adapterFactory 失败要回滚轴、关闭超时/目标未知不能写 idle、
 * isolated 摘要必须标 restart-host、轴来源不能写成模拟。
 *
 * 每处只动一个字符串；恢复失败会保留 `.mutbak` 并以非 0 退出。
 */

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = join(ROOT, 'deliverables', 'evidence', 'debug-d4');

/** drvfs/杀软偶尔把短暂的共享冲突报成 EINVAL；读写都重试几次，避免把工作区留在变异态。 */
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function writeRetry(file, content) {
  let last = null;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      writeFileSync(file, content);
      return;
    } catch (error) {
      last = error;
      sleepSync(250);
    }
  }
  throw last;
}
function readRetry(file) {
  let last = null;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      return readFileSync(file, 'utf8');
    } catch (error) {
      last = error;
      sleepSync(250);
    }
  }
  throw last;
}
function removeRetry(file) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      rmSync(file, { force: true });
      return;
    } catch {
      sleepSync(250);
    }
  }
}

const ADAPTER_TESTS = ['test/debug-openocd-adapter.test.mjs'];
const SERVICE_TESTS = ['test/debug-openocd-service.test.mjs'];
const SIM_TESTS = ['test/debug-service.test.mjs'];

const MUTATIONS = [
  {
    name: 'M8 probe-skips-resume',
    file: 'host/debug-openocd-adapter.js',
    from: `      const resume = await sendCommand('resume', {
        operationId,
        signal: signal?.aborted === true ? null : signal,
        timeoutMs: signal?.aborted === true
          ? Math.min(1_000, requestTimeoutMs)
          : Math.max(500, Math.min(timeoutMs ?? requestTimeoutMs, requestTimeoutMs)),
      });
      resumed = resume.ok === true;`,
    to: '      const resume = { ok: false }; // mutation: skip resume\n      resumed = resume.ok === true;',
    tests: ADAPTER_TESTS,
  },
  {
    name: 'M9 command-timeout-has-no-terminal',
    file: 'host/debug-openocd-adapter.js',
    from: `      entry.timer = setTimer(() => {
        entry.timer = null;
        timers -= 1;
        if (pending !== entry) return;
        counters.timeouts += 1;
        if (STATE_CHANGING.has(command)) targetStateUnknown = true;
        settlePending(deadlineExceededResult({
          operationId: entry.operationId,
        }));
        poison('tcl-command-timeout');
      }, limit);`,
    to: `      entry.timer = setTimer(() => {
        entry.timer = null;
        timers -= 1;
      }, limit); // mutation: no timeout terminal`,
    tests: ADAPTER_TESTS,
  },
  {
    name: 'M10 tree-kill-only-direct-child',
    file: 'host/debug-openocd-adapter.js',
    from: "        process.kill(-pid, 'SIGKILL');",
    to: "        process.kill(pid, 'SIGKILL'); // mutation: direct child only",
    tests: ADAPTER_TESTS,
  },
  {
    name: 'M11 gdb-port-not-disabled',
    file: 'host/debug-openocd-adapter.js',
    from: "    '-c', 'gdb_port disabled',",
    to: "    '-c', 'gdb_port 0', // mutation: 0 auto-assigns a port",
    tests: ADAPTER_TESTS,
  },
  {
    name: 'M12 tcl-port-hardcoded',
    file: 'host/debug-openocd-adapter.js',
    from: '        if (Number.isInteger(number) && number > 0 && number < 65_536) tclPort = number;',
    to: '        if (Number.isInteger(number) && number > 0 && number < 65_536) tclPort = 6666; // mutation',
    tests: ADAPTER_TESTS,
  },
  {
    name: 'M13 tool-version-not-enforced',
    file: 'host/debug-openocd-adapter.js',
    from: '    if (evidence.toolVersion !== null && expectedVersion !== null && evidence.toolVersion !== expectedVersion) {',
    to: '    if (false) { // mutation: version not enforced',
    tests: ADAPTER_TESTS,
  },
  {
    name: 'M14 malformed-response-accepted',
    file: 'host/debug-openocd-adapter.js',
    from: `          counters.malformedResponses += 1;
          if (STATE_CHANGING.has(entry.command)) targetStateUnknown = true;
          settlePending(failure('device/outcome-unknown', 'OpenOCD 响应无法识别', {
            details: { reason: 'tcl-unexpected-response', response: raw.slice(0, 512) },
          }));
          poison('tcl-unexpected-response');
          return;`,
    to: '          settlePending({ ok: true, value: raw }); // mutation: accept garbage\n          return;',
    tests: ADAPTER_TESTS,
  },
  {
    name: 'M15 simulated-identity-instead-of-mac',
    file: 'host/debug-openocd-service.js',
    from: "        identityEvidence: [{ kind: 'device-identity', value: mac, source: DEBUG_OPENOCD_SOURCE, observedAt: now() }],",
    to: "        identityEvidence: [{ kind: 'device-identity', value: `sim:${mac}`, source: DEBUG_OPENOCD_SOURCE, observedAt: now() }],",
    tests: SERVICE_TESTS,
  },
  {
    name: 'M16 gate-ignored-by-constructor',
    file: 'host/debug-openocd-service.js',
    from: '  const active = enabled === true && gateProblem === null;',
    to: '  const active = enabled === true; // mutation: ignore gate',
    tests: SERVICE_TESTS,
  },
  {
    name: 'M17 axes-marked-simulated',
    file: 'host/debug-openocd-service.js',
    from: '      source: DEBUG_OPENOCD_SOURCE,\n      ...extra,',
    to: "      source: 'sim:debug',\n      ...extra,",
    tests: SERVICE_TESTS,
  },
  {
    name: 'M18 target-unknown-close-writes-idle',
    file: 'host/debug-openocd-service.js',
    from: '    if (adapterStats.targetStateUnknown === true) {',
    to: '    if (false) { // mutation: ignore unknown target state',
    tests: SERVICE_TESTS,
  },
  {
    name: 'M19 close-timeout-writes-idle',
    file: 'host/debug-openocd-service.js',
    from: "      unknownAxes(scope, deviceId, closed.reason ?? 'close-failed');",
    to: '      idleAxes(scope, deviceId); // mutation: announce idle on isolation',
    tests: SERVICE_TESTS,
  },
  {
    name: 'M20 isolated-summary-loses-restart-marker',
    file: 'host/debug-session.js',
    from: '      restartRequired: this.#state === \'isolated\',',
    to: '      restartRequired: false, // mutation',
    tests: SERVICE_TESTS,
  },
  {
    name: 'M21 sim-adapter-factory-failure-keeps-busy-axes',
    file: 'host/debug-service.js',
    from: "      clearAxes(scope, deviceId, 'adapter-create-failed');",
    to: '      void clearAxes; // mutation: no rollback',
    tests: SIM_TESTS,
  },
  {
    name: 'M22 startup-does-not-wait-exam',
    file: 'host/debug-openocd-adapter.js',
    from: `    if (tclPort !== null && evidence.toolVersion !== null
      && evidence.serial !== null && evidence.cpu0Examined === true) {`,
    to: '    if (tclPort !== null && evidence.toolVersion !== null) { // mutation: no exam/serial wait',
    tests: ADAPTER_TESTS,
  },
  {
    name: 'M23 stop-log-scan-after-startup',
    file: 'host/debug-openocd-adapter.js',
    from: `    const scanText = scanCarry + text;
    scanCarry = scanText.slice(-4096);
    applyLogText(scanText);`,
    to: `    const scanText = scanCarry + text;
    scanCarry = scanText.slice(-4096);
    if (startPromise !== null && startPromise.resolve !== null) applyLogText(scanText); // mutation`,
    tests: ADAPTER_TESTS,
  },
  {
    name: 'M24 no-connection-log-settle',
    file: 'host/debug-openocd-adapter.js',
    from: '    const settle = await waitConnectionLogs(signal);',
    to: '    const settle = { observed: connectionEvidenceComplete(), waitedMs: 0 }; // mutation: no settle',
    tests: ADAPTER_TESTS,
  },
  {
    name: 'M25 spawn-error-not-treated-as-exit',
    file: 'host/debug-openocd-adapter.js',
    from: '      exitInfo = exitInfo ?? { code: null, signal: null, spawnError: error?.code ?? null };',
    to: '      // mutation: spawn error not treated as exit',
    tests: ADAPTER_TESTS,
  },
  {
    name: 'M26 stranded-adapter-record-dropped',
    file: 'host/debug-openocd-service.js',
    from: `      stranded.push({
        adapter,
        reason: closed.reason ?? reason ?? 'close-failed',
        at: now(),
        ...details,
      });`,
    to: '      // mutation: stranded adapter record dropped',
    tests: SERVICE_TESTS,
  },
  {
    name: 'M27 tcl-wrapper-success-reads-ret',
    file: 'host/debug-openocd-adapter.js',
    from: '${TCL_OK}$__skylight_err',
    to: '${TCL_OK}$__skylight_ret',
    tests: [...ADAPTER_TESTS, 'test/debug-openocd-tcl-wrapper.test.mjs'],
  },
];

function restoreAll() {
  let restored = true;
  for (const mutation of MUTATIONS) {
    const file = join(ROOT, mutation.file);
    const backup = `${file}.mutbak`;
    if (!existsSync(backup)) continue;
    writeRetry(file, readRetry(backup));
    removeRetry(backup);
    if (readRetry(file).includes(mutation.to)) restored = false;
  }
  return restored;
}

const results = [];
let originalGreen = false;
let restoreOk = true;
try {
  const baseline = spawnSync(process.execPath, [
    '--test', '--test-isolation=none', '--test-timeout=30000',
    ...new Set(MUTATIONS.flatMap((item) => item.tests)),
  ], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 180_000,
    windowsHide: true,
  });
  originalGreen = baseline.status === 0;
  sleepSync(250);
  for (const mutation of MUTATIONS) {
    const file = join(ROOT, mutation.file);
    const backup = `${file}.mutbak`;
    const originalSource = readRetry(file);
    writeRetry(backup, originalSource);
    const source = originalSource;
    if (source.split(mutation.from).length - 1 !== 1) {
      throw new Error(`${mutation.name}: expected exactly one occurrence in ${mutation.file}`);
    }
    writeRetry(file, source.replace(mutation.from, mutation.to));
    const run = spawnSync(process.execPath, [
      '--test', '--test-isolation=none', '--test-timeout=30000', ...mutation.tests,
    ], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 120_000,
      windowsHide: true,
    });
    const output = `${run.stdout ?? ''}${run.stderr ?? ''}`;
    sleepSync(250);
    results.push({
      name: mutation.name,
      file: mutation.file,
      expected: 'red',
      exitCode: run.status,
      red: run.status !== 0,
      failing: output.split('\n').filter((line) => line.startsWith('✖') || line.includes('AssertionError')).slice(0, 8),
      outputTail: output.slice(-3000),
    });
    writeRetry(file, originalSource);
    removeRetry(backup);
  }
} finally {
  restoreOk = restoreAll();
  if (!restoreOk) {
    results.push({ name: 'restore', expected: 'clean', red: false, outputTail: 'restore failed' });
  }
}

const report = {
  schema: 'skylight-debug-d4-mutations/1',
  generatedAt: new Date().toISOString(),
  originalGreen,
  restored: restoreOk,
  mutations: results,
  allRed: results.length === MUTATIONS.length && results.every((row) => row.red === true),
};
writeRetry(join(OUT, 'mutations.json'), `${JSON.stringify(report, null, 2)}\n`);
writeRetry(
  join(OUT, 'mutations.txt'),
  `${results.map((row) => `== ${row.name} ==\nexit=${row.exitCode}\n${row.outputTail}\n`).join('\n')}\n`,
);
console.log(JSON.stringify({
  originalGreen: report.originalGreen,
  restored: report.restored,
  allRed: report.allRed,
  names: results.map((row) => `${row.name}:${row.red ? 'red' : 'GREEN'}`),
}));
process.exitCode = report.originalGreen && report.restored && report.allRed ? 0 : 1;
