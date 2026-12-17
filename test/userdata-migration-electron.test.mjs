import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * U-修复 Skylight 首次启动 userData 迁移：真实 Electron + 真实文件系统的集成测试。
 *
 * 只走启动迁移这一段生产逻辑（`shell/userdata-migration.mjs` 的 `prepareElectronShell`，
 * 与 `shell/main.mjs` 的 `createElectronShell` 调用的是同一个函数）；不导入 `shell/main.mjs`，
 * 因为它在 Electron 里会自启完整壳（开窗、拉主机）。Chromium 的 profile 全部圈在临时
 * 目录里：`--user-data-dir` 指到临时目录，绝不碰真实 `%APPDATA%`。
 *
 * WSL 里跑的是 Windows 版 electron.exe：临时目录放在 Windows %TEMP%，路径/文件 URL 都
 * 转成 Windows 形式；原生平台直接用 tmpdir/pathToFileURL。
 */

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const helperPath = join(repoRoot, 'shell', 'userdata-migration.mjs');
const require = createRequire(import.meta.url);
let electronPath = null;
try {
  electronPath = require('electron');
} catch {
  electronPath = null;
}
const electronAvailable = typeof electronPath === 'string' && electronPath !== '' && existsSync(electronPath);

const isWsl = process.platform === 'linux' && Boolean(process.env.WSL_DISTRO_NAME);
const shell = (command, args) => execFileSync(command, args, { cwd: repoRoot, encoding: 'utf8' }).trim();
const toElectronPath = (path) => (isWsl ? shell('wslpath', ['-w', path]) : path);
const toFileUrl = (path) => {
  if (!isWsl) return pathToFileURL(path).href;
  const winPath = toElectronPath(path).replaceAll('\\', '/');
  // 盘符不能做百分号编码（file:///C:/...），其余段编码空格等字符。
  return `file:///${winPath.split('/').map((segment, index) => (index === 0 ? segment : encodeURIComponent(segment))).join('/')}`;
};
const tempBase = () => {
  if (!isWsl) return tmpdir();
  // WSL 里 Windows 版 Electron 只认 Windows 路径；用绝对 cmd.exe，避免 PATH 解析不到。
  const winTemp = shell('/mnt/c/Windows/System32/cmd.exe', ['/d', '/s', '/c', 'echo %TEMP%']);
  return shell('wslpath', ['-u', winTemp]);
};

function workspace(t) {
  const root = mkdtempSync(join(tempBase(), 'skylight-electron-migration-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return root;
}

function seedLegacy(appData) {
  const legacy = join(appData, 'dsh-pane');
  mkdirSync(join(legacy, 'Local Storage', 'leveldb'), { recursive: true });
  writeFileSync(join(legacy, 'Local Storage', 'leveldb', '000005.ldb'), 'OLD-LOCAL-STORAGE-MARKER');
  writeFileSync(join(legacy, 'Preferences'), '{"theme":"dark"}');
  return legacy;
}

function seedShell(target) {
  mkdirSync(join(target, 'GPUPersistentCache'), { recursive: true });
  mkdirSync(join(target, 'ShaderCache'), { recursive: true });
  writeFileSync(join(target, 'ShaderCache', 'index'), 'cache');
  writeFileSync(join(target, 'Local State'), '{}');
}

function fixtureSource({ appData, resultFile, pinUserData, userDataOverride, markerName = '000005.ldb' }) {
  const appDataLiteral = JSON.stringify(toElectronPath(appData));
  const resultLiteral = JSON.stringify(toElectronPath(resultFile));
  const userDataLiteral = JSON.stringify(toElectronPath(join(appData, 'Skylight')));
  const overrideLiteral = userDataOverride === undefined ? null : JSON.stringify(toElectronPath(userDataOverride));
  const markerLiteral = JSON.stringify(markerName);
  return `import { app } from 'electron';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { prepareElectronShell } from ${JSON.stringify(toFileUrl(helperPath))};

const appData = ${appDataLiteral};
const resultFile = ${resultLiteral};
const target = path.join(appData, 'Skylight');
const legacy = path.join(appData, 'dsh-pane');
const markerName = ${markerLiteral};
const warnings = [];
// 全部落在临时目录：Chromium 的 --user-data-dir 已在命令行指向临时目录。
app.setPath('appData', appData);
${pinUserData ? `// 无 --user-data-dir 指向目标时，把 userData 固定到生产路径，隔离 Chromium 自己的临时 profile。
app.setPath('userData', ${userDataLiteral});
` : ''}${overrideLiteral === null ? '' : `// 把 Chromium 的 userData 固定到独立临时 profile：迁移目标目录不被 Electron 占用。
app.setPath('userData', ${overrideLiteral});
`}const targetAtStart = existsSync(target);
const legacyAtStart = existsSync(legacy);
prepareElectronShell({ app, productName: 'Skylight', warn: (message) => warnings.push(String(message)) })
  .then(() => {
    const result = { warnings, targetAtStart, legacyAtStart, userData: null, marker: null, appDataEntries: [] };
    try {
      result.userData = app.getPath('userData');
      result.appDataEntries = readdirSync(appData);
      // marker 一律从迁移目标读，与 Chromium 自己的 userData 放哪无关。
      result.marker = readFileSync(path.join(target, 'Local Storage', 'leveldb', markerName), 'utf8');
    } catch (error) {
      result.readError = String(error?.code ?? error?.message ?? error);
    }
    writeFileSync(resultFile, JSON.stringify(result), 'utf8');
    app.exit(0);
  })
  .catch((error) => {
    writeFileSync(resultFile, JSON.stringify({ fatal: String(error?.stack ?? error) }), 'utf8');
    app.exit(1);
  });
`;
}

function runElectron({ root, fixtureFile, userDataDir }) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      electronPath,
      [`--user-data-dir=${toElectronPath(userDataDir)}`, toElectronPath(fixtureFile)],
      { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Electron 超过 30s 未退出；stderr=${stderr.slice(0, 2000)}`));
    }, 30_000);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

async function runScenario(t, { root, appData, userDataDir, pinUserData, userDataOverride, markerName }) {
  const fixtureDir = join(root, 'fixture');
  mkdirSync(fixtureDir, { recursive: true });
  const fixtureFile = join(fixtureDir, 'main.mjs');
  const resultFile = join(fixtureDir, 'result.json');
  writeFileSync(fixtureFile, fixtureSource({ appData, resultFile, pinUserData, userDataOverride, markerName }), 'utf8');
  const run = await runElectron({ root, fixtureFile, userDataDir });
  assert.equal(run.code, 0, `Electron 应正常退出；stderr=${run.stderr.slice(0, 2000)}`);
  assert.equal(existsSync(resultFile), true, 'fixture 应写出结果文件');
  return JSON.parse(readFileSync(resultFile, 'utf8'));
}

test('real Electron: 目标已被 Electron 预建成纯缓存空壳时仍迁移旧 userData', { skip: !electronAvailable }, async (t) => {
  const root = workspace(t);
  const appData = join(root, 'appdata');
  const target = join(appData, 'Skylight');
  // 用户跑过有 bug 的 0.4.0 的真实形态：目标目录已被 Electron 建好并放了缓存。
  mkdirSync(target, { recursive: true });
  seedShell(target);
  const legacy = seedLegacy(appData);

  const first = await runScenario(t, { root, appData, userDataDir: target, pinUserData: false });
  assert.deepEqual(first.fatal, undefined);
  assert.deepEqual(first.warnings, [], '迁移不应告警');
  assert.equal(first.targetAtStart, true);
  assert.equal(first.legacyAtStart, true);
  assert.equal(first.marker, 'OLD-LOCAL-STORAGE-MARKER', '应用解析到的 userData 里能读到旧数据');
  assert.equal(first.userData.toLowerCase(), toElectronPath(target).toLowerCase());
  assert.equal(existsSync(join(target, 'Preferences')), true, '旧设置已进新目录');
  assert.equal(existsSync(legacy), false, '旧目录必须搬走/清空，不能留两份真实数据');
  assert.deepEqual(readdirSync(appData), ['Skylight'], '不残留备份目录');

  // 第二次启动：新目录已是真实数据，迁移必须跳过且不覆盖、不重复告警。
  const second = await runScenario(t, { root, appData, userDataDir: target, pinUserData: false });
  assert.deepEqual(second.warnings, []);
  assert.equal(second.targetAtStart, true);
  assert.equal(second.legacyAtStart, false);
  assert.equal(second.marker, 'OLD-LOCAL-STORAGE-MARKER');
  assert.equal(readFileSync(join(target, 'Preferences'), 'utf8'), '{"theme":"dark"}');
  assert.deepEqual(readdirSync(appData), ['Skylight']);
});

test('real Electron: 首次启动目标不存在时把 dsh-pane 整目录迁到 Skylight', { skip: !electronAvailable }, async (t) => {
  const root = workspace(t);
  const appData = join(root, 'appdata');
  const target = join(appData, 'Skylight');
  mkdirSync(appData, { recursive: true });
  const legacy = seedLegacy(appData);
  // Chromium profile 单独放临时目录；目标目录在进程启动时确实不存在。
  const chromiumProfile = join(root, 'chromium-profile');

  const first = await runScenario(t, { root, appData, userDataDir: chromiumProfile, pinUserData: true });
  assert.deepEqual(first.warnings, []);
  assert.equal(first.targetAtStart, false, '进程启动时目标目录不存在');
  assert.equal(first.legacyAtStart, true);
  assert.equal(first.marker, 'OLD-LOCAL-STORAGE-MARKER');
  assert.equal(first.userData.toLowerCase(), toElectronPath(target).toLowerCase());
  assert.equal(existsSync(join(target, 'Preferences')), true);
  assert.equal(existsSync(legacy), false);
  assert.deepEqual(readdirSync(appData), ['Skylight']);

  const second = await runScenario(t, { root, appData, userDataDir: chromiumProfile, pinUserData: true });
  assert.deepEqual(second.warnings, []);
  assert.equal(second.targetAtStart, true);
  assert.equal(second.legacyAtStart, false);
  assert.equal(second.marker, 'OLD-LOCAL-STORAGE-MARKER');
  assert.deepEqual(readdirSync(appData), ['Skylight']);
});

test('real Electron: 目标已有真实新数据时跳过迁移、只告警一次且两份数据都保留', { skip: !electronAvailable }, async (t) => {
  const root = workspace(t);
  const appData = join(root, 'appdata');
  const target = join(appData, 'Skylight');
  // 新名字下已经有真实用户数据（例如用户先跑过新版并留下了会话与偏好）。
  mkdirSync(join(target, 'Local Storage', 'leveldb'), { recursive: true });
  writeFileSync(join(target, 'Local Storage', 'leveldb', '000003.ldb'), 'NEW-LOCAL-STORAGE-MARKER');
  writeFileSync(join(target, 'Preferences'), '{"theme":"light"}');
  // 旧目录的真实数据用目标里不存在的顶层条目：删掉 if (!shell) 真数据保护后整目录换名
  // 会把 LegacyOnly 换进目标、新数据随备份一起被删——破坏结果不再与「同名碰撞跳过」同形，
  // 断言必红（评审 B1 的 M7a）。本场景的 Chromium profile 独立于目标，正常实现必然走
  // if (!shell) 分支，不会落入合并回退；M7b 只作为 M7a+M7b 叠加复核。
  const legacy = join(appData, 'dsh-pane');
  mkdirSync(join(legacy, 'LegacyOnly', 'leveldb'), { recursive: true });
  writeFileSync(join(legacy, 'LegacyOnly', 'leveldb', '000001.ldb'), 'OLD-LEGACY-ONLY-MARKER');
  mkdirSync(join(legacy, 'ShaderCache'), { recursive: true });
  writeFileSync(join(legacy, 'ShaderCache', 'index'), 'cache');

  // Chromium 的 userData 固定到独立临时 profile（--user-data-dir 与 setPath 双保险），
  // 迁移目标目录不被 Electron 占用：正常实现走 if (!shell) 的真数据跳过分支，而不是
  // 被占用后的合并碰撞分支（后者输出与真数据跳过相同，拦不住变异，见评审 B1）。
  const chromiumProfile = join(root, 'chromium-profile');
  mkdirSync(chromiumProfile, { recursive: true });
  const result = await runScenario(t, {
    root,
    appData,
    userDataDir: chromiumProfile,
    userDataOverride: chromiumProfile,
    markerName: '000003.ldb',
  });
  assert.deepEqual(result.fatal, undefined);
  assert.equal(result.warnings.length, 1, '真实新数据只告警一次');
  assert.match(result.warnings[0], /已存在且含用户数据/);
  assert.equal(result.targetAtStart, true);
  assert.equal(result.legacyAtStart, true);
  assert.equal(
    result.userData.toLowerCase(),
    toElectronPath(chromiumProfile).toLowerCase(),
    'Chromium 的 userData 在独立 profile，目标目录不被占用',
  );
  assert.equal(result.marker, 'NEW-LOCAL-STORAGE-MARKER', '目标 marker 原样不动');
  assert.equal(readFileSync(join(target, 'Preferences'), 'utf8'), '{"theme":"light"}', '目标偏好原样不动');
  assert.equal(
    readFileSync(join(legacy, 'LegacyOnly', 'leveldb', '000001.ldb'), 'utf8'),
    'OLD-LEGACY-ONLY-MARKER',
    'dsh-pane 旧数据仍在',
  );
  assert.equal(existsSync(join(target, 'LegacyOnly')), false, '旧条目没有被搬进目标');
  assert.deepEqual(readdirSync(appData).sort(), ['Skylight', 'dsh-pane'], '两份数据都保留，不产生备份残渣');
});
