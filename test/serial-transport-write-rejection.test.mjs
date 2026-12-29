import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SerialPort } from 'serialport';
import { SerialPortTransport } from '../host/serial-transport.js';

const SERIAL_WRITE_COMPLETION = Symbol.for('skylight.serial.writeCompletion');
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

function createDeferredStreamPortFactory() {
  const heldWrites = [];
  const ports = [];
  const factory = (options) => {
    const queue = [];
    heldWrites.push(queue);
    const port = new SerialPort({
      ...options,
      binding: {
        async open() {
          return {
            isOpen: true,
            async close() {
              this.isOpen = false;
            },
            async set() {},
            async flush() {},
            read() {
              return new Promise(() => {});
            },
            write(buffer) {
              return new Promise((resolve, reject) => {
                queue.push({ resolve, reject, length: buffer.length });
              });
            },
          };
        },
      },
    });
    ports.push(port);
    return port;
  };
  return { factory, heldWrites, ports };
}

async function waitForHeldWrite(queue) {
  for (let i = 0; i < 20 && queue.length === 0; i += 1) await nextTurn();
  assert.equal(queue.length, 1, 'binding.write must be pending');
  return queue[0];
}

for (const canceled of [false, true]) {
  test(`item 276: active binding.write rejection (canceled=${canceled}) reports one onError and no onClose side effect`, async () => {
    const { factory, heldWrites } = createDeferredStreamPortFactory();
    const errors = [];
    let closes = 0;
    const transport = new SerialPortTransport({
      path: 'FAKE276-ACTIVE',
      nativePurge: () => false,
      portFactory: factory,
    });
    transport.onError((error) => errors.push(error));
    transport.onClose(() => { closes += 1; });

    await transport.open();
    const result = await transport.write('active-write');
    const pending = await waitForHeldWrite(heldWrites[0]);
    const rawError = Object.assign(
      new Error(canceled ? 'active binding write canceled' : 'active binding write failed'),
      canceled ? { canceled: true } : { code: 'EIO' },
    );
    pending.reject(rawError);
    await nextTurn();
    await nextTurn();

    const outcome = await result[SERIAL_WRITE_COMPLETION];
    assert.equal(outcome.ok, false);
    assert.equal(outcome.error.code, 'session/write-failed');
    assert.equal(outcome.error.message, rawError.message);
    assert.equal(errors.length, 1, `expected exactly one onError, got ${errors.length}`);
    assert.equal(errors[0], rawError, 'write failure must surface the real error once');
    assert.equal(errors[0].code, 'session/write-failed');
    assert.equal(closes, 0, 'write rejection must not trigger onClose');

    await transport.close().catch(() => {});
  });
}

test('item 276: active write rejection does not swallow an independent real port error', async () => {
  const { factory, heldWrites, ports } = createDeferredStreamPortFactory();
  const errors = [];
  let closes = 0;
  const transport = new SerialPortTransport({
    path: 'FAKE276-DIRECT',
    nativePurge: () => false,
    portFactory: factory,
  });
  transport.onError((error) => errors.push(error));
  transport.onClose(() => { closes += 1; });

  await transport.open();
  const result = await transport.write('active-write');
  const pending = await waitForHeldWrite(heldWrites[0]);
  const rawError = Object.assign(new Error('active binding write canceled'), { canceled: true });
  pending.reject(rawError);
  await nextTurn();

  assert.equal(errors.length, 1);
  assert.equal(errors[0], rawError);
  assert.equal(closes, 0);

  const directError = new Error('independent driver error');
  ports[0].emit('error', directError);
  assert.equal(errors.length, 2);
  assert.equal(errors[1], directError);
  assert.equal(closes, 0);

  await result[SERIAL_WRITE_COMPLETION];
  await transport.close().catch(() => {});
});
