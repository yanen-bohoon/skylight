/**
 * 现场验证脚本（需要 owner 亲自跑；我没有对真实设备写入过任何字节）。
 *
 * 用途：把「上传中手动断开」的真实耗时摊平成一条时间线，用来确认本报告
 * 的核心断言：close 的 promise 最多 1.8s 就返回，但 COM 句柄要等驱动把
 * 已收下的 TX 吐完才真正释放。
 *
 * 运行：node exp6-现场验证.mjs COM18 65536 115200
 *       参数：端口 / 写入字节数 / 波特率
 *
 * 注意：这个脚本会真的向设备写入 N 个 0x41('A')。如果你的固件会解析串口
 * 输入，请先确认这些字节无害，或者改成设备不在乎的内容。
 * 建议先用 8 KiB（115200 下约 0.7s 吐完）确认脚本行为，再放大到 256 KiB。
 */
import { SerialPort } from 'serialport';

const PATH = process.argv[2] ?? 'COM18';
const BYTES = Number(process.argv[3] ?? 8192);
const BAUD = Number(process.argv[4] ?? 115200);

const t0 = performance.now();
const mark = (label) => ({ label, atMs: Number((performance.now() - t0).toFixed(1)) });
const timeline = [];

const port = new SerialPort({ path: PATH, baudRate: BAUD, autoOpen: false });
await new Promise((resolve, reject) => port.open((error) => (error ? reject(error) : resolve())));
timeline.push(mark('open'));

let writeDoneAt = null;
const payload = Buffer.alloc(BYTES, 0x41);
const writeStarted = performance.now();
port.write(payload, () => {
  writeDoneAt = Number((performance.now() - writeStarted).toFixed(1));
});
timeline.push(mark(`write(${BYTES}B) 调用返回`));

// 让它吐一会儿，模拟"正在上传"的中途
await new Promise((resolve) => setTimeout(resolve, 300));

const closeStarted = performance.now();
let closeCallbackAt = null;
let closeEventAt = null;
port.once('close', () => {
  closeEventAt = Number((performance.now() - closeStarted).toFixed(1));
});
port.close(() => {
  closeCallbackAt = Number((performance.now() - closeStarted).toFixed(1));
});
timeline.push(mark('close() 调用'));

// 等 close 事件，但最多等 120s：这就是"真的断开了"的时刻
const hardStop = Date.now() + 120000;
while (closeEventAt === null && Date.now() < hardStop) {
  await new Promise((resolve) => setTimeout(resolve, 20));
}

// 句柄到底释放没有：用第二个句柄再开一次
let reopen = null;
{
  const second = new SerialPort({ path: PATH, baudRate: BAUD, autoOpen: false });
  const started = performance.now();
  reopen = await new Promise((resolve) => {
    second.open((error) => {
      const ms = Number((performance.now() - started).toFixed(1));
      if (error) resolve({ ok: false, ms, error: error.message });
      else {
        second.close(() => resolve({ ok: true, ms }));
      }
    });
  });
}

console.log(JSON.stringify({
  path: PATH,
  bytes: BYTES,
  baudRate: BAUD,
  theoreticalDrainMs: Math.round((BYTES / (BAUD / 10)) * 1000),
  writeCallbackMs: writeDoneAt,
  closeCallbackMs: closeCallbackAt,
  closeEventMs: closeEventAt,
  closeTimedOut: closeEventAt === null,
  timeline,
  reopenImmediatelyAfterClose: reopen,
}, null, 2));
process.exit(0);
