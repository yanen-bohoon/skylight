import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { failure } from '../host/operation-result.js';
import { DEV_SESSION_MODEL_VERSION, PROTOCOL_VERSION, TIMEOUTS } from '../host/protocol.js';
import { probeHostHealth } from './announce.mjs';

/**
 * L4 / L5（§4.3）：**什么算"起来了"**，以及**起来之后从哪拿 root token**。
 *
 * L4 的三证缺一不可：管道 hello 说 `state:'running'`、`/health` 回 `{ok:true, pid}`、
 * 那个 pid 与 hello 的 pid 相同且 `protocol` 匹配。只有 `{ok:true, pid}` 不够——pid 相同
 * 但 protocol 不同是新旧两台主机，客户端握手会一路错到动作层。
 *
 * L5 的发现文件是 token 的唯一出口（§4.3 锁定规则）：缺了就等 1s 重读，仍缺就是
 * "起来了但没发通告"——这是 `host/start-failed`，不是 ready。
 */

const sleepOf = (ms) => new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); });

/** 读 `host-<pid>-<token8>.json`（§3.7）。读不出/形状不对一律 null：调用方只关心"有没有"。 */
export async function readDiscovery(discoveryFile, { attempts = 2, sleep = sleepOf } = {}) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) await sleep(TIMEOUTS.DISCOVERY_REREAD_MS);
    try {
      const parsed = JSON.parse(await readFile(discoveryFile, 'utf8'));
      if (parsed !== null && typeof parsed === 'object' && parsed.v === 1
        && typeof parsed.url === 'string' && parsed.url !== ''
        && typeof parsed.token === 'string' && parsed.token !== ''
        && parsed.protocol === PROTOCOL_VERSION
        && parsed.devSessionModelVersion === DEV_SESSION_MODEL_VERSION) {
        return parsed;
      }
    } catch {
      // ENOENT / 半截文件：都按"还没有"处理，下一次重读仍是同一条路径。
    }
  }
  return null;
}

/** 一个 pid 上挂的发现文件（`host-<pid>-*.json`）：启动器只知道 pid，不知道 token 前 8 位。 */
export async function findDiscoveryForPid(directory, pid) {
  let names;
  try {
    names = await readdir(directory);
  } catch {
    return null;
  }
  const prefix = `host-${pid}-`;
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith('.json')) continue;
    const found = await readDiscovery(join(directory, name), { attempts: 1 });
    if (found !== null) return found;
  }
  return null;
}

/**
 * L4 + L5：等就绪并交出 `{hello, discovery}`。
 *
 * @param {{
 *   url?: string,
 *   hello: object,
 *   discoveryFile?: string,
 *   probeHealth?: Function,
 *   readDiscoveryFile?: Function,
 *   sleep?: Function,
 * }} options
 */
export async function waitForHost({
  url,
  hello,
  discoveryFile,
  mustRegister = false,
  probeHealth = probeHostHealth,
  readDiscoveryFile = readDiscovery,
  sleep = sleepOf,
  protocol = PROTOCOL_VERSION,
  devSessionModelVersion = DEV_SESSION_MODEL_VERSION,
} = {}) {
  const running = hello?.state === 'running' && Number.isInteger(hello?.pid);
  if (!running) {
    return failure('host/start-failed', '管道 hello 没有报 state:"running"', { details: { reason: 'not-running' } });
  }
  if (hello.protocol === undefined) {
    return failure('host/protocol-mismatch', 'hello 缺少 protocol', {
      details: { reason: 'protocol-mismatch', protocol: null, expected: protocol },
    });
  }
  if (hello.protocol !== protocol) {
    return failure('host/protocol-mismatch', `主机 protocol 是 ${hello.protocol}，启动器要 ${protocol}`, {
      details: { reason: 'protocol-mismatch', protocol: hello.protocol, expected: protocol },
    });
  }
  if (hello.devSessionModelVersion === undefined) {
    return failure('host/protocol-mismatch', 'hello 缺少 devSessionModelVersion', {
      details: {
        reason: 'dev-session-model-mismatch',
        devSessionModelVersion: null,
        expected: devSessionModelVersion,
      },
    });
  }
  if (hello.devSessionModelVersion !== devSessionModelVersion) {
    return failure('host/protocol-mismatch',
      `主机 devSessionModelVersion 是 ${hello.devSessionModelVersion}，启动器要 ${devSessionModelVersion}`, {
        details: {
          reason: 'dev-session-model-mismatch',
          devSessionModelVersion: hello.devSessionModelVersion,
          expected: devSessionModelVersion,
        },
      });
  }
  const probe = url === undefined || url === '' ? { state: 'unknown' } : await probeHealth(url);
  if (probe.state !== 'alive' || probe.pid !== hello.pid) {
    return failure('host/start-failed', `/health 的 pid 与 hello 不一致（${url ?? '未知地址'}）`, {
      details: { reason: 'pid-mismatch', healthPid: probe.pid ?? null, helloPid: hello.pid },
    });
  }

  const discovery = discoveryFile === undefined
    ? null
    : await readDiscoveryFile(discoveryFile, { attempts: 2, sleep });
  // L5：非壳路径（代理/CLI）必须拿着 root token 才能换项目级令牌（K3）；壳自己就把这份
  // 发现文件当令牌来源，缺不发补——所以只有 `mustRegister` 才把"没通告"当失败。
  if (discovery === null && mustRegister !== true) return { ok: true, hello, discovery: null };
  if (discovery === null) {
    return failure('host/start-failed', '主机回应正常，但发现文件缺失（起来了却没发通告）', {
      details: { reason: 'no-discovery', discoveryFile: discoveryFile ?? null },
    });
  }
  return { ok: true, hello, discovery };
}
