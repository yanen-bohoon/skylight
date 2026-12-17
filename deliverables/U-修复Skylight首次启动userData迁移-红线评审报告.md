# U-修复 Skylight 首次启动 userData 迁移 · 红线评审报告

- 评审对象：`fix-userdata-migration` @ `4ee35056af8309a7a1dbfb76933520d03bda0e3a`（提交「fix(shell): 修复 Skylight 首次启动 userData 迁移」）
- 基线：`main` @ `dedcac301e6a4991352dc543f035d5d7e9e0d34a`，`git merge-base main HEAD` 复核一致
- 评审分支：`review-userdata-migration`（自 `fix-userdata-migration` 检出，未 merge / 未 push / 未建 PR）
- 环境：WSL2（内核 6.18.40.1-microsoft-standard-WSL2）+ Node v24.15.0 + Electron 44.12.2（Windows 版 `node_modules/electron/dist/electron.exe`，WSL interop 启动）
- 说明：本 worktree 的 `.git` 指向 Windows 路径，git 子进程需显式 `GIT_DIR` / `GIT_WORK_TREE`（否则 encoding 3 条会因 git 退出 128 假红，见 §4.3）；评审全程未读写真实 `%APPDATA%`、未触碰已安装 `Skylight.exe`、未动 `~/.dsh` 与其它工作区

## 结论

**🟢 通过（无阻塞项）**。

数据安全红线成立：旧 `dsh-pane` 数据在「目标不存在」「目标为空壳」「目标为纯缓存空壳」「目标被 Electron 锁住」四种真实形态下都能迁到 `Skylight`；目标已有真实新数据时一律跳过并告警、绝不覆盖；失败只告警且旧目录保留；回滚路径不丢/不半搬；状态集合与导出面未变。测试不是同义反复：4 条独立变异（目标存在即跳过、删掉真实数据保护、让合并回滚失效、把 `whenReady` 提前）均先在单测/真实 Electron 上变红，随后 `cp` 还原并经 `cmp` + sha256 确认字节一致、工作区干净。独立全量 `npm test` 为 1669 / 1649 通过 / 10 失败 / 10 跳过，失败名单与基线 10 条逐条同批（另 3 条 encoding 假红仅在不导出 `GIT_DIR` 时出现，导出后 6/6 绿）。

非阻塞建议 6 条（N-1 ~ N-6），均是覆盖面/文档/残余窗口类，不构成功能缺陷。

## 1. 基线与范围核对

```text
$ git branch --show-current
review-userdata-migration
$ git rev-parse HEAD
4ee35056af8309a7a1dbfb76933520d03bda0e3a
$ git merge-base main HEAD
dedcac301e6a4991352dc543f035d5d7e9e0d34a
$ git status --short          # 评审开始时为空
$ git diff --check dedcac3..4ee3505   # 无输出
```

实际范围与任务卡一致，恰好 7 个文件，无夹带：

```text
$ git diff --name-status dedcac3..4ee3505
M  README.md
A  deliverables/U-修复Skylight首次启动userData迁移-自测记录.md
M  shell/main.mjs
A  shell/userdata-migration.mjs
M  test/serial-cli-launcher.test.mjs
M  test/skylight-migration.test.mjs
A  test/userdata-migration-electron.test.mjs
```

`README.md` +6/−6、`shell/main.mjs` +7/−79、`shell/userdata-migration.mjs` +340、`test/skylight-migration.test.mjs` +564/−2、`test/serial-cli-launcher.test.mjs` +55、`test/userdata-migration-electron.test.mjs` +203、自测记录 +178。

逐项边界：

| 检查 | 结果 |
|---|---|
| `.gitattributes` 未被改动 | ✅ 不在 diff 名单；encoding 守卫 6/6 绿 |
| `host/rpc.js` 零 diff（N-3 不夹带） | ✅ 不在 diff 名单 |
| 未提交 `/tmp` 探针/调试脚本 | ✅ diff 名单无 `/tmp` 或临时脚本 |
| 调试残留（`console.log` / `debugger` / `.only` / `TODO`） | ✅ 变更文件中 0 命中 |
| 行尾/编码 | ✅ 6 个变更文件 `git ls-files --eol` 全为 `i/lf w/lf attr/text eol=lf` |
| `node --check` 语法 | ✅ 全部变更 `.mjs` 通过 |

## 2. 数据安全红线逐项核对

### 2.1 合同主链

| 红线 | 证据 | 结论 |
|---|---|---|
| 首次真实启动迁移老数据 | 真实 Electron 两条集成测试均 2/2 通过：场景 A（目标预建纯缓存空壳 + `--user-data-dir=target`）、场景 B（目标不存在）。marker 从 `app.getPath('userData')` 读回 `OLD-LOCAL-STORAGE-MARKER`，`Preferences` 落位，`dsh-pane` 不存在，appData 只剩 `['Skylight']` | ✅ |
| 应用解析到的 userData 能读到旧数据 | fixture 用 `app.getPath('userData')` 拼路径读 LevelDB marker（`test/userdata-migration-electron.test.mjs:94-96`），不是硬编码目标路径 | ✅ |
| 第二次启动幂等 | 两场景各跑两次：第二次 `warnings=[]`、marker 不变、`Preferences` 内容不变、`dsh-pane` 不存在 | ✅ |
| 真实新数据绝不覆盖 | 单测 `real new user data is never overwritten`、`mixed cache and user data target is skipped as a whole`；白名单外条目（`Local Storage`、`Preferences`、`LOCK`、普通文件/非目录）全部按真实数据 `skipped-new-exists` + 告警，双方目录原样保留 | ✅ |
| 白名单保守 | `ELECTRON_SHELL_ENTRIES` 仅 11 个 Chromium 缓存/引导项（`Cache`、`Code Cache`、`Dawn*`、`First Run`、`GPU*Cache`、`GrShaderCache`、`Local State`、`ShaderCache`），不含 `Local Storage` / `Preferences` / `IndexedDB` / `LOCK` / 未知条目；空目录按空壳处理 | ✅ |
| 失败只告警、旧目录保留 | rename 失败、备份换名失败、合并中途失改、`getPath` 抛 EPERM 等分支均 `reportFailure`/`warn` 后继续，无抛出；对应单测断言旧数据仍在 | ✅ |
| `rm(legacy)` 仅在白名单确认后 | 三处删除：① 合并成功后删旧目录（旧目录初始清单已确认只剩白名单，非白名单条目已逐项搬走，`shell/userdata-migration.mjs:197-202`）；② 快路径删备份（备份 = 换名前已确认的全白名单目标，`:226-230`）；③ `cleanupLegacyShell` 先 `isShell(legacy)` 再删（`:235-243`） | ✅（TOCTOU 余量见 N-4） |

### 2.2 失败与回滚路径

| 路径 | 单测 | 结果 |
|---|---|---|
| 目标空壳被 Electron 锁住 → 合并迁移 | `Electron-locked shell target is merged with legacy data without warning`，断言整目录换名重试恰好 8 次、真实条目搬入、目标缓存保留、旧目录删除 | ✅ |
| 合并中途失败 → 回滚已搬条目 | `locked shell merge failure restores moved entries and preserves legacy`，反向逐条搬回、旧目录完整、目标空壳原样 | ✅（M3 变异变红，证明有效） |
| 快路径第二次 rename 失败 → 恢复空壳 | `shell swap failure restores shell and preserves legacy` | ✅ |
| 备份 rename 失败 → 双方保留 | `shell backup rename failure warns and preserves both directories` | ✅ |
| 旧目录删除失败 → 本次仍成功、下次静默清理 | `locked shell cleanup failure still succeeds and next launch clears silently` | ✅ |
| 目标在检查后被 Electron 抢建（空壳/真实数据两条分支） | `target appearing as empty shell during rename...`（接管，`renameCalls=3`）、`target appearing with real data during rename...`（跳过，`renameCalls=1`） | ✅ |
| 合并途中目标出现同名真实数据 | `target real data appearing mid-merge is never overwritten`：真实数据/旧数据都保留，状态 `failed` + 告警 | ✅（rename 级保护；per-entry `collided` 分支未覆盖，见 N-2） |

### 2.3 竞态、备份命名与重试

| 审计点 | 结论 |
|---|---|
| 检查与 rename 之间的抢建窗口 | ✅ 目标不存在分支在 rename 失败后重新 `exists(current)`/`isShell(current)`：空壳接管、真实数据跳过、旧目录不丢（`:258-294`）；合并路径每搬一项前再 `exists(destination)`（`:177`） |
| 合并前预检 | ⚠️ `:165` 的冲突预检在当前上下文不可达（`currentEntries` 已在 `:153` 验证全部白名单，`currentNames.has(name)` 推出 name 必在白名单，与 `!ELECTRON_SHELL_ENTRIES.has(name)` 矛盾）；真正生效的是逐项 `exists` 检查。不影响安全，见 N-2 |
| 备份命名 | `.Skylight.migration-backup-${pid}-${Date.now()}-dir`：同进程一次迁移只建一个；跨进程需 pid 复用 + 同毫秒才可能同名，届时 rename 失败会走合并回退，不丢数据。残留见 N-3 |
| 备份/恢复失败残留 | 恢复失败或删备份失败会留下隐藏备份目录（内容仅为已确认的缓存/空壳），无启动清扫，不影响功能，见 N-3 |
| `renameWithRetry` 8×20ms | ✅ 只重试 `EPERM/EBUSY/ENOTEMPTY`，8 次尝试、7 次 20ms 间隔（上限约 140ms）；单测断言 `blockedDirRename === 8`，该用例耗时约 172ms，符合预期。`ENOTEMPTY` 通常不会在 140ms 内自愈，属保险冗余，见 N-5 |
| 多实例同时首启 | `requestSingleInstanceLock` 在 `prepareElectronShell` 之后（与基线顺序相同）。推演两进程同时合并：`exists`/冲突检查保证同一条目不会被双方同时搬走，回滚只动自己搬过的条目，最坏是一方 `failed` + 告警且数据仍在旧目录/新目录之一，未发现丢数据序列；双实例窗口本身是既有设计，不阻塞 |

### 2.4 启动顺序与合同

| 项 | 证据 | 结论 |
|---|---|---|
| `setName → getPath('appData') → 迁移 → whenReady` | fake electron 单测断言事件严格为 `['setName:Skylight','getPath:appData','whenReady']`，且 `movedBeforeReady === true`（`test/skylight-migration.test.mjs:748-816`）；M4 变异（把 `whenReady` 提前）使该测试变红 | ✅ |
| 状态集合不变 | 全部返回值为 `moved｜skipped-new-exists｜absent｜skipped-invalid｜failed` 五值（grep 全文件无第六种） | ✅ |
| `shell/main.mjs` 导出面不变 | 基线导出 `PRODUCT_NAME`、`migrateUserDataDirectory` 等；现在 `export { PRODUCT_NAME, migrateUserDataDirectory }` 重新导出，其余导出（`APP_USER_MODEL_ID`、`SHELL_MODES`……）原样；仅新增内部 import `prepareElectronShell`，不从 main 导出 | ✅ |
| `createElectronShell` 调用点 | `await prepareElectronShell({ app, productName: PRODUCT_NAME, warn })`，原三步逻辑整体收编 | ✅ |

## 3. 测试有效性与独立变异红证

### 3.1 真实 Electron 测试不是同义反复

- 真实启动 `electron.exe`（不是 mock）：`test/userdata-migration-electron.test.mjs:110-134` 用 `spawn` 拉起 `require('electron')` 返回的 Windows 可执行文件。
- 跑的是生产迁移逻辑：fixture 直接 `import { prepareElectronShell } from shell/userdata-migration.mjs`（`:77`），与 `shell/main.mjs:557` 调用的是同一个函数；**不导入** `shell/main.mjs`，避免其底部自启完整壳。
- 隔离：`app.setPath('appData', <临时目录>)`（`:85`），`--user-data-dir` 指向临时目录（`:114`），场景 B 另把 `userData` 固定到临时目标（`:87`）；全部路径在 Windows `%TEMP%` 下新建临时目录，不碰真实 `%APPDATA%`。
- 没有真跳过：单跑 `node --test test/userdata-migration-electron.test.mjs` 为 `tests 2 / pass 2 / fail 0 / skipped 0`，两条耗时约 1.34s / 1.29s；全量里同样 2 条均为 ✔（`skip: !electronAvailable` 未触发）。

### 3.2 变异红证（本评审独立重做，4 条）

方法：`cp` 原文件到 `/tmp/userdata-migration.mjs.orig`（sha256 `a9c6b499…c7bf`），用 `python3` 精确替换（断言命中次数 = 1），跑单测 + 真实 Electron 测试，随后 `cp` 还原并 `cmp` 字节一致。四条变异互不叠加，每条都从原文件重新开始。

| 变异 | 内容 | 单测（29 条） | 真实 Electron（2 条） | 还原 |
|---|---|---|---|---|
| M1 旧逻辑：目标存在即跳过 | 删掉 `if (!legacyExists)`，存在目标一律 `skipped-new-exists` | 🔴 18 过 / **11 红**（空壳替换、纯缓存替换、合并、回滚、清理、竞态等 11 条） | 🔴 1 过 / **1 红**（场景 A 缓存空壳不再迁移） | `cmp` 一致，`git status` 干净 |
| M2 删掉「新目录有真实数据跳过」 | `if (!shell)` → `if (false)` | 🔴 24 过 / **5 红**（真实新数据不覆盖、混合缓存跳过、LOCK 跳过、既有目标跳过、下次启动清理） | 🟢 2/2 仍绿（**覆盖缺口，见 N-1**） | 同上 |
| M3 让合并回滚失效 | `restoreMovedEntries` 开头直接 `return null` | 🔴 28 过 / **1 红**（`locked shell merge failure restores moved entries...`） | 🟢 2/2（真实 Electron 不复现合并中途失败，符合预期） | 同上 |
| M4 把 `whenReady` 提前 | 在 `setName` 之前 `await whenReady()`，删掉末尾那次 | 🔴 28 过 / **1 红**（`electron call site: setName → ...`） | 🟢 2/2（顺序合同由调用点单测守） | 同上 |

还原后复核：

```text
$ cmp shell/userdata-migration.mjs /tmp/userdata-migration.mjs.orig && echo BYTE-IDENTICAL
BYTE-IDENTICAL
$ sha256sum shell/userdata-migration.mjs
a9c6b49962593599e4da9d80537f22d5bb4edcb375f13b5f0fd2d053ab16c7bf
$ git status --short   # 空
$ git diff --exit-code # 退出码 0
```

还原后单测 + 真实 Electron 复跑：`tests 31 / pass 31 / fail 0 / skipped 0`。

### 3.3 独立真实 Electron 探针（不入库）

为验证仓库测试未覆盖的场景，本评审另写 `/tmp/review-electron-probe.mjs`（仅用临时目录），三场景全部真实 `electron.exe` + 生产 `prepareElectronShell`：

| 场景 | 结果 |
|---|---|
| `real-target`：目标已有 `Local Storage/leveldb/000003.log` + `Preferences` | ✅ 状态跳过：告警 1 条「已存在且含用户数据」；目标 `NEW-MARKER` 与 `{"theme":"light"}` 原样；旧目录 `dsh-pane` 与旧数据保留；appData 同时有 `Skylight`、`dsh-pane` |
| `empty-target`：目标存在但为空 | ✅ 无告警；`app.getPath('userData')` 读到 `OLD-MARKER`；`Preferences` 为旧值；旧目录消失；appData 只剩 `['Skylight']` |
| `cache-target`：目标预置 `GPUPersistentCache` / `ShaderCache` / `Local State` | ✅ 无告警；旧数据落位、旧目录消失、appData 只剩 `['Skylight']`（stderr 有一条 Chromium `Corrupt Index file`，来自探针伪造的缓存文件，不是迁移失败） |

该探针独立复证了「真实新数据不覆盖」红线在真实 Electron 下成立，同时也说明仓库内电子测试缺这一场景（N-1）。

## 4. 全量 `npm test` 与基线对账

### 4.1 口径

```text
$ GIT_DIR=<worktree gitdir> GIT_WORK_TREE=<workspace> npm test
> node --test --test-isolation=none "test/*.test.mjs"
ℹ tests 1669
ℹ pass 1649
ℹ fail 10
ℹ skipped 10
ℹ duration_ms 293478.2
```

### 4.2 红名单与基线逐条对账

| 文件:行 | 失败测试 | 基线分类 |
|---|---|---|
| `test/ensure-electron.test.mjs:59,66,75,89` | 版本一致 + 二进制在 / dist/version 缺失 / 已装 45.7.0 固定 44.12.2 / 重装后版本仍不对（4 条） | ensure-electron 4 ✅ |
| `test/host-composition.test.mjs:161,305` | every registered action reaches a real dependency / profiles, guard and log settings are real files（2 条） | host-composition 2 ✅ |
| `test/serial-cli-launcher.test.mjs:296,677` | 启动宿主用的环境把 TEMP/TMP 还原成稳定目录 / 启动宿主时传给它的 TEMP/TMP 是稳定目录（2 条） | serial-cli-launcher 2 ✅ |
| `test/intermittent-tools.test.mjs:95` | serial_session open forwards presence options ... | intermittent-tools 1 ✅ |
| `test/ssh-profile-client.test.mjs:117` | SSH 草稿卡 profile 字段 | ssh-profile-client 1 ✅ |

合计 4+2+2+1+1 = **10**，与本分支无关，和基线同批。`intermittent-tools` 该文件单独复跑为 21 条 / 20 过 / 1 红，同一测试、同一形态，确认是既有项而非本分支引入。

### 4.3 encoding 3 条假红（工作区 git 环境）

不导出 `GIT_DIR` 时，`test/encoding.test.mjs` 中 3 条依赖 `git check-attr` / `git ls-files` 的用例因 git 子进程退出 128 变红（本 worktree 的 `.git` 文件指向 Windows 路径，WSL git 解析不到）。导出 `GIT_DIR`/`GIT_WORK_TREE` 后 encoding 6/6 通过；本次全量即按导出方式运行，故红名单为 10 而自测记录（未导出）为 13——两边差的就是这 3 条，属测量口径差异而非代码差异（见 N-6 的文档建议）。

### 4.4 已知 flake 与架构守卫

- `test/client.test.mjs:727`（burst of data frames…）全量中 ✔（62ms），未红，无需复跑。
- `test/shell-mount.test.mjs:124` 对应的 `mount: the real shell window paints…` 全量中 ✔（645ms），未红。
- 架构守卫：`architecture:` 21 条 + 矩阵/boundary 守卫全绿，`test/architecture.test.mjs` 29/29 通过（单独复跑 35/35 = encoding 6 + architecture 29）。

### 4.5 新增测试在真实 npm test 中的落位

全量日志中逐一可见且全绿：

- `userData migration:` 16 条 ✔；
- `electron call site:` 1 条 ✔、`main host call site:` 2 条 ✔；
- `serial-cli host:` 新增 2 条 ✔（迁移先于 `readPrefs`、覆盖变量跳过迁移）；
- `real Electron:` 2 条 ✔。

## 5. 上轮评审遗留项（N-1/N-2/N-3/N-4）核对

| 项 | 要求 | 本次核对 |
|---|---|---|
| N-1 调用点测试 | 补 3 个迁移调用点测试：`createMainHost` 的 `launcherMigration`、假 electron 的 `createElectronShell` 顺序、CLI `main()` 迁移先于 `readPrefs` / 覆盖时跳过 | ✅ 三类都在：`test/skylight-migration.test.mjs:748`（假 electron 严格事件序列 + EPERM 告警）、`:818`/`:848`（createMainHost 顺序/参数/失败）、`test/serial-cli-launcher.test.mjs:1516`/`:1542`（真实 `runCli`：迁移先于 readPrefs → 退出码 4；覆盖 → 退出码 3 且旧/新/覆盖文件都不动）。M4 变异证明顺序测试有效；CLI 两条若迁移晚于 `readPrefs` 或覆盖未跳过，退出码会分别变成 3 / 迁移发生，测试会红 |
| N-2 README 两处「5」 | 改为 4 / 不止这几个 | ✅ `README.md` 现为「不止这几个」「实测那 4 个文件」 |
| N-3 过渡双写说明 | 按卡片要求不动 | ✅ 未夹带（`host/serial-cli-bridge.js`、`scripts/serial-cli.mjs`、README 233/241/249/301 均未改） |
| N-4 非 Windows 旧 launcher 路径 | 补 `~/.dsh-serial-log/launcher.json` | ✅ `README.md:218` 与 `:407` 两处都补了 |

README 另外同步了迁移语义（合并回退）与状态行测试数：`1669 条（1649 通过、10 跳过；10 条失败为既有环境基线项）`，与本评审实测完全一致；自测记录 §4 的 13 是未导出 `GIT_DIR` 的口径（其中 3 条 encoding 假红），两者可解释，见 N-6。

## 6. 非阻塞建议

### N-1 真实 Electron 测试缺「目标已有真实新数据」场景
`test/userdata-migration-electron.test.mjs` 只有缓存空壳与目标不存在两个场景；把「真实数据保护」删掉的 M2 变异在单测红 5 条，但真实 Electron 2/2 仍绿。建议补第三个场景：目标预置真实 `Local Storage` + `Preferences`，断言 `warnings` 恰 1 条、目标 marker/偏好原样、`dsh-pane` 与其旧数据都在。本次已用 `/tmp` 探针在真实 Electron 下证明当前实现行为正确，但仓库测试拦不住该分支回归。

### N-2 合并预检不可达、`collided` 分支无测试
`shell/userdata-migration.mjs:165` 的 `legacyEntries.some(... && currentNames.has(name))` 在 `:153` 已确认目标全白名单的前提下恒为 false（死代码）；真正生效的是 `:177` 的逐项 `exists`。建议删掉该死预检或补注释说明；同时 `:177-179` 的 `collided → skipped-new-exists` 分支没有任何单测覆盖（现有「mid-merge 真实数据」用例走的是 rename 级 EPERM → `failed`）。可注入 `stat` 让目标在预检后出现，断言 `skipped-new-exists` + 告警。

### N-3 备份残留无清扫
恢复失败（`:219-222`）或删备份失败（`:226-230`）会留下 `.Skylight.migration-backup-<pid>-<ts>-dir`，无启动清扫，也没有针对恢复失败残留的测试。内容只是已确认的缓存/空壳，不影响功能；建议下次启动顺带 best-effort 清理匹配前缀的残留（或至少在自测记录里登记）。现有用例 `shell swap failure restores shell...` 只覆盖恢复成功。

### N-4 `rm(legacy)` 前的确认不是原子的
`mergeIntoShell` 在 `:197-202` 删旧目录时依据的是循环开始时的 `legacyEntries` 清单，删除前未重新 `readdir` 确认；`cleanupLegacyShell` 的 `isShell → rm` 同样有 TOCTOU 形状。若此时有旧 `dsh-pane` 进程/另一个实例正往旧目录写真实条目，`rm -r` 会连带删掉。窗口极窄、且与「首次启动不应有旧进程在跑」的迁移前提相关，按非阻塞登记；若要收紧，删除前再列一次旧目录，发现非白名单新条目就放弃删除并返回 `moved`（保留残渣）。

### N-5 `ENOTEMPTY` 重试收益低
`renameWithRetry` 把 `ENOTEMPTY` 当作瞬时错误重试 8×20ms。对目录换名撞上已存在非空目录，`ENOTEMPTY` 一般不会在 140ms 内消失，重试只是把合并回退推迟约 140ms。建议把重试集合收窄到 `EPERM/EBUSY`，或保留但在注释里写明这是防御性冗余；当前启动延迟可接受（单测该路径约 172ms）。

### N-6 失败计数两处口径不同
README 状态行写「10 条失败」，自测记录 §4 写「13 条失败」——后者是未导出 `GIT_DIR`（含 3 条 encoding 假红）的口径，各自都有上下文解释，但并排看容易误读。建议自测记录 §4 表格加一行脚注（与 §4 第 150 行的说明对齐），或在 README 状态行注明「导出 `GIT_DIR` 的标准工作区口径」。

## 7. 评审操作合规与残留检查

- 评审分支只多出本报告一个文件；未修改任何被评审业务代码（4 条变异均在测试后还原，`cmp` 字节一致 + sha256 复核 + `git status` 干净）。
- 未执行 `git push`、未建 PR、未 merge、未执行 `git worktree prune`/删 worktree。
- 未读写真实 `%APPDATA%` / 已安装 `Skylight.exe`，未动 `~/.dsh/storages/io-workbench`，未动 `sauger` / `wrasse` / `packaging` 等工作区，未杀/重启 `DeepSeek Harness.exe` 或 Orca。
- 变异备份与探针脚本均在 `/tmp`（`/tmp/userdata-migration.mjs.orig`、`/tmp/review-electron-probe.mjs`、`/tmp/npm-test-review.log`），未入库。
