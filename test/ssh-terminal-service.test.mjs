import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SerialLogService } from '../host/serial-service.js';
import { SshTerminalSession } from '../host/ssh-terminal-session.js';
import { actionHarness } from './action-harness.mjs';
import { createFakeTerminalTransportFactory } from './ssh-terminal-harness.mjs';
import { GLOBAL_SCOPE as GLOBAL } from '../host/project-scope.js';
import { HUMAN_CAPABILITIES } from '../host/client-identity.js';

function createTerminalService(overrides = {}) {
  const fake = createFakeTerminalTransportFactory();
  let nextId = 0;
  const service = new SerialLogService({
    createSshTerminalSession: (options) => new SshTerminalSession({
      ...options,
      transportFactory: fake.factory,
    }),
    sshIdFactory: () => `ssh-${++nextId}`,
    ...overrides,
  });
  return { service, fake };
}

test('SerialLogService: openSshTerminal lists terminal metadata', async () => {
  const { service, fake } = createTerminalService();
  const session = await service.openSshTerminal({ host: 'h', user: 'u', port: 2222, cols: 100, rows: 40, projectKey: 'project-a' });
  assert.equal(session.getInfo().terminal, true);
  assert.equal(session.getInfo().cols, 100);
  assert.equal(session.getInfo().rows, 40);

  const listed = service.listSessions({ scope: GLOBAL });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].transport, 'ssh');
  assert.equal(listed[0].terminal, true);
  assert.equal(listed[0].cols, 100);
  assert.equal(listed[0].rows, 40);

  assert.equal(service.getSshTerminalSession(session.id, { scope: GLOBAL }), session);
  assert.equal(service.getActiveSshTerminalSession({ scope: GLOBAL }), null, 'no default latest SSH session');
  assert.equal(service.setActiveSshTerminal(session.id, { scope: GLOBAL }), true);
  assert.equal(service.getActiveSshTerminalSession({ scope: GLOBAL }), session);

  const frames = [];
  const unsubscribe = service.subscribeTerminal(session.id, (frame) => frames.push(frame), { scope: GLOBAL });
  assert.equal(frames[0].type, 'ready');
  fake.transports[0].emitData('prompt$ ');
  assert.ok(frames.some((frame) => frame.type === 'output' && frame.chunk.toString('utf8') === 'prompt$ '));

  assert.deepEqual(await service.writeTerminalInput(session.id, 'in\t', { capabilities: HUMAN_CAPABILITIES }), { bytesWritten: 3 });
  assert.equal(fake.transports[0].writtenText(), 'in\t');
  assert.deepEqual(service.resizeTerminal(session.id, 132, 43), { cols: 132, rows: 43, changed: true });
  assert.deepEqual(fake.transports[0].resizes, [[132, 43]]);
  unsubscribe();

  assert.equal(await service.close(session.id, { scope: GLOBAL }), true);
  assert.equal(fake.transports[0].closed, true);
  assert.equal(service.getSshTerminalSession(session.id, { scope: GLOBAL }), null);
});

test('SerialLogService: ssh_terminal list exposes terminal sessions for AI snapshot access', async () => {
  const { service, fake } = createTerminalService();
  const session = await service.openSshTerminal({ host: 'h', user: 'u', cols: 90, rows: 30, projectKey: 'project-a' });
  fake.transports[0].emitData('prompt$ ');
  const { call } = actionHarness({ services: { sessions: service } });
  const result = await call('sessions.list', {});
  assert.equal(result.ok, true);
  assert.equal(result.value.sessions.length, 1);
  assert.equal(result.value.sessions[0].id, session.id);
  assert.equal(result.value.sessions[0].terminal, true);
  assert.equal(result.value.sessions[0].cols, 90);
  assert.equal(result.value.sessions[0].rows, 30);
});

test('SerialLogService: getTerminalSnapshot returns bounded screen data and rejects unknown/non-terminal sessions', async () => {
  const { service, fake } = createTerminalService();
  const session = await service.openSshTerminal({ host: 'h', user: 'u', cols: 40, rows: 6, projectKey: 'project-a' });
  fake.transports[0].emitData('prompt$ ls\r\nfile.txt');

  const snapshot = await service.getTerminalSnapshot(session.id, { maxRows: 5, maxChars: 100 });
  assert.deepEqual(snapshot.lines, ['prompt$ ls', 'file.txt']);
  assert.deepEqual(snapshot.cursor, { x: 8, y: 1 });
  assert.equal(snapshot.cols, 40);
  assert.equal(snapshot.rows, 6);
  assert.equal(snapshot.altScreen, false);

  await assert.rejects(
    service.getTerminalSnapshot('missing'),
    (error) => error.code === 'session/not-found',
  );
});

test('SerialLogService + ssh_terminal: snapshot and transcript read share one fake PTY session', async () => {
  const { service, fake } = createTerminalService();
  const session = await service.openSshTerminal({ host: 'h', user: 'u', cols: 60, rows: 12, projectKey: 'project-a' });
  fake.transports[0].emitData('prompt$ init\r\n');

  const { call } = actionHarness({ services: { sessions: service } });
  const listed = await call('sessions.list', {});
  assert.deepEqual(listed.value.sessions.map((entry) => entry.id), [session.id]);

  const snapshot = await call('ssh.snapshot', { devSessionId: session.id });
  assert.equal(snapshot.ok, true);
  assert.deepEqual(snapshot.value.lines, ['prompt$ init']);
  assert.deepEqual(snapshot.value.cursor, { x: 0, y: 1 });
  assert.equal(snapshot.value.cols, 60);
  assert.equal(snapshot.value.rows, 12);
  assert.equal(snapshot.value.altScreen, false);

  const screenRead = await call('ssh.read', { devSessionId: session.id });
  assert.equal(screenRead.ok, true);
  assert.equal(screenRead.value.mode, 'screen');
  assert.equal(screenRead.value.text, 'prompt$ init');

  const transcript = await call('ssh.read', { devSessionId: session.id, mode: 'transcript' });
  assert.equal(transcript.ok, true);
  assert.equal(transcript.value.mode, 'transcript');
  assert.match(transcript.value.text, /prompt\$ init/);
  assert.equal(fake.transports.length, 1, 'AI snapshot must not open a second SSH transport');
});

test('SerialLogService: terminal session errors are stable and a failed terminal open is not listed', async () => {
  const fake = createFakeTerminalTransportFactory();
  const service = new SerialLogService({
    createSshTerminalSession: (options) => new SshTerminalSession({
      ...options,
      transportFactory: (transportOptions) => {
        const transport = fake.factory(transportOptions);
        transport.openError = Object.assign(new Error('auth failed'), { code: 'ssh/auth-failed' });
        return transport;
      },
    }),
  });
  await assert.rejects(service.openSshTerminal({ host: 'h', user: 'u', projectKey: 'project-a' }), (error) => {
    assert.equal(error.code, 'ssh/auth-failed');
    return true;
  });
  assert.deepEqual(service.listSessions({ scope: GLOBAL }), []);

  assert.throws(() => service.subscribeTerminal('missing', () => {}, { scope: GLOBAL }), (error) => error.code === 'session/not-found');
  await assert.rejects(service.writeTerminalInput('missing', 'x', { capabilities: HUMAN_CAPABILITIES }), (error) => error.code === 'session/not-found');
  assert.throws(() => service.resizeTerminal('missing', 80, 24), (error) => error.code === 'session/not-found');
});
