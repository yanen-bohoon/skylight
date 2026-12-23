/**
 * 实验 4（临时脚本）：烧录路径 vs 上传数据路径。
 *
 * 问题：用户点「断开」时如果 esptool 正在写 flash，产品代码会发生什么？
 *  - session/close 是否立即返回？
 *  - esptool 是否被中断？
 *  - 用户断开之后，会话会不会把串口重新打开（孤儿句柄）？
 *  - AbortSignal 能不能真的打断 esptool？
 *
 * 用真实 SerialLogService + 真实 SerialSession + 真实 flash-tool，只替换
 * 最底层 SerialPort（FakeCdcPort）和 esptool 子进程（fakeProcessRunner）。
 */
import { SerialLogService } from '../host/serial-service.js';
import { SerialSession } from '../host/serial-session.js';
import { SerialPortTransport } from '../host/serial-transport.js';
import { createSerialFlashTool } from '../host/flash-tool.js';
import { FakeCdcPort } from './fake-cdc-port.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeFakeRunner({ durationMs, killedRef }) {
  const runner = (command, args, options = {}) => new Promise((resolve) => {
    const started = Date.now();
    let killed = false;
    let killMs = null;
    const onAbort = () => {
      if (killed) return;
      killed = true;
      killMs = Date.now() - started;
      killedRef.value = killed;
      resolve({ exitCode: null, stdout: '', stderr: 'killed by signal', aborted: true });
    };
    if (options.signal?.aborted === true) {
      onAbort();
      return;
    }
    options.signal?.addEventListener?.('abort', onAbort, { once: true });
    options.onStdout?.('Connecting....\n');
    setTimeout(() => {
      if (killed) return;
      options.onStdout?.('Writing at 0x00010000... (100 %)\n');
      resolve({ exitCode: 0, stdout: 'Writing done\n', stderr: '' });
    }, durationMs);
  });
  runner.killedAtMs = () => 0;
  return runner;
}

async function scenario({ label, closeDuringFlash }) {
  const events = [];
  const portRef = { port: null, openCalls: 0, closeCalls: 0 };
  const factory = (options) => new SerialPortTransport({
    ...options,
    portFactory: () => {
      portRef.openCalls += 1;
      portRef.port = new FakeCdcPort({ path: options.path, baudRate: 115200, closeMode: 'cancel-close' });
      const originalClose = portRef.port.close.bind(portRef.port);
      portRef.port.close = (callback) => {
        portRef.closeCalls += 1;
        return originalClose(callback);
      };
      return portRef.port;
    },
  });

  const service = new SerialLogService({
    createSession: (options) => new SerialSession({ ...options, transportFactory: factory }),
  });
  const killed = { value: false };
  const flashTool = createSerialFlashTool({
    service,
    processRunner: makeFakeRunner({ durationMs: 1200, killedRef: killed }),
    fileSystem: {
      stat: async () => ({ size: 1024, isFile: () => true }),
      readFile: async () => Buffer.alloc(1024, 0x55),
    },
    resolveEsptool: async () => ({ command: 'python', args: ['-m', 'esptool'] }),
  });

  const session = await service.open({ path: 'COM18', baudRate: 115200 });
  const sessionId = session.id;

  const flashPromise = flashTool.execute({
    action: 'flash',
    firmwarePath: 'C:/tmp/fw.bin',
    offset: '0x10000',
    baudRate: 115200,
  }, {});

  await sleep(250);
  const stateDuringFlash = session.getInfo?.().state ?? null;

  let closeMs = null;
  let closeError = null;
  if (closeDuringFlash) {
    const started = Date.now();
    try {
      await service.close(sessionId);
    } catch (error) {
      closeError = `${error.code ?? error.name}: ${error.message}`;
    }
    closeMs = Date.now() - started;
    events.push({ at: 'after-close', closeMs, closeError, sessionsLeft: service.listSessions().length, openCalls: portRef.openCalls });
  }

  const flashResult = await flashPromise;
  await sleep(150);

  const after = {
    label,
    stateDuringFlash,
    closeMs,
    closeError,
    flashOk: flashResult?.ok === true,
    flashError: flashResult?.error?.code ?? null,
    esptoolKilled: killed.value,
    portOpenCalls: portRef.openCalls,
    portCloseCalls: portRef.closeCalls,
    sessionsLeftAfterEverything: service.listSessions().length,
    sessionStateAtEnd: (() => { try { return session.getInfo?.().state ?? null; } catch { return 'n/a'; } })(),
    portHandleStillOpenAtEnd: portRef.port?.handleReleasedAt === null,
    events,
  };
  try {
    if (after.sessionsLeftAfterEverything > 0) await service.close(sessionId);
  } catch {
    // 收尾失败不影响结论。
  }
  return after;
}

const withClose = await scenario({ label: 'close-during-flash', closeDuringFlash: true });
console.log(JSON.stringify(withClose));

// 第二组：不用 session/close，而是用 AbortSignal 打断 esptool，看中断链路多久生效。
{
  const service = new SerialLogService({
    createSession: (options) => new SerialSession({
      ...options,
      transportFactory: (transportOptions) => new SerialPortTransport({
        ...transportOptions,
        portFactory: () => new FakeCdcPort({ path: transportOptions.path, closeMode: 'cancel-close' }),
      }),
    }),
  });
  const killed = { value: false };
  const flashTool = createSerialFlashTool({
    service,
    processRunner: makeFakeRunner({ durationMs: 5000, killedRef: killed }),
    fileSystem: {
      stat: async () => ({ size: 1024, isFile: () => true }),
      readFile: async () => Buffer.alloc(1024, 0x55),
    },
    resolveEsptool: async () => ({ command: 'python', args: ['-m', 'esptool'] }),
  });
  const session = await service.open({ path: 'COM18', baudRate: 115200 });
  const controller = new AbortController();
  const started = Date.now();
  const promise = flashTool.execute({
    action: 'flash',
    firmwarePath: 'C:/tmp/fw.bin',
    offset: '0x10000',
    baudRate: 115200,
  }, { signal: controller.signal });
  await sleep(200);
  controller.abort();
  const result = await promise;
  const abortMs = Date.now() - started;
  console.log(JSON.stringify({
    label: 'abort-signal-during-flash',
    abortMs,
    flashOk: result?.ok === true,
    flashError: result?.error?.code ?? null,
    esptoolKilled: killed.value,
    sessionState: session.getInfo?.().state ?? null,
  }));
  try {
    await service.close(session.id);
  } catch {
    // 忽略收尾错误。
  }
}
