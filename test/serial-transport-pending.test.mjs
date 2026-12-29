import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SerialPortStream } from '@serialport/stream';
import {
  DEFAULT_MAX_IN_FLIGHT_WRITES,
  DEFAULT_MAX_PENDING_WRITES,
  SerialPortTransport,
} from '../host/serial-transport.js';
import { SerialSession } from '../host/serial-session.js';

const SERIAL_WRITE_COMPLETION = Symbol.for('skylight.serial.writeCompletion');

class BaseFakePort {
  static instances = [];

  constructor(options) {
    this.options = options;
    this.isOpen = false;
    this.handlers = new Map();
    this.written = [];
    this.closeCalled = false;
    this.constructor.instances.push(this);
  }

  on(event, handler) {
    const list = this.handlers.get(event) ?? [];
    list.push(handler);
    this.handlers.set(event, list);
  }

  off(event, handler) {
    const list = this.handlers.get(event) ?? [];
    this.handlers.set(event, list.filter((entry) => entry !== handler));
  }

  open(callback) {
    this.isOpen = true;
    callback(null);
  }

  set(_options, callback) {
    callback(null);
  }

  flush(callback) {
    callback(null);
  }

  close(callback) {
    this.closeCalled = true;
    this.isOpen = false;
    callback(null);
    for (const handler of [...(this.handlers.get('close') ?? [])]) handler();
  }
}

function trackCompletions(promises) {
  const states = promises.map(() => ({ settled: false, outcome: null, error: null }));
  promises.forEach((promise, index) => {
    promise.then(
      (outcome) => {
        states[index].settled = true;
        states[index].outcome = outcome;
      },
      (error) => {
        states[index].settled = true;
        states[index].error = error;
      },
    );
  });
  return states;
}

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

test('item 258: 8192 hanging writes on default SerialPortTransport are bounded and overflow to unconfirmed before close', async () => {
  // Fake port returns true and neither stores nor invokes the callback.
  class DroppingWritePort extends BaseFakePort {
    write(data) {
      this.written.push(data);
      return true;
    }
  }
  DroppingWritePort.instances = [];

  const transport = new SerialPortTransport({
    path: 'COM258',
    baudRate: 115200,
    SerialPortClass: DroppingWritePort,
    // Pure confirmation-ledger stress test: explicitly raise driver in-flight cap
    // so all 8192 writes exercise the 512 confirmation ledger overflow path.
    maxInFlightWrites: 8192,
  });
  await transport.open();
  const port = DroppingWritePort.instances[0];
  assert.ok(port);

  const TOTAL = 8192;
  const completions = [];
  for (let i = 0; i < TOTAL; i += 1) {
    const result = await transport.write(Buffer.from('x'));
    assert.equal(result.bytesWritten, 1);
    const completion = result[SERIAL_WRITE_COMPLETION];
    assert.ok(completion && typeof completion.then === 'function', 'write must carry completion promise');
    completions.push(completion);
  }

  const states = trackCompletions(completions);
  await flushMicrotasks();

  const settledBeforeClose = states.filter((entry) => entry.settled);
  const unsettledBeforeClose = states.filter((entry) => !entry.settled);

  // Must NOT leave all 8192 hanging until close.
  assert.ok(
    unsettledBeforeClose.length <= 512,
    `expected pending writes capped at <= 512 before close, got ${unsettledBeforeClose.length} unsettled (settled=${settledBeforeClose.length})`,
  );
  assert.equal(settledBeforeClose.length, TOTAL - unsettledBeforeClose.length);
  for (const entry of settledBeforeClose) {
    assert.equal(entry.error, null);
    assert.equal(entry.outcome?.ok, false);
    assert.equal(entry.outcome?.error?.code, 'session/write-unconfirmed');
    assert.equal(entry.outcome?.error?.details?.cause, 'PendingWriteOverflow');
  }

  await transport.close();
  await flushMicrotasks();

  // All remaining pending writes converge to unconfirmed on close.
  assert.equal(states.filter((entry) => !entry.settled).length, 0);
  for (const entry of states) {
    assert.equal(entry.error, null);
    assert.equal(entry.outcome?.ok, false);
    assert.equal(entry.outcome?.error?.code, 'session/write-unconfirmed');
  }
  assert.equal(transport.isOpen, false);
  await transport.close();
});

test('item 258: late success and error callbacks after overflow eviction do not mutate state or emit onError', async () => {
  class CapturedWritePort extends BaseFakePort {
    constructor(options) {
      super(options);
      this.callbacks = [];
    }

    write(data, callback) {
      this.written.push(data);
      this.callbacks.push(callback);
      return true;
    }
  }
  CapturedWritePort.instances = [];

  const transport = new SerialPortTransport({
    path: 'COM259',
    baudRate: 115200,
    SerialPortClass: CapturedWritePort,
    maxPendingWrites: 4,
  });
  const errors = [];
  transport.onError((error) => errors.push(error));
  await transport.open();
  const port = CapturedWritePort.instances[0];

  const completions = [];
  for (let i = 0; i < 6; i += 1) {
    const result = await transport.write(Buffer.from(String(i)));
    completions.push(result[SERIAL_WRITE_COMPLETION]);
  }

  const states = trackCompletions(completions);
  await flushMicrotasks();

  // Entries 0 and 1 were evicted to unconfirmed; entries 2..5 remain pending.
  for (const idx of [0, 1]) {
    assert.equal(states[idx].settled, true);
    assert.equal(states[idx].outcome?.ok, false);
    assert.equal(states[idx].outcome?.error?.code, 'session/write-unconfirmed');
    assert.equal(states[idx].outcome?.error?.details?.cause, 'PendingWriteOverflow');
  }
  for (const idx of [2, 3, 4, 5]) {
    assert.equal(states[idx].settled, false);
  }

  // Late success for entry 0 and late error for entry 1 must be ignored completely.
  port.callbacks[0](null);
  port.callbacks[1](new Error('late error after overflow'));
  await flushMicrotasks();

  assert.equal(errors.length, 0, 'late error after eviction must not emit onError');
  assert.equal(states[0].outcome?.ok, false);
  assert.equal(states[0].outcome?.error?.details?.cause, 'PendingWriteOverflow');
  assert.equal(states[1].outcome?.ok, false);
  assert.equal(states[1].outcome?.error?.details?.cause, 'PendingWriteOverflow');
  for (const idx of [2, 3, 4, 5]) {
    assert.equal(states[idx].settled, false, 'late callbacks for evicted writes must not touch live entries');
  }

  // Real callbacks for live entries 2..4 still confirm cleanly; entry 5 settles on close.
  port.callbacks[2](null);
  port.callbacks[3](null);
  port.callbacks[4](null);
  await flushMicrotasks();
  for (const idx of [2, 3, 4]) {
    assert.equal(states[idx].settled, true);
    assert.equal(states[idx].outcome?.ok, true);
    assert.equal(states[idx].outcome?.confirmed, true);
  }
  assert.equal(states[5].settled, false);

  await transport.close();
  await flushMicrotasks();
  assert.equal(states[5].settled, true);
  assert.equal(states[5].outcome?.ok, false);
  assert.equal(states[5].outcome?.error?.code, 'session/write-unconfirmed');
  assert.equal(errors.length, 0);
});

test('item 258: synchronous write callbacks do not falsely evict pending writes', async () => {
  class MixedSyncWritePort extends BaseFakePort {
    constructor(options) {
      super(options);
      this.callbacks = [];
      this.syncNext = false;
    }

    write(data, callback) {
      this.written.push(data);
      if (this.syncNext) {
        this.syncNext = false;
        callback(null);
        return true;
      }
      this.callbacks.push(callback);
      return true;
    }
  }
  MixedSyncWritePort.instances = [];

  const transport = new SerialPortTransport({
    path: 'COM260',
    baudRate: 115200,
    SerialPortClass: MixedSyncWritePort,
    maxPendingWrites: 2,
  });
  await transport.open();
  const port = MixedSyncWritePort.instances[0];

  const r1 = await transport.write(Buffer.from('a'));
  const r2 = await transport.write(Buffer.from('b'));
  port.syncNext = true;
  const r3 = await transport.write(Buffer.from('c'));

  const states = trackCompletions([
    r1[SERIAL_WRITE_COMPLETION],
    r2[SERIAL_WRITE_COMPLETION],
    r3[SERIAL_WRITE_COMPLETION],
  ]);
  await flushMicrotasks();

  assert.equal(states[0].settled, false, 'pending write 1 must not be evicted by a sync-completing write');
  assert.equal(states[1].settled, false, 'pending write 2 must not be evicted by a sync-completing write');
  assert.equal(states[2].settled, true);
  assert.equal(states[2].outcome?.ok, true);

  await transport.close();
});

test('item 258: late callback and late promise rejection after close/close-timeout do not emit onError or mutate state', async () => {
  class HangingCloseCapturedWritePort extends BaseFakePort {
    constructor(options) {
      super(options);
      this.callbacks = [];
      this.rejectors = [];
    }

    write(data, callback) {
      this.written.push(data);
      this.callbacks.push(callback);
      return new Promise((_resolve, reject) => {
        this.rejectors.push(reject);
      });
    }

    close() {
      this.closeCalled = true;
      // Intentionally hang close to verify close-timeout path too.
    }
  }
  HangingCloseCapturedWritePort.instances = [];

  const transport = new SerialPortTransport({
    path: 'COM261',
    baudRate: 115200,
    SerialPortClass: HangingCloseCapturedWritePort,
    closeTimeoutMs: 25,
    maxPendingWrites: 2,
  });
  const errors = [];
  transport.onError((error) => errors.push(error));
  await transport.open();
  const port = HangingCloseCapturedWritePort.instances[0];

  const completions = [];
  for (let i = 0; i < 3; i += 1) {
    const result = await transport.write(Buffer.from(String(i)));
    completions.push(result[SERIAL_WRITE_COMPLETION]);
  }
  const states = trackCompletions(completions);
  await flushMicrotasks();

  // Entry 0 overflowed before close; reject its promise late.
  assert.equal(states[0].settled, true);
  assert.equal(states[0].outcome?.error?.details?.cause, 'PendingWriteOverflow');
  port.rejectors[0](new Error('late reject after overflow'));
  await flushMicrotasks();
  assert.equal(errors.length, 0);

  await assert.rejects(transport.close(), (error) => error.code === 'session/close-timeout');
  await flushMicrotasks();

  assert.equal(transport.isOpen, true, 'timed-out close still holds OS handle');
  for (const idx of [1, 2]) {
    assert.equal(states[idx].settled, true);
    assert.equal(states[idx].outcome?.ok, false);
    assert.equal(states[idx].outcome?.error?.code, 'session/write-unconfirmed');
  }

  // Late callbacks and rejections after close-timeout must be completely ignored.
  port.callbacks[1](null);
  port.callbacks[2](new Error('late cb error after close timeout'));
  port.rejectors[1](new Error('late reject after close timeout'));
  port.rejectors[2](new Error('late reject 2 after close timeout'));
  await flushMicrotasks();

  assert.equal(errors.length, 0);
  for (const entry of states) {
    assert.equal(entry.outcome?.ok, false);
    assert.equal(entry.outcome?.error?.code, 'session/write-unconfirmed');
  }
});

test('item 258: SerialSession write timeout cleans up transport and ignores late write callbacks', async () => {
  class DelayedCallbackPort extends BaseFakePort {
    constructor(options) {
      super(options);
      this.callbacks = [];
    }

    write(data, callback) {
      this.written.push(data);
      this.callbacks.push(callback);
      return true;
    }
  }
  DelayedCallbackPort.instances = [];

  const transport = new SerialPortTransport({
    path: 'COM262',
    baudRate: 115200,
    SerialPortClass: DelayedCallbackPort,
  });
  const errors = [];
  transport.onError((error) => errors.push(error));
  const session = new SerialSession({
    id: 'i258-timeout',
    path: 'COM262',
    baudRate: 115200,
    transport,
    writeTimeoutMs: 25,
  });
  await session.open();
  const port = DelayedCallbackPort.instances[0];

  const originalWrite = transport.write.bind(transport);
  let capturedCompletion = null;
  transport.write = async (data) => {
    const result = await originalWrite(data);
    capturedCompletion = result[SERIAL_WRITE_COMPLETION];
    // Simulate a stalled transport write promise after the port write was already registered.
    return new Promise(() => {});
  };
  await assert.rejects(
    session.write('one\n'),
    (error) => error.code === 'session/write-timeout',
  );
  assert.ok(capturedCompletion, 'underlying transport write must have registered completion');
  const [state] = trackCompletions([capturedCompletion]);
  await flushMicrotasks();

  assert.equal(state.settled, true, 'session timeout release must converge pending transport write to unconfirmed');
  assert.equal(state.outcome?.ok, false);
  assert.equal(state.outcome?.error?.code, 'session/write-unconfirmed');

  // Late driver callbacks after timeout/release must neither emit onError nor overturn unconfirmed.
  port.callbacks[0](null);
  port.callbacks[0](new Error('late error'));
  await flushMicrotasks();
  assert.equal(errors.length, 0);
  assert.equal(state.outcome?.ok, false);
  assert.equal(state.outcome?.error?.code, 'session/write-unconfirmed');
});

test('item 258: constructor validates maxPendingWrites', () => {
  for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '4']) {
    assert.throws(
      () => new SerialPortTransport({
        path: 'COM263',
        SerialPortClass: BaseFakePort,
        maxPendingWrites: invalid,
      }),
      TypeError,
    );
  }
});

function createControllableBinding() {
  const pendingWrites = [];
  let writeCalls = 0;
  return {
    pendingWrites,
    get writeCalls() {
      return writeCalls;
    },
    async open() {
      return {
        isOpen: true,
        async close() {},
        async read() {
          return new Promise(() => {});
        },
        write(buffer) {
          writeCalls += 1;
          return new Promise((resolve, reject) => {
            pendingWrites.push({ buffer, resolve, reject });
          });
        },
        async update() {},
        async set() {},
        async get() {
          return { cts: false, dsr: false, dcd: false };
        },
        async flush() {},
        async drain() {},
      };
    },
  };
}

test('item 273: hanging SerialPortStream enforces highWaterMark backpressure and recovers on drain', async () => {
  const binding = createControllableBinding();
  let stream = null;
  const errors = [];
  const transport = new SerialPortTransport({
    path: 'COM273',
    baudRate: 115200,
    portFactory: (options) => {
      stream = new SerialPortStream({ ...options, binding });
      return stream;
    },
  });
  transport.onError((error) => errors.push(error));
  await transport.open();

  const chunk = Buffer.alloc(4096, 0x41);
  let accepted = 0;
  let rejected = 0;
  for (let i = 0; i < 2048; i += 1) {
    try {
      const result = await transport.write(chunk);
      assert.equal(result.bytesWritten, 4096);
      accepted += 1;
    } catch (error) {
      assert.equal(error.code, 'session/write-failed');
      assert.equal(error.details?.cause, 'DriverBackpressure');
      assert.equal(error.details?.limitKind, 'stream-high-watermark');
      assert.equal(error.details?.submitted, false);
      rejected += 1;
    }
  }

  assert.equal(accepted, 16, 'only 64 KiB (16 x 4 KiB) fits inside SerialPortStream default highWaterMark');
  assert.equal(rejected, 2032);
  assert.equal(binding.writeCalls, 1);
  assert.equal(stream.writableLength, stream.writableHighWaterMark);
  assert.equal(stream.writableNeedDrain, true);
  assert.equal(stream._writableState.buffered.length, 15);
  assert.equal(errors.length, 0, 'backpressure rejection must not emit onError');

  // Once the stalled binding catches up and drains, writes resume cleanly.
  while (binding.pendingWrites.length > 0) {
    binding.pendingWrites.shift().resolve();
    await flushMicrotasks();
  }
  assert.equal(stream.writableLength, 0);
  assert.equal(stream.writableNeedDrain, false);
  const recovered = await transport.write(Buffer.from('ok'));
  assert.equal(recovered.bytesWritten, 2);
  binding.pendingWrites.shift().resolve();
  await transport.close();
});

test('item 273: hanging SerialPortStream distinguishes 512 confirmation ledger cap from 1024 driver in-flight cap', async () => {
  const binding = createControllableBinding();
  let stream = null;
  const errors = [];
  const transport = new SerialPortTransport({
    path: 'COM274',
    baudRate: 115200,
    portFactory: (options) => {
      stream = new SerialPortStream({ ...options, binding });
      return stream;
    },
  });
  transport.onError((error) => errors.push(error));
  await transport.open();

  const completions = [];
  let rejected = 0;
  for (let i = 0; i < 4096; i += 1) {
    try {
      const result = await transport.write(Buffer.from('x'));
      completions.push(result[SERIAL_WRITE_COMPLETION]);
    } catch (error) {
      assert.equal(error.code, 'session/write-failed');
      assert.equal(error.details?.cause, 'DriverBackpressure');
      assert.equal(error.details?.limitKind, 'driver-in-flight');
      assert.equal(error.details?.submitted, false);
      assert.equal(error.details?.inFlightDriverWrites, DEFAULT_MAX_IN_FLIGHT_WRITES);
      assert.equal(error.details?.pendingConfirmations, DEFAULT_MAX_PENDING_WRITES);
      rejected += 1;
    }
  }

  const states = trackCompletions(completions);
  await flushMicrotasks();

  // Confirmation ledger (512) and driver queue (1024) are distinct limits.
  assert.equal(completions.length, DEFAULT_MAX_IN_FLIGHT_WRITES);
  assert.equal(rejected, 4096 - DEFAULT_MAX_IN_FLIGHT_WRITES);
  assert.equal(binding.writeCalls, 1);
  assert.equal(stream.writableLength, DEFAULT_MAX_IN_FLIGHT_WRITES);
  assert.equal(stream._writableState.buffered.length, DEFAULT_MAX_IN_FLIGHT_WRITES - 1);

  const evicted = states.slice(0, DEFAULT_MAX_IN_FLIGHT_WRITES - DEFAULT_MAX_PENDING_WRITES);
  const live = states.slice(DEFAULT_MAX_IN_FLIGHT_WRITES - DEFAULT_MAX_PENDING_WRITES);
  assert.equal(evicted.length, 512);
  assert.equal(live.length, 512);
  for (const entry of evicted) {
    assert.equal(entry.settled, true);
    assert.equal(entry.outcome?.ok, false);
    assert.equal(entry.outcome?.error?.code, 'session/write-unconfirmed');
    assert.equal(entry.outcome?.error?.details?.cause, 'PendingWriteOverflow');
  }
  for (const entry of live) {
    assert.equal(entry.settled, false);
  }

  // Draining stalled writes releases in-flight slots even for already-evicted entries,
  // while evicted entries stay unconfirmed and live entries confirm cleanly.
  while (binding.pendingWrites.length > 0) {
    binding.pendingWrites.shift().resolve();
    await flushMicrotasks();
  }
  assert.equal(errors.length, 0);
  for (const entry of evicted) {
    assert.equal(entry.outcome?.ok, false);
    assert.equal(entry.outcome?.error?.code, 'session/write-unconfirmed');
  }
  for (const entry of live) {
    assert.equal(entry.outcome?.ok, true);
    assert.equal(entry.outcome?.confirmed, true);
  }
  const resumed = await transport.write(Buffer.from('y'));
  assert.equal(resumed.bytesWritten, 1);
  binding.pendingWrites.shift().resolve();
  await transport.close();
});

test('item 273: explicit maxInFlightWrites caps raw driver callback retention independently of maxPendingWrites', async () => {
  class CapturedRawPort extends BaseFakePort {
    constructor(options) {
      super(options);
      this.callbacks = [];
    }

    write(data, callback) {
      this.written.push(data);
      this.callbacks.push(callback);
      return true;
    }
  }
  CapturedRawPort.instances = [];

  const transport = new SerialPortTransport({
    path: 'COM275',
    baudRate: 115200,
    SerialPortClass: CapturedRawPort,
    maxPendingWrites: 2,
    maxInFlightWrites: 4,
  });
  const errors = [];
  transport.onError((error) => errors.push(error));
  await transport.open();
  const port = CapturedRawPort.instances[0];

  const completions = [];
  for (let i = 0; i < 4; i += 1) {
    const result = await transport.write(Buffer.from(String(i)));
    completions.push(result[SERIAL_WRITE_COMPLETION]);
  }
  await assert.rejects(
    transport.write(Buffer.from('overflow')),
    (error) => error.code === 'session/write-failed'
      && error.details?.cause === 'DriverBackpressure'
      && error.details?.limitKind === 'driver-in-flight'
      && error.details?.submitted === false
      && error.details?.inFlightDriverWrites === 4
      && error.details?.pendingConfirmations === 2,
  );
  assert.equal(port.callbacks.length, 4);

  const states = trackCompletions(completions);
  await flushMicrotasks();
  assert.equal(states[0].outcome?.error?.details?.cause, 'PendingWriteOverflow');
  assert.equal(states[1].outcome?.error?.details?.cause, 'PendingWriteOverflow');
  assert.equal(states[2].settled, false);
  assert.equal(states[3].settled, false);

  // Late callback for evicted entry frees one driver slot without overturning unconfirmed or emitting onError.
  port.callbacks[0](new Error('late after eviction'));
  await flushMicrotasks();
  assert.equal(errors.length, 0);
  assert.equal(states[0].outcome?.ok, false);
  assert.equal(states[0].outcome?.error?.code, 'session/write-unconfirmed');

  const next = await transport.write(Buffer.from('4'));
  assert.equal(next.bytesWritten, 1);
  assert.equal(port.callbacks.length, 5);
  await transport.close();
});

test('item 273 P2: default maxInFlightWrites caps non-stream custom driver callback and buffer retention', async () => {
  class RetainingRawPort extends BaseFakePort {
    constructor(options) {
      super(options);
      this.callbacks = [];
      this.buffers = [];
      this.retainedBytes = 0;
    }

    write(data, callback) {
      this.buffers.push(data);
      this.callbacks.push(callback);
      this.retainedBytes += data.length;
      return true;
    }
  }
  RetainingRawPort.instances = [];

  const transport = new SerialPortTransport({
    path: 'COM277',
    baudRate: 115200,
    SerialPortClass: RetainingRawPort,
  });
  const errors = [];
  transport.onError((error) => errors.push(error));
  await transport.open();
  const port = RetainingRawPort.instances[0];

  const chunk = Buffer.alloc(4096, 0x42);
  const completions = [];
  let rejected = 0;
  for (let i = 0; i < 4096; i += 1) {
    try {
      const result = await transport.write(chunk);
      completions.push(result[SERIAL_WRITE_COMPLETION]);
    } catch (error) {
      assert.equal(error.code, 'session/write-failed');
      assert.equal(error.details?.cause, 'DriverBackpressure');
      assert.equal(error.details?.limitKind, 'driver-in-flight');
      assert.equal(error.details?.submitted, false);
      assert.equal(error.details?.maxInFlightWrites, DEFAULT_MAX_IN_FLIGHT_WRITES);
      assert.equal(error.details?.inFlightDriverWrites, DEFAULT_MAX_IN_FLIGHT_WRITES);
      rejected += 1;
    }
  }

  assert.equal(completions.length, DEFAULT_MAX_IN_FLIGHT_WRITES);
  assert.equal(rejected, 4096 - DEFAULT_MAX_IN_FLIGHT_WRITES);
  assert.equal(port.callbacks.length, DEFAULT_MAX_IN_FLIGHT_WRITES);
  assert.equal(port.buffers.length, DEFAULT_MAX_IN_FLIGHT_WRITES);
  assert.equal(port.retainedBytes, DEFAULT_MAX_IN_FLIGHT_WRITES * 4096);

  const states = trackCompletions(completions);
  await flushMicrotasks();
  const evicted = states.slice(0, DEFAULT_MAX_IN_FLIGHT_WRITES - DEFAULT_MAX_PENDING_WRITES);
  const live = states.slice(DEFAULT_MAX_IN_FLIGHT_WRITES - DEFAULT_MAX_PENDING_WRITES);
  assert.equal(evicted.length, 512);
  assert.equal(live.length, 512);
  for (const entry of evicted) {
    assert.equal(entry.outcome?.error?.code, 'session/write-unconfirmed');
    assert.equal(entry.outcome?.error?.details?.cause, 'PendingWriteOverflow');
  }
  for (const entry of live) {
    assert.equal(entry.settled, false);
  }

  // Late callback for an evicted entry releases one driver slot without emitting onError or changing outcome.
  port.callbacks[0](new Error('late error after default cap eviction'));
  await flushMicrotasks();
  assert.equal(errors.length, 0);
  assert.equal(states[0].outcome?.error?.code, 'session/write-unconfirmed');

  const resumed = await transport.write(chunk);
  assert.equal(resumed.bytesWritten, 4096);
  assert.equal(port.callbacks.length, DEFAULT_MAX_IN_FLIGHT_WRITES + 1);
  await transport.close();
});

test('item 273: constructor validates maxInFlightWrites', () => {
  for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '4']) {
    assert.throws(
      () => new SerialPortTransport({
        path: 'COM276',
        SerialPortClass: BaseFakePort,
        maxInFlightWrites: invalid,
      }),
      TypeError,
    );
  }
});
