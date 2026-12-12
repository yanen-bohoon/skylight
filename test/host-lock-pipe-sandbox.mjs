import net from 'node:net';

/**
 * 沙箱里命名管道**客户端连接**会被拒（EPERM）——被测逻辑没错，是运行环境的边界。
 * 本模块在进程里探一次：同一进程里起一条命名管道再连它，通了就什么都不做；被拒就告诉用例
 * "这里跑不了真管道"，让它如实 skip 并把原因写进诊断。
 *
 * 只在测试进程里用（`node --import ./test/host-lock-pipe-sandbox.mjs`），不改被测代码。
 */

const CANARY = `\\\\.\\pipe\\u5-sandbox-canary-${process.pid}`;
let probe = null;

/** 这个进程能不能真的连上命名管道；同一次运行只探一次。 */
export function pipeHandlesDenied() {
  probe ??= new Promise((resolve) => {
    const server = net.createServer();
    const done = (denied) => {
      server.close(() => resolve(denied));
    };
    server.once('error', () => resolve(true));
    server.listen(CANARY, () => {
      const client = net.createConnection(CANARY);
      client.once('connect', () => { client.destroy(); done(false); });
      client.once('error', () => { client.destroy(); done(true); });
    });
  });
  return probe;
}

/** 依赖真管道 + 假主机的用例先问这一句。 */
export async function requiresNamedPipe() {
  return !(await pipeHandlesDenied());
}
