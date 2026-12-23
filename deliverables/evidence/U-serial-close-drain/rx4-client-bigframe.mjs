/**
 * 接收侧实验 4（临时脚本）：洪水帧在面板模型里的单帧成本（最坏帧 = 2000 行 / ~200KB）。
 *
 * 这条链路决定「点断开那个点击要排多久」：模型是同步计算的，浏览器主线程被它占住
 * 时点击就排队。DOM 渲染成本在 Node 里量不到，这里给出的是下限。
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
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ms = (started) => Number(process.hrtime.bigint() - started) / 1e6;

async function run({ label, linesPerFrame, frameCount, closeRpcMs = 0 }) {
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
      value: { session: { id: 's1', path: 'COM18', baudRate: 115200, kind: 'native', stableId: 'COM18', state: 'connected', transport: 'serial' } },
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

  const text = 'x'.repeat(89);
  const buildFrame = () => JSON.stringify({
    type: 'data',
    lines: Array.from({ length: linesPerFrame }, (_, index) => ({ text: `${index}:${text}`, hostTime: Date.now() })),
  });
  const raw = buildFrame();
  const rawBytes = Buffer.byteLength(raw);

  // 先灌满 2000 行上限（60 帧 × linesPerFrame），量稳态单帧成本
  for (let index = 0; index < Math.ceil(2000 / linesPerFrame) + 2; index += 1) socket.dispatch('message', { data: raw });

  const parseTimes = [];
  const totalTimes = [];
  for (let index = 0; index < frameCount; index += 1) {
    const t0 = process.hrtime.bigint();
    JSON.parse(raw); // 浏览器侧 ws 消息自带的解析成本
    parseTimes.push(ms(t0));
    const t1 = process.hrtime.bigint();
    socket.dispatch('message', { data: raw }); // 模型：解析 + 合并 + 快照重建 + 节流发布
    totalTimes.push(ms(t1));
    // 模拟 20 帧/s 的实际到达节奏，让节流发布有机会真正触发
    await sleep(50);
  }

  const closeStarted = process.hrtime.bigint();
  const closeResult = await model.closeSession('s1');
  const closeMs = ms(closeStarted);

  const avg = (list) => Number((list.reduce((sum, value) => sum + value, 0) / list.length).toFixed(2));
  return {
    label,
    linesPerFrame,
    frameBytes: rawBytes,
    framesPerSecond: 20,
    jsonParseMsAvg: avg(parseTimes),
    jsonParseMsMax: Number(Math.max(...parseTimes).toFixed(2)),
    modelFrameMsAvg: avg(totalTimes),
    modelFrameMsMax: Number(Math.max(...totalTimes).toFixed(2)),
    modelCpuMsPerSecondAt20Fps: Number((avg(totalTimes) * 20).toFixed(1)),
    closeTotalMs: Number(closeMs.toFixed(2)),
    closeOk: closeResult?.ok === true,
    sessionLinesHeld: model.getSnapshot().sessions[0]?.lineCount ?? null,
  };
}

console.log(JSON.stringify(await run({ label: 'frame-2000-lines-200KB', linesPerFrame: 2000, frameCount: 40 })));
console.log(JSON.stringify(await run({ label: 'frame-160-lines-26KB', linesPerFrame: 160, frameCount: 40 })));
console.log(JSON.stringify(await run({ label: 'frame-2000-lines-with-slow-close-rpc', linesPerFrame: 2000, frameCount: 20, closeRpcMs: 1800 })));
