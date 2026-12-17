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
