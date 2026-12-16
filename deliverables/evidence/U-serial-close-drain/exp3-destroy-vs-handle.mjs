/**
 * 实验 3（临时脚本，只读，不写设备字节）：
 * 验证「超时分支调用的 port.destroy() 是否真的释放了 COM 句柄」。
 *
 * 这是 close 超时路径最关键的一问：产品代码在 1800ms 超时后调 port.destroy()
 * 就返回"已断开"，如果 destroy() 只销毁 JS 流对象而不释放原生句柄，那么端口
 * 在驱动吐完之前仍然是占用的 —— 用户看到"断了"，但重连会被拒绝。
 *
 * 做法：打开 COM18 → 调 destroy() → 再用第二个句柄打开同一个 COM，看是否报
 * 占用。整个过程不向设备写任何字节。第二个打开尝试成功后立刻关闭。
 */
import { SerialPort } from 'serialport';

const PATH = process.argv[2] ?? 'COM18';
const BAUD = 115200;

const open = (label) => new Promise((resolve) => {
  const port = new SerialPort({ path: PATH, baudRate: BAUD, autoOpen: false });
  const started = performance.now();
  port.open((error) => {
    resolve({
      label,
      ms: Number((performance.now() - started).toFixed(1)),
      ok: error === null,
      error: error === null ? null : `${error.message}`,
      port,
    });
  });
});

const closeQuietly = (port) => new Promise((resolve) => {
  if (port === null || port.isOpen !== true) {
    resolve();
    return;
  }
  try {
    port.close(() => resolve());
  } catch {
    resolve();
  }
});

const first = await open('first-open');
if (!first.ok) {
  console.log(JSON.stringify({ path: PATH, stage: 'first-open', error: first.error }, null, 2));
  process.exit(0);
}

const fdBefore = first.port.port?.fd ?? null;
const t0 = performance.now();
first.port.destroy();
const destroyMs = Number((performance.now() - t0).toFixed(1));
// 给 libuv 一点时间跑完 destroy 的微任务
await new Promise((resolve) => setTimeout(resolve, 200));

const second = await open('reopen-after-destroy');
await closeQuietly(second.ok ? second.port : second.port);

// 第一句柄在 destroy 之后是否还被认为是打开的
const firstStillOpen = first.port.isOpen;
// 再试一次：这次先真正 close 掉 destroy 后的句柄（如果可能），验证通道
let lateCloseResult = 'skipped';
try {
  await new Promise((resolve, reject) => {
    first.port.close((error) => (error ? reject(error) : resolve()));
  });
  lateCloseResult = 'closed';
} catch (error) {
  lateCloseResult = `error: ${error.message}`;
}

const third = await open('reopen-after-late-close');
await closeQuietly(third.ok ? third.port : third.port);

console.log(JSON.stringify({
  path: PATH,
  baudRate: BAUD,
  bytesWritten: 0,
  fdBefore,
  destroyMs,
  firstStreamStillOpenAfterDestroy: firstStillOpen,
  reopenAfterDestroy: {
    ok: second.ok,
    ms: second.ms,
    error: second.error,
  },
  lateCloseOfDestroyedHandle: lateCloseResult,
  reopenAfterLateClose: {
    ok: third.ok,
    ms: third.ms,
    error: third.error,
  },
}, null, 2));
process.exit(0);
