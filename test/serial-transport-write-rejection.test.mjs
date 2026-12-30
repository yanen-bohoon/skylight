import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SerialPort } from 'serialport';
import { SerialPortTransport } from '../host/serial-transport.js';
import { SerialSession } from '../host/serial-session.js';

const SERIAL_WRITE_COMPLETION = Symbol.for('skylight.serial.writeCompletion');
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

async function drainTurns(count = 2) {
  for (let i = 0; i < count; i += 1) await nextTurn();
}

async function waitFor(predicate, { timeoutMs = 2000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for ${label}`);
}

function createDeferredStreamPortFactory({ hangClose = false, asyncOpen = false, throwAtWrite = 0 } = {}) {
  const heldWrites = [];
  const heldReads = [];
  const ports = [];
  const bindings = [];
  const originals = [];
  const factory = (options) => {
    const writeQueue = [];
    const readQueue = [];
    heldWrites.push(writeQueue);
    heldReads.push(readQueue);
    const binding = {
      isOpen: true,
      async close() {
        if (hangClose) return new Promise(() => {});
        this.isOpen = false;
      },
      async set() {},
      async flush() {},
      read(buffer, offset) {
        return new Promise((resolve, reject) => {
          readQueue.push({
            buffer,
            offset,
            resolve,
            reject,
            send(text) {
              const written = buffer.write(text, offset);
              resolve({ bytesRead: written });
              return written;
            },
          });
        });
      },
      write(buffer) {
        const deferred = Promise.withResolvers();
        writeQueue.push({ resolve: deferred.resolve, reject: deferred.reject, length: buffer.length });
        if (throwAtWrite === writeQueue.length) throw new Error('synchronous binding write failure');
        return deferred.promise;
      },
    };
    const port = new SerialPort({
      ...options,
      binding: {
        async open() {
          if (asyncOpen) await nextTurn();
          return binding;
        },
      },
    });
    ports.push(port);
    bindings.push(binding);
    originals.push([port.write, port._write, port._writev, binding.read]);
    return port;
  };
  return { factory, heldWrites, heldReads, ports, bindings, originals };
}

async function waitForHeldWrite(queue, index = 0) {
  await waitFor(() => queue.length > index, { label: `pending binding.write #${index}` });
  assert.equal(queue.length, index + 1, 'only one binding.write should be pending for queued stream writes');
  return queue[index];
}

async function waitForHeldRead(queue, index = 0) {
  await waitFor(() => queue.length > index, { label: `pending binding.read #${index}` });
  return queue[index];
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
    await drainTurns();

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

for (const canceled of [false, true]) {
  for (const asyncOpen of [false, true]) {
    for (const order of ['read-first', 'write-first']) {
      test(`item 276: independent read disconnect is forwarded when racing a write rejection (canceled=${canceled}, asyncOpen=${asyncOpen}, ${order})`, async () => {
        const { factory, heldWrites, heldReads } = createDeferredStreamPortFactory({ asyncOpen });
      const errors = [];
      let closes = 0;
      const transport = new SerialPortTransport({
        path: 'FAKE276-RACE',
        nativePurge: () => false,
        portFactory: factory,
      });
      transport.onError((error) => errors.push(error));
      transport.onClose(() => { closes += 1; });

      await transport.open();
      const result = await transport.write('race-write');
      const pendingWrite = await waitForHeldWrite(heldWrites[0]);
      const pendingRead = await waitForHeldRead(heldReads[0]);
      const writeError = Object.assign(
        new Error(canceled ? 'race write canceled' : 'race write EIO'),
        canceled ? { canceled: true } : { code: 'EIO' },
      );
      const readError = new Error('unplug');
      if (order === 'read-first') {
        pendingRead.reject(readError);
        pendingWrite.reject(writeError);
      } else {
        pendingWrite.reject(writeError);
        pendingRead.reject(readError);
      }
      await drainTurns();

      const outcome = await result[SERIAL_WRITE_COMPLETION];
      assert.equal(outcome.ok, false);
      assert.equal(outcome.error.code, 'session/write-failed');
      assert.equal(errors.length, 1);
      assert.equal(errors[0], writeError);
      assert.equal(closes, 1, 'independent read disconnect must not be swallowed by write-failure suppression');

        await transport.close().catch(() => {});
      });
    }
  }
}

test('item 276: async open first read is tracked even when write and read errors share a message', async () => {
  const { factory, heldWrites, heldReads } = createDeferredStreamPortFactory({ asyncOpen: true });
  const errors = [];
  let closes = 0;
  const transport = new SerialPortTransport({
    path: 'FAKE276-ASYNC-FIRST',
    nativePurge: () => false,
    portFactory: factory,
  });
  transport.onError((error) => errors.push(error));
  transport.onClose(() => { closes += 1; });

  await transport.open();
  const result = await transport.write('async-first-write');
  const pendingWrite = await waitForHeldWrite(heldWrites[0]);
  const pendingRead = await waitForHeldRead(heldReads[0]);
  const writeError = Object.assign(new Error('EIO'), { code: 'EIO' });
  const readError = new Error('EIO');
  pendingWrite.reject(writeError);
  pendingRead.reject(readError);
  await drainTurns();

  assert.equal((await result[SERIAL_WRITE_COMPLETION]).error.code, 'session/write-failed');
  assert.equal(errors.length, 1);
  assert.equal(errors[0], writeError);
  assert.equal(closes, 1, 'identical read error message must still be recognized as an independent read disconnect');

  await transport.close().catch(() => {});
});

async function runRecoveryScenario({ asyncOpen = false, canceled = false, order = 'write-first', identical = false } = {}) {
  const fixtures = [];
  const session = new SerialSession({
    id: 'item276-recovery',
    path: 'FAKE276-RECOVER',
    baudRate: 115200,
    transportFactory() {
      const fixture = createDeferredStreamPortFactory({ asyncOpen });
      fixtures.push(fixture);
      return new SerialPortTransport({
        path: 'FAKE276-RECOVER',
        nativePurge: () => false,
        portFactory: fixture.factory,
      });
    },
    resolvePort: async () => ({ path: 'FAKE276-RECOVER' }),
    reconnectDelaysMs: [10],
  });

  await session.open();
  await drainTurns();
  assert.equal(session.getState(), 'connected');
  assert.equal(fixtures.length, 1);

  const firstRead = await waitForHeldRead(fixtures[0].heldReads[0], 0);
  firstRead.send('before\n');
  await drainTurns();
  const nextRead = await waitForHeldRead(fixtures[0].heldReads[0], 1);

  const writeResult = await session.write('a');
  const pendingWrite = await waitForHeldWrite(fixtures[0].heldWrites[0]);
  const writeError = Object.assign(
    new Error(canceled ? 'cancel' : 'EIO'),
    canceled ? { canceled: true } : { code: 'EIO' },
  );
  const readError = new Error(identical ? writeError.message : 'unplug');
  if (order === 'read-first') {
    nextRead.reject(readError);
    pendingWrite.reject(writeError);
  } else {
    pendingWrite.reject(writeError);
    if (order === 'after-microtask') await Promise.resolve();
    if (order === 'after-close') await drainTurns();
    nextRead.reject(readError);
  }
  await drainTurns();
  const failedOutcome = await writeResult[SERIAL_WRITE_COMPLETION];
  assert.equal(failedOutcome.ok, false);
  assert.equal(failedOutcome.error.code, 'session/write-failed');
  assert.equal(session.getState(), 'waiting-device');
  const lostGeneration = session.getGeneration();

  await waitFor(
    () => session.getState() === 'connected' && fixtures.length === 2,
    { label: 'session reconnect onto a fresh transport' },
  );
  assert.equal(fixtures.length, 2);
  assert.ok(session.getGeneration() > lostGeneration);

  const recoveredWrite = await session.write('after-write');
  const recoveredPendingWrite = await waitForHeldWrite(fixtures[1].heldWrites[0]);
  recoveredPendingWrite.resolve();
  assert.deepEqual(await recoveredWrite[SERIAL_WRITE_COMPLETION], { ok: true, confirmed: true });

  const recoveredRead = await waitForHeldRead(fixtures[1].heldReads[0], 0);
  recoveredRead.send('after-rx\n');
  await drainTurns();
  const lines = session.getSnapshot().lines.map((line) => line.text);
  assert.ok(lines.includes('after-rx'), 'recovered connection must receive data');

  await session.close().catch(() => {});
}

for (const scenario of [
  { name: 'fast canceled write-first', asyncOpen: false, canceled: true, order: 'write-first' },
  { name: 'fast EIO after-close', asyncOpen: false, canceled: false, order: 'after-close' },
  { name: 'fast cancel after-microtask', asyncOpen: false, canceled: true, order: 'after-microtask' },
  { name: 'async EIO write-first identical messages', asyncOpen: true, canceled: false, order: 'write-first', identical: true },
  { name: 'async cancel read-first identical messages', asyncOpen: true, canceled: true, order: 'read-first', identical: true },
]) {
  test(`item 276: independent read disconnect recovers session for read/write (${scenario.name})`, async () => {
    await runRecoveryScenario(scenario);
  });
}

for (const canceled of [false, true]) {
  test(`item 276: single write rejection keeps session stream usable for later read/write (canceled=${canceled})`, async () => {
    const fixture = createDeferredStreamPortFactory();
    const errors = [];
    let closes = 0;
    const transport = new SerialPortTransport({
      path: 'FAKE276-USABLE',
      nativePurge: () => false,
      portFactory: fixture.factory,
    });
    transport.onError((error) => errors.push(error));
    transport.onClose(() => { closes += 1; });
    const session = new SerialSession({
      id: 'item276-usable',
      path: 'FAKE276-USABLE',
      baudRate: 115200,
      transport,
    });

    await session.open();
    await drainTurns();
    const firstRead = await waitForHeldRead(fixture.heldReads[0], 0);
    firstRead.send('before\n');
    await drainTurns();
    const nextRead = await waitForHeldRead(fixture.heldReads[0], 1);

    const writeResult = await session.write('first');
    const pendingWrite = await waitForHeldWrite(fixture.heldWrites[0], 0);
    const writeError = Object.assign(
      new Error(canceled ? 'cancel' : 'EIO'),
      canceled ? { canceled: true } : { code: 'EIO' },
    );
    pendingWrite.reject(writeError);
    await drainTurns();
    const failedOutcome = await writeResult[SERIAL_WRITE_COMPLETION];
    assert.equal(failedOutcome.ok, false);
    assert.equal(failedOutcome.error.code, 'session/write-failed');
    assert.equal(errors.length, 1);
    assert.equal(closes, 0);
    assert.equal(session.getState(), 'connected');
    assert.equal(fixture.ports[0].destroyed, false, 'write rejection must keep the stream alive');

    const secondWrite = await session.write('after-write');
    const secondPending = await waitForHeldWrite(fixture.heldWrites[0], 1);
    secondPending.resolve();
    assert.deepEqual(await secondWrite[SERIAL_WRITE_COMPLETION], { ok: true, confirmed: true });

    nextRead.send('after-rx\n');
    await drainTurns();
    const lines = session.getSnapshot().lines.map((line) => line.text);
    assert.ok(lines.includes('before'));
    assert.ok(lines.includes('after-rx'), 'stream must keep receiving after a write rejection');
    assert.equal(errors.length, 1, 'successful later write must not add error notifications');
    assert.equal(closes, 0);

    await session.close().catch(() => {});
  });
}

for (const canceled of [false, true]) {
  for (const readFirst of [false, true]) {
    test(`item 276: queued writes sharing one binding failure notify once and settle each completion (canceled=${canceled}, readFirst=${readFirst})`, async () => {
      const { factory, heldWrites, heldReads, ports } = createDeferredStreamPortFactory();
      const errors = [];
      let closes = 0;
      const transport = new SerialPortTransport({
        path: 'FAKE276-BURST',
        nativePurge: () => false,
        portFactory: factory,
      });
      transport.onError((error) => errors.push(error));
      transport.onClose(() => { closes += 1; });

      await transport.open();
      const writes = await Promise.all(['w0', 'w1', 'w2', 'w3'].map((chunk) => transport.write(chunk)));
      const pending = await waitForHeldWrite(heldWrites[0]);
      const read = await waitForHeldRead(heldReads[0]);
      const sharedError = Object.assign(
        new Error(canceled ? 'queued binding write canceled' : 'queued binding write EIO'),
        canceled ? { canceled: true } : { code: 'EIO' },
      );
      if (readFirst) read.reject(new Error('unplug'));
      pending.reject(sharedError);
      await drainTurns();

      const outcomes = await Promise.all(writes.map((write) => write[SERIAL_WRITE_COMPLETION]));
      assert.equal(outcomes.length, 4, 'every queued write receives its own settlement');
      for (const outcome of outcomes) {
        assert.equal(outcome.ok, false);
        assert.equal(outcome.error.code, 'session/write-failed');
        assert.equal(outcome.error.message, sharedError.message);
      }
      assert.equal(errors.length, 1, `shared failure must notify once, got ${errors.length}`);
      assert.equal(errors[0], sharedError);
      assert.equal(closes, readFirst ? 1 : 0);

      const independent = new Error('independent error after queued failure');
      ports[0].emit('error', independent);
      assert.equal(errors.length, 2);
      assert.equal(errors[1], independent);
      assert.equal(closes, readFirst ? 1 : 0);

      await transport.close().catch(() => {});
    });
  }
}

test('item 276: dedupe stays per connection so a reopened port still reports the same Error instance', async () => {
  const { factory, heldWrites, ports } = createDeferredStreamPortFactory();
  const errors = [];
  let closes = 0;
  const transport = new SerialPortTransport({
    path: 'FAKE276-REOPEN',
    nativePurge: () => false,
    portFactory: factory,
  });
  transport.onError((error) => errors.push(error));
  transport.onClose(() => { closes += 1; });

  await transport.open();
  const firstWrite = await transport.write('first');
  const firstPending = await waitForHeldWrite(heldWrites[0]);
  const sharedError = Object.assign(new Error('reused error instance'), { canceled: true });
  firstPending.reject(sharedError);
  await drainTurns();
  assert.equal((await firstWrite[SERIAL_WRITE_COMPLETION]).error.code, 'session/write-failed');
  assert.equal(errors.length, 1);
  assert.equal(errors[0], sharedError);
  assert.equal(closes, 0);

  await transport.close();
  const closesAfterExplicitClose = closes;
  assert.equal(closesAfterExplicitClose, 1, 'explicit close still notifies');
  assert.equal(transport.isOpen, false);

  await transport.open();
  const secondWrite = await transport.write('second');
  const secondPending = await waitForHeldWrite(heldWrites[1]);
  secondPending.reject(sharedError);
  await drainTurns();
  assert.equal((await secondWrite[SERIAL_WRITE_COMPLETION]).error.code, 'session/write-failed');
  assert.equal(errors.length, 2, 'new connection must not inherit stale dedupe state');
  assert.equal(errors[1], sharedError);
  assert.equal(closes, closesAfterExplicitClose);

  assert.equal(ports.length, 2);
  await transport.close();
});

test('item 276: read-first disconnect with 513 queued rejected writes settles every completion and reports one error', async () => {
  const { factory, heldWrites, heldReads } = createDeferredStreamPortFactory({ asyncOpen: true });
  const errors = [];
  let closes = 0;
  const transport = new SerialPortTransport({
    path: 'FAKE276-BURST-513',
    nativePurge: () => false,
    portFactory: factory,
  });
  transport.onError((error) => errors.push(error));
  transport.onClose(() => { closes += 1; });

  await transport.open();
  const writes = [];
  for (let i = 0; i < 513; i += 1) writes.push(await transport.write('A'));
  const pending = await waitForHeldWrite(heldWrites[0]);
  const read = await waitForHeldRead(heldReads[0]);
  read.reject(new Error('unplug'));
  pending.reject(Object.assign(new Error('queued binding write EIO'), { code: 'EIO' }));
  await drainTurns();

  const outcomes = await Promise.race([
    Promise.all(writes.map((write) => write[SERIAL_WRITE_COMPLETION])),
    new Promise((_, reject) => setTimeout(() => reject(new Error('write completions pending at 250ms')), 250)),
  ]);
  const unconfirmed = outcomes.filter((outcome) => outcome.error?.code === 'session/write-unconfirmed');
  const failed = outcomes.filter((outcome) => outcome.error?.code === 'session/write-failed');
  assert.equal(unconfirmed.length, 1);
  assert.equal(failed.length, 512);
  assert.equal(errors.length, 1);
  assert.equal(closes, 1);

  await transport.close().catch(() => {});
});

test('item 276: normal close restores stream and binding functions and releases late-rejected buffered writes', async () => {
  const { factory, heldWrites, ports, bindings, originals } = createDeferredStreamPortFactory();
  const errors = [];
  let closes = 0;
  const transport = new SerialPortTransport({
    path: 'FAKE276-RESTORE',
    nativePurge: () => false,
    portFactory: factory,
  });
  transport.onError((error) => errors.push(error));
  transport.onClose(() => { closes += 1; });

  await transport.open();
  const writes = await Promise.all(Array.from({ length: 16 }, (_, index) => (
    transport.write(Buffer.alloc(4096, index + 1))
  )));
  const pending = await waitForHeldWrite(heldWrites[0]);
  await transport.close();
  const port = ports[0];
  const binding = bindings[0];
  const original = originals[0];
  assert.deepEqual(
    [port.write, port._write, port._writev, binding.read],
    original,
    'normal close must restore the original stream and binding functions',
  );

  pending.reject(Object.assign(new Error('late write failure'), { code: 'EIO' }));
  await drainTurns();
  const outcomes = await Promise.all(writes.map((write) => write[SERIAL_WRITE_COMPLETION]));
  for (const outcome of outcomes) {
    assert.equal(outcome.error?.code, 'session/write-unconfirmed');
  }
  assert.equal(port.writableLength, 0);
  assert.equal(port.writableNeedDrain, false);
  assert.equal(port.listenerCount('open'), 0);
  assert.equal(errors.length, 0);
  assert.equal(closes, 1);
});

for (const mode of ['before', 'after', 'microtask', 'set']) {
  test(`item 276: push-style injected port keeps first packets emitted on open (${mode})`, async () => {
    const received = [];
    class PushPort extends EventEmitter {
      isOpen = false;

      open(callback) {
        this.isOpen = true;
        if (mode === 'before') this.emit('data', Buffer.from('before'));
        callback(null);
        if (mode === 'after') this.emit('data', Buffer.from('after'));
        if (mode === 'microtask') queueMicrotask(() => this.emit('data', Buffer.from('microtask')));
      }

      set(_options, callback) {
        if (mode === 'set') this.emit('data', Buffer.from('set'));
        callback(null);
      }

      close(callback) {
        this.isOpen = false;
        this.emit('close');
        callback(null);
      }
    }
    const transport = new SerialPortTransport({
      path: 'FAKE276-PUSH',
      nativePurge: () => false,
      portFactory: () => new PushPort(),
    });
    transport.onData((chunk) => received.push(chunk.toString()));
    await transport.open();
    await drainTurns();
    assert.deepEqual(received, [mode === 'set' ? 'set' : mode]);
    await transport.close();
  });
}

test('item 276: independent sequential write failures reusing one Error instance still notify each time', async () => {
  const { factory, heldWrites } = createDeferredStreamPortFactory();
  const errors = [];
  let closes = 0;
  const transport = new SerialPortTransport({
    path: 'FAKE276-REUSED-ERROR',
    nativePurge: () => false,
    portFactory: factory,
  });
  transport.onError((error) => errors.push(error));
  transport.onClose(() => { closes += 1; });

  await transport.open();
  const sharedError = Object.assign(new Error('reused independent failure'), { canceled: true });
  for (let i = 0; i < 3; i += 1) {
    const write = await transport.write(`a${i}`);
    const pending = await waitForHeldWrite(heldWrites[0], i);
    pending.reject(sharedError);
    await drainTurns();
    assert.equal((await write[SERIAL_WRITE_COMPLETION]).error.code, 'session/write-failed');
  }
  assert.equal(errors.length, 3, 'each independent failure must notify even when Error identity is reused');
  for (const error of errors) assert.equal(error, sharedError);
  assert.equal(closes, 0);
  await transport.close().catch(() => {});
});

test('item 276: synchronous binding throw does not mark an earlier successful write as failed', async () => {
  const { factory, heldWrites } = createDeferredStreamPortFactory({ throwAtWrite: 2 });
  const errors = [];
  let closes = 0;
  const transport = new SerialPortTransport({
    path: 'FAKE276-SYNC-THROW',
    nativePurge: () => false,
    portFactory: factory,
  });
  transport.onError((error) => errors.push(error));
  transport.onClose(() => { closes += 1; });

  await transport.open();
  const writes = await Promise.all(['A', 'BC', 'D', 'EF'].map((chunk) => transport.write(chunk)));
  const firstPending = await waitForHeldWrite(heldWrites[0]);
  firstPending.resolve();
  await drainTurns();

  const outcomes = await Promise.all(writes.map((write) => write[SERIAL_WRITE_COMPLETION]));
  assert.deepEqual(outcomes[0], { ok: true, confirmed: true });
  for (const outcome of outcomes.slice(1)) {
    assert.equal(outcome.ok, false);
    assert.equal(outcome.error.code, 'session/write-failed');
  }
  assert.equal(errors.length, 1);
  assert.equal(closes, 0);
  await transport.close().catch(() => {});
});

test('item 276: pending driver write must not retain a closed transport', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const transportUrl = pathToFileURL(path.join(repoRoot, 'host/serial-transport.js')).href;
  const serialPortUrl = pathToFileURL(path.join(repoRoot, 'node_modules/serialport/dist/index.js')).href;
  const script = `
import { SerialPort } from ${JSON.stringify(serialPortUrl)};
import { SerialPortTransport } from ${JSON.stringify(transportUrl)};
const SERIAL_WRITE_COMPLETION = Symbol.for('skylight.serial.writeCompletion');
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));
const held = [];
const makePort = (options) => new SerialPort({
  ...options,
  binding: {
    async open() {
      return {
        isOpen: true,
        async set() {},
        async flush() {},
        async close() { this.isOpen = false; },
        read() { return new Promise(() => {}); },
        write() {
          const deferred = Promise.withResolvers();
          held.push(deferred);
          return deferred.promise;
        },
      };
    },
  },
});
async function probe() {
  const transport = new SerialPortTransport({
    path: 'FAKE276-GC',
    nativePurge: () => false,
    portFactory: makePort,
  });
  await transport.open();
  const result = await transport.write('pending');
  await nextTurn();
  await nextTurn();
  await transport.close();
  const outcome = await result[SERIAL_WRITE_COMPLETION];
  if (outcome.error?.code !== 'session/write-unconfirmed') {
    throw new Error('unexpected outcome ' + JSON.stringify(outcome));
  }
  return new WeakRef(transport);
}
const refs = [];
for (let i = 0; i < 16; i += 1) refs.push(await probe());
async function collect() {
  for (let i = 0; i < 12; i += 1) {
    await nextTurn();
    global.gc();
  }
  return refs.filter((ref) => ref.deref() !== undefined).length;
}
const kept = await collect();
const pending = held.length;
held.splice(0).forEach((deferred) => deferred.resolve());
const released = await collect();
console.log(JSON.stringify({ kept, released, pending }));
`;
  const child = spawnSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', script], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  const parsed = JSON.parse(child.stdout.trim().split('\n').at(-1));
  assert.equal(parsed.pending, 16);
  assert.equal(parsed.kept, 0, `closed transports retained by pending writes: ${parsed.kept}/16`);
  assert.equal(parsed.released, 0, 'transports must stay collectable after pending writes settle');
});

test('item 276: closed transports must not retain their old port', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const transportUrl = pathToFileURL(path.join(repoRoot, 'host/serial-transport.js')).href;
  const serialPortUrl = pathToFileURL(path.join(repoRoot, 'node_modules/serialport/dist/index.js')).href;
  const script = `
import { SerialPort } from ${JSON.stringify(serialPortUrl)};
import { SerialPortTransport } from ${JSON.stringify(transportUrl)};
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));
const retained = [];
const refs = [];
const factory = (options) => {
  const port = new SerialPort({
    ...options,
    binding: {
      async open() {
        return {
          isOpen: true,
          async set() {},
          async flush() {},
          async close() { this.isOpen = false; },
          read() { return new Promise(() => {}); },
          async write() {},
        };
      },
    },
  });
  refs.push(new WeakRef(port));
  return port;
};
async function run() {
  const transport = new SerialPortTransport({
    path: 'FAKE276-PORTGC',
    nativePurge: () => false,
    portFactory: factory,
  });
  await transport.open();
  await nextTurn();
  await transport.close();
  retained.push(transport);
}
async function collect() {
  for (let i = 0; i < 12; i += 1) {
    await nextTurn();
    global.gc();
  }
  return refs.filter((ref) => ref.deref() !== undefined).length;
}
for (let i = 0; i < 16; i += 1) await run();
const kept = await collect();
retained.length = 0;
const released = await collect();
console.log(JSON.stringify({ kept, released }));
`;
  const child = spawnSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', script], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  const parsed = JSON.parse(child.stdout.trim().split('\n').at(-1));
  assert.equal(parsed.kept, 0, `closed transports retained old ports: ${parsed.kept}/16`);
  assert.equal(parsed.released, 0, 'old ports must stay collectable after transports release');
});

function createCallbackErrorPortFactory() {
  const ports = [];
  let writeError = null;
  const factory = () => {
    const port = new EventEmitter();
    port.isOpen = false;
    port.open = (callback) => {
      port.isOpen = true;
      callback(null);
    };
    port.set = (_options, callback) => callback(null);
    port.close = (callback) => {
      port.isOpen = false;
      callback(null);
    };
    port.write = (_buffer, callback) => {
      const error = typeof writeError === 'function' ? writeError() : writeError;
      callback(error === undefined ? null : error);
    };
    ports.push(port);
    return port;
  };
  return {
    factory,
    ports,
    setWriteError(next) { writeError = next; },
  };
}

test('item 279: 4096 distinct write failures stay scoped to the current failure batch', async () => {
  const { factory, ports, setWriteError } = createCallbackErrorPortFactory();
  const transport = new SerialPortTransport({
    path: 'FAKE279-SCOPE',
    nativePurge: () => false,
    portFactory: factory,
  });
  let notifications = 0;
  let closes = 0;
  let firstMessage = null;
  transport.onError((error) => {
    notifications += 1;
    if (firstMessage === null) firstMessage = error.message;
  });
  transport.onClose(() => { closes += 1; });

  await transport.open();
  let index = 0;
  setWriteError(() => new Error('distinct write failure ' + index++));
  for (let i = 0; i < 4096; i += 1) await transport.write('x');
  assert.equal(notifications, 4096);
  assert.equal(firstMessage, 'distinct write failure 0');
  assert.equal(closes, 0);

  ports[0].emit('close', Object.assign(new Error('distinct write failure 4095'), { disconnected: true }));
  assert.equal(closes, 0, 'the current failure batch close must stay suppressed');
  ports[0].emit('close', Object.assign(new Error(firstMessage), { disconnected: true }));
  assert.equal(closes, 1, 'earlier failure texts must not stay retained for the connection lifetime');

  await transport.close().catch(() => {});
});

test('item 279: direct callback failures reusing one Error instance or primitive text notify each independent failure', async () => {
  const { factory, setWriteError } = createCallbackErrorPortFactory();
  const transport = new SerialPortTransport({
    path: 'FAKE279-DIRECT-REUSE',
    nativePurge: () => false,
    portFactory: factory,
  });
  const errors = [];
  transport.onError((error) => errors.push(error.message));

  await transport.open();
  const shared = new Error('reused direct failure');
  setWriteError(() => shared);
  await transport.write('first');
  await transport.write('second');
  setWriteError(() => 'reused primitive failure');
  await transport.write('third');
  await transport.write('fourth');
  await transport.close();

  await transport.open();
  setWriteError(() => shared);
  await transport.write('reopened-error');
  setWriteError(() => 'reused primitive failure');
  await transport.write('reopened-primitive');

  assert.deepEqual(errors, [
    'reused direct failure',
    'reused direct failure',
    'reused primitive failure',
    'reused primitive failure',
    'reused direct failure',
    'reused primitive failure',
  ]);
  await transport.close();
});

test('item 279: 4096 distinct write error texts stay bounded in memory while the connection lives', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const transportUrl = pathToFileURL(path.join(repoRoot, 'host/serial-transport.js')).href;
  const script = `
import { EventEmitter } from 'node:events';
import { SerialPortTransport } from ${JSON.stringify(transportUrl)};
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));
const port = new EventEmitter();
port.isOpen = false;
port.open = (callback) => { port.isOpen = true; callback(null); };
port.set = (_options, callback) => callback(null);
port.close = (callback) => { port.isOpen = false; callback(null); };
function uniqueText(index) {
  const bytes = Buffer.allocUnsafe(8192);
  bytes.fill(120);
  bytes.writeUInt32BE(index, 0);
  return bytes.toString('latin1');
}
let sequence = 0;
port.write = (_buffer, callback) => {
  const index = sequence;
  sequence += 1;
  const text = uniqueText(index);
  if (index % 2 === 0) callback(new Error(text));
  else callback(text);
};
const transport = new SerialPortTransport({
  path: 'FAKE279-MEMORY',
  nativePurge: () => false,
  portFactory: () => port,
});
let notified = 0;
transport.onError(() => { notified += 1; });
async function collect() {
  for (let i = 0; i < 8; i += 1) {
    await nextTurn();
    global.gc();
  }
}
await transport.open();
for (let i = 0; i < 32; i += 1) await transport.write('warmup');
await collect();
const before = process.memoryUsage().heapUsed;
for (let i = 0; i < 4096; i += 1) await transport.write('payload');
await collect();
const after = process.memoryUsage().heapUsed;
console.log(JSON.stringify({ notified, heapDeltaBytes: after - before }));
await transport.close();
`;
  const child = spawnSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', script], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  const parsed = JSON.parse(child.stdout.trim().split('\n').at(-1));
  assert.equal(parsed.notified, 32 + 4096);
  assert.ok(
    parsed.heapDeltaBytes < 8 * 1024 * 1024,
    `4096 distinct error texts retained ${parsed.heapDeltaBytes} bytes while the connection stayed open`,
  );
});

test('item 279: late duplicate errors from interleaved write failure batches stay suppressed', async () => {
  for (const kind of ['object', 'primitive']) {
    const { factory, ports, setWriteError } = createCallbackErrorPortFactory();
    const transport = new SerialPortTransport({
      path: 'FAKE279-LATE-' + kind,
      nativePurge: () => false,
      portFactory: factory,
    });
    const errors = [];
    let closes = 0;
    transport.onError((error) => errors.push(error.message));
    transport.onClose(() => { closes += 1; });

    await transport.open();
    const a = kind === 'object' ? new Error('failure-a') : 'failure-a';
    const b = kind === 'object' ? new Error('failure-b') : 'failure-b';
    setWriteError(() => a);
    await transport.write('one');
    setWriteError(() => b);
    await transport.write('two');
    ports[0].emit('error', a);
    ports[0].emit('close', Object.assign(new Error('failure-a'), { disconnected: true }));

    assert.deepEqual(errors, ['failure-a', 'failure-b'], `late ${kind} error must not notify again`);
    assert.equal(closes, 0, `close matching an earlier active ${kind} batch must stay suppressed`);
    await transport.close();
  }
});

test('item 279: late duplicate primitive error keeps an active SerialSession connected', async () => {
  const { factory, ports, setWriteError } = createCallbackErrorPortFactory();
  const transport = new SerialPortTransport({
    path: 'FAKE279-SESSION-LATE',
    nativePurge: () => false,
    portFactory: factory,
  });
  const session = new SerialSession({
    id: 'item279-session-late',
    path: 'FAKE279-SESSION-LATE',
    baudRate: 115200,
    transport,
    reconnectDelaysMs: [5000],
  });

  await session.open();
  setWriteError(() => 'shared-primitive-failure');
  await session.write('one');
  setWriteError(() => 'later-independent-failure');
  await session.write('two');
  ports[0].emit('error', 'shared-primitive-failure');
  await drainTurns(3);

  assert.equal(session.getState(), 'connected', 'late duplicate artifact must not trigger a disconnect');
  await session.close().catch(() => {});
});

test('item 279: a successful write retires prior failure batches for late errors and close suppression', async () => {
  const { factory, ports, setWriteError } = createCallbackErrorPortFactory();
  const transport = new SerialPortTransport({
    path: 'FAKE279-RETIRE-ON-SUCCESS',
    nativePurge: () => false,
    portFactory: factory,
  });
  const errors = [];
  let closes = 0;
  transport.onError((error) => errors.push(error.message));
  transport.onClose(() => { closes += 1; });

  await transport.open();
  const stale = new Error('transient-write-error');
  setWriteError(() => stale);
  await transport.write('failed');
  setWriteError(() => undefined);
  await transport.write('recovered');

  ports[0].emit('error', stale);
  assert.deepEqual(errors, ['transient-write-error', 'transient-write-error']);
  ports[0].emit('close', Object.assign(new Error('transient-write-error'), { disconnected: true }));
  assert.equal(closes, 1, 'a retired failure text must not suppress a later real disconnect');
  await transport.close().catch(() => {});
});

test('item 279: repeated settlements of one write stay bounded and notify once', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const transportUrl = pathToFileURL(path.join(repoRoot, 'host/serial-transport.js')).href;
  const script = `
import { EventEmitter } from 'node:events';
import { SerialPortTransport } from ${JSON.stringify(transportUrl)};
const SERIAL_WRITE_COMPLETION = Symbol.for('skylight.serial.writeCompletion');
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));
const port = new EventEmitter();
port.isOpen = false;
port.open = (callback) => { port.isOpen = true; callback(null); };
port.set = (_options, callback) => callback(null);
port.close = (callback) => { port.isOpen = false; callback(null); };
function uniqueText(index) {
  const bytes = Buffer.allocUnsafe(8192);
  bytes.fill(120);
  bytes.writeUInt32BE(index, 0);
  return bytes.toString('latin1');
}
let calls = 0;
port.write = (_buffer, callback) => {
  for (let i = 0; i < 4096; i += 1) {
    callback(new Error(uniqueText(i)));
    calls += 1;
  }
};
const transport = new SerialPortTransport({
  path: 'FAKE279-MULTI-CALLBACK-MEMORY',
  nativePurge: () => false,
  portFactory: () => port,
});
let notified = 0;
transport.onError(() => { notified += 1; });
async function collect() {
  for (let i = 0; i < 12; i += 1) {
    await nextTurn();
    global.gc();
  }
}
await transport.open();
await collect();
const before = process.memoryUsage().heapUsed;
const result = await transport.write('one-failed-write');
await collect();
const after = process.memoryUsage().heapUsed;
const outcome = await result[SERIAL_WRITE_COMPLETION];
console.log(JSON.stringify({
  calls,
  notified,
  heapDeltaBytes: after - before,
  outcomeErrorCode: outcome.error?.code ?? null,
}));
await transport.close();
`;
  const child = spawnSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', script], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  const parsed = JSON.parse(child.stdout.trim().split('\n').at(-1));
  assert.equal(parsed.calls, 4096);
  assert.equal(parsed.notified, 1);
  assert.equal(parsed.outcomeErrorCode, 'session/write-failed');
  assert.ok(
    parsed.heapDeltaBytes < 8 * 1024 * 1024,
    `repeated settlements retained ${parsed.heapDeltaBytes} bytes for one failed write`,
  );
});

function createQueuedWritePortFactory({ promise = false } = {}) {
  const ports = [];
  const pending = [];
  const factory = () => {
    const port = new EventEmitter();
    port.isOpen = false;
    port.open = (callback) => {
      port.isOpen = true;
      callback(null);
    };
    port.set = (_options, callback) => callback(null);
    port.close = (callback) => {
      port.isOpen = false;
      callback(null);
    };
    port.write = (_buffer, callback) => {
      if (promise) {
        const deferred = Promise.withResolvers();
        pending.push({
          resolve: () => deferred.resolve(),
          reject: (error) => deferred.reject(error),
          callback: null,
        });
        return deferred.promise;
      }
      pending.push({ resolve: null, reject: null, callback });
      return true;
    };
    ports.push(port);
    return port;
  };
  return { factory, ports, pending };
}

test('item 279: older write success does not retire a newer ordered failure batch', async () => {
  for (const promise of [false, true]) {
    for (const kind of ['object', 'primitive']) {
      for (const event of ['error', 'close']) {
        const { factory, ports, pending } = createQueuedWritePortFactory({ promise });
        const transport = new SerialPortTransport({
          path: 'FAKE279-OUT-OF-ORDER',
          nativePurge: () => false,
          portFactory: factory,
        });
        const errors = [];
        let closes = 0;
        transport.onError((error) => errors.push(error.message));
        transport.onClose(() => { closes += 1; });

        await transport.open();
        const oldResult = await transport.write('old');
        const oldControl = pending[0];
        const newResult = await transport.write('new');
        const newControl = pending[1];
        const failure = kind === 'object'
          ? Object.assign(new Error('new-failure'), { code: 'EIO' })
          : 'new-failure';
        if (promise) newControl.reject(failure);
        else newControl.callback(failure);
        await drainTurns(2);
        if (promise) oldControl.resolve();
        else oldControl.callback(null);
        await drainTurns(2);

        assert.deepEqual(await oldResult[SERIAL_WRITE_COMPLETION], { ok: true, confirmed: true });
        assert.equal((await newResult[SERIAL_WRITE_COMPLETION]).error.code, 'session/write-failed');
        assert.equal(errors.length, 1, `newer failure must notify once (${promise ? 'promise' : 'callback'}/${kind})`);
        assert.equal(closes, 0);

        if (event === 'error') {
          ports[0].emit('error', failure);
          assert.equal(errors.length, 1, `late ${kind} error must stay suppressed after older success`);
        } else {
          ports[0].emit('close', Object.assign(new Error('new-failure'), { disconnected: true }));
          assert.equal(closes, 0, `matching close must stay suppressed after older ${kind} failure`);
        }
        await transport.close().catch(() => {});
      }
    }
  }
});

function createStreamSyncThrowPortFactory(failure) {
  const ports = [];
  const writes = [];
  const factory = (options) => {
    const binding = {
      isOpen: true,
      async close() { this.isOpen = false; },
      async set() {},
      async flush() {},
      read() { return new Promise(() => {}); },
      write() {
        const deferred = Promise.withResolvers();
        writes.push(deferred);
        if (writes.length === 2) throw failure;
        return deferred.promise;
      },
    };
    const port = new SerialPort({
      ...options,
      binding: { async open() { return binding; } },
    });
    ports.push(port);
    return port;
  };
  return { factory, ports, writes };
}

test('item 279: older stream write success does not retire a shared newer failure batch', async () => {
  for (const kind of ['object', 'primitive']) {
    for (const queued of [2, 4]) {
      for (const event of ['error', 'close']) {
        const failure = kind === 'object'
          ? Object.assign(new Error('new-failure'), { code: 'EIO' })
          : 'new-failure';
        const { factory, ports, writes } = createStreamSyncThrowPortFactory(failure);
        const transport = new SerialPortTransport({
          path: 'FAKE279-STREAM-ORDER',
          nativePurge: () => false,
          portFactory: factory,
        });
        const errors = [];
        let closes = 0;
        transport.onError((error) => errors.push(error.message));
        transport.onClose(() => { closes += 1; });

        await transport.open();
        const results = [];
        for (let i = 0; i < queued; i += 1) results.push(await transport.write(`w${i}`));
        writes[0].resolve();
        await drainTurns(6);

        assert.deepEqual(await results[0][SERIAL_WRITE_COMPLETION], { ok: true, confirmed: true });
        for (const result of results.slice(1)) {
          assert.equal((await result[SERIAL_WRITE_COMPLETION]).error.code, 'session/write-failed');
        }
        assert.equal(errors.length, 1, `shared failure batch must notify once (${kind}/${queued})`);
        assert.equal(closes, 0);

        if (event === 'error') {
          const replay = kind === 'object'
            ? failure
            : 'new-failure';
          ports[0].emit('error', replay);
          assert.equal(errors.length, 1, `late ${kind} stream artifact must stay suppressed`);
        } else {
          ports[0].emit('close', Object.assign(new Error('new-failure'), { disconnected: true }));
          assert.equal(closes, 0, `matching stream close must stay suppressed (${kind}/${queued})`);
        }
        await transport.close().catch(() => {});
      }
    }
  }
});

test('item 279: first driver failure after confirmation overflow still records bounded dedupe evidence', async () => {
  const configurations = [
    { maxPendingWrites: 1, writes: 2 },
    { maxPendingWrites: undefined, writes: 513 },
  ];
  for (const config of configurations) {
    for (const promise of [false, true]) {
      for (const kind of ['object', 'primitive']) {
        const { factory, ports, pending } = createQueuedWritePortFactory({ promise });
        const transport = new SerialPortTransport({
          path: 'FAKE279-OVERFLOW',
          nativePurge: () => false,
          portFactory: factory,
          ...(config.maxPendingWrites === undefined ? {} : { maxPendingWrites: config.maxPendingWrites }),
        });
        const errors = [];
        let closes = 0;
        transport.onError((error) => errors.push(error.message));
        transport.onClose(() => { closes += 1; });

        await transport.open();
        let firstResult = null;
        for (let i = 0; i < config.writes; i += 1) {
          const result = await transport.write(`w${i}`);
          if (i === 0) firstResult = result;
        }
        const evictedOutcome = await firstResult[SERIAL_WRITE_COMPLETION];
        assert.equal(evictedOutcome.error?.code, 'session/write-unconfirmed');
        assert.equal(errors.length, 0);
        assert.equal(closes, 0);

        const failure = kind === 'object'
          ? Object.assign(new Error('overflow-failure'), { code: 'EIO' })
          : 'overflow-failure';
        if (promise) pending[0].reject(failure);
        else pending[0].callback(failure);
        await drainTurns(2);

        assert.equal(errors.length, 0, 'late first driver failure must not re-notify a settled write');
        assert.equal(closes, 0);
        assert.equal((await firstResult[SERIAL_WRITE_COMPLETION]).error?.code, 'session/write-unconfirmed');

        ports[0].emit('error', failure);
        assert.equal(errors.length, 0, `replayed ${kind} error after overflow must stay suppressed`);
        ports[0].emit('close', Object.assign(new Error('overflow-failure'), { disconnected: true }));
        assert.equal(closes, 0, `matching close after overflow must stay suppressed (${kind})`);
        await transport.close().catch(() => {});
      }
    }
  }
});

test('item 279: late driver failure on a closed connection does not suppress the next connection', async () => {
  const { factory, ports, pending } = createQueuedWritePortFactory();
  const transport = new SerialPortTransport({
    path: 'FAKE279-CLOSED-CONNECTION',
    nativePurge: () => false,
    portFactory: factory,
    maxPendingWrites: 1,
  });
  const errors = [];
  let closes = 0;
  transport.onError((error) => errors.push(error.message ?? error));
  transport.onClose(() => { closes += 1; });

  await transport.open();
  await transport.write('old');
  await transport.write('evicts-old');
  const oldControl = pending[0];
  await transport.close().catch(() => {});

  oldControl.callback('late-old-failure');
  await drainTurns(2);
  assert.equal(errors.length, 0);
  assert.equal(closes, 0);

  await transport.open();
  ports[1].emit('error', 'late-old-failure');
  assert.deepEqual(errors, ['late-old-failure'], 'old connection failure evidence must not leak into the new connection');
  ports[1].emit('close', Object.assign(new Error('late-old-failure'), { disconnected: true }));
  assert.equal(closes, 1);
  await transport.close().catch(() => {});
});

function createControlledBindingPortFactory() {
  const read = Promise.withResolvers();
  const drain = Promise.withResolvers();
  const write = Promise.withResolvers();
  const closing = Promise.withResolvers();
  let bindingWrites = 0;
  let port = null;
  const binding = {
    isOpen: true,
    async set() {},
    async flush() {},
    read() { return read.promise; },
    write() {
      bindingWrites += 1;
      return write.promise;
    },
    close() {
      closing.resolve();
      return drain.promise;
    },
  };
  const factory = (options) => {
    port = new SerialPort({
      ...options,
      binding: { async open() { return binding; } },
    });
    return port;
  };
  return {
    factory,
    binding,
    read,
    drain,
    write,
    closing,
    get port() { return port; },
    get bindingWrites() { return bindingWrites; },
  };
}

test('item 279: internal close reports a shared write failure once for 1, 4, and 513 queued writes', async () => {
  for (const queued of [1, 4, 513]) {
    for (const kind of ['object', 'text']) {
      for (const order of ['close-first', 'write-first', 'write-later-turn']) {
        const fixture = createControlledBindingPortFactory();
        const transport = new SerialPortTransport({
          path: 'FAKE279-INTERNAL-CLOSE',
          nativePurge: () => false,
          portFactory: fixture.factory,
        });
        const errors = [];
        let closes = 0;
        transport.onError((error) => errors.push(error?.message ?? String(error)));
        transport.onClose(() => { closes += 1; });

        await transport.open();
        await drainTurns(2);
        const results = [];
        for (let i = 0; i < queued; i += 1) results.push(await transport.write('x'));
        const failure = kind === 'object'
          ? Object.assign(new Error('TX failed'), { code: 'EIO' })
          : 'TX failed';
        fixture.read.reject(new Error('RX failed'));
        await fixture.closing.promise;
        fixture.binding.isOpen = false;
        if (order === 'write-first') {
          fixture.write.reject(failure);
          fixture.drain.resolve();
        } else {
          fixture.drain.resolve();
          if (order === 'write-later-turn') await drainTurns(1);
          fixture.write.reject(failure);
        }
        await drainTurns(4);

        const outcomes = await Promise.all(results.map(async (result) => (
          (await result[SERIAL_WRITE_COMPLETION]).error?.code
        )));
        assert.equal(fixture.bindingWrites, 1, 'queued writes must share one binding write');
        assert.equal(closes, 1, 'internal close must notify once');
        if (order === 'write-later-turn') {
          assert.equal(errors.length, 0, `late failure after settle must not notify (${queued}/${kind})`);
          assert.equal(outcomes.filter((code) => code === 'session/write-unconfirmed').length, queued);
        } else {
          assert.equal(errors.length, 1, `shared failure must notify once (${queued}/${kind}/${order})`);
          const failed = queued > 512 ? 512 : queued;
          assert.equal(outcomes.filter((code) => code === 'session/write-failed').length, failed);
          assert.equal(outcomes.filter((code) => code === 'session/write-unconfirmed').length, queued - failed);
        }

        fixture.port.emit('error', failure);
        assert.equal(errors.length, order === 'write-later-turn' ? 0 : 1, 'replayed write failure must stay suppressed');
        fixture.port.emit('error', new Error('independent-error'));
        assert.equal(errors.at(-1), 'independent-error', 'independent errors must still forward');
        assert.equal(errors.length, order === 'write-later-turn' ? 1 : 2);
        await transport.close().catch(() => {});
      }
    }
  }
});

test('item 279: direct close race suppresses replay of the same write failure but forwards independent errors', async () => {
  for (const promise of [false, true]) {
    for (const kind of ['object', 'text']) {
      const { factory, ports, pending } = createQueuedWritePortFactory({ promise });
      const transport = new SerialPortTransport({
        path: 'FAKE279-DIRECT-CLOSE-RACE',
        nativePurge: () => false,
        portFactory: factory,
      });
      const errors = [];
      let closes = 0;
      transport.onError((error) => errors.push(error?.message ?? String(error)));
      transport.onClose(() => { closes += 1; });

      await transport.open();
      const result = await transport.write('one');
      const control = pending[0];
      const failure = kind === 'object' ? new Error('write EIO') : 'write EIO';
      ports[0].isOpen = false;
      const disconnect = () => {
        ports[0].emit('close', Object.assign(new Error('independent read disconnect'), { disconnected: true }));
      };
      if (promise) {
        control.reject(failure);
        disconnect();
      } else {
        disconnect();
        control.callback(failure);
      }
      await drainTurns(3);

      assert.equal((await result[SERIAL_WRITE_COMPLETION]).error?.code, 'session/write-failed');
      assert.equal(closes, 1);
      assert.equal(errors.length, 1);
      ports[0].emit('error', failure);
      assert.equal(errors.length, 1, 'same write failure replay must stay suppressed after internal close');
      ports[0].emit('error', new Error('independent-error'));
      assert.equal(errors.length, 2);
      assert.equal(errors[1], 'independent-error');
      await transport.close().catch(() => {});
    }
  }
});
