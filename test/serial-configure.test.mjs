import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { SerialSession } from '../host/serial-session.js';
import { SerialPortTransport } from '../host/serial-transport.js';
import { SerialLogService } from '../host/serial-service.js';
import { SessionRegistry, CHANNEL_ROLE } from '../host/session-registry.js';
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
  constructor(options = {}) {
    const { updateError = null, openError = null, closeError = null, ...settings } = options;
    this.options = options;
    this.updateError = updateError;
    this.openError = openError;
    this.closeError = closeError;
    this.opened = false;
    this.closed = false;
    this.updates = [];
    this.signals = [];
    this.dataListener = null;
    this.errorListener = null;
    this.closeListener = null;
    this.settings = {
      baudRate: settings.baudRate ?? 115200,
      dataBits: settings.dataBits ?? 8,
      parity: settings.parity ?? 'none',
      stopBits: settings.stopBits ?? 1,
      flow: settings.flow ?? 'none',
    };
  }

  async open() {
    if (this.openError !== null) throw this.openError;
    this.opened = true;
  }

  async close() {
    if (this.closeError !== null) throw this.closeError;
    this.closed = true;
  }

  onData(listener) {
    this.dataListener = listener;
    return () => {
      this.dataListener = null;
    };
  }

  onError(listener) {
    this.errorListener = listener;
    return () => {
      this.errorListener = null;
    };
  }

  onClose(listener) {
    this.closeListener = listener;
    return () => {
      this.closeListener = null;
    };
  }

  async setSignals(signals) {
    this.signals.push(signals);
  }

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

  emitData(chunk) {
    this.dataListener?.(chunk);
  }
}

async function waitFor(predicate, timeoutMs = 300) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 2));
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

test('SerialSession.configure: connected baudRate applies online without reopening the port', async () => {
  const transports = [];
  const session = new SerialSession({
    id: 's1',
    path: 'COM9',
    baudRate: 115200,
    transportFactory: (options) => {
      const transport = new FakeSessionTransport(options);
      transports.push(transport);
      return transport;
    },
  });
  await session.open();

  const info = await session.configure({ baudRate: 921600 });
  assert.equal(info.baudRate, 921600);
  assert.equal(session.getInfo().baudRate, 921600);
  assert.equal(transports.length, 1, 'baudRate-only change must not reopen the port');
  assert.deepEqual(transports[0].updates, [
    { baudRate: 921600, dataBits: 8, parity: 'none', stopBits: 1, flow: 'none' },
  ]);

  await assert.rejects(() => session.configure({ parity: 'mark' }), { code: 'session/validation-failed' });
  await session.close();
});

test('SerialSession.configure: connected framing change closes and reopens the same session with new params', async () => {
  const transports = [];
  const factoryOptions = [];
  const session = new SerialSession({
    id: 's1',
    path: 'COM9',
    baudRate: 115200,
    transportFactory: (options) => {
      const transport = new FakeSessionTransport(options);
      transports.push(transport);
      factoryOptions.push(options);
      return transport;
    },
  });
  await session.open();
  const frames = [];
  session.subscribe((frame) => frames.push(frame));
  transports[0].emitData(Buffer.from('boot line\r\n'));
  session.flushPendingData();
  assert.ok(session.getSnapshot().lines.some((line) => line.text === 'boot line'));

  const info = await session.configure({ dataBits: 7, parity: 'even', stopBits: 2, flow: 'rtscts' });
  assert.equal(info.id, 's1');
  assert.equal(info.dataBits, 7);
  assert.equal(info.parity, 'even');
  assert.equal(info.stopBits, 2);
  assert.equal(info.flow, 'rtscts');
  assert.equal(session.getInfo().id, 's1', 'same session id');
  assert.equal(session.getState(), 'connected');
  assert.equal(transports.length, 2);
  assert.equal(transports[0].closed, true, 'old transport must be closed before reopening');
  assert.equal(transports[1].opened, true);
  assert.deepEqual(transports[0].updates, [], 'framing change must not rely on port.update');
  assert.equal(factoryOptions[1].id, 's1');
  assert.equal(factoryOptions[1].path, 'COM9');
  assert.equal(factoryOptions[1].baudRate, 115200);
  assert.equal(factoryOptions[1].dataBits, 7);
  assert.equal(factoryOptions[1].parity, 'even');
  assert.equal(factoryOptions[1].stopBits, 2);
  assert.equal(factoryOptions[1].flow, 'rtscts');
  assert.ok(frames.some((frame) => frame.type === 'state' && frame.state === 'reconnecting'));
  assert.equal(frames.at(-1).type, 'state');
  assert.equal(frames.at(-1).state, 'connected');
  assert.equal(frames.at(-1).path, 'COM9');
  assert.equal(session.getSnapshot().session.id, 's1');
  assert.ok(
    session.getSnapshot().lines.some((line) => line.text === 'boot line'),
    'ring buffer must survive the controlled reopen',
  );
  await session.close();
});

test('SerialSession.configure: framing + baudRate change reopens with both new values', async () => {
  const transports = [];
  const factoryOptions = [];
  const session = new SerialSession({
    id: 's1',
    path: 'COM9',
    baudRate: 115200,
    transportFactory: (options) => {
      const transport = new FakeSessionTransport(options);
      transports.push(transport);
      factoryOptions.push(options);
      return transport;
    },
  });
  await session.open();
  const info = await session.configure({ baudRate: 230400, dataBits: 7 });
  assert.equal(info.baudRate, 230400);
  assert.equal(info.dataBits, 7);
  assert.equal(factoryOptions[1].baudRate, 230400);
  assert.equal(factoryOptions[1].dataBits, 7);
  assert.equal(transports[0].updates.length, 0);
  assert.equal(session.getState(), 'connected');
  await session.close();
});

test('SerialSession.configure: reopen failure preserves the session in waiting-device and recovers', async () => {
  const transports = [];
  const session = new SerialSession({
    id: 's1',
    path: 'COM9',
    baudRate: 115200,
    reconnectDelaysMs: [0],
    transportFactory: (options) => {
      const transport = new FakeSessionTransport(options);
      if (transports.length === 1) {
        transport.openError = Object.assign(new Error('Access denied'), { code: 'port/busy' });
      }
      transports.push(transport);
      return transport;
    },
  });
  await session.open();
  const frames = [];
  session.subscribe((frame) => frames.push(frame));

  await assert.rejects(
    () => session.configure({ parity: 'even' }),
    (error) => error.code === 'device/offline' && /Access denied/.test(error.message),
  );
  assert.equal(transports.length, 2);
  assert.equal(transports[0].closed, true);
  assert.equal(transports[1].opened, false);
  assert.equal(session.getState(), 'waiting-device', 'offline session is preserved for automatic recovery');
  assert.equal(session.getInfo().parity, 'even', 'validated fields were committed before reopen');
  assert.ok(frames.some((frame) => frame.type === 'state' && frame.state === 'reconnecting'));
  assert.ok(frames.some((frame) => frame.type === 'state' && frame.state === 'waiting-device' && frame.code === 'device/offline'));
  await session.close();
});

test('SerialSession.configure: reopen failure keeps retrying with the new params', async () => {
  const transports = [];
  const factoryOptions = [];
  let failSecondOpen = true;
  const session = new SerialSession({
    id: 's1',
    path: 'COM9',
    baudRate: 115200,
    autoReconnect: true,
    reconnectDelaysMs: [0, 0],
    transportFactory: (options) => {
      const transport = new FakeSessionTransport(options);
      if (transports.length === 1 && failSecondOpen) {
        failSecondOpen = false;
        transport.openError = Object.assign(new Error('Access denied'), { code: 'port/busy' });
      }
      transports.push(transport);
      factoryOptions.push(options);
      return transport;
    },
  });
  await session.open();
  const frames = [];
  session.subscribe((frame) => frames.push(frame));

  await assert.rejects(() => session.configure({ dataBits: 7 }), (error) => error.code === 'device/offline');
  assert.equal(session.getState(), 'waiting-device');
  assert.ok(frames.some((frame) => frame.type === 'state' && frame.state === 'reconnecting'));

  await waitFor(() => session.getState() === 'connected');
  assert.equal(transports.length, 3);
  assert.equal(transports[2].opened, true);
  assert.equal(factoryOptions[2].dataBits, 7);
  assert.equal(session.getInfo().dataBits, 7);
  assert.equal(frames.at(-1).type, 'state');
  assert.equal(frames.at(-1).state, 'connected');
  await session.close();
});

test('SerialSession.configure: intermittent reopen failure enters waiting-device and recovers with new params', async () => {
  let resolvedPath = 'COM9';
  const transports = [];
  const factoryOptions = [];
  const session = new SerialSession({
    id: 'i1',
    path: 'COM9',
    baudRate: 115200,
    stableId: 'usb-stable-1',
    reconnectDelaysMs: [0, 0],
    resolvePort: async () => (resolvedPath === null ? null : { path: resolvedPath }),
    transportFactory: (options) => {
      const transport = new FakeSessionTransport(options);
      transports.push(transport);
      factoryOptions.push(options);
      return transport;
    },
  });
  await session.open();
  resolvedPath = null;
  await assert.rejects(() => session.configure({ dataBits: 7 }), { code: 'device/offline' });
  assert.equal(session.getState(), 'waiting-device');
  assert.equal(session.getInfo().dataBits, 7);

  resolvedPath = 'COM10';
  await waitFor(() => session.getState() === 'connected');
  assert.equal(session.getInfo().path, 'COM10');
  assert.equal(factoryOptions.at(-1).dataBits, 7);
  assert.equal(transports.at(-1).opened, true);
  await session.close();
});

test('SerialSession.configure: old port close failure rejects and does not open a new port', async () => {
  const transports = [];
  const session = new SerialSession({
    id: 's1',
    path: 'COM9',
    baudRate: 115200,
    transportFactory: (options) => {
      const transport = new FakeSessionTransport(options);
      if (transports.length === 0) {
        transport.closeError = Object.assign(new Error('close timed out'), { code: 'session/close-timeout' });
      }
      transports.push(transport);
      return transport;
    },
  });
  await session.open();
  await assert.rejects(
    () => session.configure({ flow: 'rtscts' }),
    (error) => error.code === 'session/close-timeout',
  );
  assert.equal(transports.length, 1, 'must not open a second port while the old handle is still held');
  assert.equal(session.getState(), 'error');
  assert.equal(session.getInfo().flow, 'rtscts');
  // The unresolved close stays shared/retryable; close must not pretend the
  // handle was released while the old transport is still held.
  await assert.rejects(() => session.close(), { code: 'session/close-timeout' });
  assert.equal(transports.length, 1);
});

test('SerialSession.configure: connecting and resuming reject with session/already-active', async () => {
  let pendingOpen = null;
  const transports = [];
  const session = new SerialSession({
    id: 's1',
    path: 'COM9',
    baudRate: 115200,
    transportFactory: (options) => {
      const transport = new FakeSessionTransport(options);
      transport.open = () => new Promise((resolve, reject) => {
        pendingOpen = { resolve, reject, transport };
      });
      transports.push(transport);
      return transport;
    },
  });
  const opening = session.open();
  assert.equal(session.getState(), 'connecting');
  await assert.rejects(() => session.configure({ dataBits: 7 }), { code: 'session/already-active' });
  pendingOpen.resolve();
  await opening;
  assert.equal(session.getState(), 'connected');

  await session.suspendForFlash();
  const resuming = session.resumeAfterFlash();
  assert.equal(session.getState(), 'resuming');
  await assert.rejects(() => session.configure({ dataBits: 7 }), { code: 'session/already-active' });
  pendingOpen.resolve();
  await resuming;
  assert.equal(session.getState(), 'connected');
  await session.close();
});

test('SerialSession.configure: waiting-device/offline stores values and the next open uses them', async () => {
  const transports = [];
  const factoryOptions = [];
  let failOpen = true;
  const session = new SerialSession({
    id: 's1',
    path: 'COM9',
    baudRate: 115200,
    transportFactory: (options) => {
      const transport = new FakeSessionTransport(options);
      transport.open = async () => {
        if (failOpen) throw Object.assign(new Error('not found'), { code: 'port/not-found' });
        transport.opened = true;
      };
      transports.push(transport);
      factoryOptions.push(options);
      return transport;
    },
  });
  await session.open();
  assert.equal(session.getState(), 'waiting-device');
  const info = await session.configure({ baudRate: 57600, dataBits: 7, parity: 'odd', stopBits: 2, flow: 'rtscts' });
  assert.equal(info.baudRate, 57600);
  assert.equal(info.dataBits, 7);
  assert.equal(info.parity, 'odd');
  assert.equal(info.stopBits, 2);
  assert.equal(info.flow, 'rtscts');
  assert.equal(transports.length, 1, 'offline configure must only store values');

  failOpen = false;
  await session.open();
  const last = transports.at(-1);
  assert.equal(last.opened, true);
  assert.equal(factoryOptions.at(-1).baudRate, 57600);
  assert.equal(factoryOptions.at(-1).dataBits, 7);
  assert.equal(factoryOptions.at(-1).parity, 'odd');
  assert.equal(factoryOptions.at(-1).stopBits, 2);
  assert.equal(factoryOptions.at(-1).flow, 'rtscts');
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

test('SerialLogService.configureSerialSession: framing change reopens, keeps id/buffer/meta continuous; errors stay structured', async () => {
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
  const factoryOptions = [];
  let failNextOpen = false;
  const service = new SerialLogService({
    transportFactory: (options) => {
      const transport = new FakeSessionTransport(options);
      if (failNextOpen) {
        failNextOpen = false;
        transport.openError = Object.assign(new Error('Access denied'), { code: 'port/busy' });
      }
      transports.push(transport);
      factoryOptions.push(options);
      return transport;
    },
  });
  service.setLogArchive(archive);
  const session = await service.open({ path: 'COM9', baudRate: 115200, name: 'Board', projectKey: 'test-project' });
  const id = session.getInfo().id;
  transports[0].emitData(Buffer.from('before reopen\r\n'));
  session.flushPendingData();
  metaPatches.length = 0;

  // 已打开会话改帧参数：关闭旧端口、按新参数重开，同一 id / 日志缓冲 / writer meta 连续。
  const projection = await service.configureSerialSession(
    id,
    { dataBits: 7, parity: 'even', stopBits: 2, flow: 'rtscts' },
    { scope: GLOBAL },
  );
  assert.equal(projection.id, id);
  assert.equal(projection.dataBits, 7);
  assert.equal(projection.parity, 'even');
  assert.equal(projection.stopBits, 2);
  assert.equal(projection.flow, 'rtscts');
  assert.equal(projection.state, 'open');
  assert.equal(transports.length, 2);
  assert.equal(transports[0].closed, true);
  assert.equal(transports[1].opened, true);
  assert.equal(factoryOptions[1].dataBits, 7);
  assert.equal(factoryOptions[1].parity, 'even');
  assert.equal(factoryOptions[1].stopBits, 2);
  assert.equal(factoryOptions[1].flow, 'rtscts');
  assert.ok(session.getSnapshot().lines.some((line) => line.text === 'before reopen'));
  // 重开会推进通道权威 generation；归档 meta 必须跟随（B6① 证据代次校验），再写新帧参数。
  assert.equal(metaPatches.length, 2);
  assert.deepEqual(metaPatches[0], { generation: 3 });
  assert.deepEqual(metaPatches[1], {
    baudRate: 115200, dataBits: 7, parity: 'even', stopBits: 2, flow: 'rtscts',
  });
  assert.deepEqual(service.listSessions({ scope: GLOBAL })[0].dataBits, 7);

  // 只改波特率：在线 port.update，不重开。
  const baudProjection = await service.configureSerialSession(id, { baudRate: 921600 }, { scope: GLOBAL });
  assert.equal(baudProjection.baudRate, 921600);
  assert.equal(transports.length, 2);
  assert.deepEqual(transports[1].updates, [
    { baudRate: 921600, dataBits: 7, parity: 'even', stopBits: 2, flow: 'rtscts' },
  ]);
  assert.equal(metaPatches.length, 3);
  assert.equal(metaPatches[2].baudRate, 921600);
  assert.equal(service.listSessions({ scope: GLOBAL })[0].baudRate, 921600);

  // 波特率在线更新被驱动拒绝：结构化错误，投影不变，不再写 meta。
  transports[1].updateError = Object.assign(new Error('SetCommState failed'), {
    code: 'port/update-failed',
  });
  await assert.rejects(
    () => service.configureSerialSession(id, { baudRate: 57600 }, { scope: GLOBAL }),
    (error) => error.code === 'port/update-failed',
  );
  assert.equal(service.listSessions({ scope: GLOBAL })[0].baudRate, 921600);
  assert.equal(metaPatches.length, 3);

  // 重开失败：返回结构化错误（不静默成功），字段与 writer meta 仍连续，会话保留等待恢复。
  failNextOpen = true;
  await assert.rejects(
    () => service.configureSerialSession(id, { parity: 'odd' }, { scope: GLOBAL }),
    (error) => error.code === 'device/offline',
  );
  assert.equal(service.listSessions({ scope: GLOBAL })[0].parity, 'odd');
  assert.equal(metaPatches.length, 4);
  assert.equal(metaPatches[3].parity, 'odd');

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
  registry.add({ devSessionId: 'ssh-1', channelId: 'ssh-1:ssh', role: CHANNEL_ROLE.SSH, projectKey: 'project-a', session: { getInfo: () => ({ id: 'ssh-1' }) }, meta: {} });
  const serviceWithSsh = new SerialLogService({ registry });
  await assert.rejects(
    () => serviceWithSsh.configureSerialSession('ssh-1', { baudRate: 9600 }, { scope: GLOBAL }),
    { code: 'session/validation-failed' },
  );
  await service.dispose();
});

test('serial.configure: shell-only capability, no public 41/MCP tool change, root+shell only', async () => {
  assert.equal(ACTION_LIST.length, 30);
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
  const ok = await callShell('serial.configure', { devSessionId: 's1', baudRate: 921600 });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.value.session.baudRate, 921600);
  assert.equal(calls[0].scope.level, 'global');
  assert.deepEqual(calls[0].patch, { baudRate: 921600 });

  const rejected = await callShell('serial.configure', { devSessionId: 'bad', dataBits: 7 });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, 'port/update-unsupported');
  assert.deepEqual(rejected.error.details, { cause: 'FramingUpdateUnsupported', fields: ['dataBits'] });

  for (const [params, pattern] of [
    [{}, /devSessionId/],
    [{ devSessionId: 's1' }, /at least one/],
    [{ devSessionId: 's1', baudRate: 0 }, /baudRate/],
    [{ devSessionId: 's1', dataBits: 4 }, /dataBits/],
  ]) {
    const result = await callShell('serial.configure', params);
    assert.equal(result.ok, false, JSON.stringify(params));
    assert.equal(result.error.code, 'session/validation-failed');
    assert.match(result.error.message, pattern);
  }
  // 公开动作面看不到它；项目令牌经壳分派口被拒。
  const viaPublic = await dispatcher.dispatch(
    { action: 'serial.configure', params: { devSessionId: 's1', baudRate: 9600 }, client: { kind: 'shell' } },
    { token: clients.rootToken },
  );
  assert.equal(viaPublic.ok, false);
  assert.equal(viaPublic.error.code, 'host/internal');
  const projectToken = tokenForProject('embedded-a', 'cli');
  const denied = await callShell('serial.configure', { devSessionId: 's1', baudRate: 9600 }, { token: projectToken });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'host/unauthorized');
});
