import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SerialLogService } from '../host/serial-service.js';
import { SessionRegistry } from '../host/session-registry.js';
import { GLOBAL_SCOPE as GLOBAL, UNCATEGORIZED_PROJECT_KEY } from '../host/project-scope.js';
import { parseSerialOpenOptions } from '../host/serial-open-options.js';

/** openedAt 是主机时钟，不稳定；其余字段逐字比。 */
function strip(entry) {
  const {
    openedAt, lastSeen, offlineSince, reconnectAttempt,
    devSessionId, workspaceDevSessionId, channelId, source, projectKey, endpointId, targetDeviceId, executionHostId,
    generation, ...rest
  } = entry;
  assert.equal(Number.isInteger(openedAt), true, 'openedAt 是主机时钟，投影里永不为空');
  assert.equal(devSessionId, workspaceDevSessionId);
  assert.equal(typeof workspaceDevSessionId, 'string');
  assert.equal(Number.isInteger(generation), true);
  assert.equal(typeof channelId, 'string');
  assert.equal(typeof source, 'string');
  return rest;
}

class FakeSession {
  constructor(options, events, { reportsKind = false } = {}) {
    this.options = options;
    this.events = events;
    this.reportsKind = reportsKind;
    this.kind = options.kind ?? 'unknown';
    this.state = 'disconnected';
    this.closed = false;
    this.opened = false;
    this.listener = null;
    this.writes = [];
    this.generation = 0;
  }

  getGeneration() {
    return this.generation;
  }

  async open() {
    this.opened = true;
    this.state = 'connected';
    this.events.push(`open:${this.options.id}`);
    return this;
  }

  async close() {
    this.closed = true;
    this.state = 'disconnected';
    this.events.push(`close:${this.options.id}`);
  }

  getInfo() {
    return {
      id: this.options.id,
      path: this.options.path,
      baudRate: this.options.baudRate,
      // 真实 SerialSession.getInfo() 会报芯片分类；别的用例比较原始快照帧，按需打开。
      ...this.reportsKind ? { kind: this.kind } : {},
      ...this.options.stableId === undefined ? {} : { stableId: this.options.stableId },
    };
  }

  getState() {
    return this.state;
  }

  async write(data, { source = 'human' } = {}) {
    this.writes.push({ data, source });
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    return { bytesWritten: buffer.length };
  }

  subscribe(listener) {
    this.listener = listener;
    listener({ type: 'snapshot', session: this.getInfo(), lines: [] });
    return () => {
      this.listener = null;
    };
  }

  async suspendForFlash() {
    this.events.push(`suspend:${this.options.id}`);
    return this;
  }

  appendFlashOutput(text) {
    this.events.push(`flash-output:${text}`);
  }

  appendWorkflowEvent(text, kind) {
    this.events.push(`workflow:${kind}:${text}`);
  }




  async resumeAfterFlash() {
    this.events.push(`resume:${this.options.id}`);
    return this;
  }

  async noteDeviceLost(reason) {
    this.events.push(`device-lost:${reason}`);
    this.state = 'waiting-device';
    return this.state;
  }
}

test('SerialLogService: open assigns unique ids and makes the newest session active', async () => {
  const events = [];
  const service = new SerialLogService({
    createSession: (options) => new FakeSession(options, events),
  });

  const first = await service.open({
    projectKey: 'test-project', path: 'COM1', baudRate: 115200 });
  const second = await service.open({
    projectKey: 'test-project', path: 'COM2', baudRate: 9600 });

  assert.equal(first.options.id, 'serial-log-1');
  assert.equal(second.options.id, 'serial-log-2');
  assert.equal(service.findSerialSession({ scope: GLOBAL }), null, 'no default latest session');
  assert.equal(service.findSerialSession({ sessionId: 'serial-log-2', scope: GLOBAL }), second);
  assert.equal(service.getSession('serial-log-1', { scope: GLOBAL }), first);
  assert.equal(service.getSession('serial-log-2', { scope: GLOBAL }), second);
  assert.equal(service.getSession('missing', { scope: GLOBAL }), null);
  assert.deepEqual(events, ['open:serial-log-1', 'open:serial-log-2']);
});

test('SerialLogService: refuses a second open of the same serial path', async () => {
  const events = [];
  const service = new SerialLogService({
    createSession: (options) => new FakeSession(options, events),
  });

  const first = await service.open({
    projectKey: 'test-project', path: 'COM18', baudRate: 115200, kind: 'native' });
  await assert.rejects(
    service.open({
    projectKey: 'test-project', path: 'com18', baudRate: 921600, kind: 'native' }),
    (error) => {
      assert.equal(error.code, 'session/already-active');
      assert.equal(error.details.sessionId, 'serial-log-1');
      assert.equal(error.details.path, 'COM18');
      return true;
    },
  );
  assert.equal(first.opened, true);
  assert.deepEqual(service.listSessions({ scope: GLOBAL }).map((session) => session.id), ['serial-log-1']);

  await service.close('serial-log-1', { scope: GLOBAL });
  const reopened = await service.open({
    projectKey: 'test-project', path: 'COM18', baudRate: 921600, kind: 'native' });
  assert.equal(reopened.opened, true);
  assert.deepEqual(service.listSessions({ scope: GLOBAL }).map((session) => session.id), ['serial-log-2']);
});

test('SerialLogService: opening a new session keeps the existing session open', async () => {
  const events = [];
  const service = new SerialLogService({
    createSession: (options) => new FakeSession(options, events),
  });

  const first = await service.open({
    projectKey: 'test-project', path: 'COM1', baudRate: 115200, kind: 'bridge' });
  const second = await service.open({
    projectKey: 'test-project', path: 'COM2', baudRate: 115200 });

  assert.equal(first.closed, false);
  assert.equal(first.opened, true);
  assert.equal(second.opened, true);
  assert.equal(service.findSerialSession({ scope: GLOBAL }), null, 'no default latest session');
  assert.equal(service.findSerialSession({ sessionId: second.getInfo().id, scope: GLOBAL }), second);
  assert.deepEqual(service.listSessions({ scope: GLOBAL }).map((session) => session.id), ['serial-log-1', 'serial-log-2']);
  assert.deepEqual(events, ['open:serial-log-1', 'open:serial-log-2']);
});

test('SerialLogService: listSessions reports id, path, baudRate, kind, state, and stableId', async () => {
  const events = [];
  const service = new SerialLogService({
    createSession: (options) => new FakeSession(options, events, { reportsKind: true }),
  });

  await service.open({
    projectKey: 'test-project',
    path: 'COM7',
    baudRate: 115200,
    kind: 'native',
    stableId: 'usb-stable-1',
  });
  const second = await service.open({
    projectKey: 'test-project', path: 'COM3', baudRate: 9600, kind: 'bridge' });

  // 投影里 state 是公开状态（§3.4），名字在打开时已落进注册表（§3.5）。
  assert.deepEqual(service.listSessions({ scope: GLOBAL }).map(strip), [
    {
      id: 'serial-log-1',
      sessionType: 'serial',
      name: 'COM7 #1',
      project: 'test-project',
      agent: null,
      openedBy: 'human',
      state: 'open',
      active: false,
      unread: false,
      presence: 'online',
      reachability: 'online',
      interfacePresence: 'online',
      path: 'COM7',
      baudRate: 115200,
      kind: 'native',
      dataBits: 8,
      parity: 'none',
      stopBits: 1,
      flow: 'none',
      rts: false,
      dtr: false,
      stableId: 'usb-stable-1',
    },
    {
      id: 'serial-log-2',
      sessionType: 'serial',
      name: 'COM3 #1',
      project: 'test-project',
      agent: null,
      openedBy: 'human',
      state: 'open',
      active: false,
      unread: false,
      presence: 'online',
      reachability: 'online',
      interfacePresence: 'online',
      path: 'COM3',
      baudRate: 9600,
      kind: 'bridge',
      dataBits: 8,
      parity: 'none',
      stopBits: 1,
      flow: 'none',
      rts: false,
      dtr: false,
    },
  ]);

  await service.close(second.getInfo().id, { scope: GLOBAL });
  assert.deepEqual(service.listSessions({ scope: GLOBAL }).map((session) => session.id), ['serial-log-1']);
});

test('SerialLogService: open forwards framing and signal options to the session', async () => {
  let sessionOptions = null;
  const service = new SerialLogService({
    createSession: (options) => {
      sessionOptions = options;
      return new FakeSession(options, []);
    },
  });

  await service.open({
    projectKey: 'test-project',
    path: 'COM7',
    baudRate: 115200,
    dataBits: 7,
    parity: 'even',
    stopBits: 2,
    flow: 'rtscts',
    rts: true,
    dtr: true,
  });

  assert.equal(sessionOptions.dataBits, 7);
  assert.equal(sessionOptions.parity, 'even');
  assert.equal(sessionOptions.stopBits, 2);
  assert.equal(sessionOptions.flow, 'rtscts');
  assert.equal(sessionOptions.rts, true);
  assert.equal(sessionOptions.dtr, true);

  await service.open({
    projectKey: 'test-project', path: 'COM8', baudRate: 9600 });
  assert.equal('dataBits' in sessionOptions, false, 'omitted framing must fall back in SerialSession');
  assert.equal('parity' in sessionOptions, false);
  assert.equal('stopBits' in sessionOptions, false);
  assert.equal('flow' in sessionOptions, false);
  assert.equal('rts' in sessionOptions, false);
  assert.equal('dtr' in sessionOptions, false);
});

test('SerialLogService: listSessions reports framing and signal values from the session', async () => {
  const service = new SerialLogService({
    createSession: (options) => ({
      getInfo: () => ({
        id: options.id,
        path: options.path,
        baudRate: options.baudRate,
        kind: 'native',
        dataBits: 7,
        parity: 'odd',
        stopBits: 2,
        flow: 'rtscts',
        rts: true,
        dtr: true,
      }),
      getState: () => 'connected',
      async open() {},
      async close() {},
    }),
  });

  await service.open({
    projectKey: 'test-project', path: 'COM9', baudRate: 115200 });
  assert.deepEqual(service.listSessions({ scope: GLOBAL }).map(strip), [{
    id: 'serial-log-1',
    sessionType: 'serial',
    name: 'COM9 #1',
    project: 'test-project',
    agent: null,
    openedBy: 'human',
    state: 'open',
    active: false,
    unread: false,
    presence: 'online',
    reachability: 'online',
    interfacePresence: 'online',
    path: 'COM9',
    baudRate: 115200,
    kind: 'native',
    dataBits: 7,
    parity: 'odd',
    stopBits: 2,
    flow: 'rtscts',
    rts: true,
    dtr: true,
  }]);
});

test('SerialLogService: close releases only the matching session', async () => {
  const events = [];
  const service = new SerialLogService({
    createSession: (options) => new FakeSession(options, events),
  });

  const session = await service.open({
    projectKey: 'test-project', path: 'COM1', baudRate: 115200 });
  const id = session.getInfo().id;

  assert.equal(await service.close('missing', { scope: GLOBAL }), false);
  assert.equal(await service.close(id, { scope: GLOBAL }), true);
  assert.equal(session.closed, true);
  assert.equal(service.findSerialSession({ scope: GLOBAL }), null);
  assert.equal(await service.close(id, { scope: GLOBAL }), false);
});

test('SerialLogService: two sessions stay open concurrently and closing one leaves the other', async () => {
  const events = [];
  const service = new SerialLogService({
    createSession: (options) => new FakeSession(options, events),
  });

  const first = await service.open({
    projectKey: 'test-project', path: 'COM1', baudRate: 115200 });
  const second = await service.open({
    projectKey: 'test-project', path: 'COM2', baudRate: 9600 });

  assert.equal(await service.close(second.getInfo().id, { scope: GLOBAL }), true);
  assert.equal(second.closed, true);
  assert.equal(first.closed, false);
  assert.equal(service.getSession(second.getInfo().id, { scope: GLOBAL }), null);
  assert.equal(service.getSession(first.getInfo().id, { scope: GLOBAL }), first);
  assert.equal(service.findSerialSession({ scope: GLOBAL }), null, 'no default latest session');
  assert.equal(service.findSerialSession({ sessionId: first.getInfo().id, scope: GLOBAL }), first, 'explicit lookup still resolves the remaining session');
  assert.deepEqual(service.listSessions({ scope: GLOBAL }).map((session) => session.id), [first.getInfo().id]);

  assert.equal(await service.close(first.getInfo().id, { scope: GLOBAL }), true);
  assert.equal(service.findSerialSession({ scope: GLOBAL }), null);
  assert.deepEqual(service.listSessions({ scope: GLOBAL }), []);
});

test('SerialLogService: subscribe and write work for any open session', async () => {
  const events = [];
  const service = new SerialLogService({
    createSession: (options) => new FakeSession(options, events),
  });

  const first = await service.open({
    projectKey: 'test-project', path: 'COM1', baudRate: 115200 });
  await service.open({
    projectKey: 'test-project', path: 'COM2', baudRate: 115200 });
  const firstId = first.getInfo().id;

  const frames = [];
  const unsubscribe = service.subscribe(firstId, (frame) => frames.push(frame), { scope: GLOBAL });
  assert.deepEqual(frames, [
    {
      type: 'snapshot',
      session: { id: firstId, path: 'COM1', baudRate: 115200 },
      lines: [],
    },
  ]);
  unsubscribe();

  assert.deepEqual(await service.write(firstId, 'AT\r\n', { scope: GLOBAL, source: 'agent' }), { bytesWritten: 4 });
  assert.deepEqual(first.writes, [{ data: 'AT\r\n', source: 'agent' }]);

  await assert.rejects(
    service.write('missing', 'AT', { scope: GLOBAL }),
    (error) => error.code === 'session/not-found',
  );
  assert.throws(
    () => service.subscribe('missing', () => {}, { scope: GLOBAL }),
    (error) => error.code === 'session/not-found',
  );
});

class TestSerialTransport {
  constructor() {
    this.opened = false;
    this.writes = [];
    this.dataListener = null;
  }

  async open() {
    this.opened = true;
  }

  async close() {
    this.opened = false;
    this.dataListener = null;
  }

  onData(listener) {
    this.dataListener = listener;
    return () => {
      this.dataListener = null;
    };
  }

  onError() {
    return () => {};
  }

  onClose() {
    return () => {};
  }

  async setSignals() {}

  async write(data) {
    this.writes.push(data);
    return { bytesWritten: data.length };
  }
}

test('SerialLogService: real sessions stay independent for RX, TX, list, and dispose', async () => {
  const transports = [];
  const service = new SerialLogService({
    transportFactory: () => {
      const transport = new TestSerialTransport();
      transports.push(transport);
      return transport;
    },
  });

  const first = await service.open({
    projectKey: 'test-project', path: 'COM1', baudRate: 115200, kind: 'native' });
  const second = await service.open({
    projectKey: 'test-project', path: 'COM2', baudRate: 9600, kind: 'bridge' });

  assert.deepEqual(
    service.listSessions({ scope: GLOBAL }).map((session) => [session.id, session.path, session.kind, session.state]),
    [
      [first.getInfo().id, 'COM1', 'native', 'open'],
      [second.getInfo().id, 'COM2', 'bridge', 'open'],
    ],
  );
  assert.equal(service.findSerialSession({ scope: GLOBAL }), null, 'no default latest session');
  assert.equal(service.findSerialSession({ sessionId: second.getInfo().id, scope: GLOBAL }), second);

  await service.write(second.getInfo().id, 'pong\n', { scope: GLOBAL });
  assert.equal(transports[0].writes.length, 0);
  assert.equal(transports[1].writes[0].toString(), 'pong\n');
  assert.deepEqual(second.getSnapshot().lines.map((line) => [line.text, line.source, line.kind]), [
    ['pong', 'human', 'tx'],
  ]);

  transports[0].dataListener?.(Buffer.from('rx\n'));
  assert.deepEqual(first.getSnapshot().lines.map((line) => line.text), ['rx']);
  assert.deepEqual(second.getSnapshot().lines.map((line) => line.text), ['pong']);

  await service.dispose();
  assert.equal(transports[0].opened, false);
  assert.equal(transports[1].opened, false);
  assert.deepEqual(service.listSessions({ scope: GLOBAL }), []);
});

test('SerialLogService: a close timeout keeps the transport available for retry', async () => {
  let closeAttempts = 0;
  const transport = {
    async open() {},
    async close() {
      closeAttempts += 1;
      if (closeAttempts === 1) {
        throw Object.assign(new Error('worker still owns the port'), { code: 'session/close-timeout' });
      }
    },
  };
  const service = new SerialLogService({ transportFactory: () => transport });
  const session = await service.open({
    projectKey: 'test-project', path: 'COM18', baudRate: 115200 });
  const { id } = session.getInfo();

  await assert.rejects(service.close(id, { scope: GLOBAL }), { code: 'session/close-timeout' });
  assert.equal(service.findSerialSession({ sessionId: id, scope: GLOBAL }), session);
  assert.equal(service.findSerialSession({ scope: GLOBAL }), null, 'no default latest session');
  assert.equal(await service.close(id, { scope: GLOBAL }), true);
  assert.equal(closeAttempts, 2);
  assert.equal(service.findSerialSession({ scope: GLOBAL }), null);
});

test('SerialLogService: subscribe delegates to the active session and reports unknown ids', async () => {
  const events = [];
  const service = new SerialLogService({
    createSession: (options) => new FakeSession(options, events),
  });

  const session = await service.open({
    projectKey: 'test-project', path: 'COM1', baudRate: 115200 });
  const frames = [];
  const unsubscribe = service.subscribe(session.getInfo().id, (frame) => frames.push(frame), { scope: GLOBAL });

  assert.deepEqual(frames, [
    {
      type: 'snapshot',
      session: {
        id: 'serial-log-1',
        path: 'COM1',
        baudRate: 115200,
      },
      lines: [],
    },
  ]);
  unsubscribe();
  assert.throws(
    () => service.subscribe('missing', () => {}, { scope: GLOBAL }),
    (error) => error.code === 'session/not-found',
  );
});

test('SerialLogService: dispose closes the active session once', async () => {
  const events = [];
  const service = new SerialLogService({
    createSession: (options) => new FakeSession(options, events),
  });

  const session = await service.open({
    projectKey: 'test-project', path: 'COM1', baudRate: 115200 });
  await service.dispose();
  assert.equal(session.closed, true);
  assert.equal(service.findSerialSession({ scope: GLOBAL }), null);
  await service.dispose();
  assert.deepEqual(events, ['open:serial-log-1', 'close:serial-log-1']);
});

test('SerialLogService: dispose closes every open session', async () => {
  const events = [];
  const service = new SerialLogService({
    createSession: (options) => new FakeSession(options, events),
  });

  const first = await service.open({
    projectKey: 'test-project', path: 'COM1', baudRate: 115200 });
  const second = await service.open({
    projectKey: 'test-project', path: 'COM2', baudRate: 9600 });
  await service.dispose();

  assert.equal(first.closed, true);
  assert.equal(second.closed, true);
  assert.equal(service.findSerialSession({ scope: GLOBAL }), null);
  assert.deepEqual(service.listSessions({ scope: GLOBAL }), []);
  assert.deepEqual(events, [
    'open:serial-log-1',
    'open:serial-log-2',
    'close:serial-log-1',
    'close:serial-log-2',
  ]);
});

test('SerialLogService: open rethrows normalized port errors instead of swallowing them', async () => {
  const service = new SerialLogService({
    createSession: (options) => ({
      options,
      getInfo: () => ({ id: options.id, path: options.path, baudRate: options.baudRate }),
      async open() {
        throw Object.assign(new Error('port is busy'), { code: 'port/busy' });
      },
      async close() {},
    }),
  });

  await assert.rejects(service.open({
    projectKey: 'test-project', path: 'COM1', baudRate: 115200 }), (error) => {
    assert.equal(error.code, 'port/busy');
    return true;
  });
  assert.equal(service.findSerialSession({ scope: GLOBAL }), null);
});

test('SerialLogService: withFlashSuspended owns suspend, output, workflow events and resume', async () => {
  const events = [];
  const service = new SerialLogService({
    catalog: { list: async () => [{ path: 'COM1', stableId: 'USB\\TEST\\COM1' }] },
    createSession: (options) => new FakeSession(options, events),
  });
  await service.open({
    projectKey: 'test-project', path: 'COM1', baudRate: 115200 });

  const binding = service.operationBindingOf('serial-log-1', { scope: GLOBAL });
  const planned = { ...binding, planDigest: 'plan-serial-1' };
  const result = await service.withFlashSuspended('flash', async (flash) => {
    flash.output('esptool output');
    flash.event('plan ready', 'plan');
    return { ok: true, action: 'flash' };
  }, { scope: GLOBAL, sessionId: 'serial-log-1', planned, currentPlanDigest: 'plan-serial-1' });

  assert.deepEqual(result, { ok: true, action: 'flash' });
  assert.deepEqual(events, [
    'open:serial-log-1',
    'suspend:serial-log-1',
    'workflow:start:flash started; serial session suspended for esptool.',
    'flash-output:esptool output',
    'workflow:plan:plan ready',
    'resume:serial-log-1',
    'workflow:resume:Serial session resumed after flash.',
  ]);
});

test('SerialLogService: withFlashSuspended resumes when the work throws', async () => {
  const events = [];
  const service = new SerialLogService({
    catalog: { list: async () => [{ path: 'COM1', stableId: 'USB\\TEST\\COM1' }] },
    createSession: (options) => new FakeSession(options, events),
  });
  await service.open({
    projectKey: 'test-project', path: 'COM1', baudRate: 115200 });

  await assert.rejects(
    service.withFlashSuspended('flash', async () => {
      throw new Error('esptool exploded');
    }, {
      scope: GLOBAL,
      sessionId: 'serial-log-1',
      planned: { ...service.operationBindingOf('serial-log-1', { scope: GLOBAL }), planDigest: 'plan-serial-2' },
      currentPlanDigest: 'plan-serial-2',
    }),
    /esptool exploded/,
  );
  assert.ok(events.includes('suspend:serial-log-1'));
  assert.ok(events.includes('resume:serial-log-1'));
});

test('SerialLogService: withFlashSuspended parks a lost device instead of resuming it', async () => {
  const events = [];
  const service = new SerialLogService({
    catalog: { list: async () => [{ path: 'COM1', stableId: 'USB\\TEST\\COM1' }] },
    createSession: (options) => new FakeSession(options, events),
  });
  await service.open({
    projectKey: 'test-project', path: 'COM1', baudRate: 115200 });

  await service.withFlashSuspended('flash', async (flash) => {
    flash.markDeviceLost('烧录期间设备离线');
    return { ok: false, error: { code: 'flash/device-lost', message: 'lost' } };
  }, {
    scope: GLOBAL,
    sessionId: 'serial-log-1',
    planned: { ...service.operationBindingOf('serial-log-1', { scope: GLOBAL }), planDigest: 'plan-serial-3' },
    currentPlanDigest: 'plan-serial-3',
  });

  assert.equal(events.includes('resume:serial-log-1'), false, 'a lost device must not be resumed');
  assert.ok(events.includes('device-lost:烧录期间设备离线'));
  assert.ok(events.includes('workflow:offline:烧录期间设备离线'));
});

test('SerialLogService: withFlashSuspended rewrites a successful result when resume fails', async () => {
  const events = [];
  const service = new SerialLogService({
    catalog: { list: async () => [{ path: 'COM1', stableId: 'USB\\TEST\\COM1' }] },
    createSession: (options) => new FakeSession(options, events),
  });
  const session = await service.open({
    projectKey: 'test-project', path: 'COM1', baudRate: 115200 });
  session.resumeAfterFlash = async () => {
    throw new Error('COM7 disappeared');
  };

  const result = await service.withFlashSuspended('flash', async () => ({ ok: true, action: 'flash' }), {
    scope: GLOBAL,
    sessionId: 'serial-log-1',
    planned: { ...service.operationBindingOf('serial-log-1', { scope: GLOBAL }), planDigest: 'plan-serial-4' },
    currentPlanDigest: 'plan-serial-4',
  });

  assert.deepEqual(result, {
    ok: false,
    error: { code: 'flash/resume-failed', message: 'COM7 disappeared' },
  });
});

test('SerialLogService: withFlashSuspended fails fast without an active session', async () => {
  const events = [];
  const service = new SerialLogService({
    createSession: (options) => new FakeSession(options, events),
  });

  await assert.rejects(
    service.withFlashSuspended('flash', async () => ({ ok: true }), { scope: GLOBAL }),
    (error) => {
      assert.equal(error.code, 'session/not-found');
      return true;
    },
  );
  assert.equal(events.length, 0);
});

test('SerialLogService: stableId resolves the current path through the catalog', async () => {
  let ports = [
    { stableId: 'usb-stable', path: 'COM7' },
    { stableId: 'other', path: 'COM8' },
  ];
  const service = new SerialLogService({
    createSession: (options) => new FakeSession(options, []),
    catalog: {
      list: async () => ports,
    },
  });

  const session = await service.open({
    projectKey: 'test-project',
    path: 'COM7',
    baudRate: 115200,
    kind: 'native',
    stableId: 'usb-stable',
    maxLines: 500,
    maxBytes: 65536,
  });

  assert.equal(session.options.stableId, 'usb-stable');
  assert.equal(session.options.maxLines, 500);
  assert.equal(session.options.maxBytes, 65536);
  assert.deepEqual(await session.options.resolvePort(), { path: 'COM7' });

  ports = [{ stableId: 'usb-stable', path: 'COM9' }];
  assert.deepEqual(await session.options.resolvePort(), { path: 'COM9' });

  ports = [];
  assert.equal(await session.options.resolvePort(), null);
});

class FakeSshTerminalSession {
  constructor(options, events = []) {
    this.options = options;
    this.events = events;
    this.transport = 'ssh';
    this.terminal = true;
    this.state = 'disconnected';
    this.closed = false;
    this.opened = false;
    this.writes = [];
    this.listeners = new Set();
  }

  getInfo() {
    return {
      id: this.options.id,
      transport: 'ssh',
      terminal: true,
      host: this.options.host,
      user: this.options.user,
      port: this.options.port,
      label: `${this.options.user}@${this.options.host}`,
      state: this.state,
    };
  }

  getState() {
    return this.state;
  }

  async open() {
    this.opened = true;
    this.state = 'connected';
    this.events.push(`open:${this.options.id}`);
    return this;
  }

  async close() {
    this.closed = true;
    this.state = 'disconnected';
    this.events.push(`close:${this.options.id}`);
  }

  subscribe(listener) {
    this.listeners.add(listener);
    listener({ type: 'snapshot', session: this.getInfo(), lines: [], droppedLines: 0 });
    return () => {
      this.listeners.delete(listener);
    };
  }

  async write(data, { source = 'human' } = {}) {
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    this.writes.push({ data, source });
    return { bytesWritten: buffer.length };
  }
}

test('SerialLogService: openSshTerminal stores SSH sessions without replacing the active serial session', async () => {
  const events = [];
  const service = new SerialLogService({
    createSession: (options) => new FakeSession(options, events),
    createSshTerminalSession: (options) => new FakeSshTerminalSession(options, events),
  });

  const serial = await service.open({
    projectKey: 'test-project', path: 'COM1', baudRate: 115200 });
  const firstSsh = await service.openSshTerminal({
    projectKey: 'test-project', host: 'example.com', user: 'alice' });
  const secondSsh = await service.openSshTerminal({
    projectKey: 'test-project', host: '10.0.0.2', user: 'bob', port: 2222 });

  assert.equal(firstSsh.getInfo().id, 'ssh-1');
  assert.equal(secondSsh.getInfo().id, 'ssh-2');
  assert.equal(service.getSshTerminalSession('ssh-1', { scope: GLOBAL }), firstSsh);
  assert.equal(service.getSshTerminalSession('ssh-2', { scope: GLOBAL }), secondSsh);
  assert.equal(service.getSshTerminalSession(serial.getInfo().id, { scope: GLOBAL }), null);
  assert.equal(service.getSession('ssh-2', { scope: GLOBAL }), secondSsh);
  // RFC §1.3：没有“默认最新 SSH 会话”；只能显式按 id 解析（Channel 描述符同样按 id）。
  assert.equal(service.getActiveSshTerminalSession, undefined, '旧 active SSH 指针已删除（D5）');
  assert.equal(service.channelDescriptor({ devSessionId: 'ssh-2', scope: GLOBAL })?.source, 'ssh');
  assert.equal(service.channelDescriptor({ devSessionId: 'missing', scope: GLOBAL }), null);
  assert.equal(service.findSerialSession({ scope: GLOBAL }), null, 'no default latest session');
  assert.equal(service.findSerialSession({ sessionId: serial.getInfo().id, scope: GLOBAL }), serial, 'explicit serial lookup resolves after SSH opens');
  assert.equal(service.listSessions({ scope: GLOBAL })[0].transport, undefined, 'serial entries keep their existing shape');
  // 两类条目都有 11 个冻结字段：SSH 也有 kind（=unknown，没有芯片分类）与 sessionType（=ssh）。
  assert.deepEqual(service.listSessions({ scope: GLOBAL }).map(strip)[1], {
    id: 'ssh-1',
    sessionType: 'ssh',
    name: 'alice@example.com:22 #1',
    project: 'test-project',
    agent: null,
    openedBy: 'human',
    state: 'open',
    active: false,
    unread: false,
    presence: 'online',
    reachability: 'online',
    interfacePresence: 'online',
    transport: 'ssh',
    kind: 'unknown',
    terminal: true,
    host: 'example.com',
    user: 'alice',
    port: 22,
    label: 'alice@example.com',
  });
  assert.deepEqual(service.listSessions({ scope: GLOBAL }).map(strip)[2], {
    id: 'ssh-2',
    sessionType: 'ssh',
    name: 'bob@10.0.0.2:2222 #1',
    project: 'test-project',
    agent: null,
    openedBy: 'human',
    state: 'open',
    active: false,
    unread: false,
    presence: 'online',
    reachability: 'online',
    interfacePresence: 'online',
    transport: 'ssh',
    kind: 'unknown',
    terminal: true,
    host: '10.0.0.2',
    user: 'bob',
    port: 2222,
    label: 'bob@10.0.0.2',
  });

  assert.equal(await service.close(secondSsh.getInfo().id, { scope: GLOBAL }), true);
  assert.equal(secondSsh.closed, true);
  assert.equal(service.findSerialSession({ sessionId: serial.getInfo().id, scope: GLOBAL }), serial);

  await service.dispose();
  assert.equal(serial.closed, true);
  assert.equal(firstSsh.closed, true);
});

test('SerialLogService: openSshTerminal publishes session.opening then session.opened (the shell tree updates live)', async () => {
  const frames = [];
  const service = new SerialLogService({
    createSession: (options) => new FakeSession(options, []),
    createSshTerminalSession: (options) => new FakeSshTerminalSession(options, []),
  });
  service.setEvents({ publish: (type, data) => frames.push({ type, data }) });

  const session = await service.openSshTerminal({
    projectKey: 'test-project', host: 'example.com', user: 'alice', name: '生产机', scope: GLOBAL });

  // 壳树只靠这两帧实时长出新行；少一帧就要等下一次连接重置才看得到。
  assert.deepEqual(frames.map((frame) => frame.type), ['session.opening', 'session.opened']);
  assert.equal(frames[0].data.session.id, session.getInfo().id);
  assert.equal(frames[0].data.session.name, '生产机');
  assert.equal(frames[0].data.session.state, 'opening');
  assert.equal(frames[0].data.session.presence, 'online');
  assert.equal(frames[1].data.session.id, session.getInfo().id);
  assert.equal(frames[1].data.session.sessionType, 'ssh');
  assert.equal(frames[1].data.session.state, 'open');
  assert.equal(frames[1].data.session.presence, 'online');
});

test('SerialLogService: a failed SSH open publishes session.error and leaves no session behind', async () => {
  const frames = [];
  const service = new SerialLogService({
    createSession: (options) => new FakeSession(options, []),
    createSshTerminalSession: (options) => {
      const session = new FakeSshTerminalSession(options, []);
      session.open = async () => {
        const error = new Error('connect refused');
        error.code = 'ssh/connection-failed';
        throw error;
      };
      return session;
    },
  });
  service.setEvents({ publish: (type, data) => frames.push({ type, data }) });

  await assert.rejects(() => service.openSshTerminal({
    projectKey: 'test-project', host: '10.0.0.9', user: 'dev', scope: GLOBAL }), /connect refused/);

  // T1 → T3 成对：先出现"打开中"那一行，再用同一条 id 的失败投影收掉它。
  assert.deepEqual(frames.map((frame) => frame.type), ['session.opening', 'session.error']);
  assert.equal(frames[1].data.session.state, 'error');
  assert.equal(frames[1].data.error.code, 'ssh/connection-failed');
  assert.deepEqual(service.listSessions({ scope: GLOBAL }), []);
});

test('SerialLogService: SSH subscriptions and writes reuse the per-session API', async () => {
  const service = new SerialLogService({
    createSession: (options) => new FakeSession(options, []),
    createSshTerminalSession: (options) => new FakeSshTerminalSession(options, []),
  });
  const ssh = await service.openSshTerminal({
    projectKey: 'test-project', host: 'h', user: 'u' });
  const id = ssh.getInfo().id;

  const frames = [];
  const unsubscribe = service.subscribe(id, (frame) => frames.push(frame), { scope: GLOBAL });
  assert.equal(frames[0].type, 'snapshot');
  assert.equal(frames[0].session.transport, 'ssh');
  unsubscribe();

  assert.deepEqual(await service.write(id, 'ls\n', { scope: GLOBAL, source: 'agent' }), { bytesWritten: 3 });
  assert.equal(ssh.writes[0].data, 'ls\n');
  assert.equal(ssh.writes[0].source, 'agent');

  await assert.rejects(service.write('missing', 'x', { scope: GLOBAL }), (error) => error.code === 'session/not-found');
  assert.throws(() => service.subscribe('missing', () => {}, { scope: GLOBAL }), (error) => error.code === 'session/not-found');
  await service.dispose();
});

test('SerialLogService: onLine forwards data frames only and onSessionEnd fires on close', async () => {
  const lines = [];
  const ends = [];
  const listeners = new Set();
  class TapSession {
    constructor(options) {
      this.id = options.id;
    }
    async open() {
      return this;
    }
    async close() {}
    getInfo() {
      return { id: this.id, path: 'COM1', baudRate: 115200 };
    }
    subscribe(listener) {
      listeners.add(listener);
      listener({ type: 'snapshot', lines: [{ text: 'history' }] });
      return () => listeners.delete(listener);
    }
    emit(frame) {
      for (const listener of [...listeners]) listener(frame);
    }
  }
  const service = new SerialLogService({ createSession: (options) => new TapSession(options) });
  const offLine = service.onLine(({ sessionId, line }) => lines.push(`${sessionId}:${line.text}`));
  const offEnd = service.onSessionEnd(({ sessionId }) => ends.push(sessionId));
  const session = await service.open({
    projectKey: 'test-project', path: 'COM1', baudRate: 115200 });
  const id = session.getInfo().id;

  session.emit({ type: 'data', lines: [{ text: 'new-1' }, { text: 'new-2' }] });
  assert.deepEqual(lines, [`${id}:new-1`, `${id}:new-2`], 'snapshot lines must not be replayed');

  await service.close(id, { scope: GLOBAL });
  assert.deepEqual(ends, [id]);

  offLine();
  offEnd();
  await service.dispose();
});

test('SerialLogService.write serialises concurrent writes to one session', async () => {
  const events = [];
  const service = new SerialLogService({
    createSession: (options) => new FakeSession(options, events),
  });
  const session = await service.open({
    projectKey: 'test-project', path: 'COM18', baudRate: 115200 });
  const order = [];
  session.write = async (data) => {
    order.push(`start:${data}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
    order.push(`end:${data}`);
    return { bytesWritten: String(data).length };
  };

  await Promise.all([
    service.write(session.getInfo().id, 'A', { scope: GLOBAL }),
    service.write(session.getInfo().id, 'B', { scope: GLOBAL }),
  ]);

  assert.deepEqual(order, ['start:A', 'end:A', 'start:B', 'end:B']);
  service.dispose();
});

test('SerialLogService.open resolves kind and chip from the port catalog', async () => {
  const seen = [];
  const service = new SerialLogService({
    catalog: {
      list: async () => [{ path: 'COM18', kind: 'native', chip: 'ESP32 USB Serial/JTAG', stableId: 'usb-303a' }],
    },
    createSession: (options) => {
      seen.push(options);
      return new FakeSession(options, []);
    },
  });

  await service.open({
    projectKey: 'test-project', path: 'COM18', baudRate: 115200 });

  assert.equal(seen.length, 1);
  assert.equal(seen[0].kind, 'native');
  assert.equal(seen[0].chip, 'ESP32 USB Serial/JTAG');
  service.dispose();
});

test('SerialLogService detects a disappearing intermittent port through the catalog', async () => {
  const ports = [{ path: 'COM19', stableId: 'usb-19', kind: 'native' }];
  const lost = [];
  const service = new SerialLogService({
    catalog: { list: async () => ports.slice() },
    createSession: (options) => {
      const session = new FakeSession(options, []);
      session.noteDeviceLost = async (reason) => {
        lost.push(reason);
      };
      const baseInfo = session.getInfo.bind(session);
      session.getInfo = () => ({ ...baseInfo(), state: session.state });
      return session;
    },
  });

  await service.open({
    projectKey: 'test-project', path: 'COM19', baudRate: 115200, stableId: 'usb-19' });
  ports.length = 0;
  await new Promise((resolve) => setTimeout(resolve, 2300));

  assert.equal(lost.length >= 1, true, 'device loss should be reported');
  service.dispose();
});

test('SerialLogService does not guess another device with the same VID/PID', async () => {
  let captured = null;
  const service = new SerialLogService({
    catalog: {
      list: async () => [{ path: 'COM19', stableId: 'esp32-two', vendorId: '303A', productId: '1001' }],
    },
    createSession: (options) => {
      captured = options;
      return new FakeSession(options, []);
    },
  });

  await service.open({
    projectKey: 'test-project',
    path: 'COM19',
    baudRate: 115200,
    stableId: 'esp32-two',
  });

  service.catalog = {
    list: async () => [{ path: 'COM18', stableId: 'esp32-one', vendorId: '303A', productId: '1001' }],
  };
  const resolved = await captured.resolvePort();
  assert.equal(resolved, null, 'a different board with the same VID/PID must not be adopted');
  assert.equal(captured.vendorId, '303A');
  assert.equal(captured.productId, '1001');
  service.dispose();
});

/**
 * `service.open()` 里的 `reconnectDelaysMs` 副本（记录 §三 2 申报的唯一行为收紧）。
 *
 * 四个入口都先过 `parseSerialOpenOptions`，所以这条副本只在有人绕过入口直调服务时
 * 可见；正因为看不见，它的码和文案必须与词汇表逐字一致——否则同一段规则就有了
 * 两个说法。这里不手抄文案，直接拿词汇表那句当期望值。
 */
test('SerialLogService: a bad reconnect backoff is refused with the vocabulary code and sentence', async () => {
  for (const reconnectDelaysMs of [[10, 1.5], [10, '20'], [10, -1], []]) {
    const vocabulary = parseSerialOpenOptions({ path: 'COM3', baudRate: 115200, reconnectDelaysMs });
    assert.equal(vocabulary.ok, false, JSON.stringify(reconnectDelaysMs));

    const service = new SerialLogService({ createSession: (options) => new FakeSession(options, []) });
    await assert.rejects(
      service.open({
    projectKey: 'test-project', path: 'COM3', baudRate: 115200, reconnectDelaysMs }),
      (error) => {
        assert.equal(error.code, 'session/validation-failed', JSON.stringify(reconnectDelaysMs));
        assert.equal(error.message, vocabulary.message, JSON.stringify(reconnectDelaysMs));
        return true;
      },
    );
    service.dispose();
  }

  // 合法值两边都接受：收紧的是「非整数」，不是整条字段。
  assert.equal(parseSerialOpenOptions({ path: 'COM3', baudRate: 115200, reconnectDelaysMs: [10, 20] }).ok, true);
  const service = new SerialLogService({ createSession: (options) => new FakeSession(options, []) });
  const session = await service.open({
    projectKey: 'test-project', path: 'COM3', baudRate: 115200, reconnectDelaysMs: [10, 20] });
  assert.equal(session.getInfo().path, 'COM3');
  service.dispose();
});

test('renameSession: writes through registry.setName and leaves agent/project untouched', async () => {
  const registry = new SessionRegistry();
  const service = new SerialLogService({
    // 这份假会话报芯片分类（kind），用来证明改名不动 kind，也不动 project/agent。
    createSession: (options) => ({
      getInfo: () => ({ id: options.id, path: options.path, baudRate: options.baudRate, kind: 'native' }),
      getState: () => 'connected',
      async open() {},
      async close() {},
    }),
    createSshTerminalSession: (options) => new FakeSshTerminalSession(options, []),
    registry,
  });
  const serial = await service.open({ path: 'COM3', baudRate: 115200, kind: 'native', projectKey: 'project-a', channel: 'tool' });
  const agentOpened = await service.openSshTerminal({ host: 'h', user: 'u', projectKey: 'project-a', channel: 'tool' });
  const ids = [serial.getInfo().id, agentOpened.getInfo().id];
  const before = Object.fromEntries(
    service.listSessions({ scope: GLOBAL }).map((entry) => [entry.id, { project: entry.project, agent: entry.agent }]),
  );

  for (const id of ids) {
    assert.equal(service.renameSession(id, ' 车间一号 ', { scope: GLOBAL }), true, '改名返回是否真的变了');
    assert.equal(registry.nameOf(id), '车间一号', '名字落在 registry.setName，存储值是 trim 后的值（§3.5）');
    assert.equal(service.renameSession(id, '车间一号', { scope: GLOBAL }), false, '同名重复调用是幂等空操作');
  }

  for (const entry of service.listSessions({ scope: GLOBAL })) {
    assert.equal(entry.name, '车间一号');
    // 改名只改名字：人工与 agent 打开的会话都允许改，但 project/agent 一个都不动。
    assert.deepEqual({ project: entry.project, agent: entry.agent }, before[entry.id]);
    assert.equal(entry.openedBy, 'agent', 'openedBy 由通道决定，改名改不动它');
  }
  // 账号归属仍按项目隔离：改名没有把会话挪到别的项目。
  assert.equal(service.listSessions({ scope: GLOBAL }).every((entry) => entry.project === 'project-a'), true);
});

test('listSessions without scope throws (main behavior preserved)', async () => {
  const registry = new SessionRegistry();
  const service = new SerialLogService({
    createSession: (options) => new FakeSession(options, []),
    createSshTerminalSession: (options) => new FakeSshTerminalSession(options, []),
    registry,
  });
  await service.open({
    projectKey: 'test-project', path: 'COM3', baudRate: 115200 });
  await service.openSshTerminal({
    projectKey: 'test-project', host: 'h', user: 'u' });

  // 省略 scope 不是「所有项目」：有人真这么读，那就是越权读取，必须抛。
  assert.throws(() => service.listSessions(), TypeError);
  assert.throws(() => service.listSessions({}), TypeError);
  assert.throws(() => service.listSessions({ scope: null }), TypeError);
  assert.throws(() => service.listSessions({ scope: 'project-a' }), TypeError, '裸字符串不算作用域描述符');
  assert.equal(service.listSessions({ scope: GLOBAL }).length, 2, '写了 scope 才读得到');
  assert.equal(service.listSessions({ scope: { level: 'project', projectKey: 'project-z' } }).length, 0, '作用域真的在过滤');
});

test('renameSession requires a scope: a missing one is refused, never widened', async () => {
  const registry = new SessionRegistry();
  const service = new SerialLogService({
    createSession: (options) => new FakeSession(options, []),
    registry,
  });
  const session = await service.open({
    projectKey: 'test-project', path: 'COM3', baudRate: 115200 });
  const id = session.getInfo().id;

  assert.throws(() => service.renameSession(id, '新名字'), TypeError);
  assert.equal(registry.nameOf(id), 'COM3 #1', '拒绝的改名不留痕');
  assert.equal(service.renameSession(id, '新名字', { scope: GLOBAL }), true);
  assert.equal(registry.nameOf(id), '新名字');

  // 名单外/不存在的 id 与「猜的 id」同形：false，不抛，不泄露会话是否存在。
  assert.equal(service.renameSession('serial-log-999', 'x', { scope: GLOBAL }), false);
  assert.equal(service.renameSession('serial-log-999', 'x', { scope: { level: 'project', projectKey: 'project-b' } }), false);
  assert.equal(service.renameSession(id, '', { scope: GLOBAL }), false, '空名字不是改名，投影仍要非空');
  assert.equal(registry.nameOf(id), '新名字');
});

/**
 * §3.5 存储值是「`trim` 后 1–40」：先 trim，再判空、再截断。
 *
 * 顺序反过来（先按 40 截再接 trim）会同时错两处：首尾空白一旦占满 40 个位置，
 * 真正的名字被挤掉；而空白本身又留在名字里，与「先 trim」的存储值不符。
 */
test('open: name is trimmed before the 1–40 check', async () => {
  const cases = [
    // 首尾空白 + 超长：trim 后 45 个字符，必须截到 40 个真实字符，且两头不带空白。
    ['  ' + 'X'.repeat(45) + '  ', 'X'.repeat(40)],
    // 前导空白占掉 4 个位置：先截断就会只剩 36 个字符，先 trim 才能完整留下 36 个。
    ['    ' + 'Y'.repeat(36), 'Y'.repeat(36)],
    // 首尾空白 + 未超长：空白不进存储值。
    ['  hello  ', 'hello'],
    // 控制字符先去掉，再 trim、再截断。
    ['\u0007  z\u0001z  ', 'zz'],
  ];

  for (const [input, expected] of cases) {
    const registry = new SessionRegistry();
    const service = new SerialLogService({
      createSession: (options) => new FakeSession(options, []),
      registry,
    });
    const session = await service.open({
    projectKey: 'test-project', path: 'COM3', baudRate: 115200, name: input });
    const stored = registry.nameOf(session.getInfo().id);
    assert.equal(stored, expected, `串口打开：${JSON.stringify(input)}`);
    assert.equal(stored, stored.trim(), '存储值不带首尾空白');
    assert.equal(stored.length <= 40, true, '存储值不超过 40');
    assert.equal(service.listSessions({ scope: GLOBAL })[0].name, expected);
    await service.dispose();
  }

  // SSH 打开与人工改名走同一个 cleanName：三处不一致就会有两个「先 trim 后截断」。
  const registry = new SessionRegistry();
  const service = new SerialLogService({
    createSession: (options) => new FakeSession(options, []),
    createSshTerminalSession: (options) => new FakeSshTerminalSession(options, []),
    registry,
  });
  const padded = '  ' + 'X'.repeat(45) + '  ';
  const ssh = await service.openSshTerminal({
    projectKey: 'test-project', host: 'h', user: 'u', name: padded, scope: GLOBAL });
  assert.equal(registry.nameOf(ssh.getInfo().id), 'X'.repeat(40), 'SSH 打开同样先 trim 再截断');

  const serial = await service.open({
    projectKey: 'test-project', path: 'COM4', baudRate: 115200 });
  assert.equal(service.renameSession(serial.getInfo().id, padded, { scope: GLOBAL }), true);
  assert.equal(registry.nameOf(serial.getInfo().id), 'X'.repeat(40), '改名同样先 trim 再截断');

  // 纯空白仍只表示「没给」，走兜底名而不是存一个空串。
  const blank = await service.openSshTerminal({
    projectKey: 'test-project', host: 'h', user: 'u', name: '    ', scope: GLOBAL });
  assert.equal(registry.nameOf(blank.getInfo().id), 'u@h:22 #1');
  await service.dispose();
});

test('SerialLogService: production registry/DevSessionIndex sync on open/close and SSH host/target separation', async () => {
  const events = [];
  const registry = new SessionRegistry();
  const service = new SerialLogService({
    registry,
    createSession: (options) => new FakeSession(options, events),
    createSshTerminalSession: (options) => new FakeSshTerminalSession(options, events),
  });
  const scope = (projectKey) => ({ level: 'project', projectKey });

  // 串口：open 即登记到同一 DevSessionIndex，executionHostId 按项目隔离且不冒充 targetDeviceId。
  const serialA = await service.open({ projectKey: 'project-a', path: 'COM1', baudRate: 115200 });
  const serialB = await service.open({ projectKey: 'project-b', path: 'COM2', baudRate: 115200 });
  const idA = serialA.getInfo().id;
  const idB = serialB.getInfo().id;
  const entryA = registry.resolve(idA, { scope: scope('project-a') });
  const entryB = registry.resolve(idB, { scope: scope('project-b') });
  assert.equal(entryA.targetDeviceId, null);
  assert.match(entryA.executionHostId, /^local-host:[0-9a-f]{16}$/);
  assert.match(entryB.executionHostId, /^local-host:[0-9a-f]{16}$/);
  assert.notEqual(entryA.executionHostId, entryB.executionHostId, '同一本机执行宿主跨项目不得复用同一 executionHostId');
  assert.equal(registry.devSessionIndex.devSession(idA)?.projectKey, 'project-a');
  assert.equal(registry.devSessionIndex.channel(entryA.channelId)?.devSessionId, idA);
  assert.equal(registry.devSessionIndex.devSession(idB)?.projectKey, 'project-b');

  // SSH：targetDeviceId 是 MCU 逻辑身份，executionHostId 是 SSH 宿主，两者不得相等。
  await assert.rejects(
    () => service.openSshTerminal({
      projectKey: 'project-a', host: '10.0.0.9', user: 'root', targetDeviceId: 'board-a', executionHostId: 'board-a',
    }),
    (error) => error?.code === 'ssh/validation-failed' && /executionHostId must not be used as targetDeviceId/.test(error.message),
  );
  await assert.rejects(
    () => service.openSshTerminal({
      projectKey: 'project-a', host: '10.0.0.9', user: 'root', targetDeviceId: 'COM7',
    }),
    (error) => error?.code === 'ssh/validation-failed' && /transport locator/.test(error.message),
  );
  const sshA = await service.openSshTerminal({
    projectKey: 'project-a', host: '10.0.0.9', user: 'root', targetDeviceId: 'board-a',
  });
  const sshB = await service.openSshTerminal({ projectKey: 'project-b', host: '10.0.0.9', user: 'root' });
  const sshIdA = sshA.getInfo().id;
  const sshEntryA = registry.resolve(sshIdA, { scope: scope('project-a') });
  const sshEntryB = registry.resolve(sshB.getInfo().id, { scope: scope('project-b') });
  assert.equal(sshEntryA.targetDeviceId, 'board-a');
  assert.match(sshEntryA.executionHostId, /^ssh-host:[0-9a-f]{16}$/);
  assert.notEqual(sshEntryA.targetDeviceId, sshEntryA.executionHostId);
  assert.equal(sshEntryB.targetDeviceId, null);
  assert.notEqual(sshEntryA.executionHostId, sshEntryB.executionHostId, '同一 SSH 主机跨项目生成各自 executionHostId');
  assert.equal(registry.devSessionIndex.devSession(sshIdA)?.targetDeviceId, 'board-a');
  assert.equal(registry.devSessionIndex.activeDevSessionForTarget('project-a', 'board-a'), sshIdA);

  // close：注册表移除时同步把索引标记 closed，目标活动槽释放。
  await service.close(idA, { scope: GLOBAL });
  await service.close(sshIdA, { scope: GLOBAL });
  assert.equal(registry.devSessionIndex.devSession(idA)?.state, 'closed');
  assert.equal(registry.devSessionIndex.devSession(sshIdA)?.state, 'closed');
  assert.equal(registry.devSessionIndex.activeDevSessionForTarget('project-a', 'board-a'), null);
  await service.dispose();
});
