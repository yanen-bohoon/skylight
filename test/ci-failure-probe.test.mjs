import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOWS = Object.freeze([
  ['pr-ci', path.join(ROOT, '.github', 'workflows', 'pr-ci.yml')],
  ['main-push-ci', path.join(ROOT, '.github', 'workflows', 'main-push-ci.yml')],
]);

function readWorkflow(file) {
  return readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
}

function extractRunStep(source, stepName) {
  const lines = source.split('\n');
  const start = lines.findIndex((line) => line.trim() === `- name: ${stepName}`);
  assert.notEqual(start, -1, `缺少步骤 ${stepName}`);
  const stepIndent = /^(\s*)/.exec(lines[start])[1].length;
  let end = start + 1;
  while (end < lines.length) {
    const line = lines[end];
    if (line.trim() !== '' && /^(\s*)/.exec(line)[1].length <= stepIndent) break;
    end += 1;
  }
  const stepLines = lines.slice(start + 1, end);
  const runIndex = stepLines.findIndex((line) => /^\s*run:\s*\|\s*$/.test(line));
  assert.notEqual(runIndex, -1, `步骤 ${stepName} 缺少 run: | 块`);
  const runIndent = /^(\s*)/.exec(stepLines[runIndex])[1].length;
  const body = [];
  for (let index = runIndex + 1; index < stepLines.length; index += 1) {
    const line = stepLines[index];
    if (line.trim() !== '' && /^(\s*)/.exec(line)[1].length <= runIndent) break;
    body.push(line);
  }
  const nonEmpty = body.filter((line) => line.trim() !== '');
  assert.ok(nonEmpty.length > 0, `步骤 ${stepName} 的 run 脚本为空`);
  const minIndent = Math.min(...nonEmpty.map((line) => /^(\s*)/.exec(line)[1].length));
  const script = body.map((line) => (line.trim() === '' ? '' : line.slice(minIndent))).join('\n');
  assert.ok(script.includes('npm test'), `步骤 ${stepName} 脚本应包含 npm test`);
  assert.ok(script.includes('scripts/ci/classify-failures.mjs'), `步骤 ${stepName} 脚本应包含 classifier 调用`);
  return script;
}

function resolveBash() {
  if (process.platform === 'win32') {
    const candidates = [];
    const execPath = spawnSync('git', ['--exec-path'], { encoding: 'utf8' });
    if (execPath.status === 0 && typeof execPath.stdout === 'string' && execPath.stdout.trim() !== '') {
      const gitRoot = path.resolve(execPath.stdout.trim(), '..', '..', '..');
      candidates.push(
        path.join(gitRoot, 'bin', 'bash.exe'),
        path.join(gitRoot, 'usr', 'bin', 'bash.exe'),
      );
    }
    candidates.push(
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
      'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
      'C:\\Program Files (x86)\\Git\\usr\\bin\\bash.exe',
    );
    const found = candidates.find((candidate) => existsSync(candidate));
    assert.ok(found !== undefined, 'Windows 上探针需要 Git Bash 可执行文件');
    return found;
  }
  const probe = spawnSync('bash', ['--version'], { encoding: 'utf8' });
  assert.equal(probe.status, 0, `探针需要 bash: ${probe.error?.message ?? probe.stderr}`);
  return 'bash';
}

function buildEnv(binDir, runnerTemp, markerPath) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^path$/i.test(key) || /^runner_temp$/i.test(key)) continue;
    env[key] = value;
  }
  const basePath = process.env.PATH ?? process.env.Path ?? '';
  env.PATH = `${binDir}${path.delimiter}${basePath}`;
  env.RUNNER_TEMP = runnerTemp;
  env.CLASSIFIER_MARKER = markerPath;
  env.CI = 'true';
  env.DSH_REAL_SERIAL_PORT = '__SKYLIGHT_CI_NO_DEVICE__';
  return env;
}

function createProbe(t, { classify, npmExit = 7 }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ci-failure-probe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binDir = path.join(dir, 'bin');
  const ciDir = path.join(dir, 'scripts', 'ci');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(ciDir, { recursive: true });
  const npmStub = path.join(binDir, 'npm');
  writeFileSync(
    npmStub,
    [
      '#!/usr/bin/env bash',
      'echo "npm-stub: simulated failing test run" >&2',
      'echo "test at test/simulated-failure.test.mjs:3:1"',
      'echo "not ok 1 - simulated failure"',
      `exit ${npmExit}`,
      '',
    ].join('\n'),
  );
  chmodSync(npmStub, 0o755);
  const markerPath = path.join(dir, 'classifier-calls.log');
  if (classify) {
    writeFileSync(
      path.join(ciDir, 'classify-failures.mjs'),
      [
        "import { appendFileSync } from 'node:fs';",
        'const marker = process.env.CLASSIFIER_MARKER;',
        'const args = JSON.stringify(process.argv.slice(2));',
        "if (marker) appendFileSync(marker, `${args}\\n`);",
        "console.log('failure-triage: total=1 actionable=1 counts={\"new\":1}');",
        "console.log('- [new] simulated failure (test/simulated-failure.test.mjs:3)');",
        'process.exit(1);',
        '',
      ].join('\n'),
    );
  }
  return { dir, binDir, markerPath };
}

function runStepScript(script, probe) {
  const scriptFile = path.join(probe.dir, 'step.sh');
  writeFileSync(scriptFile, script);
  const run = spawnSync(
    resolveBash(),
    ['--noprofile', '--norc', '-eo', 'pipefail', scriptFile.replaceAll('\\', '/')],
    {
      cwd: probe.dir,
      env: buildEnv(probe.binDir, probe.dir, probe.markerPath),
      encoding: 'utf8',
    },
  );
  assert.equal(run.error, undefined, run.error?.message);
  return run;
}

function readClassifierCalls(markerPath) {
  if (!existsSync(markerPath)) return [];
  return readFileSync(markerPath, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
}

test('探针：bash -e 等价环境下 npm test 失败仍调用 classify-failures、打印分类且保留原失败码', (t) => {
  for (const [label, workflowPath] of WORKFLOWS) {
    t.test(label, (sub) => {
      const script = extractRunStep(readWorkflow(workflowPath), 'Run full test suite');
      const probe = createProbe(sub, { classify: true });
      const run = runStepScript(script, probe);
      assert.equal(run.status, 7, `${label}: 必须保留 npm test 的原失败码 7，实际 ${run.status}\n${run.stderr}`);
      assert.match(run.stdout, /npm-stub: simulated failing test run/, `${label}: 必须 cat 失败日志`);
      assert.match(run.stdout, /failure-triage: total=1 actionable=1 counts=\{"new":1\}/, `${label}: 必须打印分类结果`);
      assert.match(run.stdout, /- \[new\] simulated failure/, `${label}: 必须打印分类明细`);
      assert.match(run.stderr, /failure triage reported actionable failures/, `${label}: classifier 非零时必须告警而不吞掉`);
      const calls = readClassifierCalls(probe.markerPath);
      assert.equal(calls.length, 1, `${label}: classify-failures 必须被调用一次`);
      assert.equal(calls[0][0], '--log');
      assert.equal(calls[0][1].endsWith('npm-test.log'), true, `${label}: 必须传入 npm test 日志路径`);
      assert.equal(calls[0][2], '--rerun');
      const logPath = path.join(probe.dir, 'npm-test.log');
      assert.equal(existsSync(logPath), true, `${label}: 必须生成 npm test 日志`);
      assert.match(readFileSync(logPath, 'utf8'), /npm-stub: simulated failing test run/);
    });
  }
});

test('探针：classify-failures.mjs 缺失时打印错误且仍保留 npm test 原失败码', (t) => {
  for (const [label, workflowPath] of WORKFLOWS) {
    t.test(label, (sub) => {
      const script = extractRunStep(readWorkflow(workflowPath), 'Run full test suite');
      const probe = createProbe(sub, { classify: false });
      const run = runStepScript(script, probe);
      assert.equal(run.status, 7, `${label}: 缺少 classifier 时也必须保留原失败码 7，实际 ${run.status}\n${run.stderr}`);
      assert.match(run.stderr, /failure classifier script missing; refusing to skip triage/);
      assert.equal(run.stdout.includes('failure-triage:'), false);
      assert.equal(readClassifierCalls(probe.markerPath).length, 0);
    });
  }
});

test('探针：npm test 通过时不调用 classifier 并以 0 退出', (t) => {
  for (const [label, workflowPath] of WORKFLOWS) {
    t.test(label, (sub) => {
      const script = extractRunStep(readWorkflow(workflowPath), 'Run full test suite');
      const probe = createProbe(sub, { classify: true, npmExit: 0 });
      const run = runStepScript(script, probe);
      assert.equal(run.status, 0, `${label}: npm test 通过时应退出 0\n${run.stderr}`);
      assert.match(run.stdout, /npm-stub: simulated failing test run/);
      assert.equal(readClassifierCalls(probe.markerPath).length, 0);
    });
  }
});
