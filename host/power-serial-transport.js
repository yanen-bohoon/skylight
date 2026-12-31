/**
 * Production serial transport for the power analyzer module.
 *
 * Opens through the single serial-open-options vocabulary, explicitly applies
 * DTR=1/RTS=0 (the profile's required transport line state) before any command
 * is written, and exposes a tiny event surface to the generic PowerSession.
 * serialport OpenOptions do not expose modem control lines, so the sequence is
 * open() then set({dtr,rts}); inbound bytes are ignored between open and set,
 * eliminating any host-visible input window (no write happens before set).
 * Only the version handshake command is ever issued during open; no supply
 * output command is sent here.
 */

import {
  DEFAULT_BAUD_RATE,
  DEFAULT_DATA_BITS,
  DEFAULT_FLOW,
  DEFAULT_PARITY,
  DEFAULT_STOP_BITS,
  createSerialOpenOptions,
} from './serial-open-options.js';

function callWithCallback(target, method, args) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (error) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve();
    };
    try {
      const maybe = target[method](...args, done);
      if (maybe !== null && typeof maybe?.then === 'function') maybe.then(() => done(), done);
    } catch (error) {
      done(error);
    }
  });
}

class PowerSerialTransport {
  #options;
  #port = null;
  #dataListeners = new Set();
  #closeListeners = new Set();
  #errorListeners = new Set();
  #offData = null;
  #offClose = null;
  #offError = null;
  #closed = false;
  #opened = false;
  #lineConfigured = false;

  constructor({ path, profile, SerialPortClass = null, port = null } = {}) {
    if (typeof path !== 'string' || path.trim() === '') throw new TypeError('power serial transport requires path');
    if (profile === null || typeof profile !== 'object') throw new TypeError('power serial transport requires profile');
    this.#options = {
      path: path.trim(),
      profile,
      SerialPortClass,
      port,
    };
  }

  get path() { return this.#options.path; }

  async open() {
    if (this.#opened) return;
    const transportProfile = this.#options.profile.transport ?? {};
    const SerialPortClass = this.#options.SerialPortClass;
    const port = this.#options.port ?? (() => {
      if (typeof SerialPortClass !== 'function') throw new Error('SerialPort class not configured');
      return new SerialPortClass(createSerialOpenOptions({
        path: this.#options.path,
        baudRate: transportProfile.baudRate ?? DEFAULT_BAUD_RATE,
        dataBits: transportProfile.dataBits ?? DEFAULT_DATA_BITS,
        parity: transportProfile.parity ?? DEFAULT_PARITY,
        stopBits: transportProfile.stopBits ?? DEFAULT_STOP_BITS,
        rtscts: transportProfile.flow === 'rtscts',
      }));
    })();
    this.#port = port;
    const onData = (chunk) => {
      // No host-visible input window: ignore bytes until DTR/RTS configuration
      // has completed after open() and before the first command write.
      if (!this.#lineConfigured) return;
      for (const listener of [...this.#dataListeners]) listener(chunk);
    };
    const onClose = (reason) => {
      for (const listener of [...this.#closeListeners]) listener(reason);
    };
    const onError = (error) => {
      for (const listener of [...this.#errorListeners]) listener(error);
    };
    if (typeof port.on === 'function') {
      port.on('data', onData);
      port.on('close', onClose);
      port.on('error', onError);
      this.#offData = () => port.off?.('data', onData);
      this.#offClose = () => port.off?.('close', onClose);
      this.#offError = () => port.off?.('error', onError);
    } else if (typeof port.onData === 'function') {
      port.onData(onData);
      port.onClose(onClose);
      port.onError(onError);
    } else {
      throw new Error('serial port has no event surface');
    }
    await callWithCallback(port, 'open', []);
    this.#opened = true;
    // Explicit transport requirement: DTR=1 is a serial line configuration,
    // applied before any query is written and without touching supply output.
    await callWithCallback(port, 'set', [{
      dtr: transportProfile.dtr !== false,
      rts: transportProfile.rts === true,
    }]);
    this.#lineConfigured = true;
  }

  onData(listener) {
    this.#dataListeners.add(listener);
    return () => this.#dataListeners.delete(listener);
  }

  onClose(listener) {
    this.#closeListeners.add(listener);
    return () => this.#closeListeners.delete(listener);
  }

  onError(listener) {
    this.#errorListeners.add(listener);
    return () => this.#errorListeners.delete(listener);
  }

  async write(bytes) {
    const port = this.#port;
    if (port === null || !this.#opened) throw new Error('power serial transport is not open');
    const payload = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes ?? []);
    await new Promise((resolve, reject) => {
      let settled = false;
      const done = (error) => {
        if (settled) return;
        settled = true;
        if (error) reject(error);
        else resolve();
      };
      try {
        const maybe = port.write(payload, done);
        if (maybe !== null && typeof maybe?.then === 'function') maybe.then(() => done(), done);
        if (typeof port.drain === 'function') port.drain((error) => { if (error) done(error); });
      } catch (error) {
        done(error);
      }
    });
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#offData?.();
    this.#offClose?.();
    this.#offError?.();
    const port = this.#port;
    this.#port = null;
    this.#opened = false;
    this.#lineConfigured = false;
    if (port !== null && port.isOpen !== false) {
      try {
        if (typeof port.close === 'function') await callWithCallback(port, 'close', []);
      } catch {
        // Closing an already-closed handle must not mask the session close result.
      }
    }
  }
}

export function createPowerSerialTransport(options = {}) {
  return new PowerSerialTransport(options);
}

/**
 * Build a transport factory for the composition root. The SerialPort module is
 * loaded lazily so importing host services does not touch native serial modules.
 */
export function createPowerSerialTransportFactory({ loadSerialPort = null } = {}) {
  return async ({ device, profile }) => {
    const loader = typeof loadSerialPort === 'function'
      ? loadSerialPort
      : async () => (await import('serialport')).SerialPort;
    const SerialPortClass = await loader();
    return createPowerSerialTransport({ path: device.path, profile, SerialPortClass });
  };
}

export { DEFAULT_FLOW };
