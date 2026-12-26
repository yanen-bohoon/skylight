import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Buffer } from 'node:buffer';

import { ChannelArchiveWriter } from '../host/log-archive.js';
import { attachLogPersister } from '../host/log-persister.js';
import { SerialSession } from '../host/serial-session.js';
import { DeviceTimelineStore, TIMELINE_EVENT_KINDS } from '../host/device-timeline.js';
import { DeviceEvidenceService } from '../host/device-evidence.js';
import { EVENT_KINDS, createChannelEvidenceRef, evidenceRefProblem } from '../host/devsession-contract.js';
import { FlashRecordStore } from '../host/flash-records.js';
import { HostAuditLog, HOST_AUDIT_ACTIONS } from '../host/host-audit.js';
import { ACTION_NAMES } from '../host/protocol.js';
import * as protocol from '../host/protocol.js';
import { resolveScope, GLOBAL_SCOPE } from '../host/project-scope.js';
import { recordGuardBlock } from '../host/ssh-guard-audit.js';
import { createActionDispatcher } from '../host/actions.js';
import { ClientRegistry } from '../host/client-registry.js';
import { createHostServer } from '../host/host-server.js';

const PROJECT = 'proj-g5-evidence';
const SCOPE = resolveScope({ level: 'project', projectKey: PROJECT });
const BOARD_ID = 'board-g5-confirmed-01';
const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class MemDocumentStore {
  constructor(initial = undefined) {
    this.value = initial;
    this.writes = 0;
  }
  async read() { return this.value === undefined ? undefined : structuredClone(this.value); }
  async write(value) { this.writes += 1; this.value = structuredClone(value); }
}

class MemoryTransport {
  constructor() { this.dataListener = null; this.closeListener = null; this.errorListener = null; this.opened = false; }
  async open() { this.opened = true; }
  async close() { this.opened = false; this.closeListener?.(); }
  onData(listener) { this.dataListener = listener; return () => { this.dataListener = null; }; }
  onError(listener) { this.errorListener = listener; return () => { this.errorListener = null; }; }
  onClose(listener) { this.closeListener = listener; return () => { this.closeListener = null; }; }
  async write() {}
  emitBytes(text) { this.dataListener?.(Buffer.from(text, 'utf8')); }
}

function treeSnapshot(root) {
  const out = new Map();
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const target = join(dir, name);
      const st = statSync(target);
      if (st.isDirectory()) walk(target);
      else out.set(target, `${st.size}:${st.mtimeMs}`);
    }
  };
  walk(root);
  return out;
}

/** 真实串口归档（含 raw）+ 真实会话 + ChannelArchiveWriter。 */
async function attachArchivedChannel(archive, {
  sessionId, channelId, source = 'serial', targetDeviceId = null, executionHostId = null, devSessionId = null,
  generation = 1,
}) {
  const transport = new MemoryTransport();
  const session = new SerialSession({ id: sessionId, path: source === 'ssh' ? 'ssh-host' : 'COM21', baudRate: 115200, transport });
  await attachLogPersister({
    archive,
    session,
    sessionId,
    projectKey: PROJECT,
    path: source === 'ssh' ? 'build-host.internal' : 'COM21',
    baudRate: 115200,
    createdAt: Date.now(),
    kind: source === 'ssh' ? 'ssh' : 'serial',
    source,
    channelId,
    generation,
    devSessionId,
    targetDeviceId,
  });
  await session.open();
  return { transport, session, channelId, targetDeviceId, executionHostId, source, sessionId };
}

function refsForWriter(writer, meta, count = 2) {
  const refs = [];
  for (let cursor = 1; cursor <= count; cursor += 1) {
    const rec = writer.recordOfLine(cursor);
    if (!rec) continue;
    refs.push(createChannelEvidenceRef({
      kind: 'log',
      archiveId: meta.archiveId,
      channelId: meta.channelId,
      sessionId: meta.sessionId,
      source: meta.source,
      projectKey: PROJECT,
      devSessionId: meta.workspaceId,
      ...meta.targetDeviceId ? { targetDeviceId: meta.targetDeviceId } : {},
      ...meta.executionHostId ? { executionHostId: meta.executionHostId } : {},
      generation: 1,
      lineCursor: rec.lineCursor ?? cursor,
      offsetBytes: rec.offsetBytes,
      length: rec.length,
      sha256: rec.sha256,
      at: Date.now(),
    }));
  }
  return refs;
}

test('G5 §3.2 派生 kind 不入库；FlashRecord/HostAudit 唯一写入面与字段白名单拒绝越权', async () => {
  assert.equal(TIMELINE_EVENT_KINDS.includes('boot-cycle'), false);
  assert.equal(TIMELINE_EVENT_KINDS.includes('deep-sleep'), false);
  assert.equal(EVENT_KINDS.includes('boot-cycle'), false);
  assert.equal(EVENT_KINDS.includes('deep-sleep'), false);

  const timelineDocs = new MemDocumentStore();
  const timeline = new DeviceTimelineStore({ documentStore: timelineDocs });
  await assert.rejects(timeline.append(PROJECT, BOARD_ID, { kind: 'boot-cycle', at: new Date().toISOString() }), /kind/);
  await assert.rejects(timeline.append(PROJECT, BOARD_ID, { kind: 'deep-sleep', at: new Date().toISOString() }), /kind/);
  assert.equal(timelineDocs.writes, 0, '派生 kind 被拒绝时零写盘');

  const dir = mkdtempSync(join(tmpdir(), 'g5-writers-'));
  try {
    const flashStore = new FlashRecordStore({ documentStore: new MemDocumentStore() });
    const audit = new HostAuditLog({ documentStore: new MemDocumentStore(), now: () => Date.now() });
    const evidence = new DeviceEvidenceService({ timeline, flashRecords: flashStore, now: () => Date.now() });

    // FlashRecordStore 只经自身 append；DeviceEvidenceService 只经 recordFlashResult 提交 flash 事实。
    await flashStore.append({
      flashId: 'flash-g5-1', sessionId: 'sess-flash', projectKey: PROJECT,
      deviceKey: { projectKey: PROJECT, deviceId: BOARD_ID },
      startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
      firmware: { format: 'bin', imageSha256: 'b'.repeat(64) },
      executed: true, exitCode: 0, verification: 'passed', outcome: 'succeeded',
    });
    const flashEvent = await evidence.recordFlashResult({
      scope: SCOPE,
      record: {
        flashId: 'flash-g5-1', sessionId: 'sess-flash', outcome: 'succeeded', verification: 'passed', executed: true,
        finishedAt: new Date().toISOString(),
        firmware: { format: 'bin', imageSha256: 'b'.repeat(64) },
        deviceKey: { projectKey: PROJECT, deviceId: BOARD_ID },
      },
    });
    assert.equal(flashEvent.kind, 'flash');

    // Audit 拒绝 ssh/* 动作（归 ssh-audit.json），且只收白名单 details 与单形状 evidenceRef。
    assert.ok(HOST_AUDIT_ACTIONS.includes(ACTION_NAMES.SERIAL[4]));
    await assert.rejects(audit.record({
      client: { kind: 'mcp', pid: 1 }, sessionId: 's', sessionType: 'ssh', project: PROJECT,
      action: 'ssh/open', outcome: 'succeeded',
    }), /ssh-audit\.json/);
    const ref = createChannelEvidenceRef({
      kind: 'raw', sessionId: 's', channelId: 's:serial', source: 'serial', projectKey: PROJECT,
      byteOffset: 0, length: 0, sha256: sha256(Buffer.alloc(0)), at: Date.now(),
    });
    const row = await audit.record({
      client: { kind: 'mcp', pid: 1 }, sessionId: 's', sessionType: 'serial', project: PROJECT,
      action: ACTION_NAMES.SERIAL[4], outcome: 'succeeded',
      details: { flashId: 'flash-g5-1', rawBytes: 'SECRET', evidenceRefs: [ref, { kind: 'path', path: '/tmp/x' }] },
    });
    assert.deepEqual(Object.keys(row.details).sort(), ['evidenceRefs', 'flashId']);
    assert.equal(row.details.evidenceRefs[0].kind, 'raw');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('G5 §3.5 错误 ELF、时钟漂移、数据丢失在只读 report 可识别；回放/查询纯读不写盘', async () => {
  const root = mkdtempSync(join(tmpdir(), 'g5-evidence-'));
  const archive = new ChannelArchiveWriter({
    directory: join(root, 'logs'), rawEnabled: true, rawMaxBytesPerSession: 16,
    fsyncIntervalMs: 60000, rawFsyncIntervalMs: 60000, compressOnClose: false, now: () => Date.now(),
  });
  try {
    const ch = await attachArchivedChannel(archive, { sessionId: 'sess-ev-1', channelId: 'sess-ev-1:serial', targetDeviceId: BOARD_ID });
    // 前 16 字节入 raw，后续字节进 raw lost/gap；行日志仍完整落盘。
    ch.transport.emitBytes('ESP-ROM:esp32s3-20210327\r\n0123456789ABCDEFoverflow-line\r\n');
    await ch.session.flushArchive?.();
    await sleep(120);
    const writer = archive.writers?.get?.('sess-ev-1') ?? null;
    void writer;

    const timelineDocs = new MemDocumentStore();
    const flashDocs = new MemDocumentStore();
    const timeline = new DeviceTimelineStore({ documentStore: timelineDocs });
    const flashStore = new FlashRecordStore({ documentStore: flashDocs });
    let clock = Date.now();
    const evidence = new DeviceEvidenceService({
      timeline, flashRecords: flashStore, archive, clockDriftThresholdMs: 1000, now: () => clock,
    });

    // 行事件直接用已落盘的 log ref；ref.at 比事实事件晚 10s → clock-drift。
    const index = await archive.rebuildIndex({ projectKey: PROJECT, sessionId: 'sess-ev-1', maxEntries: 5 });
    assert.ok(index.lines.entries.length >= 1, '行日志已落盘');
    const first = index.lines.entries[0];
    const driftRef = createChannelEvidenceRef({
      kind: 'log', archiveId: first.archiveId ?? index.meta?.archiveId ?? (await archive.readSessionMeta({ projectKey: PROJECT, sessionId: 'sess-ev-1' })).meta.archiveId,
      channelId: 'sess-ev-1:serial', sessionId: 'sess-ev-1', source: 'serial', projectKey: PROJECT,
      lineCursor: first.lineCursor, offsetBytes: first.offsetBytes, length: first.length, sha256: first.sha256,
      at: clock + 10_000,
    });
    await timeline.append(PROJECT, BOARD_ID, { kind: 'online', at: clock, sessionId: 'sess-ev-1', evidenceRefs: [driftRef] });

    // raw 截断后的 raw ref（range 覆盖丢失字节 → logs/evidence-gap），通过 flash 记录挂进报告。
    const meta = (await archive.readSessionMeta({ projectKey: PROJECT, sessionId: 'sess-ev-1' })).meta;
    const rawRef = createChannelEvidenceRef({
      kind: 'raw', archiveId: meta.archiveId, channelId: meta.channelId, sessionId: meta.sessionId, source: 'serial',
      projectKey: PROJECT, byteOffset: 0, length: 40, sha256: sha256(Buffer.alloc(40, 1)), at: clock,
    });
    await flashStore.append({
      flashId: 'flash-g5-elf', sessionId: 'sess-ev-1', projectKey: PROJECT,
      deviceKey: { projectKey: PROJECT, deviceId: BOARD_ID },
      startedAt: clock - 500, finishedAt: clock,
      firmware: { format: 'bin', imageSha256: 'c'.repeat(64) },
      executed: true, exitCode: 0, verification: 'passed', outcome: 'succeeded',
      evidenceRefs: [rawRef],
    });
    await evidence.recordFlashResult({
      scope: SCOPE,
      record: {
        flashId: 'flash-g5-elf', sessionId: 'sess-ev-1', outcome: 'succeeded', verification: 'passed', executed: true,
        finishedAt: clock, firmware: { format: 'bin', imageSha256: 'c'.repeat(64) },
        deviceKey: { projectKey: PROJECT, deviceId: BOARD_ID }, evidenceRefs: [rawRef],
      },
    });
    await evidence.flush();

    const timelineWritesBefore = timelineDocs.writes;
    const flashWritesBefore = flashDocs.writes;
    const diskBefore = treeSnapshot(root);

    const report = await evidence.report({
      projectKey: PROJECT, deviceIds: [BOARD_ID], verifyEvidence: true,
      expectedFirmwareSha256: 'd'.repeat(64), now: clock,
    });
    assert.ok(report.unverified.some((item) => item.reasons?.includes('wrong-elf') && item.wrongElf === true),
      `wrong-elf 未识别: ${JSON.stringify(report.unverified)}`);
    assert.ok(report.anomalies.some((item) => item.kind === 'clock-drift' && item.driftMs === 10_000),
      `clock-drift 未识别: ${JSON.stringify(report.anomalies)}`);
    assert.ok(report.evidenceCheck === 'verified-read-only');
    assert.ok(report.anomalies.some((item) => item.kind === 'data-loss'), `data-loss 未识别: ${JSON.stringify(report.anomalies)}`);
    assert.equal(TIMELINE_EVENT_KINDS.includes('boot-cycle'), false);

    // 直接 resolveEvidenceRef 同样报 gap，纯读不改任何文件。
    await assert.rejects(archive.resolveEvidenceRef({ projectKey: PROJECT, evidenceRef: rawRef }), (err) => err.code === 'logs/evidence-gap');
    await archive.rebuildIndex({ projectKey: PROJECT, sessionId: 'sess-ev-1' });
    const query = await timeline.query({ projectKey: PROJECT, deviceId: BOARD_ID });
    assert.equal(query.events.length, 2);

    assert.equal(timelineDocs.writes, timelineWritesBefore, 'report/query 不写时间线文档');
    assert.equal(flashDocs.writes, flashWritesBefore, 'report 不写 FlashRecord 文档');
    assert.deepEqual(treeSnapshot(root), diskBefore, '回放/查询/只读报告不改归档目录任何文件');

    await ch.session.close();
  } finally {
    archive.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('G5 §3.5 跨通道仅凭统一 evidenceRef 与身份键定位同一份字节；跨项目/跨通道/双形状一律拒绝', async () => {
  const root = mkdtempSync(join(tmpdir(), 'g5-cross-'));
  const archive = new ChannelArchiveWriter({
    directory: join(root, 'logs'), rawEnabled: true, compressOnClose: false,
    fsyncIntervalMs: 60000, rawFsyncIntervalMs: 60000, now: () => Date.now(),
  });
  const workspaceId = 'wsp-g5-card-1';
  try {
    const serial = await attachArchivedChannel(archive, {
      sessionId: 'sess-serial-g5', channelId: 'sess-serial-g5:serial', source: 'serial', targetDeviceId: BOARD_ID,
      devSessionId: workspaceId,
    });
    const ssh = await attachArchivedChannel(archive, {
      sessionId: 'sess-ssh-g5', channelId: 'sess-ssh-g5:ssh', source: 'ssh', executionHostId: 'ssh-host:build.internal:22',
      devSessionId: workspaceId,
    });
    serial.transport.emitBytes('I (120) boot: serial target line\r\n');
    ssh.transport.emitBytes('build machine prompt\r\n');
    await serial.session.close();
    await ssh.session.close();

    const serialMeta = (await archive.readSessionMeta({ projectKey: PROJECT, sessionId: 'sess-serial-g5' })).meta;
    const sshMeta = (await archive.readSessionMeta({ projectKey: PROJECT, sessionId: 'sess-ssh-g5' })).meta;
    const serialIdx = await archive.rebuildIndex({ projectKey: PROJECT, sessionId: 'sess-serial-g5', maxEntries: 1 });
    const sshIdx = await archive.rebuildIndex({ projectKey: PROJECT, sessionId: 'sess-ssh-g5', maxEntries: 1 });
    const makeLogRef = (meta, row, source) => createChannelEvidenceRef({
      kind: 'log', archiveId: meta.archiveId, channelId: meta.channelId, sessionId: meta.sessionId, source,
      projectKey: PROJECT, devSessionId: workspaceId,
      ...meta.targetDeviceId ? { targetDeviceId: meta.targetDeviceId } : {},
      ...meta.executionHostId ? { executionHostId: meta.executionHostId } : {},
      generation: meta.generation ?? 0,
      lineCursor: row.lineCursor, offsetBytes: row.offsetBytes, length: row.length, sha256: row.sha256, at: Date.now(),
    });
    const serialRef = makeLogRef(serialMeta, serialIdx.lines.entries[0], 'serial');
    const sshRef = makeLogRef(sshMeta, sshIdx.lines.entries[0], 'ssh');
    assert.equal(evidenceRefProblem(serialRef), null);
    assert.equal(evidenceRefProblem(sshRef), null);

    // 把两通道 refs 分别交给 Event/DeviceTimeline 与 Audit 落盘（模拟重启后全新 archive reader 独立定位）。
    const timeline = new DeviceTimelineStore({ documentStore: new MemDocumentStore() });
    await timeline.append(PROJECT, BOARD_ID, { kind: 'boot', at: new Date().toISOString(), sessionId: serialRef.sessionId, evidenceRefs: [serialRef] });
    const audit = new HostAuditLog({ documentStore: new MemDocumentStore() });
    await audit.record({
      client: { kind: 'mcp', pid: 5 }, sessionId: sshRef.sessionId, sessionType: 'ssh', project: PROJECT,
      action: 'ssh.exec', outcome: 'succeeded', details: { evidenceRefs: [sshRef] },
    });

    const freshArchive = new ChannelArchiveWriter({
      directory: join(root, 'logs'), rawEnabled: false, compressOnClose: false,
    });
    try {
      const gotSerial = await freshArchive.resolveEvidenceRef({ evidenceRef: serialRef });
      const gotSsh = await freshArchive.resolveEvidenceRef({ evidenceRef: sshRef });
      assert.equal(gotSerial.digestVerified, true);
      assert.equal(gotSsh.digestVerified, true);
      assert.match(Buffer.from(gotSerial.bytes, 'base64').toString('utf8'), /serial target line/);
      assert.match(Buffer.from(gotSsh.bytes, 'base64').toString('utf8'), /build machine prompt/);
      assert.equal(gotSerial.channelId, 'sess-serial-g5:serial');
      assert.equal(gotSsh.channelId, 'sess-ssh-g5:ssh');

      // 身份过滤键错配：channelId 指到别的通道、projectKey 跨项目均拒绝。
      await assert.rejects(
        freshArchive.resolveEvidenceRef({ projectKey: PROJECT, evidenceRef: { ...serialRef, channelId: sshMeta.channelId } }),
        (err) => err.code === 'logs/evidence-mismatch',
      );
      await assert.rejects(
        freshArchive.resolveEvidenceRef({ projectKey: 'proj-other', evidenceRef: { ...serialRef, projectKey: 'proj-other' } }),
        (err) => err.code === 'logs/evidence-mismatch' || err.code === 'session/log-not-found',
      );

      // 旧双形状 / 宿主路径 / 跨 kind 字段一律在入口契约拒绝。
      assert.notEqual(evidenceRefProblem({ ...serialRef, text: 'inline content' }), null);
      assert.notEqual(evidenceRefProblem({ ...serialRef, path: '/etc/passwd' }), null);
      assert.notEqual(evidenceRefProblem({ ...serialRef, byteOffset: 0 }), null);
      assert.notEqual(evidenceRefProblem({ ...serialRef, sha256: 'short' }), null);
    } finally {
      freshArchive.dispose();
    }
  } finally {
    archive.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('G5 B5: 公开 RPC/MCP 入口 host.status/serial_status 可触发 wrong-elf、clock-drift、data-loss 与 verifyEvidence', async () => {
  const timeline = new DeviceTimelineStore({ documentStore: new MemDocumentStore() });
  const flashStore = new FlashRecordStore({ documentStore: new MemDocumentStore() });
  const clock = 1_800_000_010_000;
  let verifyCalls = 0;
  const archiveStub = {
    async resolveEvidenceRef({ evidenceRef }) {
      verifyCalls += 1;
      assert.equal(typeof evidenceRef.sessionId, 'string');
      return { digestVerified: true, lostBytes: 4, lostLines: 0, gaps: [{ streamOffset: 1, bytes: 2 }] };
    },
  };
  const driftRef = createChannelEvidenceRef({
    kind: 'log',
    archiveId: 'arc_g5_b5',
    channelId: 'sess-b5:serial',
    sessionId: 'sess-b5',
    source: 'serial',
    projectKey: PROJECT,
    devSessionId: 'sess-b5',
    generation: 1,
    lineCursor: 1,
    offsetBytes: 0,
    length: 5,
    sha256: 'a'.repeat(64),
    at: clock,
  });
  await timeline.append(PROJECT, BOARD_ID, {
    kind: 'online', at: new Date(clock - 10_000).toISOString(), sessionId: 'sess-b5', evidenceRefs: [driftRef],
  });
  await flashStore.append({
    flashId: 'flash-b5-wrong-elf',
    sessionId: 'sess-b5',
    projectKey: PROJECT,
    deviceKey: { projectKey: PROJECT, deviceId: BOARD_ID },
    startedAt: new Date(clock - 2_000).toISOString(),
    finishedAt: new Date(clock - 1_000).toISOString(),
    firmware: { format: 'bin', imageSha256: 'c'.repeat(64) },
    executed: true,
    exitCode: 0,
    verification: 'passed',
    outcome: 'succeeded',
  });
  const evidence = new DeviceEvidenceService({
    timeline, flashRecords: flashStore, archive: archiveStub, clockDriftThresholdMs: 1000, now: () => clock,
  });
  const clients = new ClientRegistry({ rootToken: Buffer.alloc(32, 7).toString('base64url') });
  const token = clients.register({ kind: 'mcp', projectKey: PROJECT }).token;
  const services = { timeline, flashRecords: flashStore, evidence, sessions: null };
  const dispatcher = createActionDispatcher({ clientRegistry: clients, services, now: () => clock });
  const host = createHostServer({ dispatcher, clientRegistry: clients });
  const port = await host.listen();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const expectedSha = 'd'.repeat(64);
    const mcpCall = async (args) => {
      const response = await fetch(`${baseUrl}${protocol.ENDPOINTS.MCP}?${protocol.TOKEN_QUERY}=${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: 'serial_status', arguments: { project: PROJECT, ...args } },
        }),
      });
      const body = await response.json();
      return { isError: body.result?.isError === true, payload: JSON.parse(body.result.content[0].text) };
    };

    const mcp = await mcpCall({
      deviceId: BOARD_ID, verifyEvidence: true, expectedFirmwareSha256: expectedSha,
    });
    assert.equal(mcp.isError, false);
    assert.equal(mcp.payload.ok, true, JSON.stringify(mcp.payload));
    const report = mcp.payload;
    assert.ok(report.unverified.some((item) =>
      item.kind === 'flash' && item.wrongElf === true && item.reasons?.includes('wrong-elf')
      && item.expectedSha256 === expectedSha && item.actualSha256 === 'c'.repeat(64)),
    `MCP wrong-elf 未识别: ${JSON.stringify(report.unverified)}`);
    assert.ok(report.anomalies.some((item) => item.kind === 'clock-drift' && item.driftMs === 10_000),
      `MCP clock-drift 未识别: ${JSON.stringify(report.anomalies)}`);
    assert.ok(report.anomalies.some((item) => item.kind === 'data-loss' && item.lostBytes === 4 && item.gaps?.length === 1),
      `MCP data-loss/lostBytes/gaps 未透出: ${JSON.stringify(report.anomalies)}`);
    assert.equal(report.evidenceCheck, 'verified-read-only');
    assert.ok(verifyCalls > 0, 'verifyEvidence 必须真正调用归档只读核验');

    const rpcResponse = await fetch(`${baseUrl}${protocol.ENDPOINTS.RPC}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [protocol.TOKEN_HEADER]: token },
      body: JSON.stringify({
        action: 'host.status',
        params: {
          projectKey: PROJECT, deviceId: BOARD_ID, verifyEvidence: true, expectedFirmwareSha256: expectedSha,
        },
        client: { kind: 'mcp', pid: 1 },
      }),
    });
    const rpcBody = await rpcResponse.json();
    assert.equal(rpcBody.ok, true, JSON.stringify(rpcBody));
    assert.ok(rpcBody.value.unverified.some((item) => item.reasons?.includes('wrong-elf')));
    assert.equal(rpcBody.value.evidenceCheck, 'verified-read-only');

    // schema/P_HOST_STATUS 一致：非法 expectedFirmwareSha256 在工具层与动作层都拒绝。
    const badLength = await mcpCall({ deviceId: BOARD_ID, expectedFirmwareSha256: 'd'.repeat(63) });
    assert.equal(badLength.isError, true);
    assert.equal(badLength.payload.error.code, 'tool/invalid-arguments');
    const badRpc = await fetch(`${baseUrl}${protocol.ENDPOINTS.RPC}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [protocol.TOKEN_HEADER]: token },
      body: JSON.stringify({
        action: 'host.status',
        params: { projectKey: PROJECT, deviceId: BOARD_ID, expectedFirmwareSha256: 'not-a-sha' },
        client: { kind: 'mcp', pid: 1 },
      }),
    });
    const badRpcBody = await badRpc.json();
    assert.equal(badRpcBody.ok, false);
    assert.equal(badRpcBody.error.code, 'session/validation-failed');
  } finally {
    await host.close();
  }
});

test('G5 B6①: resolveEvidenceRef 校验 generation/devSessionId/targetDeviceId；projectKey 路径键按项目身份保留', async () => {
  const root = mkdtempSync(join(tmpdir(), 'g5-gen-'));
  const archive = new ChannelArchiveWriter({
    directory: join(root, 'logs'), rawEnabled: false, fsyncIntervalMs: 60000, compressOnClose: false,
  });
  try {
    const ch = await attachArchivedChannel(archive, {
      sessionId: 'sess-gen-5', channelId: 'sess-gen-5:serial', source: 'serial', targetDeviceId: BOARD_ID,
      devSessionId: 'ds-ws-5', generation: 5,
    });
    ch.transport.emitBytes('I (1) boot: generation check line\r\n');
    await ch.session.close();
    const meta = (await archive.readSessionMeta({ projectKey: PROJECT, sessionId: 'sess-gen-5' })).meta;
    assert.equal(meta.generation, 5);
    assert.equal(meta.devSessionId, 'ds-ws-5');
    assert.equal(meta.targetDeviceId, BOARD_ID);
    const index = await archive.rebuildIndex({ projectKey: PROJECT, sessionId: 'sess-gen-5' });
    const row = index.lines.entries[0];
    assert.ok(row);
    const good = createChannelEvidenceRef({
      kind: 'log', archiveId: meta.archiveId, channelId: meta.channelId, sessionId: meta.sessionId, source: 'serial',
      projectKey: PROJECT, devSessionId: 'ds-ws-5', targetDeviceId: BOARD_ID,
      generation: 5, lineCursor: row.lineCursor, offsetBytes: row.offsetBytes, length: row.length, sha256: row.sha256, at: Date.now(),
    });
    const resolved = await archive.resolveEvidenceRef({ projectKey: PROJECT, evidenceRef: good });
    assert.equal(resolved.digestVerified, true);

    for (const bad of [
      { ...good, generation: 1 },
      { ...good, devSessionId: 'ds-ws-other' },
      { ...good, targetDeviceId: 'board-other' },
    ]) {
      await assert.rejects(
        archive.resolveEvidenceRef({ projectKey: PROJECT, evidenceRef: bad }),
        (error) => error.code === 'logs/evidence-mismatch',
        `错配的身份/代次必须拒绝: ${JSON.stringify(bad)}`,
      );
    }

    // projectKey 是 DSH 项目键（可为工作区绝对路径），按项目身份保留；其它路径形态字段仍拒绝。
    assert.equal(evidenceRefProblem({ ...good, projectKey: 'C:/work/demo' }), null);
    assert.notEqual(evidenceRefProblem({ ...good, archiveId: 'C:/work/demo/archive' }), null);
    assert.notEqual(evidenceRefProblem({ ...good, devSessionId: 'C:/work/demo' }), null);
  } finally {
    archive.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('G5 B6④: 守卫审计项目归属只按单会话 channelDescriptor 查询，不触发全机 listSessions 扫描', async () => {
  const rows = [];
  let listCalls = 0;
  const ctx = {
    identity: { kind: 'mcp' },
    client: { pid: 9 },
    scope: GLOBAL_SCOPE,
    params: {},
    services: {
      audit: { async recordBestEffort(row) { rows.push(row); return row; } },
      sessions: {
        channelDescriptor(args) {
          assert.equal(args.devSessionId, 'ssh-guard-1');
          assert.equal(args.scope, GLOBAL_SCOPE);
          return { projectKey: PROJECT };
        },
        listSessions() {
          listCalls += 1;
          throw new Error('guard audit must not scan every session');
        },
      },
    },
  };
  const row = await recordGuardBlock(ctx, {
    action: 'ssh.exec', sessionId: 'ssh-guard-1', rule: { id: 'A1', usage: 'destructive rm' }, command: 'rm -rf /',
  });
  assert.equal(rows.length, 1);
  assert.equal(row.project, PROJECT);
  assert.equal(listCalls, 0);
});
