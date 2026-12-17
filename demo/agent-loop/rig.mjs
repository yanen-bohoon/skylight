/**
 * 无板演示的虚拟串口板（演示专用，不进入 Host 生产驱动面）。
 *
 * 只实现 `SerialSession` 需要的既有 transport 接缝（open/close/onData/onError/onClose/
 * setSignals/write/pauseReading/resumeReading），并通过一个假的端口目录（`catalog.list()`）
 * 让 Host 的串口打开/重连路径按真实代码走：
 *
 * - 板上电之前，目录为空 → `serial.open` 得到 `port/not-found`，间歇会话停在等待设备；
 * - 插板后目录出现一个稳定的 `stableId`（PnP/序列号）与一个 COM 路径；
 * - 断连注入让当前 transport 报错 → 会话走 `waiting-device` / `offline`；
 * - 重新插到另一个 COM 路径 → `sessions.retry` 后会话按 `stableId` 重新解析端口，
 *   新 transport 是新连接代次（boot 日志带 generation）。
 *
 * 这里没有探针、没有真实串口、没有原生模块：`serialport` 不会被加载。
 */

export const DEMO_PROJECT = 'demo-agent-loop';
export const DEMO_STABLE_ID = 'DEMO-NUCLEO-01';
export const DEMO_BOARD_ALIAS = 'NUCLEO-F411RE（虚拟板）';

const DEFAULT_PATH = 'COM7';

const pnpIdFor = (stableId) => `USB\\VID_0483&PID_374B\\${stableId}`;

function portInfo(path, stableId) {
  return {
    path,
    name: 'STMicroelectronics STLink Virtual COM Port（演示）',
    manufacturer: 'STMicroelectronics（演示）',
    serialNumber: stableId,
    pnpId: pnpIdFor(stableId),
    vendorId: '0483',
    productId: '374B',
    // 真实 NUCLEO 的 ST-Link VCP 在 `port-catalog.js` 里没有专门条目；演示把它标成
    // bridge/VCP，是为了让报告展示“端点识别”的字段，不代表实机分类结果。
    kind: 'bridge',
    chip: 'ST-Link VCP（演示）',
    stableId,
  };
}

function bootLog({ generation, path }) {
  return [
    '[boot] NUCLEO-F411RE virtual board · demo firmware 1.0',
    `[boot] connection generation: ${generation}`,
    `[boot] port: ${path}`,
    `[boot] reset cause: ${generation === 1 ? 'power-on' : 're-enumeration after injected fault'}`,
    '[boot] probe: none (no ST-Link probe attached)',
    '[boot] ready',
  ].join('\r\n') + '\r\n';
}

function commandResponse(text, { generation, path }) {
  const command = text.replace(/[\r\n]+$/u, '').trim();
  if (command === 'status') {
    return [
      'demo> status',
      '  board=NUCLEO-F411RE(virtual)',
      '  probe=none',
      `  link_generation=${generation} path=${path}`,
      '  simulated=true',
      'OK',
    ].join('\r\n') + '\r\n';
  }
  if (command === 'help') {
    return [
      'demo> help',
      '  status - print board status',
      '  help   - this text',
      'OK',
    ].join('\r\n') + '\r\n';
  }
  return [
    `demo> ${command}`,
    'ERR unknown command (virtual board)',
  ].join('\r\n') + '\r\n';
}

/** 一个虚拟串口 transport；每次 open 都算一个新连接代次。 */
class DemoTransport {
  #rig;
  #dataListener = null;
  #errorListener = null;
  #closeListener = null;
  #paused = false;
  #responseTimer = null;

  constructor({ rig, path, ordinal, now }) {
    this.#rig = rig;
    this.path = path;
    this.ordinal = ordinal;
    this.openedAt = null;
    this.closed = false;
    this.generation = null;
    this.now = now;
  }

  async open() {
    if (!this.#rig.present || this.#rig.path !== this.path) {
      const error = new Error('ENOENT: virtual board is not present (demo rig)');
      error.code = 'port/not-found';
      throw error;
    }
    this.openedAt = this.now();
    this.generation = this.#rig.markConnected(this);
    this.#rig.record('transport.open', { path: this.path, ordinal: this.ordinal, generation: this.generation });
    this.emitData(Buffer.from(bootLog({ generation: this.generation, path: this.path }), 'utf8'));
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    if (this.#responseTimer !== null) {
      clearTimeout(this.#responseTimer);
      this.#responseTimer = null;
    }
    this.#rig.record('transport.close', { path: this.path, ordinal: this.ordinal });
  }

  onData(listener) {
    this.#dataListener = listener;
    return () => {
      if (this.#dataListener === listener) this.#dataListener = null;
    };
  }

  onError(listener) {
    this.#errorListener = listener;
    return () => {
      if (this.#errorListener === listener) this.#errorListener = null;
    };
  }

  onClose(listener) {
    this.#closeListener = listener;
    return () => {
      if (this.#closeListener === listener) this.#closeListener = null;
    };
  }

  async setSignals() {
    // 虚拟板不关心 DTR/RTS；调用本身代表 Host 走完了真实打开路径。
  }

  pauseReading() {
    this.#paused = true;
    return true;
  }

  resumeReading() {
    this.#paused = false;
  }

  async write(data) {
    if (!this.openedAt || this.closed) {
      const error = new Error('virtual port is not open');
      error.code = 'port/not-open';
      throw error;
    }
    const text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data ?? '');
    this.#rig.recordWrite({ path: this.path, text });
    this.#rig.record('write', { path: this.path, text });
    // 真实串口写是异步的：让会话先把 TX 行写进共享日志，再把设备响应作为 RX 送回来。
    this.#responseTimer = setTimeout(() => {
      this.#responseTimer = null;
      if (this.closed) return;
      const response = commandResponse(text, { generation: this.generation, path: this.path });
      this.emitData(Buffer.from(response, 'utf8'));
    }, 0);
    this.#responseTimer.unref?.();
    return { bytesWritten: Buffer.byteLength(text, 'utf8') };
  }

  emitData(chunk) {
    if (this.#paused) return;
    this.#dataListener?.(chunk);
  }

  emitError(error) {
    this.#errorListener?.(error);
  }

  emitClose() {
    this.#closeListener?.();
  }
}

/**
 * 造一块虚拟板。`now` 只用于演示侧记录，不改变 Host 的时钟。
 *
 * @param {{ now?: () => number, log?: (line: string) => void }} [options]
 */
export function createVirtualBoard({ now = Date.now, log = () => {} } = {}) {
  let present = false;
  let path = DEFAULT_PATH;
  let generation = 0;
  let bootCount = 0;
  let transportCount = 0;
  const transports = [];
  const writes = [];
  const actions = [];

  const record = (action, detail = {}) => {
    const entry = { at: now(), action, ...detail };
    actions.push(entry);
    log(`[rig] ${action} ${JSON.stringify(detail)}`);
    return entry;
  };

  const catalog = {
    async list() {
      // 端口目录是公开动作 `ports.list` 与会话 open/重连共用的唯一发现入口。
      if (!present) return [];
      return [portInfo(path, DEMO_STABLE_ID)];
    },
  };

  const transportFactory = (options = {}) => {
    transportCount += 1;
    const created = new DemoTransport({
      rig: api,
      path: typeof options.path === 'string' && options.path !== '' ? options.path : path,
      ordinal: transportCount,
      now,
    });
    transports.push(created);
    record('transport.create', { path: created.path, ordinal: created.ordinal });
    return created;
  };

  const markConnected = (transport) => {
    generation += 1;
    bootCount += 1;
    record('board.connected', { generation, path: transport.path, ordinal: transport.ordinal });
    return generation;
  };

  const currentTransports = () => transports.filter((transport) => transport.openedAt !== null && !transport.closed);

  const api = {
    project: DEMO_PROJECT,
    stableId: DEMO_STABLE_ID,
    alias: DEMO_BOARD_ALIAS,
    catalog,
    transportFactory,
    markConnected,
    record,
    recordWrite(detail) {
      writes.push({ at: now(), ...detail });
    },
    get present() {
      return present;
    },
    get path() {
      return path;
    },
    get generation() {
      return generation;
    },
    get writes() {
      return writes.slice();
    },
    get actions() {
      return actions.slice();
    },

    /** 插板：从这一刻起端口目录列出 COM 路径。 */
    plug({ path: nextPath = DEFAULT_PATH } = {}) {
      if (present) return { present, path, generation };
      present = true;
      path = nextPath;
      record('board.plug', { path });
      return { present, path, generation };
    },

    /** 注入异常输出（设备仍在线），随后通常再注入断连。 */
    injectAnomaly() {
      const active = currentTransports();
      if (active.length === 0) throw new Error('injectAnomaly 需要一条打开的虚拟串口');
      const text = [
        'E (4242) DEMO: simulated sensor fault: ADC overrange',
        'W (4243) DEMO: safe mode engaged (simulated)',
      ].join('\r\n') + '\r\n';
      for (const transport of active) transport.emitData(Buffer.from(text, 'utf8'));
      record('fault.output', { path, generation, text: text.trim() });
      return text;
    },

    /**
     * 断连注入：当前打开的 transport 报错；端口目录同时消失。
     * 间歇会话会进入 `waiting-device`（presence offline），并在 absenceTimeoutMs 后转 `error`。
     */
    unplug({ reason = 'virtual board unplugged (injected fault)' } = {}) {
      if (!present) return { present, path, generation };
      present = false;
      const active = currentTransports();
      for (const transport of active) {
        const error = new Error(reason);
        error.code = 'device/offline';
        transport.emitError(error);
      }
      record('fault.disconnect', { path, generation, reason });
      return { present, path, generation };
    },

    /** 重新插板（可以换一个 COM 路径）；重连/retry 会按 stableId 重新解析出它。 */
    replug({ path: nextPath = 'COM9' } = {}) {
      present = true;
      path = nextPath;
      record('board.replug', { path, generation });
      return { present, path, generation };
    },

    /** 给报告用的只读快照。 */
    describe() {
      return {
        project: DEMO_PROJECT,
        stableId: DEMO_STABLE_ID,
        alias: DEMO_BOARD_ALIAS,
        present,
        path,
        generation,
        transportCount,
        bootCount,
        openTransports: currentTransports().length,
        writes: writes.slice(),
        actions: actions.slice(),
      };
    },
  };

  return api;
}
