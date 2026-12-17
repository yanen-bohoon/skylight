import {
  readdir as nodeReaddir,
  rename as nodeRename,
  rm as nodeRm,
  stat as nodeStat,
} from 'node:fs/promises';
import { join } from 'node:path';

/**
 * 产品身份（item 83 改名 Skylight）：窗口标题、应用名、AppUserModelId 与任务栏图标都从这里取。
 * 中文名「明窗」；仓库目录名与远程仓库 URL 不跟着改。
 */
export const PRODUCT_NAME = 'Skylight';

/**
 * “空壳/纯缓存”白名单：Electron/Chromium 在首次启动、应用窗口尚未加载前可能在 userData
 * 下生成的缓存与引导项。只有目标目录为空、或顶层条目全部落在这个白名单里，才允许把旧
 * `dsh-pane` 换进来；出现 `Local Storage` / `Preferences` / `IndexedDB` 等任何其它条目
 * 都按真实用户数据保守跳过——宁可漏迁，也绝不覆盖或破坏新数据。
 */
const ELECTRON_SHELL_ENTRIES = new Set([
  'Cache',
  'Code Cache',
  'DawnCache',
  'DawnGraphiteCache',
  'DawnWebGPUCache',
  'First Run',
  'GPUCache',
  'GPUPersistentCache',
  'GrShaderCache',
  'Local State',
  'ShaderCache',
]);

/**
 * Electron/Chromium 在启动最初几十毫秒里会打开/重建 userData 下的缓存，Windows 上这时
 * rename 目录或目录项会短暂 EPERM（实测约 20ms 后自行恢复）。只对这两类瞬时占用错误重试；
 * ENOTEMPTY 是「目标已存在非空目录」的确定性冲突，不会在 140ms 内自愈，直接交给合并/
 * 失败路径处理，不当瞬时错误。真正的权限问题重试完仍会安全失败。首次启动目标不存在时
 * 不会走这里，不拖慢正常启动。
 */
const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EBUSY']);
const RENAME_ATTEMPTS = 8;
const RENAME_RETRY_DELAY_MS = 20;

/**
 * 改名 Skylight 的一次性 Electron userData 迁移：`app.setName('Skylight')` 后路径从
 * `<appData>/dsh-pane` 变为 `<appData>/Skylight`（内含 localStorage 的会话历史/设备/
 * SSH 草稿/设置/外观与树状态）。
 *
 * 为什么不能只做一次 exists(current) + rename：真实 Electron 会在主脚本执行前或执行
 * 同时预创建 `<appData>/Skylight`（空目录，或只有 Chromium 缓存），旧逻辑要么直接跳过，
 * 要么在检查与 rename 之间撞上 Electron 建目录而 EPERM。这里分三种情况：
 * - 目标不存在：整目录 rename（原有路径）；
 * - 目标存在且只有空壳/纯缓存、旧目录也在：先试整目录换名；Windows 上 Electron 正打开
 *   缓存时整个目录 rename 会 EPERM，此时退回“合并迁移”：把旧目录里的真实用户数据逐项
 *   rename 进目标，旧目录里剩下的白名单缓存/引导项整目录删掉。目标里一旦出现同名真实
 *   数据就回滚已搬条目、跳过并告警，绝不覆盖；
 * - 目标存在且含真实用户数据（或无法确认是空壳）：跳过并告警，绝不覆盖。
 * 失败只告警不抛出，绝不阻断启动；成功时旧目录已搬走，不会留下两份真实数据。
 *
 * @returns {Promise<{ status: 'moved'|'skipped-new-exists'|'absent'|'skipped-invalid'|'failed', warnings: string[] }>}
 */
export async function migrateUserDataDirectory({
  appData,
  oldName = 'dsh-pane',
  newName = PRODUCT_NAME,
  fs = {},
  warn = () => {},
} = {}) {
  const warnings = [];
  const report = (message) => {
    warnings.push(message);
    try {
      warn(message);
    } catch {
      // 告警后端失败不阻断启动。
    }
  };
  if (typeof appData !== 'string' || appData.trim() === ''
    || typeof oldName !== 'string' || oldName === ''
    || typeof newName !== 'string' || newName === '') {
    report('[shell] userData 迁移跳过：appData 或目录名无效');
    return { status: 'skipped-invalid', warnings };
  }
  const stat = fs?.stat ?? nodeStat;
  const rename = fs?.rename ?? nodeRename;
  const readdir = fs?.readdir ?? nodeReaddir;
  const rm = fs?.rm ?? nodeRm;
  const legacy = join(appData, oldName);
  const current = join(appData, newName);
  const exists = async (target) => {
    try {
      await stat(target);
      return true;
    } catch (error) {
      if (error?.code === 'ENOENT') return false;
      throw error;
    }
  };
  const reportFailure = (error) => {
    report(`[shell] userData 目录迁移失败（${error?.code ?? error?.message ?? error}），继续启动`);
  };
  const reportSkipReal = () => {
    report(`[shell] userData 迁移跳过：新目录 ${current} 已存在且含用户数据，保留新目录与旧目录`);
  };
  const isShellEntries = (entries) => entries.every((entry) => ELECTRON_SHELL_ENTRIES.has(entry));
  const isShell = async (target) => {
    const info = await stat(target);
    if (typeof info?.isDirectory === 'function' && !info.isDirectory()) return false;
    const entries = await readdir(target);
    return isShellEntries(entries);
  };
  const backupName = (suffix) => `.${newName}.migration-backup-${process.pid}-${Date.now()}-${suffix}`;
  const delay = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
  const renameWithRetry = async (from, to) => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(from, to);
        return;
      } catch (error) {
        if (attempt >= RENAME_ATTEMPTS - 1 || !TRANSIENT_RENAME_CODES.has(error?.code)) throw error;
        await delay(RENAME_RETRY_DELAY_MS);
      }
    }
  };
  // 把已搬进目标的旧条目按相反顺序搬回旧目录；返回首个错误（没有错误返回 null）。
  const restoreMovedEntries = async (moved) => {
    let firstError = null;
    for (let index = moved.length - 1; index >= 0; index -= 1) {
      try {
        await rename(join(current, moved[index]), join(legacy, moved[index]));
      } catch (error) {
        if (firstError === null) firstError = error;
      }
    }
    return firstError;
  };
  /**
   * 目标空壳被 Electron 占用时的合并迁移（Windows 上连缓存子目录都可能 rename 不动）：
   * 不再挪目标目录，而是把旧目录里的真实用户数据逐项 rename 进目标；旧目录里剩下的
   * 白名单缓存/引导项随整个旧目录删除——它们只是缓存，不是“第二份真实数据”。
   *
   * 安全边界：目标里出现任何同名非白名单条目都当作真实新数据，回滚已搬条目、保留旧
   * 目录并告警；每搬一项前再查一次目标，尽量缩小与 Electron 抢建文件的竞态窗口。
   */
  const mergeIntoShell = async (initialError) => {
    let currentEntries;
    try {
      currentEntries = await readdir(current);
    } catch (error) {
      reportFailure(initialError ?? error);
      return { status: 'failed', warnings };
    }
    if (!isShellEntries(currentEntries)) {
      reportSkipReal();
      return { status: 'skipped-new-exists', warnings };
    }
    let legacyEntries;
    try {
      legacyEntries = await readdir(legacy);
    } catch (error) {
      reportFailure(error);
      return { status: 'failed', warnings };
    }
    // 目标此前已确认只有白名单条目，整批同名预检恒为 false（死代码），所以不预检；
    // 真正生效的是下面每项搬动前的 exists 复查，它同时覆盖 Electron 在这之后抢建
    // 同名文件的情况。
    const moved = [];
    let moveError = null;
    let collided = false;
    for (const name of legacyEntries) {
      // 旧缓存/引导项不往新目录搬：新目录里是 Electron 刚生成的更新版本，旧版本直接删。
      if (ELECTRON_SHELL_ENTRIES.has(name)) continue;
      const destination = join(current, name);
      try {
        if (await exists(destination)) {
          collided = true;
          break;
        }
        await renameWithRetry(join(legacy, name), destination);
        moved.push(name);
      } catch (error) {
        moveError = error;
        break;
      }
    }
    if (collided || moveError !== null) {
      const restoreError = await restoreMovedEntries(moved);
      if (collided) {
        reportSkipReal();
        return { status: 'skipped-new-exists', warnings };
      }
      reportFailure(restoreError ?? moveError);
      return { status: 'failed', warnings };
    }
    try {
      // 删前再列一次：合并期间旧 dsh-pane 若被写入白名单外的新条目，整目录 rm 会连带
      // 删掉真实数据。发现新条目就放弃删除，把残渣留给下次启动按同一口径再判。
      // 复查与 rm 之间仍有非原子窗口（已知余量）；彻底关闭需先 rename 退役再核验删除。
      const remaining = await readdir(legacy);
      if (!isShellEntries(remaining)) return { status: 'moved', warnings };
      // 旧目录这时只剩白名单缓存/引导项（或已经空了），整目录删除不算删用户数据。
      await rm(legacy, { recursive: true, force: true });
    } catch {
      // 删不掉也不影响使用：下次启动会把它当“只剩空壳的旧目录”再清一次。
    }
    return { status: 'moved', warnings };
  };
  const moveIntoShell = async () => {
    // 先试整目录原子换名（目标未被占用时最干净）；备份与目标同目录（同卷）。
    const backup = join(appData, backupName('dir'));
    try {
      await renameWithRetry(current, backup);
    } catch (error) {
      // 用户已经跑过有 bug 的版本时，目标里的 Chromium 缓存可能正被 Electron 打开，
      // Windows 不允许 rename 整个目录；退回逐项合并真实数据的路径。
      return mergeIntoShell(error);
    }
    try {
      await renameWithRetry(legacy, current);
    } catch (error) {
      try {
        await rename(backup, current);
      } catch {
        // 恢复失败时旧目录仍在原处；备份里只有已确认的空壳/缓存，不丢真实数据。
      }
      reportFailure(error);
      return { status: 'failed', warnings };
    }
    try {
      await rm(backup, { recursive: true, force: true });
    } catch {
      // 备份只是已确认的空壳/缓存；清理失败不影响迁移结果，也不告警。
    }
    return { status: 'moved', warnings };
  };
  // 旧目录如果只剩白名单缓存/引导项（例如上次合并后没删掉），清掉它不算删用户数据；
  // 返回 true 表示已清干净，调用方按“本来就没有旧数据”处理，避免每次启动重复告警。
  const cleanupLegacyShell = async () => {
    try {
      if (!(await isShell(legacy))) return false;
      // 与合并路径同口径：isShell 与 rm 之间旧目录可能被写入白名单外的新条目，删前再列一次。
      if (!isShellEntries(await readdir(legacy))) return false;
      await rm(legacy, { recursive: true, force: true });
      return !(await exists(legacy));
    } catch {
      return false;
    }
  };
  const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const backupPattern = new RegExp(`^\\.${escapeRegExp(newName)}\\.migration-backup-\\d+-\\d+-dir$`);
  // 上次迁移「恢复备份失败 / 删备份失败」会留下 .<name>.migration-backup-<pid>-<ts>-dir。
  // 备份内容只可能是已确认的空壳/缓存；启动时 best-effort 清掉，清不掉也不影响本次迁移。
  const cleanupBackupResidues = async () => {
    let entries;
    try {
      entries = await readdir(appData);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!backupPattern.test(entry)) continue;
      const target = join(appData, entry);
      try {
        if (!(await isShell(target))) continue; // 不是纯缓存就不动，宁可留下残渣。
        await rm(target, { recursive: true, force: true });
      } catch {
        // 清理失败只留下缓存残渣，下次启动再试。
      }
    }
  };
  await cleanupBackupResidues();
  let currentExists;
  try {
    currentExists = await exists(current);
  } catch (error) {
    report(`[shell] userData 迁移跳过：新目录检查失败（${error?.code ?? error?.message ?? error}）`);
    return { status: 'failed', warnings };
  }
  let legacyExists;
  try {
    legacyExists = await exists(legacy);
  } catch (error) {
    report(`[shell] userData 迁移跳过：旧目录检查失败（${error?.code ?? error?.message ?? error}）`);
    return { status: 'failed', warnings };
  }
  if (!currentExists) {
    if (!legacyExists) return { status: 'absent', warnings };
    try {
      await rename(legacy, current);
      return { status: 'moved', warnings };
    } catch (error) {
      // Electron/Chromium 可能在检查与 rename 之间抢先创建了目标目录；重新检查：
      // 只有确认是空壳/纯缓存才接管，真实数据仍跳过，旧目录始终保留。
      let appeared = false;
      try {
        appeared = await exists(current);
      } catch {
        appeared = false;
      }
      if (!appeared) {
        reportFailure(error);
        return { status: 'failed', warnings };
      }
      let legacyStillThere = false;
      try {
        legacyStillThere = await exists(legacy);
      } catch {
        legacyStillThere = false;
      }
      if (!legacyStillThere) return { status: 'skipped-new-exists', warnings };
      try {
        if (!(await isShell(current))) {
          // 新目录是真实数据：绝不能动；旧目录若只剩缓存（上次合并的残渣）可顺手清掉。
          if (!(await cleanupLegacyShell())) reportSkipReal();
          return { status: 'skipped-new-exists', warnings };
        }
      } catch {
        reportFailure(error);
        return { status: 'failed', warnings };
      }
      return moveIntoShell();
    }
  }
  if (!legacyExists) return { status: 'skipped-new-exists', warnings };
  let shell;
  try {
    shell = await isShell(current);
  } catch (error) {
    report(`[shell] userData 迁移跳过：新目录检查失败（${error?.code ?? error?.message ?? error}）`);
    return { status: 'failed', warnings };
  }
  if (!shell) {
    // 新目录是真实数据：保留两份真实数据并告警；旧目录只剩缓存则静默清掉。
    if (!(await cleanupLegacyShell())) reportSkipReal();
    return { status: 'skipped-new-exists', warnings };
  }
  return moveIntoShell();
}

/**
 * 启动准备（`shell/main.mjs` 的 `createElectronShell` 与真实 Electron 集成测试共用）：
 * 先落定应用名，再迁移旧 userData，最后才等 ready。顺序不能换——`setName` 决定
 * userData 路径，迁移必须赶在 Chromium 初始化新 profile 之前；迁移任何失败只告警，
 * 不阻断启动。独立成模块是为了让真实 Electron 测试能直接走这段生产逻辑，而不触发
 * `shell/main.mjs` 底部的完整壳启动（开窗/拉起主机）。
 */
export async function prepareElectronShell({
  app,
  productName = PRODUCT_NAME,
  warn = () => {},
} = {}) {
  // 应用名在 ready 之前落定：userData 等路径由它派生，晚设会让同一次启动前后读到两个名字。
  app?.setName?.(productName);
  // 改名 Skylight：首次启动把旧 userData 搬进新名字下（失败只告警，不阻断）。
  try {
    const appData = typeof app?.getPath === 'function' ? app.getPath('appData') : null;
    if (typeof appData === 'string' && appData.trim() !== '') {
      await migrateUserDataDirectory({ appData, oldName: 'dsh-pane', newName: productName, warn });
    }
  } catch (error) {
    try {
      warn(`[shell] userData 迁移失败（${error?.code ?? error?.message ?? error}），继续启动`);
    } catch {
      // 告警后端失败也不能阻断启动。
    }
  }
  await app.whenReady().catch(() => {});
}
