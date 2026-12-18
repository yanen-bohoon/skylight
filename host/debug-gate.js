/**
 * 调试开发门的共用判定（D1 模拟 / D4 真实 OpenOCD）。
 *
 * 为什么单独一份：两个入口此前各自只校验 `SKYLIGHT_HOME` 非空，评审残余要求
 * "至少拒绝真实用户数据根"。把"隔离根"的判据收在一处，避免两边漂移；本模块只读
 * env/路径，不建目录、不碰进程，默认关闭时不产生任何运行时资源。
 *
 * L0/L1 边界：只用 Node 内置的 `os`/`path`，不 import 任何 host 模块。
 */

import { homedir, userInfo } from 'node:os';
import { isAbsolute, resolve } from 'node:path';

const textOf = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

const samePath = (left, right) => (process.platform === 'win32'
  ? left.toLowerCase() === right.toLowerCase()
  : left === right);

/**
 * 真实用户数据根：命中任意一个都拒绝，宁可让开发者换目录。
 *
 * 不能用 `os.homedir()` 单独判：e2e 会把 HOME/USERPROFILE 重定向到临时根，
 * 那样"真实根"就变成了临时根本身。`os.userInfo().homedir` 取的是账户资料里的
 * 主目录（POSIX 的 passwd / Windows 的用户配置），不受这两个 env 影响。
 */
function realUserDataRoots(env = process.env) {
  let home;
  try {
    home = resolve(userInfo().homedir);
  } catch {
    home = resolve(homedir());
  }
  const roots = [home, resolve(home, '.dsh')];
  if (process.platform === 'win32') {
    for (const key of ['Roaming', 'Local']) {
      const base = resolve(home, 'AppData', key);
      roots.push(resolve(base, 'Skylight'), resolve(base, 'skylight'), resolve(base, 'Programs', 'Skylight'));
    }
  }
  // env 里的真实（未重定向）数据根也一并拒绝；重定向到临时目录的不会命中。
  for (const key of ['APPDATA', 'LOCALAPPDATA']) {
    const base = textOf(env?.[key]);
    if (base === null) continue;
    const root = resolve(base);
    roots.push(resolve(root, 'Skylight'), resolve(root, 'skylight'), resolve(root, 'Programs', 'Skylight'));
  }
  return roots;
}

/**
 * 返回拒绝原因；`null` 表示这个 `SKYLIGHT_HOME` 可以作为隔离根。
 *
 * 只拒绝"就是真实用户数据根"的路径。临时目录、`os.tmpdir()` 下的目录都通过；
 * 这是开发入口的最低门槛，不是文件系统取证。
 */
export function isolatedDebugHomeProblem(home, env = process.env) {
  const declared = textOf(home);
  if (declared === null) return 'SKYLIGHT_HOME 必须显式设置为隔离目录';
  if (!isAbsolute(declared)) return 'SKYLIGHT_HOME 必须是绝对路径';
  const resolved = resolve(declared);
  if (realUserDataRoots(env).some((root) => samePath(root, resolved))) {
    return 'SKYLIGHT_HOME 不能指向真实用户数据根';
  }
  return null;
}

/** 门禁的统一形状：缺条件时给出原因，调用方决定是拒绝命令还是退出码 2。 */
export function debugGateProblem({ env = process.env, flag, home = env?.SKYLIGHT_HOME, extra = [] } = {}) {
  if (env?.[flag] !== '1') return `${flag}=1 未设置`;
  const homeProblem = isolatedDebugHomeProblem(home, env);
  if (homeProblem !== null) return homeProblem;
  for (const [name, value] of extra) {
    if (typeof value !== 'string' || value.trim() === '') return `${name} 必须显式设置`;
  }
  return null;
}

export { textOf };
