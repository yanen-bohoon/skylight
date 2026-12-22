// 日志视口验证的 Host fixture：从 runtime-perf/fixture.mjs 派生，Host/服务装配保持快照源码。
//
// 相对原 fixture 只多三件事：
// 1. 支持可写快照副本上的 overscan 变体（variant.json 声明 modifiedPaths/afterSha256），
//    其余归属文件仍必须与 f1630e0 快照标记逐字节一致；
// 2. 输入行支持 varied 与 repeat 两种样式，字节数/行列数保持一致，用于字形对照；
// 3. SKYLIGHT_HOME 断言为日志视口验证的临时目录前缀。
import { pathToFileURL } from 'node:url';
import { join, resolve } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { loadConfig, inputLine } from '../runtime-perf/common.mjs';

const configPath = process.env.RETEST_CONFIG_PATH;
assert.ok(typeof configPath === 'string' && configPath !== '', 'RETEST_CONFIG_PATH required');
const { config } = loadConfig(configPath);
const LINE_BYTES = config.input.lineBytes;
const LINE_ENDING = config.input.lineEnding;
const LINE_STYLE = config.input.lineStyle === 'repeat' ? 'repeat' : 'varied';
const REPEAT_CHAR = typeof config.input.repeatChar === 'string' && config.input.repeatChar !== '' ? config.input.repeatChar : 'A';
if (LINE_STYLE === 'repeat') {
  assert.equal([...REPEAT_CHAR].length, 1, 'repeatChar must be exactly one character');
  assert.equal(Buffer.byteLength(REPEAT_CHAR), 1, 'repeatChar must be single-byte ASCII');
}
const lineFor = id => {
  const line = LINE_STYLE === 'repeat'
    ? `${REPEAT_CHAR.repeat(LINE_BYTES - Buffer.byteLength(LINE_ENDING))}${LINE_ENDING}`
    : inputLine(config, id);
  assert.equal(Buffer.byteLength(line), LINE_BYTES, `input line ${id} is not ${LINE_BYTES} bytes`);
  return line;
};

const source = resolve(process.env.RETEST_SNAPSHOT_ROOT ?? process.env.BASELINE_SOURCE_ROOT);
const expected = {
  label: process.env.RETEST_EXPECT_LABEL,
  commit: process.env.RETEST_EXPECT_COMMIT,
  tree: process.env.RETEST_EXPECT_TREE,
  archiveSha256: process.env.RETEST_EXPECT_ARCHIVE_SHA256,
};
const marker = JSON.parse(readFileSync(join(source, '.baseline-source.json'), 'utf8'));
const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');

assert.equal(marker.schema, 'skylight-runtime-retest/1');
assert.equal(marker.label, expected.label, 'snapshot label mismatch');
assert.equal(marker.commit, expected.commit, 'snapshot commit mismatch');
assert.equal(marker.tree, expected.tree, 'snapshot tree mismatch');
assert.equal(marker.archiveSha256, expected.archiveSha256, 'snapshot archive mismatch');

// 变体只允许改 client.js；其余归属文件仍与快照标记一致。
const variantPath = join(source, 'variant.json');
const variant = existsSync(variantPath) ? JSON.parse(readFileSync(variantPath, 'utf8')) : null;
const modifiedPaths = Array.isArray(variant?.modifiedPaths) ? variant.modifiedPaths : [];
if (variant !== null) {
  assert.equal(variant.sourceCommit, marker.commit, 'variant sourceCommit mismatch');
  assert.equal(variant.sourceTree, marker.tree, 'variant sourceTree mismatch');
  assert.equal(variant.sourceArchiveSha256, marker.archiveSha256, 'variant sourceArchiveSha256 mismatch');
}
const expectedHashes = new Map();
for (const row of marker.attributionFiles) {
  if (modifiedPaths.includes(row.path)) {
    const file = variant?.files?.[row.path];
    assert.ok(file !== null && typeof file === 'object' && typeof file.afterSha256 === 'string',
      `variant missing modified file hash: ${row.path}`);
    expectedHashes.set(row.path, file.afterSha256);
  } else {
    expectedHashes.set(row.path, row.sha256);
  }
}

// 实际加载路径 = 下面 load() 使用的路径；导入前先核对磁盘字节与快照/变体声明一致。
const loadedHashes = marker.attributionFiles.map(row => {
  const actual = sha256(readFileSync(join(source, row.path)));
  assert.equal(actual, expectedHashes.get(row.path), `source file changed since snapshot: ${row.path}`);
  return { path: row.path, sha256: actual };
});
const resolvedUrls = {};
const load = path => {
  const url = pathToFileURL(join(source, path)).href;
  resolvedUrls[path] = url;
  return import(url);
};
const [{ createMainHost }, { createHostServices }, { SerialSession }, { GLOBAL_SCOPE }, { resolveHostDirectory }] = await Promise.all([
  load('app/main.mjs'), load('app/services.mjs'), load('host/serial-session.js'), load('host/project-scope.js'), load('app/announce.mjs'),
]);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// 仅验收夹具兼容：旧源码快照可能调用 pauseReading/resumeReading 驱动队列；
// 新 Host 不再调用它们，paused 保持 false、pending 保持空，stats 口径不变。
class Device {
  opened = false;
  paused = false;
  pending = [];
  delivered = 0;
  async open() { this.opened = true; }
  async close() { this.opened = false; }
  onData(fn) { this.data = fn; return () => { this.data = null; }; }
  onError() { return () => {}; }
  onClose() { return () => {}; }
  async write(b) { return { bytesWritten: b.length }; }
  async setSignals() {}
  pauseReading() { this.paused = true; return true; }
  resumeReading() { this.paused = false; for (const b of this.pending.splice(0)) this.feed(b); return true; }
  feed(b) { if (this.paused) this.pending.push(b); else if (this.opened) { this.delivered += b.length; this.data?.(b); } }
}

const home = process.env.SKYLIGHT_HOME;
assert.equal(typeof home, 'string');
assert.ok(home.length > 0, 'SKYLIGHT_HOME required');
assert.ok(/skylight-log-viewport-round-/.test(home), `SKYLIGHT_HOME must be a log-viewport temp dir: ${home}`);
let device;
const host = await createMainHost({
  env: process.env,
  home,
  directory: resolveHostDirectory(),
  dataDir: join(home, 'ssh'),
  logsDir: join(home, 'logs'),
  launcherMigration: null,
  storageMigration: null,
  acquire: async () => ({ ok: true, mode: 'benchmark-isolated' }),
  services(options) {
    const services = createHostServices({ ...options, catalog: { list: async () => [] } });
    // 唯一串口传输注入点：真实 SerialSession 与其余服务保持快照源码。
    services.sessions.createSession = sessionOptions => new SerialSession({
      ...sessionOptions,
      transportFactory: () => (device = new Device()),
    });
    return services;
  },
  warn: () => {},
});
assert.equal(host.state, 'running');
const hostUrl = new URL(host.url);
process.send({
  ready: true,
  url: host.url,
  token: host.token,
  pid: process.pid,
  port: Number(hostUrl.port),
  protocol: host.protocol,
  versions: process.versions,
  execPath: process.execPath,
  argv: process.argv,
  cwd: process.cwd(),
  home,
  source,
  config: { path: configPath, name: config.name, input: config.input },
  version: {
    markerLabel: marker.label,
    commit: marker.commit,
    tree: marker.tree,
    archiveSha256: marker.archiveSha256,
    packageVersion: marker.attributionFiles.find(row => row.path === 'package.json')?.sha256 ?? null,
    variant: variant === null ? null : { label: variant.label, kind: variant.kind ?? null, modifiedPaths, files: variant.files ?? null },
  },
  loadedHashes,
  resolvedUrls,
});

function sessionOf() {
  const listed = host.services.sessions.listSessions({ scope: GLOBAL_SCOPE })[0];
  return listed === undefined ? null : host.services.sessions.getSession(listed.id, { scope: GLOBAL_SCOPE });
}
function statsOf(session) {
  return {
    sessionId: session.id,
    state: typeof session.getState === 'function' ? session.getState() : null,
    info: typeof session.getInfo === 'function' ? session.getInfo() : null,
    stats: session.getStats(),
    persistence: session.getPersistenceStats(),
    raw: session.getRawStatus(),
    at: Date.now(),
  };
}

process.on('message', async ({ id, command, count = 0, first = 0, delay = 0 }) => {
  try {
    let value;
    if (command === 'feed') {
      const deliveredBefore = device.delivered;
      const startedAt = Date.now();
      const sentAt = [];
      for (let i = 0; i < count; i++) {
        sentAt.push(Date.now());
        device.feed(Buffer.from(lineFor(first + i)));
        if (delay) await sleep(delay);
      }
      const endedAt = Date.now();
      value = {
        deliveredBytes: device.delivered - deliveredBefore,
        deliveredBytesTotal: device.delivered,
        queuedChunks: device.pending.length,
        sentAt,
        startedAt,
        endedAt,
        injectedLines: count,
        injectedBytes: count * LINE_BYTES,
        lineStyle: LINE_STYLE,
      };
    } else if (command === 'flash') {
      const startedAt = Date.now();
      const stateNow = () => {
        try {
          const session = sessionOf();
          return session !== null && typeof session.getState === 'function' ? session.getState() : null;
        } catch { return null; }
      };
      process.send({ event: 'flash-state', phase: 'before', at: Date.now(), state: stateNow() });
      value = await host.services.sessions.withFlashSuspended('benchmark-simulation', async flash => {
        const outputs = [];
        const stepMs = config.flash?.progressStepMs ?? 20;
        for (let percent = 0; percent <= 100; percent += 10) {
          const text = `SIMULATED ${percent}%\n`;
          outputs.push(text);
          flash.output(text);
          if (percent % 50 === 0) {
            process.send({ event: 'flash-state', phase: 'suspended', percent, at: Date.now(), state: stateNow() });
          }
          await sleep(stepMs);
        }
        return { ok: true, simulated: true, outputs };
      }, { scope: GLOBAL_SCOPE });
      process.send({ event: 'flash-state', phase: 'after', at: Date.now(), state: stateNow() });
      value.startedAt = startedAt;
      value.endedAt = Date.now();
    } else if (command === 'archive') {
      const session = sessionOf();
      // 分页读真实归档，不假设一页容纳全部行。
      const chunks = [];
      let offset = 0;
      let badLines = 0;
      for (;;) {
        const page = await host.services.logs.archive.read({
          projectKey: 'baseline-main', sessionId: session.id, maxBytes: 1048576, offsetBytes: offset,
        });
        chunks.push(Buffer.from(page.bytes, 'base64'));
        badLines += page.badLines;
        offset = page.nextOffsetBytes;
        if (page.eof) break;
      }
      const bytes = Buffer.concat(chunks);
      value = { bytes: bytes.toString('base64'), sha256: sha256(bytes), badLines, eof: true, sessionId: session.id };
    } else if (command === 'stats') {
      value = {
        ...statsOf(sessionOf()),
        device: device === undefined
          ? null
          : { deliveredBytes: device.delivered, queuedChunks: device.pending.length, paused: device.paused, opened: device.opened },
      };
    } else if (command === 'stop') {
      const session = sessionOf();
      const before = session === null ? null : statsOf(session);
      const disposeStartedAt = Date.now();
      await host.dispose();
      let after = null;
      try {
        after = session === null ? null : {
          state: typeof session.getState === 'function' ? session.getState() : null,
          stats: session.getStats(),
          persistence: session.getPersistenceStats(),
          raw: session.getRawStatus(),
        };
      } catch (error) {
        after = { error: error.message };
      }
      value = { before, after, disposeStartedAt, disposedAt: Date.now() };
      process.send({ id, value });
      process.exit(0);
    } else {
      throw Error('Unknown benchmark command');
    }
    process.send({ id, value });
  } catch (error) {
    process.send({ id, error: error.message });
  }
});
