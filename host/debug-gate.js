/**
 * 调试开发门的共用判定（v2.0 真实 OpenOCD 调试 / 五工具共用；v1.3 起旧 D1/D4 壳入口已删除）。
 *
 * 为什么单独一份：门禁此前由多个入口各自校验，评审残余要求"至少拒绝真实用户数据根"。
 * 把"隔离根"的判据收在一处，避免漂移；本模块只读 env/路径（只做 realpath 归一），
 * 不建目录、不碰进程，默认关闭时不产生任何运行时资源。
 *
 * L0/L1 边界：只用 Node 内置的 `os`/`path`/`fs`，不 import 任何 host 模块。
 */

import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, resolve } from 'node:path';

const textOf = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

const normCase = (value) => (process.platform === 'win32' ? value.toLowerCase() : value);

const samePath = (left, right) => normCase(left) === normCase(right);

function stripTrailingSep(value) {
  const parsed = parse(value);
  return value === parsed.root ? value : value.replace(/[\\/]+$/, '');
}

/** left 与 right 相同或位于 right 的子树内（含路径分隔符边界，防 `home2` 误命中 `home`）。 */
function isWithinOrEqual(candidate, root) {
  const rel = relative(normCase(stripTrailingSep(root)), normCase(stripTrailingSep(candidate)));
  if (rel === '') return true;
  return rel !== '..' && !rel.startsWith(`..\\`) && !rel.startsWith('../') && !isAbsolute(rel);
}

/**
 * realpath 归一：逐段解析符号链接/junction（含悬空符号链接 readlink 与路径中间的链接），
 * 对尚不存在的尾段拼回已解析的最近真实祖先并规范化。
 * 例如 `<tmpdir>/link -> <home>`（或悬空链接 `<link> -> <home>/sub-not-created`），
 * 其下再拼 `deep/x` 也能还原到 `<home>/...` 而不会漏掉链接目标。
 */
function canonicalPath(pathValue) {
  let remaining = resolve(pathValue);
  let resolvedBase = parse(remaining).root;
  let parts = remaining.slice(resolvedBase.length).split(/[\\/]+/).filter(Boolean);
  let linksFollowed = 0;
  let safety = 0;
  while (parts.length > 0 && safety < 256) {
    safety += 1;
    const head = parts.shift();
    const candidate = join(resolvedBase, head);
    try {
      resolvedBase = stripTrailingSep(realpathSync.native(candidate));
      continue;
    } catch {
      // 真实路径不存在：判断是不是悬空符号链接。
    }
    try {
      if (lstatSync(candidate).isSymbolicLink()) {
        if (linksFollowed >= 32) return stripTrailingSep(remaining);
        linksFollowed += 1;
        const linkTarget = readlinkSync(candidate);
        const targetResolved = isAbsolute(linkTarget) ? linkTarget : resolve(dirname(candidate), linkTarget);
        resolvedBase = parse(targetResolved).root;
        parts = [...targetResolved.slice(resolvedBase.length).split(/[\\/]+/).filter(Boolean), ...parts];
        continue;
      }
    } catch {
      // candidate 完全不存在（非悬空链接），或权限不可读。
    }
    // candidate 不是符号链接且不存在：后续尾段也都按词法拼接。
    resolvedBase = join(resolvedBase, head, ...parts);
    break;
  }
  return stripTrailingSep(resolve(resolvedBase));
}

/**
 * 真实用户数据根：命中任意一个**本身或其任意子目录**都拒绝，宁可让开发者换目录。
 *
 * 不能用 `os.homedir()` 单独判：e2e 会把 HOME/USERPROFILE 重定向到临时根，
 * 那样"真实根"就变成了临时根本身。`os.userInfo().homedir` 取的是账户资料里的
 * 主目录（POSIX 的 passwd / Windows 的用户配置），不受这两个 env 影响。
 *
 * 防绕过范围（N1）：
 * - 真实 home 本身及子目录（`homeSubtree:true`）：但 **Windows 系统临时目录子树**
 *   （`os.tmpdir()`/`%TEMP%`）例外——Windows 的临时目录物理上位于 `<home>\AppData\Local\Temp`
 *   下，而仓库所有隔离测试/e2e 都在其中 `mkdtemp` 建独立目录；这只是放行临时目录子树，
 *   下面的 `.dsh`、Skylight 数据目录等具体保护根对临时目录下的符号链接**依然生效**；
 * - `<home>/.dsh` 与 Skylight 在 AppData/LocalAppData 的数据/安装目录及其子目录：
 *   不接受任何“在临时目录下”豁免，链接指到它们一律拒绝。
 */
function realUserDataRoots(env = process.env) {
  let home;
  try {
    home = resolve(userInfo().homedir);
  } catch {
    home = resolve(homedir());
  }
  const tempBases = [tmpdir()];
  if (textOf(env?.TEMP)) tempBases.push(resolve(env.TEMP));
  if (textOf(env?.TMP)) tempBases.push(resolve(env.TMP));
  const tempCanonical = [...new Set(tempBases.map((p) => canonicalPath(p)))];
  const tempLexical = [...new Set(tempBases.map((p) => stripTrailingSep(resolve(p))))];
  const roots = [
    { path: home, subtree: true, homeRule: true, label: '真实用户主目录' },
    { path: resolve(home, '.dsh'), subtree: true },
  ];
  if (process.platform === 'win32') {
    for (const key of ['Roaming', 'Local']) {
      const base = resolve(home, 'AppData', key);
      roots.push(
        { path: resolve(base, 'Skylight'), subtree: true },
        { path: resolve(base, 'skylight'), subtree: true },
        { path: resolve(base, 'Programs', 'Skylight'), subtree: true },
      );
    }
  }
  // env 里的真实（未重定向）数据根也一并拒绝；重定向到临时目录的不会命中。
  for (const key of ['APPDATA', 'LOCALAPPDATA']) {
    const base = textOf(env?.[key]);
    if (base === null) continue;
    const root = resolve(base);
    roots.push(
      { path: resolve(root, 'Skylight'), subtree: true },
      { path: resolve(root, 'skylight'), subtree: true },
      { path: resolve(root, 'Programs', 'Skylight'), subtree: true },
    );
  }
  return { roots, tempCanonical, tempLexical };
}

/**
 * 返回拒绝原因；`null` 表示这个 `SKYLIGHT_HOME` 可以作为隔离根。
 *
 * N1：不仅拒绝“精确等于真实根”，还拒绝真实根的任意子目录；同时做 realpath 归一
 * （含祖先 realpath 拼接）与前缀包含判定，防 `..`、相对路径变形、符号链接/junction
 * 解析后落入真实根内部；Windows 下路径比较不区分大小写。词法规范化与 realpath
 * 两套形态都判一次，避免真实根上的链接别名漏判。
 */
export function isolatedDebugHomeProblem(home, env = process.env) {
  const declared = textOf(home);
  if (declared === null) return 'SKYLIGHT_HOME 必须显式设置为隔离目录';
  if (!isAbsolute(declared)) return 'SKYLIGHT_HOME 必须是绝对路径';
  const lexical = stripTrailingSep(resolve(declared));
  const canonical = canonicalPath(declared);
  const { roots, tempCanonical, tempLexical } = realUserDataRoots(env);
  for (const root of roots) {
    const rootLexical = stripTrailingSep(resolve(root.path));
    const rootCanonical = canonicalPath(root.path);
    // home 规则对位于系统临时目录子树内的路径豁免（仅限 home 这一层祖先规则）；
    // 注意按候选路径的“各自形态”判豁免：候选若在临时目录内但 realpath 指向 home 内部，
    // lexical 命中临时目录豁免、canonical 不命中豁免 → 仍然被拒。
    const lexicalInTemp = root.homeRule === true
      && tempLexical.some((tmp) => isWithinOrEqual(lexical, tmp));
    const canonicalInTemp = root.homeRule === true
      && tempCanonical.some((tmp) => isWithinOrEqual(canonical, tmp));
    const lexicalHit = isWithinOrEqual(lexical, rootLexical) && !lexicalInTemp;
    const canonicalHit = isWithinOrEqual(canonical, rootCanonical) && !canonicalInTemp;
    if (lexicalHit || canonicalHit) {
      return `SKYLIGHT_HOME 不能指向真实用户数据根（或其子目录）${root.label ? `：${root.label}` : ''}`;
    }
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

/** 真实 OpenOCD 调试门（v2.0 五工具与历史 D4 共用；v1.3 只保留五工具调用方）。 */
export const DEBUG_OPENOCD_FLAG = 'SKYLIGHT_DEBUG_OPENOCD';
export const DEBUG_OPENOCD_PATH_ENV = 'SKYLIGHT_OPENOCD_PATH';

/** 门禁原因：`null` 才是启用。UI/证据可以把它原样写出来，不靠猜。 */
export function debugOpenOcdGateProblem(env = process.env) {
  const base = debugGateProblem({
    env,
    flag: DEBUG_OPENOCD_FLAG,
    extra: [[DEBUG_OPENOCD_PATH_ENV, env?.[DEBUG_OPENOCD_PATH_ENV]]],
  });
  if (base !== null) return base;
  if (!isAbsolute(env[DEBUG_OPENOCD_PATH_ENV].trim())) {
    return `${DEBUG_OPENOCD_PATH_ENV} 必须是绝对路径`;
  }
  // 旧 D1 开关已不再启用任何入口；保留这条拒绝规则，避免旧配置同时打开两条调试路径。
  if (env.SKYLIGHT_DEBUG_SIM === '1') {
    return 'SKYLIGHT_DEBUG_SIM 与 SKYLIGHT_DEBUG_OPENOCD 不能同时启用';
  }
  return null;
}

export function debugOpenOcdEnabled(env = process.env) {
  return debugOpenOcdGateProblem(env) === null;
}

export { textOf };
