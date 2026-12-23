import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { SerialSession } from '../host/serial-session.js';
import { SerialPortTransport } from '../host/serial-transport.js';
import { SerialLogService } from '../host/serial-service.js';
import { SessionRegistry, SESSION_KINDS } from '../host/session-registry.js';
import { GLOBAL_SCOPE as GLOBAL } from '../host/project-scope.js';
import { parseSerialConfigureOptions } from '../host/serial-open-options.js';
import { ACTION_LIST } from '../host/protocol.js';
import { TOOLS } from '../host/mcp-face.js';
import { DRIVER_REGISTRY } from '../host/driver-catalog.js';
import { actionHarness } from './action-harness.mjs';

class FakePort extends EventEmitter {
  constructor(options, { updateError = null } = {}) {
    super();
    this.options = options;
    this.isOpen = true;
    this.updateError = updateError;
    this.updates = [];
  }

  open(callback) {
    queueMicrotask(() => callback(null));
  }

  set(_options, callback) {
    queueMicrotask(() => callback(null));
  }

  update(options, callback) {
    this.updates.push(options);
    queueMicrotask(() => callback(this.updateError));
  }

  flush(callback) {
    queueMicrotask(() => callback(null));
  }

  close(callback) {
    this.isOpen = false;
    queueMicrotask(() => callback(null));
  }

  write(_data, callback) {
    queueMicrotask(() => callback(null));
    return true;
  }
}

function transportWithPort(options = {}, scenario = {}) {
  const port = new FakePort(options, scenario);
  const transport = new SerialPortTransport({
    path: options.path ?? 'COM9',
    baudRate: options.baudRate ?? 115200,
    dataBits: options.dataBits ?? 8,
    parity: options.parity ?? 'none',
    stopBits: options.stopBits ?? 1,
    flow: options.flow ?? 'none',
    portFactory: () => port,
  });
  return { transport, port };
}

class FakeSessionTransport {
  constructor({
    updateError = null,
    baudRate = 115200,
    dataBits = 8,
    parity = 'none',
    stopBits = 1,
    flow = 'none',
  } = {}) {
    this.updateError = updateError;
    this.opened = false;
    this.closed = false;
    this.updates = [];
    this.settings = { baudRate, dataBits, parity, stopBits, flow };
  }

  async open() {
    this.opened = true;
  }

  async close() {
    this.closed = true;
  }

  onData() {
    return () => {};
  }

  onError() {
    return () => {};
  }

  onClose() {
    return () => {};
  }

  async setSignals() {}

  async write(data) {
    return { bytesWritten: data.length };
  }

  async update(options) {
    this.updates.push(options);
    if (this.updateError !== null) throw this.updateError;
    const fields = ['dataBits', 'parity', 'stopBits', 'flow']
      .filter((field) => options[field] !== undefined && options[field] !== this.settings[field]);
    if (fields.length > 0) {
      throw Object.assign(new Error(`unsupported framing: ${fields.join('/')}`), {
        code: 'port/update-unsupported',
        details: { cause: 'FramingUpdateUnsupported', fields },
      });
    }
    this.settings.baudRate = options.baudRate;
  }
}

test('serial configure vocabulary: validates each field and requires at least one', () => {
  assert.deepEqual(parseSerialConfigureOptions({ baudRate: 9600 }), { ok: true, options: { baudRate: 9600 } });
  assert.deepEqual(
    parseSerialConfigureOptions({ dataBits: 7, parity: 'even', stopBits: 2, flow: 'rtscts' }),
    { ok: true, options: { dataBits: 7, parity: 'even', stopBits: 2, flow: 'rtscts' } },
  );
  for (const [request, pattern] of [
    [{}, /at least one/],
    [{ baudRate: 0 }, /baudRate/],
    [{ baudRate: 1.5 }, /baudRate/],
    [{ dataBits: 4 }, /dataBits/],
    [{ parity: 'mark' }, /parity/],
    [{ stopBits: 3 }, /stopBits/],
    [{ flow: 'xon' }, /flow/],
  ]) {
    const parsed = parseSerialConfigureOptions(request);
    assert.equal(parsed.ok, false, JSON.stringify(request));
    assert.match(parsed.message, pattern);
  }
  assert.equal(parseSerialConfigureOptions(null).ok, false);
});

test('SerialPortTransport.update: baudRate uses port.update; framing changes are rejected without lying', async () => {
  const { transport, port } = transportWithPort();
  await transport.open();

  await transport.update({ baudRate: 921600, dataBits: 8, parity: 'none', stopBits: 1, flow: 'none' });
  assert.deepEqual(port.updates, [{ baudRate: 921600 }]);
  assert.equal(transport.baudRate, 921600);

  await assert.rejects(
    () => transport.update({ baudRate: 921600, dataBits: 7, parity: 'none', stopBits: 1, flow: 'none' }),
    (error) => error.code === 'port/update-unsupported'
      && error.details?.cause === 'FramingUpdateUnsupported'
      && error.details?.fields.includes('dataBits'),
  );
  assert.equal(port.updates.length, 1, '被拒绝的帧参数不调用驱动 update');
  assert.equal(transport.dataBits, 8, '被拒绝后 transport 自身字段不变');

  await transport.close();
  await assert.rejects(
    () => transport.update({ baudRate: 115200 }),
    (error) => error.code === 'port/not-open',
  );
});

test('SerialPortTransport.update: driver failure is reported as port/update-failed and keeps old baudRate', async () => {
  const driverError = Object.assign(new Error('SetCommState failed'), { code: 'ERR_SERIAL' });
  const { transport } = transportWithPort({}, { updateError: driverError });
  await transport.open();
  await assert.rejects(
    () => transport.update({ baudRate: 57600 }),
    (error) => error.code === 'port/update-failed' && /SetCommState/.test(error.message),
  );
  assert.equal(transport.baudRate, 115200);
  await transport.close();
});

test('SerialSession.configure: connected baudRate applies online; framing rejection leaves all fields untouched', async () => {
  const transport = new FakeSessionTransport();
  const session = new SerialSession({ id: 's1', path: 'COM9', baudRate: 115200, transport });
  await session.open();

  const info = await session.configure({ baudRate: 921600 });
  assert.equal(info.baudRate, 921600);
  assert.equal(session.getInfo().baudRate, 921600);
  assert.deepEqual(transport.updates, [{ baudRate: 921600, dataBits: 8, parity: 'none', stopBits: 1, flow: 'none' }]);

  transport.updateError = Object.assign(new Error('bad framing'), {
    code: 'port/update-unsupported',
    details: { cause: 'FramingUpdateUnsupported', fields: ['parity'] },
  });
  await assert.rejects(
    () => session.configure({ baudRate: 57600, parity: 'even' }),
    (error) => error.code === 'port/update-unsupported'
      && error.details?.fields?.[0] === 'parity'
      && error.details?.cause === 'FramingUpdateUnsupported',
  );
  assert.deepEqual(session.getInfo(), {
    id: 's1',
    path: 'COM9',
    baudRate: 921600,
    dataBits: 8,
    parity: 'none',
    stopBits: 1,
    flow: 'none',
    rts: false,
    dtr: false,
  });
  await assert.rejects(() => session.configure({ parity: 'mark' }), { code: 'session/validation-failed' });
  await session.close();
});

test('SerialSession.configure: waiting-device/offline stores values and the next open uses them', async () => {
  const transports = [];
  let failOpen = true;
  const session = new SerialSession({
    id: 's1',
    path: 'COM9',
    baudRate: 115200,
    transportFactory: () => {
      const transport = new FakeSessionTransport();
      transport.open = async () => {
        if (failOpen) throw Object.assign(new Error('not found'), { code: 'port/not-found' });
        transport.opened = true;
      };
      transports.push(transport);
      return transport;
    },
  });
  await assert.rejects(() => session.open());
  assert.equal(session.getState(), 'error');
  const info = await session.configure({ baudRate: 57600, dataBits: 7, parity: 'odd', stopBits: 2, flow: 'rtscts' });
  assert.equal(info.baudRate, 57600);
  assert.equal(info.dataBits, 7);
  assert.equal(info.parity, 'odd');
  assert.equal(info.stopBits, 2);
  assert.equal(info.flow, 'rtscts');

  failOpen = false;
  await session.open();
  const last = transports.at(-1);
  assert.equal(last.opened, true);
  // 新建的 transport 用的是存储下来的新参数（transportFactory 收到的 options 即 session 字段）。
  assert.equal(session.getInfo().baudRate, 57600);
  await session.close();
});

test('SerialSession.configure: connected transport without update rejects with structured error', async () => {
  const transport = new FakeSessionTransport();
  transport.update = undefined;
  const session = new SerialSession({ id: 's1', path: 'COM9', baudRate: 115200, transport });
  await session.open();
  await assert.rejects(
    () => session.configure({ baudRate: 57600 }),
    (error) => error.code === 'port/update-unsupported' && error.details?.cause === 'TransportUpdateMissing',
  );
  assert.equal(session.getInfo().baudRate, 115200);
  await session.close();
});

test('SerialLogService.configureSerialSession: updates projection and log writer meta; errors stay structured', async () => {
  const metaPatches = [];
  const archive = {
    async openSession() {
      return {
        appendLines: () => ({ accepted: 0, rejected: 0 }),
        stats: () => ({}),
        updateMeta: async (patch) => { metaPatches.push(patch); },
      };
    },
    rawPersisterOf: () => null,
    async closeSession() { return null; },
  };
  const transports = [];
  const service = new SerialLogService({
    transportFactory: () => {
      const transport = new FakeSessionTransport();
      transports.push(transport);
      return transport;
    },
  });
  service.setLogArchive(archive);
  const session = await service.open({ path: 'COM9', baudRate: 115200, name: 'Board' });
  const id = session.getInfo().id;
  metaPatches.length = 0;
  const projection = await service.configureSerialSession(id, { baudRate: 921600 }, { scope: GLOBAL });
  assert.equal(projection.baudRate, 921600);
  assert.equal(projection.dataBits, 8);
  assert.equal(projection.parity, 'none');
  assert.equal(projection.stopBits, 1);
  assert.equal(projection.flow, 'none');
  assert.equal(metaPatches.length, 1);
  assert.deepEqual(metaPatches[0], {
    baudRate: 921600, dataBits: 8, parity: 'none', stopBits: 1, flow: 'none',
  });
  assert.deepEqual(service.listSessions({ scope: GLOBAL })[0].baudRate, 921600);

  // 帧参数在线修改被驱动拒绝：结构化错误，投影不变，不再写 meta。
  await assert.rejects(
    () => service.configureSerialSession(id, { parity: 'even' }, { scope: GLOBAL }),
    (error) => error.code === 'port/update-unsupported' && error.details?.fields?.includes('parity'),
  );
  assert.equal(service.listSessions({ scope: GLOBAL })[0].parity, 'none');
  assert.equal(metaPatches.length, 1);

  // 参数校验、未知 id、非串口会话都拒绝。
  await assert.rejects(
    () => service.configureSerialSession(id, {}, { scope: GLOBAL }),
    { code: 'session/validation-failed' },
  );
  await assert.rejects(
    () => service.configureSerialSession('missing', { baudRate: 9600 }, { scope: GLOBAL }),
    { code: 'session/not-found' },
  );
  const registry = new SessionRegistry();
  registry.add({ id: 'ssh-1', kind: SESSION_KINDS.SSH_TERMINAL, session: { getInfo: () => ({ id: 'ssh-1' }) }, meta: {} });
  const serviceWithSsh = new SerialLogService({ registry });
  await assert.rejects(
    () => serviceWithSsh.configureSerialSession('ssh-1', { baudRate: 9600 }, { scope: GLOBAL }),
    { code: 'session/validation-failed' },
  );
  await service.dispose();
});

test('serial.configure: shell-only capability, no public 41/MCP tool change, root+shell only', async () => {
  assert.equal(ACTION_LIST.length, 41);
  assert.equal(TOOLS.some((tool) => /configure/i.test(tool.name)), false);
  const capability = DRIVER_REGISTRY.getCapability('serial.configure');
  assert.ok(capability);
  assert.equal(capability.action, null);
  assert.deepEqual([...capability.entries], ['shell']);
  assert.deepEqual({ ...capability.requires }, { humanTerminalInput: true });
  assert.equal(capability.mcp, null);
  assert.equal(DRIVER_REGISTRY.actionRowFor('serial.configure'), null);

  let calls = [];
  const sessions = {
    async configureSerialSession(sessionId, patch, { scope }) {
      calls.push({ sessionId, patch, scope });
      if (sessionId === 'bad') {
        throw Object.assign(new Error('driver refused'), {
          code: 'port/update-unsupported',
          details: { cause: 'FramingUpdateUnsupported', fields: ['dataBits'] },
        });
      }
      return { id: sessionId, sessionType: 'serial', baudRate: patch.baudRate ?? 115200 };
    },
  };
  const { dispatcher, callShell, clients, tokenForProject } = actionHarness({ services: { sessions } });
  const ok = await callShell('serial.configure', { sessionId: 's1', baudRate: 921600 });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.value.session.baudRate, 921600);
  assert.equal(calls[0].scope.level, 'global');
  assert.deepEqual(calls[0].patch, { baudRate: 921600 });

  const rejected = await callShell('serial.configure', { sessionId: 'bad', dataBits: 7 });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, 'port/update-unsupported');
  assert.deepEqual(rejected.error.details, { cause: 'FramingUpdateUnsupported', fields: ['dataBits'] });

  for (const [params, pattern] of [
    [{}, /sessionId/],
    [{ sessionId: 's1' }, /at least one/],
    [{ sessionId: 's1', baudRate: 0 }, /baudRate/],
    [{ sessionId: 's1', dataBits: 4 }, /dataBits/],
  ]) {
    const result = await callShell('serial.configure', params);
    assert.equal(result.ok, false, JSON.stringify(params));
    assert.equal(result.error.code, 'session/validation-failed');
    assert.match(result.error.message, pattern);
  }
  // 公开动作面看不到它；项目令牌经壳分派口被拒。
  const viaPublic = await dispatcher.dispatch(
    { action: 'serial.configure', params: { sessionId: 's1', baudRate: 9600 }, client: { kind: 'shell' } },
    { token: clients.rootToken },
  );
  assert.equal(viaPublic.ok, false);
  assert.equal(viaPublic.error.code, 'host/internal');
  const projectToken = tokenForProject('embedded-a', 'cli');
  const denied = await callShell('serial.configure', { sessionId: 's1', baudRate: 9600 }, { token: projectToken });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'host/unauthorized');
});
