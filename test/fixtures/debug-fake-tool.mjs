#!/usr/bin/env node
/**
 * D2 受控假调试工具（测试夹具，不是产品代码）。
 *
 * 通过 argv[2] 选择恶劣行为，用 stdin/stdout 说一行一个 JSON 帧：
 *   normal / split / merge / oversize / late / crash / busy / hold
 *
 * 它只验证适配器的 I/O 边界（拆帧、并帧、超长、晚到、崩溃、占用、关闭回收），
 * 不连接任何真实工具、探针或设备，也不写文件。
 */

const mode = process.argv[2] ?? 'normal';
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const out = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);

function reply(request) {
  return {
    id: request.id,
    ok: true,
    value: {
      mode,
      method: request.method ?? null,
      step: Number.isInteger(request.params?.step) ? request.params.step : null,
      pid: process.pid,
    },
  };
}

let buffer = '';
let merged = [];
let mergeTimer = null;
let seen = 0;

function flushMerged() {
  mergeTimer = null;
  if (merged.length === 0) return;
  const batch = merged;
  merged = [];
  // 一次 write 里放多帧：适配器必须按换行拆开、按 id 各自配对。
  process.stdout.write(`${batch.map((frame) => JSON.stringify(frame)).join('\n')}\n`);
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newline = buffer.indexOf('\n');
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    newline = buffer.indexOf('\n');
    if (line === '') continue;
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      continue;
    }
    seen += 1;
    void handle(request);
  }
});

async function handle(request) {
  if (mode === 'hold') return;
  if (mode === 'busy') {
    out({ id: request.id, ok: false, error: { code: 'busy', message: 'debug port is busy' } });
    return;
  }
  if (mode === 'crash') {
    process.stdout.write(`{"id":${JSON.stringify(request.id)},"ok":true,"value":`);
    await sleep(5);
    process.exit(3);
    return;
  }
  if (mode === 'late') {
    // 第一条晚到（500ms）；后续请求默认 300ms，可被 params.delayMs 覆盖。
    // 测试用这个窗口让第一条的晚到帧落在第二条仍在途的时候。
    const delay = Number.isInteger(request.params?.delayMs)
      ? request.params.delayMs
      : seen === 1 ? 500 : 300;
    await sleep(delay);
    out(reply(request));
    return;
  }
  if (mode === 'split') {
    const text = JSON.stringify(reply(request));
    const cut = Math.max(1, Math.floor(text.length / 2));
    process.stdout.write(text.slice(0, cut));
    await sleep(10);
    process.stdout.write(`${text.slice(cut)}\n`);
    return;
  }
  if (mode === 'merge') {
    merged.push(reply(request));
    if (mergeTimer === null) mergeTimer = setTimeout(flushMerged, 20);
    return;
  }
  if (mode === 'oversize' && seen === 1) {
    out({ id: request.id, ok: true, value: { big: 'x'.repeat(70 * 1024) } });
    return;
  }
  out(reply(request));
}
