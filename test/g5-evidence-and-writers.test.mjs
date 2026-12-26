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
import { resolveScope } from '../host/project-scope.js';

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
  sessionId, channelId, source = 'serial', targetDeviceId = null, executionHostId = null,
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
    generation: 1,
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
    });
    const ssh = await attachArchivedChannel(archive, {
      sessionId: 'sess-ssh-g5', channelId: 'sess-ssh-g5:ssh', source: 'ssh', executionHostId: 'ssh-host:build.internal:22',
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
