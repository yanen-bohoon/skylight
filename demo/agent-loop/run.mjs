#!/usr/bin/env node
/**
 * `npm run demo:agent-loop` 的入口。
 *
 * 起一台**真实组合根**（`createMainHost` + `createHostServices`）但把串口传输层换成
 * `demo/agent-loop/rig.mjs` 的虚拟板；Host 的 HTTP `/health`、`/client/register`、
 * `/mcp`、`/rpc`、`/events` 全部是真的。演示进程自己读临时沙箱里的发现信息，不读真实
 * 用户目录、不打开真实串口、不启动 Skylight 桌面壳。
 *
 * 产物：
 *   - 默认 deliverables/U-无板AgentLoop演示-任务日志.html（自包含单文件）
 *   - 可选 --json <path>：稳定指纹 + 摘要（两次复跑对比用）
 */

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMainHost } from '../../app/main.mjs';
import { createHostServices } from '../../app/services.mjs';
import { createVirtualBoard } from './rig.mjs';
import { createPublicFace } from './public-face.mjs';
import { runStory } from './story.mjs';
import { renderHtml } from './report.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_OUT = resolve(HERE, '..', '..', 'deliverables', 'U-无板AgentLoop演示-任务日志.html');
const DEMO_PROJECT = 'demo-agent-loop';
const DEMO_AGENT = 'agent-loop-demo';

const delay = (ms) => new Promise((done) => {
  const timer = setTimeout(done, ms);
  timer.unref?.();
});

function log(line) {
  process.stdout.write(`${line}\n`);
}

function usage() {
  return `用法：npm run demo:agent-loop [-- 选项]

  --out <file>           HTML 产物路径（默认 deliverables/U-无板AgentLoop演示-任务日志.html）
  --json <file>          另写一份稳定摘要 + 指纹（自测两次复跑对比用）
  --sandbox <dir>        使用指定空目录作为临时沙箱（默认 os.tmpdir 下 mkdtemp；指定目录不自动删除）
  --keep-sandbox         保留默认临时沙箱，便于事后检查
  --help                 显示本帮助
`;
}

function parseArgs(argv) {
  const options = {
    out: DEFAULT_OUT,
    json: null,
    sandbox: null,
    keepSandbox: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const [flag, inline] = arg.includes('=') ? arg.split(/=(.*)/su, 2) : [arg, undefined];
    const valueOf = () => {
      if (inline !== undefined) return inline;
      index += 1;
      if (index >= argv.length) throw new Error(`${flag} 需要一个值`);
      return argv[index];
    };
    if (flag === '--help' || flag === '-h') options.help = true;
    else if (flag === '--out') options.out = resolve(valueOf());
    else if (flag === '--json') options.json = resolve(valueOf());
    else if (flag === '--sandbox') options.sandbox = resolve(valueOf());
    else if (flag === '--keep-sandbox') options.keepSandbox = true;
    else throw new Error(`未知参数：${arg}\n\n${usage()}`);
  }
  return options;
}

async function ensureEmptyDirectory(directory) {
  try {
    const entries = await readdir(directory);
    if (entries.length > 0) throw new Error(`沙箱目录不是空的：${directory}`);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
}

function isolationEnv(sandbox) {
  return {
    ...process.env,
    SKYLIGHT_HOME: sandbox,
    HOME: sandbox,
    USERPROFILE: sandbox,
    LOCALAPPDATA: join(sandbox, 'localappdata'),
    APPDATA: join(sandbox, 'appdata'),
    XDG_RUNTIME_DIR: join(sandbox, 'runtime'),
    XDG_CONFIG_HOME: join(sandbox, 'xdg-config'),
    XDG_DATA_HOME: join(sandbox, 'xdg-data'),
    TMPDIR: join(sandbox, 'tmp'),
    TEMP: join(sandbox, 'tmp'),
    TMP: join(sandbox, 'tmp'),
    IO_WORKBENCH_SHELL_SPAWN: 'never',
    // raw 证据是本演示的第八步；显式开启，避免外部环境的 DSH_SERIAL_RAW_ENABLED=0 让证据缺失。
    DSH_SERIAL_RAW_ENABLED: '1',
  };
}

function sessionFrame(events, type, sessionId) {
  return events.filter((frame) => frame.type === type
    && (frame.data?.session?.id === sessionId || frame.data?.id === sessionId));
}

function deriveFiveStates(events, sessionId, cleanup) {
  const defs = [
    ['opening', 'session.opening', 'serial_open / sessions.retry 受理（T1/T9）'],
    ['open', 'session.opened', '打开完成（T2）'],
    ['error', 'session.error', 'absenceTimeoutMs=1200 后 device/timeout（T5）'],
    ['closing', 'session.closing', 'serial_close 受理（T8/T10）'],
    ['closed', 'session.closed', '关闭完成（T10）'],
  ];
  return defs.map(([state, type, description]) => {
    const frames = sessionFrame(events, type, sessionId);
    const first = frames[0] ?? null;
    // 项目级 /events 在 session.closed 时拿不到帧：服务先移除注册表条目，随后
    // frameVisibleTo 按作用域查不到这条会话（K3 的既有过滤规则）。动作返回的
    // {closed:true} 仍是公开面证据，如实标注来源，不伪造事件帧。
    const closedByAction = state === 'closed' && cleanup.closed === true;
    return {
      state,
      observed: frames.length > 0 || closedByAction,
      evidence: {
        description: closedByAction && frames.length === 0
          ? 'serial_close 返回 closed:true；项目级 /events 未投递 session.closed（注册表移除后的作用域过滤）'
          : description,
        count: frames.length,
        frameSeq: first?.seq ?? null,
        at: first?.at ?? (closedByAction ? cleanup.closedAt ?? null : null),
        projectionState: first?.data?.session?.state ?? first?.data?.state ?? (closedByAction ? 'closed' : null),
        presence: first?.data?.session?.presence ?? first?.data?.presence ?? null,
        errorCode: first?.data?.error?.code ?? null,
        source: frames.length > 0 ? 'events:/events' : (closedByAction ? 'action:serial_close' : null),
      },
    };
  });
}

function deviceClasses() {
  return [
    {
      key: 'no-probe',
      label: '无探针',
      coverage: '已演（模拟）',
      evidence: '步骤①：ports=[]、serial_open 被拒；步骤④/⑦：虚拟板自报 probe=none。无真实探针枚举。',
    },
    {
      key: 'probe-only',
      label: '仅探针',
      coverage: '未覆盖',
      evidence: '演示没有探针端点；Host devices.*（批次 1A）是内部动作，公开 MCP/动作面不可达。',
    },
    {
      key: 'running',
      label: '真实运行',
      coverage: '模拟（未实机）',
      evidence: '步骤④/⑦读到 boot 日志与 ready；全部来自虚拟板，不是实机固件运行。',
    },
    {
      key: 'paused',
      label: '已暂停',
      coverage: '未覆盖',
      evidence: '未接调试器、未执行 halt/resume；CPU/目标状态未观测。',
    },
    {
      key: 'disconnected',
      label: '断线',
      coverage: '已演（注入）',
      evidence: '步骤⑥：presence offline@游标 + state error（device/timeout）；步骤⑦重插 COM9 后 retry/重识别。',
    },
  ];
}

function buildWatermarks(evidence) {
  return {
    accepted: {
      available: false,
      reason: '公开面没有归档队列 accepted 计数；2B F6 的持久化统计（getPersistenceStats）是 Host 内部方法，公开 MCP/动作面没有对应字段。',
    },
    persisted: {
      available: true,
      logNextOffsetBytes: evidence.logBytes.nextOffsetBytes,
      rawPersistedBytes: evidence.rawBytes.persistedBytes,
      note: 'logs.read 能读回的文件字节 + serial_raw_read 的 raw persistedBytes，是“写入已返回”的等价公开证据；不代表已 fsync。',
    },
    durable: {
      available: false,
      reason: '公开面没有 fsync/durable 确认；2B F6 的 lastDurableAt/durabilityLag/inFlightBytes 只在 Host 内部 getPersistenceStats，公开面不可得。',
    },
    raw: {
      streamBytes: evidence.rawBytes.streamBytes,
      persistedBytes: evidence.rawBytes.persistedBytes,
      lostBytes: evidence.rawBytes.lostBytes,
      lostChunks: evidence.rawBytes.lostChunks,
      gaps: evidence.rawBytes.gaps,
    },
    note: 'accepted/persisted/durable 是 Host 内部写入器口径。公开面只提供 raw 的 stream/persisted/lost 与 logs.read 的可读回字节，因此 accepted/durable 如实标为不可得；2B F6 只把真实水位暴露在 Host 内部 getPersistenceStats，未新增 MCP/动作字段。本次 raw 无丢失（lostBytes=0）。',
  };
}

function buildFingerprint({ steps, exchanges, events, evidence, fiveStates, setup, cleanup, rig, verification }) {
  const nonPoll = exchanges.filter((exchange) => exchange.poll !== true);
  const sessionEvents = events
    .filter((frame) => typeof frame.type === 'string' && frame.type.startsWith('session.'))
    .map((frame) => ({
      type: frame.type,
      id: frame.data?.session?.id ?? frame.data?.id ?? null,
      state: frame.data?.session?.state ?? frame.data?.state ?? null,
      presence: frame.data?.session?.presence ?? frame.data?.presence ?? null,
      errorCode: frame.data?.error?.code ?? null,
    }));
  return {
    schema: 'skylight-agent-loop-demo-fingerprint/1',
    toolNames: setup.tools,
    steps: steps.map((step) => ({ id: step.id, status: step.status })),
    exchanges: nonPoll.map((exchange) => ({
      channel: exchange.channel,
      target: exchange.target,
      ok: exchange.ok === true,
      expected: exchange.expected === true,
      code: exchange.errorCode ?? null,
    })),
    sessionEvents,
    fiveStates: fiveStates.map((entry) => ({ state: entry.state, observed: entry.observed })),
    session: {
      id: evidence.session.id,
      stableId: evidence.session.stableId,
      path: evidence.session.path,
      kind: evidence.session.kind,
      chip: evidence.session.chip,
      openedBy: evidence.session.openedBy,
      agent: evidence.session.agent,
    },
    presence: evidence.presence.map((event) => ({
      cursor: event.cursor,
      type: event.type,
      state: event.state,
      presence: event.presence,
      reason: event.reason,
    })),
    line: {
      nextCursor: evidence.line.nextCursor,
      totalLines: evidence.line.totalLines,
      lineCount: evidence.line.lineCount,
    },
    log: {
      eof: evidence.logBytes.eof,
      badLines: evidence.logBytes.badLines,
      lineCount: evidence.logBytes.lineCount,
    },
    raw: {
      byteLength: evidence.rawBytes.byteLength,
      sha256: evidence.rawBytes.sha256,
      nextOffset: evidence.rawBytes.nextOffset,
      streamBytes: evidence.rawBytes.streamBytes,
      persistedBytes: evidence.rawBytes.persistedBytes,
      lostBytes: evidence.rawBytes.lostBytes,
      lostChunks: evidence.rawBytes.lostChunks,
      pageCount: evidence.rawBytes.pageCount,
    },
    rig: {
      generation: rig.generation,
      bootCount: rig.bootCount,
      transportCount: rig.transportCount,
      writes: rig.writes.map((write) => write.text),
    },
    cleanupClosed: cleanup.closed === true,
    verification: verification.status,
  };
}

function stableHash(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function compactSummary(run) {
  return {
    schema: run.schema,
    generatedAt: run.generatedAt,
    item: run.item,
    host: run.host,
    project: run.project,
    steps: run.steps.map((step) => ({
      id: step.id,
      title: step.title,
      status: step.status,
      summary: step.summary,
      exchanges: step.exchangeIds.length,
    })),
    setup: run.setup,
    cleanup: run.cleanup,
    evidence: run.evidence,
    fiveStates: run.fiveStates,
    deviceClasses: run.deviceClasses,
    watermarks: run.watermarks,
    boundaries: run.boundaries,
    verification: run.verification,
    publicSurface: run.publicSurface,
    fingerprint: run.fingerprint,
    fingerprintSha256: run.fingerprintSha256,
    sandbox: run.sandbox,
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(usage());
    return;
  }

  const providedSandbox = options.sandbox !== null;
  const sandbox = providedSandbox
    ? options.sandbox
    : await mkdtemp(join(os.tmpdir(), 'skylight-agent-loop-'));
  await ensureEmptyDirectory(sandbox);
  const hostDir = join(sandbox, 'host');
  const dataDir = join(sandbox, 'data');
  const logsDir = join(sandbox, 'logs');
  for (const directory of [
    hostDir, dataDir, logsDir,
    join(sandbox, 'runtime'), join(sandbox, 'tmp'),
    join(sandbox, 'localappdata'), join(sandbox, 'appdata'),
    join(sandbox, 'xdg-config'), join(sandbox, 'xdg-data'),
  ]) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
  }
  const env = isolationEnv(sandbox);
  log('[demo] 无板 Agent Loop 演示');
  log(`[demo] 临时沙箱：${sandbox}（隔离 SKYLIGHT_HOME/HOME/USERPROFILE/LOCALAPPDATA）`);

  const rig = createVirtualBoard({ log });
  let host = null;
  let face = null;
  let story = null;
  let cleanup = { closed: false, closeExchangeId: null, eventSeqs: [], exchanges: [] };
  let failure = null;
  let setup = null;

  try {
    host = await createMainHost({
      shellMode: 'never',
      directory: hostDir,
      dataDir,
      logsDir,
      env,
      home: sandbox,
      platform: process.platform,
      // 演示不跑任何真实迁移、不写真实偏好、不碰真实用户目录。
      migrate: null,
      launcherMigration: null,
      storageMigration: null,
      // 入口进程自己就是“抢到锁”的那一个：不跑启动器 L3 的 spawn 竞争（那会再拉一个
      // 真实主机的入口进程）。演示只用独立临时目录与独立 HTTP 端口。
      acquire: async () => ({ ok: true, mode: 'spawn', pid: process.pid, takeover: false }),
      // 不绑定真实主机那条命名管道：HTTP 公开面仍是真实的；这样也不会和本机真实
      // Skylight 实例抢管道（演示目录、端口都独立）。
      listen: async ({ url }) => ({ url, close: async () => {} }),
      warn: (message) => log(`[host:warn] ${message}`),
      services: (optionsForServices) => createHostServices({
        ...optionsForServices,
        catalog: rig.catalog,
        transportFactory: rig.transportFactory,
      }),
    });
    if (host.state !== 'running') throw new Error(`Host 未进入 running：${host.state} ${JSON.stringify(host.acquireError ?? null)}`);
    if (typeof host.url !== 'string' || host.url === '') throw new Error('Host 没有 HTTP URL');
    log(`[host] running pid=${host.pid} url=${host.url} protocol=${host.protocol ?? '—'}`);

    face = createPublicFace({
      baseUrl: host.url,
      rootToken: host.token,
      projectKey: DEMO_PROJECT,
      agent: DEMO_AGENT,
      onLog: log,
    });

    const health = await face.health();
    if (health.ok !== true) throw new Error(`/health 失败：${JSON.stringify(health.response)}`);
    const register = await face.register();
    log(`[public] MCP 项目令牌已注册：clientId=${register.response.clientId} scope=${JSON.stringify(register.response.scope)}`);

    await face.openEvents();
    await face.waitForFrame((frame) => frame.type === 'sessions.reset', 3000);

    const initialize = await face.mcp('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'demo-agent-loop', version: '0.0.0' },
    });
    if (initialize.ok !== true) throw new Error(`initialize 失败：${JSON.stringify(initialize.response)}`);
    const initializeResult = initialize.response.result;
    const toolsExchange = await face.mcp('tools/list', {});
    if (toolsExchange.ok !== true) throw new Error(`tools/list 失败：${JSON.stringify(toolsExchange.response)}`);
    const tools = (toolsExchange.response.result.tools ?? []).map((tool) => tool.name);
    if (tools.length !== 12) throw new Error(`tools/list 应返回 12 个工具，实际 ${tools.length}`);

    setup = {
      exchangeIds: face.exchanges.map((exchange) => exchange.id),
      serverInfo: initializeResult.serverInfo,
      protocolVersion: initializeResult.protocolVersion,
      instructionsLength: typeof initializeResult.instructions === 'string' ? initializeResult.instructions.length : 0,
      tools,
      health: health.response,
      register: {
        clientId: register.response.clientId,
        scope: register.response.scope,
        kind: 'mcp',
        agent: DEMO_AGENT,
      },
    };
    log(`[mcp] ${initializeResult.serverInfo.name} ${initializeResult.serverInfo.version} · tools=${tools.length} · protocol=${initializeResult.protocolVersion}`);

    story = await runStory({ face, rig, projectKey: DEMO_PROJECT, log });
    log(`\n[demo] 故事完成：${story.steps.filter((step) => step.status === 'succeeded').length}/${story.steps.length} 步`);

    // 收尾（非故事步骤）：用公开 MCP 关闭会话，让五态里的 closing/closed 也有真实事件。
    const cleanupStart = face.exchanges.length;
    const cleanupEvents = face.events.length;
    if (typeof story.sessionId === 'string') {
      const closeExchange = await face.callTool('serial_close', {
        project: DEMO_PROJECT,
        sessionId: story.sessionId,
      });
      if (closeExchange.ok === true && closeExchange.toolPayload?.closed === true) {
        const closedFrame = await face.waitForFrame(
          (frame) => frame.type === 'session.closed' && frame.data?.id === story.sessionId,
          3000,
        );
        cleanup = {
          closed: true,
          closedFrameObserved: closedFrame !== null,
          closedAt: Date.now(),
          closeExchangeId: closeExchange.id,
          eventSeqs: face.events.slice(cleanupEvents).map((frame) => frame.seq).filter(Number.isInteger),
          exchanges: face.exchanges.slice(cleanupStart).map((exchange) => exchange.id),
        };
      }
    }
    await delay(50);
  } catch (error) {
    failure = error;
  } finally {
    if (face !== null) {
      try {
        await face.closeEvents();
      } catch (error) {
        log(`[demo] 关闭 /events 失败：${error?.message ?? error}`);
      }
    }
    if (host !== null) {
      try {
        await host.dispose();
        log('[host] disposed');
      } catch (error) {
        log(`[demo] Host 收尾失败：${error?.message ?? error}`);
      }
    }
  }

  if (failure !== null) {
    log(`\n[demo] 失败：${failure?.stack ?? failure?.message ?? failure}`);
    log(`[demo] 沙箱保留以便排查：${sandbox}`);
    process.exitCode = 1;
    return;
  }

  if (!cleanup.closed) {
    log('[demo] 警告：收尾时 serial_close 没有返回 closed:true；报告会如实显示。');
  } else if (cleanup.closedFrameObserved !== true) {
    log('[demo] 说明：serial_close 返回 closed:true；项目级 /events 未投递 session.closed（注册表移除后的作用域过滤），报告如实标注。');
  }

  const fiveStates = deriveFiveStates(face.events, story.sessionId, cleanup);
  const evidence = story.evidence;
  const rigSnapshot = rig.describe();
  const boundaries = [
    {
      topic: 'ports.list 的 inUse',
      detail: '动作按内部状态名（connected/connecting/flashing/resuming）判 inUse，而公开会话投影给的是 open；本演示中打开着的 COM9 仍报 inUse=false。',
      impact: '未修改生产代码；报告不把 inUse 当在线证据，在线只认 state/presence、presence 事件与 boot 代次。',
    },
    {
      topic: '会话投影不暴露 chip',
      detail: '端口目录（ports.list）带 chip=ST-Link VCP（演示），但公开会话投影只有 kind，没有 chip。',
      impact: '报告把 chip 标为端口目录线索，不把它说成会话投影字段。',
    },
    {
      topic: '串口 TX 行来源',
      detail: '既有 serial.write 动作把 TX 行记为 source=human（动作层没有把 agent 写路径标进日志行）。',
      impact: 'Agent 身份仍由令牌记录与会话投影 openedBy/agent 证明；报告如实标注，不篡改日志行。',
    },
    {
      topic: '项目级 /events 的 session.closed',
      detail: '关闭时服务先移除注册表条目，frameVisibleTo 再按作用域查不到这条会话，项目级订阅者收不到 session.closed 帧。',
      impact: 'closed 由公开动作 serial_close 返回 {closed:true} 证明；closing 帧仍然可见，报告标注来源差异。',
    },
    {
      topic: '动作级进度',
      detail: '公开 MCP/动作面没有 actionId/phase/progress/waitingReason 字段（批次 1A Action 信封只在 Host 内部）。',
      impact: '报告不伪造百分比；等待原因只引用 serial_wait 的 presence 事件与离线超时文案。',
    },
    {
      topic: '数据水位',
      detail: 'accepted/durable 是 Host 内部写入器计数，公开面没有读取入口；raw 只公开 stream/persisted/lost。',
      impact: 'accepted/durable 如实标为不可得；persisted 只用 logs.read 可读回字节与 raw persistedBytes 作等价证据。',
    },
    {
      topic: '2B F6 持久化水位',
      detail: 'main 174b45f 在 SerialSession.getPersistenceStats() 增加 configuredFsyncInterval/lastDurableAt/durabilityLag/inFlightBytes，但公开 MCP/动作面没有暴露这些字段，也没有新增动作。',
      impact: '演示不绕过公开面读内部统计；accepted/durable 仍标为不可得，持久化水位只在自测记录里说明“内部可得、公开面不可得”。',
    },
  ];
  const run = {
    schema: 'skylight-agent-loop-demo/1',
    generatedAt: new Date().toISOString(),
    item: 'item 101',
    title: '无板 Agent Loop 剧场',
    sandbox: { root: sandbox, isolated: true },
    host: {
      pid: host.pid,
      startedAt: host.startedAt,
      version: setup.health?.version ?? null,
      protocol: host.protocol ?? setup.health?.protocol ?? null,
      url: host.url,
      state: 'stopped',
      health: setup.health,
    },
    project: {
      key: DEMO_PROJECT,
      agent: DEMO_AGENT,
      alias: rigSnapshot.alias,
      stableId: rigSnapshot.stableId,
      sessionId: story.sessionId,
    },
    setup,
    steps: story.steps,
    exchanges: face.exchanges,
    events: face.events,
    cleanup,
    fiveStates,
    deviceClasses: deviceClasses(),
    watermarks: buildWatermarks(evidence),
    boundaries,
    verification: story.verification,
    evidence,
    rig: rigSnapshot,
    publicSurface: face.summary(),
  };
  run.fingerprint = buildFingerprint({
    steps: run.steps,
    exchanges: run.exchanges,
    events: run.events,
    evidence: run.evidence,
    fiveStates: run.fiveStates,
    setup: run.setup,
    cleanup: run.cleanup,
    rig: run.rig,
    verification: run.verification,
  });
  run.fingerprintSha256 = stableHash(run.fingerprint);

  await mkdir(dirname(options.out), { recursive: true });
  await writeFile(options.out, renderHtml(run), 'utf8');
  log(`\n[demo] HTML：${options.out}`);
  if (options.json !== null) {
    await mkdir(dirname(options.json), { recursive: true });
    await writeFile(options.json, `${JSON.stringify(compactSummary(run), null, 2)}\n`, 'utf8');
    log(`[demo] JSON：${options.json}`);
  }
  log(`[demo] fingerprint=${run.fingerprintSha256}`);
  log(`[demo] 公开面：${JSON.stringify(run.publicSurface.byChannel)} · events=${run.publicSurface.eventFrames} · failures=${run.publicSurface.failures.length}（预期 ${run.publicSurface.failures.filter((item) => item.expected).length}）`);
  log(`[demo] 会话 ${story.sessionId} · 五态 ${run.fiveStates.map((entry) => `${entry.state}:${entry.observed ? '✓' : '—'}`).join(' ')}`);
  log(`[demo] 证据：line.nextCursor=${evidence.line.nextCursor} · log.nextOffsetBytes=${evidence.logBytes.nextOffsetBytes} · raw.nextOffset=${evidence.rawBytes.nextOffset} · raw.sha256=${evidence.rawBytes.sha256.slice(0, 16)}…`);

  if (!providedSandbox && options.keepSandbox !== true) {
    await rm(sandbox, { recursive: true, force: true });
    log('[demo] 临时沙箱已清理');
  } else {
    log(`[demo] 沙箱保留：${sandbox}`);
  }
}

await main().catch((error) => {
  process.stderr.write(`${error?.stack ?? error?.message ?? error}\n`);
  process.exitCode = 1;
});
