# U-存储根迁出 DSH 自测记录（item 85）

- 分支：`move-storage-root`（从 main `4cf57cf` 切出；`git merge-base main HEAD` = `4cf57cf`）
- 目标：SSH 档案/审计/主机密钥/终端存档与串口日志从 `~/.dsh/storages/io-workbench` 迁到 Skylight 自有存储根；`DSH_HOME` 不再决定活路径；首次启动一次性迁移旧数据。
- 所有验证只使用 `/tmp` 下的临时目录；开始/结束均确认真实 `~/.dsh` 不存在、真实 `~/.local/state/skylight` 不存在。

## 1. 现状（main `4cf57cf`）

| 项 | 现状 |
|---|---|
| `host/ssh-storage.js#resolveSshDataDirectory` | `$DSH_HOME/storages/io-workbench/ssh`（`DSH_HOME` trim 后非空），否则 `~/.dsh/storages/io-workbench/ssh` |
| `host/log-archive.js#resolveLogArchiveDirectory` | `dirname(resolveSshDataDirectory(...))/logs`（与 ssh 兄弟） |
| 调用点 | `app/main.mjs:494-495`（`dataDir`/`logsDir` 默认参数）、`app/services.mjs:94`（`logsDir` 默认参数）、`host/ssh-storage.js:489`（`createSshStorage` 默认 `dataDir`）、`host/log-archive.js` 内部 |
| 迁移 | 无存储根迁移（`app/migrate.mjs` 只有 U6 旧项目键迁移与 Skylight 启动器偏好迁移） |
| 测试引用 `DSH_HOME` | `test/log-persist.test.mjs`、`test/real-ssh.test.mjs`（注释）、`test/ssh-key-store.test.mjs` |

## 2. 新根规则（契约冻结）

抽出公共解析 `host/storage-paths.js`（平台默认规则只写一份），`app/announce.mjs` 原样转出 `hostStorageBase` / `resolveHostDirectory`（既有 import 不变）：

- 配置优先：`SKYLIGHT_HOME`（trim 后非空）→ 存储根就是 `$SKYLIGHT_HOME`；旧名 `IO_WORKBENCH_HOME` 保持既有兼容回退（`SKYLIGHT_HOME` 优先，空白串按未设置处理）。
- 默认根：
  - Windows：`%LOCALAPPDATA%\skylight`（未设 `LOCALAPPDATA` 时 `%USERPROFILE%\AppData\Local\skylight`）；
  - 其它平台：`$XDG_STATE_HOME/skylight`（未设时 `~/.local/state/skylight`）。
- 具体子路径：
  - SSH：`<存储根>/ssh`（`resolveSshDataDirectory`）
  - 日志：`<存储根>/logs`（`resolveLogArchiveDirectory`，由 ssh 目录的父目录推出，永远是兄弟）
- 默认根与运行期发现文件/`host.lock.json` 同根（都是 `%LOCALAPPDATA%\skylight\`）；设置 `SKYLIGHT_HOME` 时，存储根为 `$SKYLIGHT_HOME`（其下 `ssh/`、`logs/`），发现文件沿用既有契约在 `$SKYLIGHT_HOME/skylight/`。
- `DSH_HOME`：**生产代码不再读取**（连旧源线索也不用它）。旧数据源固定为 `~/.dsh/storages/io-workbench`（`resolveLegacyStorageRoot({ home })`）；测试显式验证即使设置 `DSH_HOME`，新根不变、旧源也不从 `DSH_HOME` 找。
- `resolveSshDataDirectory` / `resolveLogArchiveDirectory` 新增可选 `platform` 参数（默认 `process.platform`），`home` 默认 `os.homedir()`；既有调用兼容。

## 3. 首次启动迁移算法与分支

实现：`app/migrate.mjs#migrateStorageRoot`（导出 `resolveLegacyStorageRoot`、`STORAGE_MIGRATION_MARKER_FILE = 'storage-root-migration.json'`、`STORAGE_MIGRATION_VERSION = 1`）。

接缝：`app/main.mjs#createMainHost` 在 `acquire`（拿锁）与 `services(...)`（构造存储）之前调用一次 `storageMigration({ env, platform, home, warn })`，默认 `migrateStorageRoot`，测试可传 `null` 关闭。顺序放在 U6 `migrate` 之前（U6 会在 `dataDir` 里写标记/改写档案，必须先让旧数据迁到新位置再跑它）。**仅当 `dataDir`/`logsDir` 都未显式传入（生产默认路径）时执行**：现有测试显式注入临时 `dataDir`/`logsDir` 时不会去碰真实 `~/.dsh`。任何异常只告警、不阻断启动。

逐目录（`ssh`、`logs` 各自独立）规则：

| 场景 | 行为 | 结果状态 |
|---|---|---|
| 旧源不存在 / 旧源为空目录 | 不迁移、不创建新根、不写标记 | `absent` |
| 新旧同路径（含 `SKYLIGHT_HOME` 指向旧根） | 不迁、不删、不写标记 | `same` |
| 新目录不存在或为空、旧源有数据 | 清掉空新目录（如有），同盘优先 `rename` | `renamed` |
| `rename` 失败（跨盘 EXDEV 等） | 递归 `cp` 到新位置；成功后删旧源 | `copied` |
| 复制成功但删旧失败 | 保留旧副本并告警；写标记，后续不再重复告警 | `copied-kept-legacy` |
| 新旧都有真实数据（非空目录） | 不覆盖、不合并，告警，旧源不动；写标记，第二次启动不再告警 | `conflict` |
| 旧源或新位置是文件/不可读等 | 告警并跳过（不覆盖） | `failed` |
| 复制失败 | 回滚删除半成品新目录，旧源原样保留，不写标记，下次重试 | `failed` |
| 一份成功、另一份失败（部分迁移） | 成功的保持已迁移，失败的保留旧源并告警「部分完成」，不写标记，下次只重试失败那份 | 混合 |

- 幂等：完成标记写在新存储根 `storage-root-migration.json`（内容 `{version,doneAt,ssh,logs}`）；标记存在即整体跳过且零告警。全新（两处都 `absent`）与同路径不写标记；失败不写标记以便重试。
- 不触碰迁移源以外的目录：只读/动 `legacyRoot/{ssh,logs}` 与 `newRoot/{ssh,logs}`（及新根标记文件）；测试验证 `legacyRoot/other/keep.txt` 与 `DSH_HOME` 下的树原样不动。
- 测试可注入 `stat/readdir/mkdir/rename/cp/rm/readFile/writeFile/now/warn`，用于跨盘、删除失败、复制失败、回滚、部分失败等分支。

## 4. 调用点与改动文件

全部调用点已切到新根：

- `app/main.mjs`：`createMainHost` 的 `dataDir`/`logsDir` 默认改为内部用 `resolveSshDataDirectory({ env, platform, home })` / `resolveLogArchiveDirectory({ env, platform, home })` 解析（保留显式传入优先）；新增 `storageMigration` 接缝；`recordAudit`、U6 `migrate`、`services`、`closeShared` 全部使用解析后的目录。
- `app/services.mjs`：`logsDir = resolveLogArchiveDirectory({ env })` 自动走新根（生产由 main 显式传入已解析目录；直接调用时默认解析到新根）。
- `host/ssh-storage.js`：`resolveSshDataDirectory` → `<存储根>/ssh`；`createSshStorage` 默认参数随新根生效。
- `host/log-archive.js`：`resolveLogArchiveDirectory` → `<存储根>/logs`（兄弟）。
- `host/storage-paths.js`（新增）：公共 `hostStorageBase` / `resolveHostDirectory` / `resolveStorageRoot`。
- `app/announce.mjs`：删掉本地 `hostStorageBase`/`resolveHostDirectory` 实现，改为转出 `host/storage-paths.js`；同步注释。
- `host/serial-cli-bridge.js`：同步过时注释（去掉 `DSH_HOME` 字样）。
- `README.md`：同步数据位置、SSH/日志路径与迁移说明、状态行测试数。
- 既有测试：`test/log-persist.test.mjs`、`test/real-ssh.test.mjs`、`test/ssh-key-store.test.mjs` 的 `DSH_HOME` 断言/注释改为 `SKYLIGHT_HOME` 与「忽略 `DSH_HOME`」。
- `app/migrate.mjs:299` 的 `.dsh-serial-log` 旧启动器迁移源未动。

`git diff --cached --numstat`（新增/删除行）：

| 文件 | + | - |
|---|---:|---:|
| README.md | 4 | 4 |
| app/announce.mjs | 6 | 28 |
| app/main.mjs | 32 | 11 |
| app/migrate.mjs | 264 | 2 |
| host/log-archive.js | 9 | 5 |
| host/serial-cli-bridge.js | 2 | 2 |
| host/ssh-storage.js | 11 | 9 |
| host/storage-paths.js（新增） | 62 | 0 |
| test/log-persist.test.mjs | 8 | 4 |
| test/real-ssh.test.mjs | 1 | 1 |
| test/ssh-key-store.test.mjs | 13 | 5 |
| test/storage-root-migration.test.mjs（新增） | 696 | 0 |

新增测试：`test/storage-root-migration.test.mjs` 共 **21 条**，全部通过；覆盖新根解析（`SKYLIGHT_HOME`/默认/忽略 `DSH_HOME`/ssh 与 logs 兄弟/`createSshStorage()` 默认参数子进程验证）、迁移全部分支（全新、rename、跨盘 copy+删、删失败保留副本、冲突、同路径、空新目录、复制失败回滚、部分失败重试、`DSH_HOME` 不参与、平台默认根）、`app/main.mjs` 调用顺序与异常不阻断、真实 `createMainHost` + 真实 `createHostServices` 启动集成（成功/冲突/失败）、`app/services.mjs` 默认 `logsDir` 解析。

## 5. 变异红/绿证据（临时改坏 → 对应测试红 → 恢复 → 绿）

每次变异后均从备份恢复并核对文件一致（`diff -q` 通过），最终 `git status` 干净。

1. **冲突分支被绕过（冲突时覆盖新数据）**：`app/migrate.mjs` 把 `if (targetEntries.length > 0)` 改成 `if (false && targetEntries.length > 0)`。
   - 红：`node --test --test-isolation=none --test-name-pattern="both sides have data|real createMainHost startup warns on conflict" test/storage-root-migration.test.mjs`
     ```
     ✖ migration: both sides have data → warn, never overwrite or merge, legacy untouched, second run quiet
       + 'renamed'  - 'conflict'
     ✖ integration: real createMainHost startup warns on conflict, keeps both sides, and is silent next start
       assert.ok(first.warnings.some((message) => message.includes('同时有数据'))) → actual false
     ℹ pass 0 / fail 2
     ```
   - 绿（恢复后）：`ℹ pass 2 / fail 0`。

2. **`DSH_HOME` 仍生效**：`host/storage-paths.js#configuredStorageBase` 顶部加 `DSH_HOME` 优先返回。
   - 红：`node --test --test-isolation=none --test-name-pattern="DSH_HOME never decides|honors SKYLIGHT_HOME, ignores DSH_HOME|DSH_HOME is ignored as a legacy source" test/storage-root-migration.test.mjs test/ssh-key-store.test.mjs`
     ```
     ✖ resolveSshDataDirectory: honors SKYLIGHT_HOME, ignores DSH_HOME, and falls back to the Skylight root
       + 'C:\\dsh-home/ssh'  - 'C:\\Users\\tester/AppData/Local/skylight/ssh'
     ✖ resolvers: DSH_HOME never decides live paths; platform defaults use Skylight roots
       + 'C:/dsh-home/ssh'  - 'C:/Users/u/AppData/Local/skylight/ssh'
     ✖ migration: DSH_HOME is ignored as a legacy source; only ~/.dsh/storages/io-workbench is touched
       ENOENT: .../sky/ssh/ssh-profiles.json
     ℹ pass 0 / fail 3
     ```
   - 绿：`ℹ pass 3 / fail 0`。

3. **幂等失效（忽略完成标记）**：`app/migrate.mjs` 把 `if (alreadyMigrated)` 改成 `if (false && alreadyMigrated)`。
   - 红：`node --test --test-isolation=none --test-name-pattern="second run is silent|second run quiet|then stays quiet" test/storage-root-migration.test.mjs`
     ```
     ✖ migration: legacy ssh and logs move by rename and the second run is silent
     ✖ migration: delete failure keeps the legacy copy and warns, then stays quiet
     ✖ migration: both sides have data → warn, never overwrite or merge, legacy untouched, second run quiet
       false !== true（second.skipped）
     ℹ pass 0 / fail 3
     ```
   - 绿：`ℹ pass 3 / fail 0`。

4. **复制失败不回滚半成品**：`app/migrate.mjs` 删掉 copy 失败分支里的 `await rm(targetDir, { recursive: true, force: true })`。
   - 红：`node --test --test-isolation=none --test-name-pattern="copy failure rolls back" test/storage-root-migration.test.mjs`
     ```
     ✖ migration: copy failure rolls back the partial target and leaves the legacy tree intact
       AssertionError [ERR_ASSERTION]: 半成品目标已回滚
       true !== false
     ℹ pass 0 / fail 1
     ```
   - 绿：`ℹ pass 1 / fail 0`。

## 6. 全量 `npm test` 与基线对账

命令（按约定设置 `GIT_DIR`/`GIT_WORK_TREE`，新文件已 `git add` 入 index；新文件类型 `.js`/`.mjs`/`.md` 已被 `.gitattributes` 既有规则覆盖，无需改）：

```
export GIT_DIR=/mnt/c/Users/Administrator/Documents/projects/dsh-io-workbench/.git/worktrees/kokanee
export GIT_WORK_TREE=/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/kokanee
npm test
```

结果：**1701 总 / 1681 过 / 10 红 / 10 跳过**（exit 1，因既有环境基线红）。

基线对账（main `4cf57cf`：1680 总 / 1660 过 / 10 红 / 10 跳过）：
- 新增 21 条测试全部通过：1680 + 21 = 1701，1660 + 21 = 1681；
- 10 条红与基线名单逐条一致：`ensure-electron` 4、`host-composition` 2、`serial-cli-launcher` 2、`intermittent-tools` 1、`ssh-profile-client` 1；
- 10 条跳过为 `@real-ssh` 2 + 命名管道/沙箱跳过 8；
- 已知 flake（`test/client.test.mjs:727`、`test/shell-mount.test.mjs:124`）本轮未红；
- 运行前后真实 `~/.dsh` 与 `~/.local/state/skylight` 均为不存在，未被测试触碰。

## 7. grep 与未验证边界

- 生产代码 grep（`app/ host/ scripts/ mcp/ shell/`）：
  - `env.DSH_HOME` 实际读取：**0 处**；`DSH_HOME` 仅剩 4 处注释（`app/migrate.mjs`、`host/log-archive.js`、`host/ssh-storage.js`、`host/storage-paths.js`），均说明「不读/不参与」。
  - `.dsh/storages/io-workbench` 仅出现在 `app/migrate.mjs` 旧源常量/注释与 `app/main.mjs` 迁移接缝注释，**不再用于活路径**；旧启动器迁移源 `.dsh-serial-log` 未动。
- 未验证/边界：
  - 真实 Windows 磁盘上的跨盘（EXDEV）迁移、ACL/占用（EBUSY）与 `%LOCALAPPDATA%` 实机路径未实跑（Linux/WSL 下用注入 `rename` 抛 EXDEV、注入 `rm`/`cp` 抛错覆盖；Windows 路径分支仅单测字符串）。
  - `SKYLIGHT_HOME` 覆盖时，发现文件/`host.lock.json` 仍在 `$SKYLIGHT_HOME/skylight/`（既有冻结契约），存储根为 `$SKYLIGHT_HOME`（其下 `ssh/`、`logs/`）；默认未设置时两者同为 `%LOCALAPPDATA%\skylight\`。
  - `createHostServices` 直接调用时不会自行触发迁移（迁移接缝在主机启动 `createMainHost` 的默认路径上）；生产主路径已覆盖。
  - 未动 `package.json` 版本号、未打安装包、未动 `wrasse` 工作区或真实用户数据目录。

---

# 返工第 1 轮（红线评审 B-1 / B-2 + N-1 ~ N-6）

- 评审报告：`sawfish/deliverables/U-存储根迁出DSH-红线评审报告.md`（结论 🔴 不通过：B-1 并发迁移回滚删数据、B-2 新位置不可用误判 conflict 并写标记；N-1 ~ N-6）。
- 本轮追加提交仍基于 `move-storage-root`（`git merge-base main HEAD` = `4cf57cf`）；所有测试只用 `/tmp` 临时目录，运行前后真实 `~/.dsh`、`~/.local/state/skylight` 均不存在。

## R1. 阻断项修法

### B-1 并发安全（`app/migrate.mjs`）

- **copy 回退改为 staging + 原子 promote**：复制先写到本进程独有的 `<target>.migrating-<pid>-<time>-<rand>` 目录，全部成功后再 `rename(staging, target)`；任何失败只回滚本进程的 staging，**永不 `rm(targetDir)`**。
- **rename 失败先判「另一进程已完成」**：`rename(legacy, target)` 失败（跨盘 EXDEV，或旧源已被另一进程移走后的 ENOENT/EEXIST）后先探 target：target 有数据且旧源已不存在/为空 → 返回 `completed-by-other`，直接收尾（不复制、不回滚、不告警）；target 有数据且旧源仍有数据 → `conflict` 告警不覆盖；target 不可用 → `failed`。
- **copy 回退互斥**：跨盘 copy 段使用独占创建的锁文件 `<newRoot>/.storage-root-migration.lock`（`writeFile(..., { flag: 'wx' })`，只用 node 原生 fs，不受测试注入的 rename/writeFile 钩子影响；持锁期间重新检查标记/旧源/目标；拿不到锁每 25ms 重试，最长等 10s；超过 30s 的 stale 锁可清理；`finally` 释放）。互斥只覆盖 staging copy + promote + 删旧源；同盘 rename 与 barrier 暂停不持锁，所以「B 停在 rename 前 → A 完整迁移 → 放行 B」的确定性交错可复现且 A 能完成。
- **复制/提升失败后再判一次**：若失败原因是旧源被另一进程搬走且 target 已有完整数据，按 `completed-by-other` 收尾；否则 `failed` 告警、旧源不动、不写标记。
- **标记原子写与校验**：
  - 写：改用既有 `writeFileAtomically`（临时文件 + rename；测试注入 `writeFile` 仍可模拟写失败）。
  - 读：`version === STORAGE_MIGRATION_VERSION`、非数组对象、`doneAt` 有限数字、`ssh`/`logs` 非空字符串；损坏 JSON、`[]`、错误版本、缺字段一律按未迁移处理（不静默跳过）。
  - 写前再读一次：若另一进程已写好合法标记则不重复写（`markerWritten:false`）。

### B-2 新位置不可用（`app/migrate.mjs`）

- `targetKind` 为 `other`（普通文件等）/`unknown`（stat 失败）/`unreadable`（readdir 失败）一律返回 `failed`，告警并继续启动，**不写幂等标记**，下次启动重试；与自测记录表一致。
- 补测试：「新位置是文件」与「stat 不可读」都连续两次返回 `failed` 且重复告警，修好占位/权限后下一次能正常迁移。

## R2. 非阻断项处理

- **N-1（只传一个显式目录）**：`app/main.mjs` 改为 `migrateSsh = dataDir === undefined`、`migrateLogs = logsDir === undefined`，调用 `storageMigration({ env, platform, home, warn, migrateSsh, migrateLogs })`；`migrateStorageRoot` 新增 `migrateSsh`/`migrateLogs`（禁用侧状态 `disabled`，不碰对应旧源）。补 3 条测试：两种单传组合的参数断言 + 两种真实 `createMainHost` 路径（只迁默认那一侧，另一侧旧源原样保留）。
- **N-2（嵌套/重叠与 realpath）**：`sameStoragePath` 改为异步 realpath 比较（已存在路径先 `realpath`，不存在退回绝对路径；win32 忽略大小写）；根级与逐目录都做严格包含判断——`newRoot` 在 `legacyRoot` 内、`legacyRoot` 在 `newRoot` 内、或目标/旧源目录互相包含时告警「路径重叠」并返回 `overlap`（不迁不删不写标记）；同路径仍为 `same` no-op。补测试：symlink 指旧根（same）、symlink 指旧根子目录（overlap）、`SKYLIGHT_HOME` 指 `legacyRoot/ssh`、`legacyRoot/logs`、旧根父级（均 overlap、数据原样）。
- **N-3（标记）**：见 B-1 原子写/校验；补损坏 JSON、数组形状、错误版本、缺字段、写失败 5 个场景测试（写失败只告警、已迁数据保留、下次启动静默且不丢数据）。
- **N-4（`sshDir = join(dataDir, 'ssh')`）**：按要求保持基线既有写法，未动。
- **N-5（文档/注释）**：`README.md` 明确「`SKYLIGHT_HOME` 覆盖时发现目录是 `$SKYLIGHT_HOME/skylight`，存储根是 `$SKYLIGHT_HOME`」；`host/log-archive.js` `get directory()` 注释改为新根 `.../logs`。
- **N-6（测试补齐）**：`test/storage-root-migration.test.mjs` 从 21 条增至 **35 条**（+14），新增：并发 ssh/logs barrier 各 1、并发跨盘 1、新位置文件 1、stat 不可读 1、标记损坏/版本/形状 1、标记写失败 1、空旧目录 1、symlink 同路径 1、嵌套/包含/ symlink 重叠 1、N-1 单传 spy 1 + 真实两向 2、回滚不删他进程 target 1。

### 更新后的迁移状态表（替换第 3 节对应行）

| 场景 | 行为 | 结果状态 |
|---|---|---|
| 旧源不存在 / 空目录 | 不迁移、不创建新根、不写标记 | `absent` |
| 新旧同路径（含 symlink 指向同一处） | 不迁、不删、不写标记 | `same` |
| 新旧路径互相嵌套/包含 | 告警「路径重叠」，不迁不删、不写标记，下次启动仍告警 | `overlap` |
| 新目录不存在/为空、旧源有数据 | 清空新目录（非递归 rmdir）后同盘 rename | `renamed` |
| rename 失败、目标已有数据且旧源已不在 | 视为另一进程已完成，直接收尾，不复制不回滚不告警 | `completed-by-other` |
| rename 失败（EXDEV 等）、目标仍缺失 | 独占锁内 staging copy → rename 到 target → 删旧源 | `copied` |
| 复制成功但删旧失败 | 保留旧副本并告警；写标记 | `copied-kept-legacy` |
| 新旧都有真实数据 | 不覆盖、不合并、告警、旧源不动；写标记 | `conflict` |
| 新位置是文件 / stat 失败 / readdir 失败 | 告警，不覆盖，不写标记，下次重试 | `failed` |
| 复制/提升失败（非另一进程已完成） | 只回滚本进程 staging，旧源不动，不写标记，下次重试 | `failed` |
| 显式传了对应目录（`migrateSsh:false` / `migrateLogs:false`） | 不碰该侧旧源 | `disabled` |

## R3. 本轮改动文件（相对上一提交 `03124ce` 的 `git diff --numstat`，另含本自测记录追加）

| 文件 | + | - |
|---|---:|---:|
| README.md | 3 | 3 |
| app/main.mjs | 6 | 5 |
| app/migrate.mjs | 377 | 107 |
| host/log-archive.js | 1 | 1 |
| test/storage-root-migration.test.mjs | 596 | 12 |

## R4. 变异红/绿证据（本轮 6 组，全部先红后恢复绿，恢复后 `diff -q` 一致）

1. **并发交错丢数据**：在 `rename` 失败后「目标已有数据且旧源已不在」分支把 `completed-by-other` 改成 `rm(targetDir)` + `failed`（复现 B-1 删除另一进程数据）。
   - 红：`--test-name-pattern="concurrency: ssh rename barrier|concurrency: logs rename barrier"` → 2 条均 `✖`，`+ 'failed' - 'completed-by-other'`，`ℹ pass 0 / fail 2`。
   - 绿：恢复后 `ℹ pass 2 / fail 0`。
2. **回滚误删 target**：copy 失败 catch 里 `rm(stagingDir)` 改成 `rm(targetDir)`。
   - 红：`--test-name-pattern="copy failure rolls back only|copy failure rollback never deletes"` → 2 条均 `✖`：`staging 已回滚清理` 实际残留 `ssh.migrating-...`；另一条 `ENOENT .../sky/ssh/ssh-profiles.json`（target 被误删）；`ℹ pass 0 / fail 2`。
   - 绿：恢复后 `ℹ pass 2 / fail 0`。
3. **冲突覆盖**：把冲突分支改成 `rm(targetDir)` + `rename(legacy, target)` 返回 `renamed`。
   - 红：`--test-name-pattern="both sides have data|real createMainHost startup warns on conflict"` → 2 条 `✖`（`+ 'renamed' - 'conflict'`、冲突告警断言 false），`ℹ pass 0 / fail 2`。
   - 绿：恢复后 `ℹ pass 2 / fail 0`。
4. **`DSH_HOME` 生效**：`host/storage-paths.js#configuredStorageBase` 顶部加 `DSH_HOME` 优先返回。
   - 红：`--test-name-pattern="DSH_HOME never decides|honors SKYLIGHT_HOME, ignores DSH_HOME|DSH_HOME is ignored as a legacy source"`（两个测试文件）→ 3 条 `✖`（`C:\dsh-home/ssh` vs `C:\Users\tester/AppData/Local/skylight/ssh` 等），`ℹ pass 0 / fail 3`。
   - 绿：恢复后 `ℹ pass 3 / fail 0`。
5. **幂等失效**：起始处 `if (await readStorageMigrationMarker(...))` 改为 `if (false && ...)`。
   - 红：`--test-name-pattern="second run is silent|second run quiet|then stays quiet|is silent next start"` → 4 条 `✖`（`second.skipped` false、集成冲突第二次又告警），`ℹ pass 0 / fail 4`。
   - 绿：恢复后 `ℹ pass 4 / fail 0`。
6. **标记版本校验失效**：`value.version === STORAGE_MIGRATION_VERSION` 改成 `typeof value.version === 'number'`。
   - 红：`--test-name-pattern="corrupt / wrong-version"` → 1 条 `✖`（`wrong version: 不能静默跳过`，actual true expected false），`ℹ pass 0 / fail 1`。
   - 绿：恢复后 `ℹ pass 1 / fail 0`。

## R5. 全量 `npm test` 与基线对账（返工后）

命令同上（`export GIT_DIR`/`GIT_WORK_TREE`，新改动先 `git add`）。结果：**1715 总 / 1695 过 / 10 红 / 10 跳过**（exit 1，仅既有环境基线红）。

- 基线 `4cf57cf`：1680 总 / 1660 过 / 10 红 / 10 跳过；上一提交 21 条新测试，本轮 +14 条（35 条新测试全部通过）：1680 + 35 = 1715，1660 + 35 = 1695。
- 10 条红与基线名单逐条一致（`ensure-electron` 4、`host-composition` 2、`serial-cli-launcher` 2、`intermittent-tools` 1、`ssh-profile-client` 1）；10 条跳过同基线口径；已知 flake 未红。
- 运行前后真实 `~/.dsh`、`~/.local/state/skylight` 均不存在；`test/encoding.test.mjs` 通过。

## R6. 剩余风险

- 真实 Windows 实机（跨盘 EXDEV、NTFS ACL/文件占用、`%LOCALAPPDATA%` 默认根、长路径、junction/symlink）仍未实跑；本轮在 Linux 下补了真实 symlink 与并发测试，跨盘/占用仍以注入 fs + 并发 Promise 覆盖。
- 跨盘 copy 段的独占锁等待上限 10s、stale 阈值 30s；若持有锁的进程卡住超过 10s，另一进程会告警并跳过本次迁移（旧源不动，下次重试）。
- `conflict` 与 `copied-kept-legacy` 仍按原语义写幂等标记（第二次启动静默）；若用户之后清掉新根数据或旧副本，不会再自动触发迁移，属已知取舍。
