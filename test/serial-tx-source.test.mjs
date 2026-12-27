import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SerialLogService } from '../host/serial-service.js';
import { SerialSession } from '../host/serial-session.js';
import { lineEventOf } from '../host/serial-event.js';
import { ChannelArchiveWriter, logRecordFor, replayLogRecord } from '../host/log-archive.js';
import { GLOBAL_SCOPE } from '../host/project-scope.js';
import { actionHarness } from './action-harness.mjs';

const PROJECT = 'C:/fake/project-tx-source';

/** Minimal transport so the real SerialSession owns the TX line and event shape. */
class FakeTransport {
  constructor() {
    this.opened = false;
    this.closed = false;
    this.listeners = new Map();
  }

  async open() { this.opened = true; }
  async close() { this.closed = true; }
  onData(listener) { this.listeners.set('data', listener); return () => this.listeners.delete('data'); }
  onError() { return () => {}; }
  onClose() { return () => {}; }
  async setSignals() {}
  async write() {}
}

function makeFakeSessions() {
  const writes = [];
  const session = {
    getInfo: () => ({ id: 'serial-1', path: 'COM7', baudRate: 115200 }),
    getState: () => 'connected',
    getGeneration: () => 1,
    async write(data, options) {
      writes.push({ data, ...options });
      return { bytesWritten: Buffer.byteLength(String(data)) };
    },
  };
  const service = {
    writes,
    async write(sessionId, data, options) {
      if (sessionId !== 'serial-1') return false;
      return session.write(data, options);
    },
    listSessions: () => [{ id: 'serial-1', sessionType: 'serial' }],
    findSerialSession: () => null,
  };
  return { service, writes };
}

test('item 193: serial.write TX source follows verified caller identity, ignoring forged request fields', async () => {
  const { service, writes } = makeFakeSessions();
  const { call, tokenForProject } = actionHarness({ services: { sessions: service } });
  const agentToken = tokenForProject(PROJECT, 'cli');
  const mcpToken = tokenForProject(PROJECT, 'mcp');

  // Interleave human (root shell) and agent (CLI/MCP) writes, each trying to forge the other side.
  const humanWrite = await call(
    'serial.write',
    { devSessionId: 'serial-1', data: 'human-1', source: 'agent', actor: 'agent', kind: 'tx' },
    { token: undefined, client: { kind: 'shell' } },
  );
  assert.equal(humanWrite.ok, true, JSON.stringify(humanWrite.error));

  const agentWrite = await call(
    'serial.write',
    { devSessionId: 'serial-1', data: 'agent-1', source: 'human', actor: 'human' },
    { token: agentToken, projectKey: PROJECT, client: { kind: 'cli' } },
  );
  assert.equal(agentWrite.ok, true, JSON.stringify(agentWrite.error));

  const mcpWrite = await call(
    'serial.write',
    { devSessionId: 'serial-1', data: 'agent-2', source: 'human', actor: 'human', projectKey: PROJECT },
    { token: mcpToken, client: { kind: 'shell' } },
  );
  assert.equal(mcpWrite.ok, true, JSON.stringify(mcpWrite.error));

  const humanWrite2 = await call(
    'serial.write',
    { devSessionId: 'serial-1', data: 'human-2', source: 'agent' },
    { client: { kind: 'shell' } },
  );
  assert.equal(humanWrite2.ok, true, JSON.stringify(humanWrite2.error));

  assert.deepEqual(
    writes.map((entry) => ({ data: Buffer.from(entry.data).toString('utf8'), source: entry.source })),
    [
      { data: 'human-1', source: 'human' },
      { data: 'agent-1', source: 'agent' },
      { data: 'agent-2', source: 'agent' },
      { data: 'human-2', source: 'human' },
    ],
    'verified caller identity decides source; params.client/params.source/actor cannot forge it',
  );
});

test('item 193: agent TX flows through live event, archive record kind, and replay shape', async () => {
  // Real SerialSession owns TX line metadata; real service passes source through.
  const transport = new FakeTransport();
  const service = new SerialLogService({
    createSession: (options) => new SerialSession({ ...options, transport }),
    idFactory: () => 'serial-tx-1',
    discoveryScanIntervalMs: 0,
  });
  const opened = await service.open({
    projectKey: PROJECT,
    path: 'COM7',
    baudRate: 115200,
    scope: { level: 'project', projectKey: PROJECT },
  });
  const frames = [];
  opened.subscribe((frame) => {
    if (frame?.type === 'data') frames.push(...frame.lines);
  });
  assert.equal(await service.write(opened.getInfo().id, 'AT+AGENT\r', {
    scope: { level: 'project', projectKey: PROJECT },
    source: 'agent',
  }).then((result) => result.bytesWritten), 9);
  assert.ok(frames.some((line) => line.text === 'AT+AGENT' && line.source === 'agent' && line.kind === 'tx'));

  const line = frames.find((entry) => entry.text === 'AT+AGENT');
  const event = lineEventOf({ seq: 1, hostTime: 1000, ...line }, { port: 'COM7' });
  assert.equal(event.kind, 'tx');
  assert.equal(event.source, 'agent', 'live event must not be relabelled human');

  const archived = logRecordFor(line, () => 1000);
  assert.equal(archived.s, 'tx', 'agent TX must archive as TX, not as an agent workflow sys line');
  assert.deepEqual(Object.keys(archived).sort(), ['actor', 'direction', 's', 't', 'x']);
  assert.equal(archived.direction, 'tx');
  assert.equal(archived.actor, 'agent');
  // Workflow lines without a TX kind remain sys.
  assert.equal(logRecordFor({ text: 'plan ready', source: 'agent', kind: 'plan' }, () => 1000).s, 'sys');

  await service.dispose();
});


function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dsh-tx-${label}-`));
}

test('DOT-004: actual archived and read-back log preserves human/agent TX actor and direction for identical text', async () => {
  const directory = tempDir('actors');
  try {
    const transport = new FakeTransport();
    const service = new SerialLogService({
      createSession: (options) => new SerialSession({ ...options, transport }),
      idFactory: () => 'serial-tx-archive-1',
      discoveryScanIntervalMs: 0,
    });
    const archive = new ChannelArchiveWriter({
      directory,
      now: () => 1000,
      fsyncIntervalMs: 0,
      compressOnClose: false,
    });
    service.setLogArchive(archive);
    const scope = { level: 'project', projectKey: PROJECT };
    const opened = await service.open({ projectKey: PROJECT, path: 'COM7', baudRate: 115200, scope });
    const sessionId = opened.getInfo().id;
    for (const source of ['human', 'agent', 'human', 'agent']) {
      await service.write(sessionId, 'SAME\r', { scope, source });
    }
    transport.listeners.get('data')?.(Buffer.from('SAME\r\n'));
    assert.equal(await service.close(sessionId, { scope }), true);

    const read = await archive.read({ projectKey: PROJECT, sessionId });
    const rawText = Buffer.from(read.bytes, 'base64').toString('utf8');
    const records = rawText.split('\n').filter((row) => row !== '').map((row) => JSON.parse(row));
    const replayed = records.map((record) => replayLogRecord(record));
    const textRecords = replayed.filter((record) => record.s === 'tx' && record.x === 'SAME\n');
    assert.equal(textRecords.length, 4, 'all four same-text TX records must be read back');
    assert.deepEqual(textRecords.map((record) => record.actor), ['human', 'agent', 'human', 'agent']);
    assert.deepEqual(textRecords.map((record) => record.direction), ['tx', 'tx', 'tx', 'tx']);
    const rawTextRecords = records.filter((record) => record.s === 'tx' && record.x === 'SAME\n');
    for (const record of rawTextRecords) {
      assert.deepEqual(Object.keys(record).sort(), ['actor', 'direction', 's', 't', 'x']);
      assert.equal(Number.isFinite(record.t), true);
    }
    const received = replayed.find((record) => record.s === 'rx' && record.x === 'SAME\n');
    assert.ok(received, 'device RX line remains archived as RX');
    assert.equal(received.direction, 'rx');
    assert.equal(received.actor, 'unknown');
    await service.dispose();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('DOT-004: legacy t/s/x archive records replay with unknown actor and existing rx/sys/flash semantics intact', async () => {
  const directory = tempDir('legacy');
  try {
    const archive = new ChannelArchiveWriter({ directory, now: () => 1000, compressOnClose: false });
    const writer = await archive.openSession({
      sessionId: 'serial-legacy-1', projectKey: PROJECT, kind: 'serial', createdAt: 1000,
    });
    await writer.close();
    // Simulate an archive written before direction/actor fields existed.
    fs.writeFileSync(writer.filePath, [
      JSON.stringify({ t: 1001, s: 'tx', x: 'SAME\n' }),
      JSON.stringify({ t: 1002, s: 'rx', x: 'SAME\n' }),
      JSON.stringify({ t: 1003, s: 'sys', x: 'plan ready\n' }),
      JSON.stringify({ t: 1004, s: 'flash', x: 'esptool\n' }),
      '',
    ].join('\n'));
    const read = await archive.read({ projectKey: PROJECT, sessionId: 'serial-legacy-1' });
    const records = Buffer.from(read.bytes, 'base64').toString('utf8')
      .split('\n').filter((row) => row !== '').map((row) => JSON.parse(row));
    assert.deepEqual(records.map((record) => record.s), ['tx', 'rx', 'sys', 'flash']);
    const replayed = records.map((record) => replayLogRecord(record));
    assert.equal(replayed[0].direction, 'tx');
    assert.equal(replayed[0].actor, 'unknown', 'old TX records must not default to human');
    assert.equal(replayed[1].direction, 'rx');
    assert.equal(replayed[1].actor, 'unknown');
    assert.equal(replayed[2].s, 'sys');
    assert.equal(replayed[2].actor, 'unknown');
    assert.equal(replayed[3].s, 'flash');
    assert.equal(replayed[3].actor, 'unknown');
    assert.equal(logRecordFor({ text: 'rx', hostTime: 1 }).s, 'rx');
    assert.equal(logRecordFor({ text: 'plan', hostTime: 1, source: 'agent', kind: 'plan' }).s, 'sys');
    assert.equal(logRecordFor({ text: 'flash', hostTime: 1, source: 'flash' }).s, 'flash');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
