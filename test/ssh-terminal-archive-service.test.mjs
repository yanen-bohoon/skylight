import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SerialLogService } from '../host/serial-service.js';
import { ChannelArchiveWriter } from '../host/log-archive.js';
import { SshTerminalSession } from '../host/ssh-terminal-session.js';
import { GLOBAL_SCOPE as GLOBAL } from '../host/project-scope.js';
import { evidenceRefProblem } from '../host/devsession-contract.js';
import { createFakeTerminalTransportFactory } from './ssh-terminal-harness.mjs';

function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      try {
        if (predicate()) resolve();
        else if (Date.now() >= deadline) reject(new Error('waitFor timed out'));
        else setTimeout(tick, 10);
      } catch (error) {
        reject(error);
      }
    };
    tick();
  });
}

test('SerialLogService: SSH 会话关闭后从唯一归档源读转录（无 ANSI/无宿主路径）', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ssh-archive-service-close-'));
  const archive = new ChannelArchiveWriter({ directory, rawEnabled: true, fsyncIntervalMs: 200 });
  const fake = createFakeTerminalTransportFactory();
  const service = new SerialLogService({
    createSshTerminalSession: (options) => new SshTerminalSession({
      ...options,
      transportFactory: fake.factory,
    }),
    sshIdFactory: () => 'ssh-1',
  });
  service.setLogArchive(archive);
  try {
    const session = await service.openSshTerminal({
      host: 'example.com',
      user: 'dev',
      origin: 'ai',
      projectKey: 'proj-a',
    });
    assert.equal(session.id, 'ssh-1');
    const transport = fake.transports[0];
    transport.emitData('prompt$ echo archived\r\n');
    await waitFor(() => session.getTranscriptLines().length >= 1);
    transport.emitData('archived\r\n');
    await waitFor(() => session.getTranscriptLines().length >= 2);
    assert.equal(await service.close('ssh-1', { scope: GLOBAL }), true);

    const view = await service.getSshTerminalArchive('ssh-1');
    assert.ok(view, 'closed session archive must be readable');
    assert.equal(view.sessionId, 'ssh-1');
    assert.equal(view.origin, 'ai');
    assert.equal(view.projectKey, 'proj-a');
    assert.equal(view.source, 'ssh');
    assert.deepEqual(view.lines, ['prompt$ echo archived', 'archived']);
    assert.equal('ansi' in view, false);
    assert.equal('identityFile' in view, false);
    assert.equal(JSON.stringify(view).includes(directory), false);
    const logRef = view.evidenceRefs.find((ref) => ref.kind === 'log');
    const rawRef = view.evidenceRefs.find((ref) => ref.kind === 'raw');
    assert.ok(logRef && rawRef);
    assert.equal(evidenceRefProblem(logRef), null);
    assert.equal(evidenceRefProblem(rawRef), null);
    assert.equal(logRef.channelId, 'ssh-1:ssh');
    assert.equal(rawRef.channelId, 'ssh-1:ssh');
    // 重启服务（无活跃会话）也仍然只读同一个归档源。
    const restarted = new SerialLogService({});
    restarted.setLogArchive(archive);
    const again = await restarted.getSshTerminalArchive('ssh-1');
    assert.deepEqual(again.lines, view.lines);
    assert.equal(JSON.stringify(view).includes('terminal-archives.json'), false);
    assert.equal(existsSync(join(directory, 'terminal-archives.json')), false);
  } finally {
    archive.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('SerialLogService: archiveSshTerminal 对活跃 SSH 会话排空归档并返回统一 evidenceRef', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ssh-archive-service-now-'));
  const archive = new ChannelArchiveWriter({ directory, rawEnabled: true, fsyncIntervalMs: 200 });
  const fake = createFakeTerminalTransportFactory();
  const service = new SerialLogService({
    createSshTerminalSession: (options) => new SshTerminalSession({
      ...options,
      transportFactory: fake.factory,
    }),
    sshIdFactory: () => 'ssh-2',
  });
  service.setLogArchive(archive);
  try {
    const live = await service.openSshTerminal({ host: 'h', user: 'u', projectKey: 'proj-a' });
    fake.transports[0].emitData('hello\r\nworld\r\n');
    await waitFor(() => live.getTranscriptLines().length >= 2);
    const view = await service.archiveSshTerminal('ssh-2');
    assert.equal(view.sessionId, 'ssh-2');
    assert.deepEqual(view.lines, ['hello', 'world']);
    assert.ok(view.evidenceRefs.some((ref) => ref.kind === 'log'));
    assert.ok(view.evidenceRefs.some((ref) => ref.kind === 'raw'));
    for (const ref of view.evidenceRefs) assert.equal(evidenceRefProblem(ref), null);
    // 归档写入只发生在唯一归档目录下，不产生 terminal-archives.json。
    assert.equal(existsSync(join(directory, 'terminal-archives.json')), false);
  } finally {
    await service.close('ssh-2', { scope: GLOBAL }).catch(() => {});
    archive.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});
