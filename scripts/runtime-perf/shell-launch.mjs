// 只做路径隔离的 Electron 加载器：真实入口仍是快照里的 shell/main.mjs。
//
// 与 dd57482:scripts/runtime-main-baseline/shell-launch.mjs 的差异（仅夹具适配）：
// 1. 启动时断言快照 label/commit/tree/archive，并记录实际导入入口的 URL 与 SHA256；
// 2. 观察文件增加 execPath/argv/appPath、入口与 client.js 哈希，供运行轮次做版本归属；
// 3. 不注入前端、不增加 Chromium 性能开关。
import { app } from 'electron';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
const source = resolve(process.env.RETEST_SNAPSHOT_ROOT ?? process.env.BASELINE_SOURCE_ROOT);
const marker = JSON.parse(readFileSync(join(source, '.baseline-source.json'), 'utf8'));
assert.equal(marker.label, process.env.RETEST_EXPECT_LABEL, 'snapshot label mismatch');
assert.equal(marker.commit, process.env.RETEST_EXPECT_COMMIT, 'snapshot commit mismatch');
assert.equal(marker.tree, process.env.RETEST_EXPECT_TREE, 'snapshot tree mismatch');
assert.equal(marker.archiveSha256, process.env.RETEST_EXPECT_ARCHIVE_SHA256, 'snapshot archive mismatch');

const entryPath = join(source, 'shell/main.mjs');
const entrySha256 = sha256(readFileSync(entryPath));
const clientSha256 = sha256(readFileSync(join(source, 'client.js')));
const windowSha256 = sha256(readFileSync(join(source, 'shell/window.html')));
const markerEntry = marker.attributionFiles.find(row => row.path === 'shell/main.mjs');
const markerClient = marker.attributionFiles.find(row => row.path === 'client.js');
assert.equal(entrySha256, markerEntry?.sha256, 'shell entry hash mismatch');
assert.equal(clientSha256, markerClient?.sha256, 'client.js hash mismatch');

const home = resolve(process.env.SKYLIGHT_HOME);
assert.ok(/skylight-retest-round-/.test(home), `SKYLIGHT_HOME must be per-round temp: ${home}`);
const appData = join(home, 'roaming');
const userData = join(home, 'ud');
mkdirSync(appData, { recursive: true });
mkdirSync(userData, { recursive: true });
// USERPROFILE/APPDATA 环境变量不足以证明 Electron Known Folder 隔离，必须在导入入口前
// 显式设置 appData/userData。
app.setPath('appData', appData);
app.setPath('userData', userData);

const entryUrl = pathToFileURL(entryPath).href;
app.whenReady().then(() => writeFileSync(join(home, 'shell-baseline-observation.json'), JSON.stringify({
  pid: process.pid,
  versions: process.versions,
  appData: app.getPath('appData'),
  userData: app.getPath('userData'),
  appPath: app.getAppPath(),
  execPath: process.execPath,
  argv: process.argv,
  cwd: process.cwd(),
  source,
  marker: {
    label: marker.label,
    commit: marker.commit,
    tree: marker.tree,
    archiveSha256: marker.archiveSha256,
  },
  loaded: {
    entryUrl,
    entryPath,
    entrySha256,
    clientSha256,
    windowSha256,
  },
  writeAt: new Date().toISOString(),
})));
await import(entryUrl);
