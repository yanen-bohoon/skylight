import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SerialLogService } from '../host/serial-service.js';
import { SerialSession } from '../host/serial-session.js';
import { lineEventOf } from '../host/serial-event.js';
import { logRecordFor } from '../host/log-archive.js';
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
  assert.deepEqual(Object.keys(archived).sort(), ['s', 't', 'x']);
  // Workflow lines without a TX kind remain sys.
  assert.equal(logRecordFor({ text: 'plan ready', source: 'agent', kind: 'plan' }, () => 1000).s, 'sys');

  await service.dispose();
});
