import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EMK850_PROFILE } from '../host/power-emk850-adapter.js';
import { createPowerSerialTransport, createPowerSerialTransportFactory } from '../host/power-serial-transport.js';
import { versionFrame } from './power-test-helpers.mjs';

function makeFakeSerialPortClass({ staleOnOpen = null } = {}) {
  const instances = [];
  class FakeSerialPort {
    constructor(options) {
      this.options = options;
      this.isOpen = false;
      this.handlers = new Map();
      this.calls = [];
      this.setOptions = null;
      this.written = [];
      instances.push(this);
    }
    on(event, listener) {
      if (!this.handlers.has(event)) this.handlers.set(event, new Set());
      this.handlers.get(event).add(listener);
      return this;
    }
    off(event, listener) {
      this.handlers.get(event)?.delete(listener);
      return this;
    }
    emit(event, payload) {
      for (const listener of [...(this.handlers.get(event) ?? [])]) listener(payload);
    }
    open(callback) {
      this.calls.push('open');
      this.isOpen = true;
      if (staleOnOpen !== null) this.emit('data', Uint8Array.from(staleOnOpen));
      callback(null);
    }
    set(options, callback) {
      this.calls.push('set');
      this.setOptions = options;
      callback(null);
    }
    write(data, callback) {
      this.calls.push('write');
      this.written.push(Array.from(data));
      callback(null);
    }
    drain(callback) {
      this.calls.push('drain');
      callback(null);
    }
    close(callback) {
      this.calls.push('close');
      this.isOpen = false;
      callback(null);
    }
  }
  return { FakeSerialPort, instances };
}

test('power serial transport: explicit DTR=1/RTS=0 line config and profile serial options before any write', async () => {
  const { FakeSerialPort, instances } = makeFakeSerialPortClass();
  const transport = createPowerSerialTransport({
    path: 'COM_TEST_TRANSPORT',
    profile: EMK850_PROFILE,
    SerialPortClass: FakeSerialPort,
  });
  const received = [];
  const closed = [];
  transport.onData((chunk) => received.push(Array.from(chunk)));
  transport.onClose((reason) => closed.push(reason));
  await transport.open();
  const port = instances[0];
  assert.deepEqual(port.options, {
    path: 'COM_TEST_TRANSPORT',
    baudRate: 115200,
    autoOpen: false,
    dataBits: 8,
    parity: 'none',
    stopBits: 1,
    rtscts: false,
  });
  assert.deepEqual(port.calls.slice(0, 2), ['open', 'set']);
  assert.deepEqual(port.setOptions, { dtr: true, rts: false });
  assert.equal(port.calls.includes('write'), false, 'opening must not send any command or change output');
  assert.equal(port.written.length, 0);

  const version = versionFrame();
  await transport.write(version);
  assert.equal(port.calls.includes('write'), true);
  assert.deepEqual(port.written[0], Array.from(version));
  assert.ok(port.calls.indexOf('set') < port.calls.indexOf('write'), 'DTR must be configured before first command');

  port.emit('data', Uint8Array.from([1, 2, 3]));
  assert.deepEqual(received, [[1, 2, 3]]);
  port.emit('close', 'unplugged');
  assert.deepEqual(closed, ['unplugged']);
  await transport.close();
  assert.equal(port.calls.at(-1), 'close');
  assert.equal(port.isOpen, false);

  assert.throws(() => createPowerSerialTransport({ path: '', profile: EMK850_PROFILE }), TypeError);
  assert.throws(() => createPowerSerialTransport({ path: 'COM_X', profile: null }), TypeError);
});

test('power serial transport factory defers SerialPort loading until a session opens', async () => {
  const { FakeSerialPort, instances } = makeFakeSerialPortClass();
  let loadCount = 0;
  const factory = createPowerSerialTransportFactory({
    loadSerialPort: async () => {
      loadCount += 1;
      return FakeSerialPort;
    },
  });
  assert.equal(loadCount, 0, 'importing/constructing the factory must not load native serial');
  const transport = await factory({
    device: { path: 'COM_TEST_FACTORY' },
    profile: EMK850_PROFILE,
  });
  assert.equal(loadCount, 1);
  await transport.open();
  assert.equal(instances[0].options.path, 'COM_TEST_FACTORY');
  assert.deepEqual(instances[0].setOptions, { dtr: true, rts: false });
  await transport.close();
});


test('power serial transport: open→set line-config window ignores inbound bytes and only exposes data afterwards', async () => {
  const { FakeSerialPort, instances } = makeFakeSerialPortClass({ staleOnOpen: [0xED, 0xFD, 0x99] });
  const transport = createPowerSerialTransport({
    path: 'COM_TEST_WINDOW',
    profile: EMK850_PROFILE,
    SerialPortClass: FakeSerialPort,
  });
  const received = [];
  transport.onData((chunk) => received.push(Array.from(chunk)));
  await transport.open();
  assert.deepEqual(instances[0].calls.slice(0, 2), ['open', 'set']);
  assert.deepEqual(received, [], 'bytes before DTR/RTS config completes are ignored');
  instances[0].emit('data', Uint8Array.from([0x41, 0x42]));
  assert.deepEqual(received, [[0x41, 0x42]], 'data after line config is delivered normally');
  await transport.close();
});
