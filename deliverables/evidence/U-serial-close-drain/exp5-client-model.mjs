/**
 * 实验 5（临时脚本）：面板侧是否也在拖时间。
 *
 * 直接在 Node 里跑真实的 SerialLogModel（client-src），喂 data 帧模拟
 * 「上传时面板日志在滚动」的状态，量两件事：
 *   1. 每一帧 data 在模型里花多少 ms（这段成本会叠加到用户点击排队上）；
 *   2. 断开调用（closeSession → Host RPC）本身被模型额外拖了多少 ms。
 * 说明：DOM 渲染成本在 Node 里量不到，这里只覆盖模型/快照计算这一段。
 */
import { SerialLogModel } from '../client-src/model/serial-log-model.js';
import { SerialLogSettingsStore } from '../client-src/model/serial-log-settings-store.js';
import { SerialLogHistoryStore } from '../client-src/model/serial-log-history-store.js';

function createStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(String(key), String(value)),
    removeItem: (key) => map.delete(key),
  };
}

function createFakeSocket() {
  const handlers = new Map();
  return {
    addEventListener(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    removeEventListener(event, handler) {
      handlers.set(event, (handlers.get(event) ?? []).filter((entry) => entry !== handler));
    },
    close() {
      for (const handler of handlers.get('close') ?? []) handler({});
    },
    dispatch(event, payload) {
      for (const handler of [...(handlers.get(event) ?? [])]) handler(payload);
    },
    handlerCount(event) {
      return (handlers.get(event) ?? []).length;
    },
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function run({ label, closeRpcMs }) {
  let socket = null;
  const portModel = {
    getSnapshot: () => ({ status: 'ready', ports: [], error: null, selectedStableId: null, lastUpdated: null }),
    subscribe: () => () => {},
    refresh: () => {},
  };
  const model = new SerialLogModel({
    portModel,
    projectKey: 'C:/work/a',
    openSession: async () => ({
      ok: true,
      value: {
        session: {
          id: 's1',
          path: 'COM18',
          baudRate: 115200,
          kind: 'native',
          stableId: 'COM18',
          state: 'connected',
          transport: 'serial',
        },
      },
    }),
    closeSession: async () => {
      if (closeRpcMs > 0) await sleep(closeRpcMs);
      return { ok: true, value: { closed: true } };
    },
    openWebSocket: () => {
      socket = createFakeSocket();
      return socket;
    },
    settingsStore: new SerialLogSettingsStore(createStorage()),
    historyStore: new SerialLogHistoryStore(createStorage()),
  });

  await model.openPort({ path: 'COM18', baudRate: 115200 });
  socket.dispatch('open', {});

  const line = 'x'.repeat(39);
  const frameLines = Array.from({ length: 64 }, () => ({ text: line, hostTime: Date.now() }));
  const frame = JSON.stringify({ type: 'data', lines: frameLines });

  // 先灌满 2000 行上限，让后续每帧都在"最坏行数"下工作
  for (let index = 0; index < 40; index += 1) socket.dispatch('message', { data: frame });

  const frames = 60;
  const frameTimes = [];
  for (let index = 0; index < frames; index += 1) {
    const started = process.hrtime.bigint();
    socket.dispatch('message', { data: frame });
    frameTimes.push(Number(process.hrtime.bigint() - started) / 1e6);
  }

  const snapshotTimes = [];
  for (let index = 0; index < 20; index += 1) {
    const started = process.hrtime.bigint();
    model.getSnapshot();
    snapshotTimes.push(Number(process.hrtime.bigint() - started) / 1e6);
  }

  const closeStarted = process.hrtime.bigint();
  let closeResult = null;
  try {
    closeResult = await model.closeSession('s1');
  } catch (error) {
    closeResult = { thrown: String(error) };
  }
  const closeMs = Number(process.hrtime.bigint() - closeStarted) / 1e6;

  const avg = (list) => Number((list.reduce((sum, value) => sum + value, 0) / list.length).toFixed(2));
  const max = (list) => Number(Math.max(...list).toFixed(2));
  return {
    label,
    closeRpcMs,
    linesHeld: model.getSnapshot().sessions[0]?.lines?.length ?? null,
    perFrameMsAvg: avg(frameTimes),
    perFrameMsMax: max(frameTimes),
    framesPerSecondAtP4Throttle: null,
    snapshotBuildMsAvg: avg(snapshotTimes),
    snapshotBuildMsMax: max(snapshotTimes),
    closeTotalMs: Number(closeMs.toFixed(2)),
    closeModelOverheadMs: Number(Math.max(0, closeMs - closeRpcMs).toFixed(2)),
    closeOk: closeResult?.ok === true,
  };
}

console.log(JSON.stringify(await run({ label: 'flood-close-fast-rpc', closeRpcMs: 0 })));
console.log(JSON.stringify(await run({ label: 'flood-close-slow-rpc', closeRpcMs: 1800 })));
