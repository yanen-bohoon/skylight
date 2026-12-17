# U-批次清理 A —— 存储根迁移与 userData 迁移的非阻塞项 · 自测记录

- 任务卡：批次清理 A（item 88，11 项）
- 分支：`batch-cleanup-data`（从 `main` @ `5f321e2` 切出）
- 基点核对：`git merge-base main HEAD` = `5f321e2e3bf5686b22ca42710ce0f9faa15dc831`
- 环境：WSL2 + Node v24.15.0 + Electron 44.12.2（Windows 版 `electron.exe`，WSL interop 启动）
- 全量基线（`main` @ `5f321e2`）：**1713 总 / 1696 过 / 7 红 / 10 跳过**；7 红 = ensure-electron 4、host-composition 2、intermittent-tools 1
- 未读写真实 `~/.dsh`、`%LOCALAPPDATA%\skylight`、`%APPDATA%\Skylight`、已安装 `Skylight.exe`；未动 `wrasse` / `packaging`

## 1. 逐项完成情况（11/11）

### A1 存储根迁移（`app/migrate.mjs`、`test/storage-root-migration.test.mjs`）

#### N-1r 单侧 `disabled` 仍写全局完成标记 → ✅ 已修
- 问题：`migrateSsh:false` 时 logs 迁移成功就写整体标记；后续默认启动 `skipped:true`，`legacyRoot/ssh` 永远不再迁。
- 改法：`app/migrate.mjs:932-941` 新增 `disabled` 判定，任一侧 `disabled` 时不写整体完成标记（标记格式不变，旧标记兼容）；`migrateStorageRoot` 头注释同步说明。
- 测试：`test/storage-root-migration.test.mjs` 新增「a disabled side never gets a global completion marker…」，两向循环（只迁 logs / 只迁 ssh）：首轮 `disabled` 侧不写标记、旧源不动；第二轮默认启动补迁该侧、已迁侧 `absent`（不重复迁移、不告警），最终数据完整。

#### N-2r 祖先目录被保守判 `overlap` → ✅ 已修（选方案 ①）
- 问题：根级包含判断双向保守，`SKYLIGHT_HOME=$HOME` 每次启动告警、不迁移。
- 改法：`app/migrate.mjs:875-881` 根级只拒绝「新根落在旧根内部」；祖先方向交给 `migrateStorageDirectory` 的逐目录 realpath 双向包含判断（`app/migrate.mjs:598-602`）兜底，目标与旧源子目录实际重叠才判 `overlap`。理由：固定旧根 `~/.dsh/storages/io-workbench` 与目标目录 `$HOME/{ssh,logs}` 不重叠时，祖先根本身不构成覆盖/删除风险；真正危险的是目标目录包含或等于旧源目录，逐目录判断更精确。
- 测试：新增「an ancestor storage root that does not overlap the legacy subdirectories migrates normally」（`SKYLIGHT_HOME=$HOME` → 两侧 `renamed`、零告警、标记写入）；新增「an ancestor root whose target actually overlaps the legacy tree is still rejected」（`newRoot/ssh` symlink 指回旧根 → ssh `overlap` 不迁不删，logs 照常迁移，不写标记）；原「嵌套/包含」用例改为只保留「新根落在旧根内部」两条 + symlink 指向旧源子目录。
- 记录说明：这是有意的行为收窄，README 未改（B 卡范围）。

#### N-6r 测试判别力缺口 → ✅ 已补齐
- 问题：去掉 copy 锁的变异现有用例不红；缺 stale 锁/所有权/超时、`readdir` 不可读、`migrateSsh/migrateLogs` 禁用后的标记语义用例。
- 改法：无代码改动（测试补齐），配合 N-7 的锁记录格式。
- 测试（新增 7 条）：
  - 「the migration lock keeps a second process out of copy while it is held」：A 持锁阻塞在 `cp`，B 进入锁等待（第 3 次轮询信号）前断言 `B 的 cp 调用数 === 0`，并检查锁记录 `pid/token`；M1 变异（去掉锁）该用例红。
  - 「a lock left by a dead process is cleaned immediately」：死 pid 锁 mtime 是新的，立即被清理并完成迁移（<2s）。
  - 「a corrupt lock only goes stale by mtime」：损坏锁 + 60s 前 mtime → 清理后迁移。
  - 「a live holder is never stolen, even when its lock mtime is older than 30s」：活 pid + 60s 旧 mtime → 等待到上限、不抢锁（钉住「copy 超过 30s 不被抢锁」）。
  - 「waiting on a live lock holder times out…」：活 pid 锁 + `lockWaitMs:120` → 两侧 `failed`、各 1 条超时告警、旧源不动、不写标记、活锁不删。
  - 「lock release never deletes a lock taken over by another owner」：copy 期间锁被替换 token，释放后锁仍在且内容为接管者记录。
  - 「unreadable legacy or target directories…」：旧源 `readdir` EACCES → `failed`（告警含 `不可读`/`unreadable`）；目标 `readdir` EACCES → `failed`（告警含 `不可用`/`unreadable`），均不写标记。
  - 禁用标记语义用例即 N-1r 的两向用例。

#### N-7 锁的 stale/所有权/崩溃问题 → ✅ 已修
- 问题：仅按 mtime >30s 判 stale，长 copy 会被抢锁；释放不校验 owner，可能删掉新持有者的锁；崩溃锁要干等 30s。
- 改法（`app/migrate.mjs:482-566`）：
  - 锁记录写 `{ pid, token, startedAt }`，token 每次获取唯一；
  - stale 判定改为「持锁进程是否存活」（`isProcessAlive`，`EPERM` 按存活处理）：活着的持有者 copy 再久也不被抢；死锁（pid 不存在）立即清理，不等 30s；
  - 仅当锁记录缺失 pid/损坏的旧格式才退回 mtime 30s（`STORAGE_LOCK_STALE_MS` 注释说明）；
  - 释放时重读锁记录，只有 `token` 属于自己才删除；锁已被接管/清理则不动。
- 测试：见 N-6r 的死锁、损坏锁、活锁旧 mtime、超时、所有权 5 条；M1 变异证明「持锁期间第二进程不得进入 copy」有判别力。

#### N-8 promote 后、删旧源前的窗口误报 `conflict` → ✅ 已修
- 问题：A promote 完成、尚未 `rm(legacyDir)` 时启动 B，B 看到目标有数据 + 旧源有数据即告警冲突（probe10 复现）。
- 改法（`app/migrate.mjs:609-632`）：三条「两侧都有数据」预锁判定（目标已有数据、空目录清不掉后目标出现数据、rename 失败后目标已有数据）统一走 `settleBothSidesHaveData()`：先查有效标记；没有标记但迁移锁存在时，等锁（遵守 `lockWaitMs` 上限）后重查——旧源已消失按 `completed-by-other` 收尾，仍是有数据才报 `conflict`；等锁超时按 `failed`（不写标记，下次重试）。没有锁时维持原冲突语义（不额外等待/建锁）。
- 测试：新增「the promote→delete window ends as completed-by-other, not a false conflict」：A 阻塞在 `rm(legacy ssh)`（已 promote、持锁），B 启动→进入锁等待→放行 A→B `ssh: completed-by-other`、零告警。M3 变异（直接判冲突）该用例红。

### A2 userData 迁移（`shell/userdata-migration.mjs`、`test/skylight-migration.test.mjs`、`test/userdata-migration-electron.test.mjs`）

#### N-1 真实 Electron 测试缺「目标已有真实新数据」场景 → ✅ 已修
- 问题：真实 Electron 只有「缓存空壳」与「目标不存在」两场景，删掉真实数据保护的 M2 变异在真实 Electron 下仍绿。
- 改法：无产品代码改动（已有行为正确）；`test/userdata-migration-electron.test.mjs` 的 fixture 支持自定义 marker 文件名。
- 测试：新增第三个真实 Electron 场景「目标已有真实新数据时跳过迁移、只告警一次且两份数据都保留」：目标预置真实 `Local Storage/leveldb/000003.ldb` + `Preferences`，断言 `warnings` 恰 1 条、目标 marker/偏好原样、`dsh-pane` 与其旧数据都在、无备份残渣。实测 3/3 真实 Electron 用例通过。

#### N-2 合并预检不可达 + `collided → skipped-new-exists` 分支无测试 → ✅ 已修
- 问题：`mergeIntoShell` 的整批同名预检在目标全白名单前提下恒为 false（死代码）；逐项 `exists` 冲突分支无覆盖。
- 改法：`shell/userdata-migration.mjs:164-169` 删除死预检并留注释说明真正生效的是逐项 `exists` 复查。
- 测试：新增「an entry appearing between the pre-check and the move is a collision, not an overwrite」：注入 `stat` 让第二项目标在预检后出现，断言 `skipped-new-exists`、恰 1 条告警、新数据不被覆盖、已搬条目回滚、旧目录完整。

#### N-3 备份残留无清扫 → ✅ 已修
- 问题：恢复失败/删备份失败会留下 `.Skylight.migration-backup-<pid>-<ts>-dir`，无启动清扫。
- 改法：`shell/userdata-migration.mjs:247-272` 启动时 best-effort 清理匹配 `^\.<newName>\.migration-backup-\d+-\d+-dir$` 的残留；只删除「纯白名单空壳/缓存」的备份（`isShell` 复核），其它一律不动；清理失败静默留给下次。
- 测试：新增「a backup left by a failed restore is swept on the next start」：注入 rename 让恢复失败留下残留 → 断言残留存在；第二次启动自动清掉并以整目录迁移成功，无残渣、零告警。

#### N-4 `rm(legacy)` 前确认非原子 → ✅ 已修
- 问题：合并与 `cleanupLegacyShell` 删除旧目录前依据的是旧清单，TOCTOU 形状；期间旧目录被写入真实条目会被连带删除。
- 改法：`shell/userdata-migration.mjs:196-203` 合并完、`rm` 前重新 `readdir(legacy)`，出现白名单外条目就放弃删除并返回 `moved`（残渣留给下次启动再判）；`shell/userdata-migration.mjs:240-248` `cleanupLegacyShell` 同口径（删前再列一次，非白名单就返回 false）。
- 测试：新增「a new entry appearing in the legacy dir before delete aborts cleanup」（注入第二次 `readdir(legacy)` 返回新条目 → `rm` 未调用、状态 `moved`、真实条目已搬进目标、残渣保留）与「legacy shell cleanup re-checks entries before deleting」（注入第二次 readdir → 不删、告警 1 条、目标真实数据原样）。M5 变异（删掉删前复查）前者红。

#### N-5 `ENOTEMPTY` 重试收益低 → ✅ 已修（收窄重试集合）
- 问题：`ENOTEMPTY` 是确定性冲突，140ms 内不会自愈，重试只推迟合并回退。
- 改法：`shell/userdata-migration.mjs:36-42` `TRANSIENT_RENAME_CODES` 收窄为 `EPERM/EBUSY`，注释说明 `ENOTEMPTY` 直接交合并/失败路径。
- 测试：新增「ENOTEMPTY is a definite conflict, not retried as transient」：整目录 rename 抛 `ENOTEMPTY` → 只调用 1 次、立即走合并成功（`moved`）、耗时 <500ms。既有 EPERM 8 次重试用例不变且通过。

#### N-6 失败计数口径 → ✅ 已修（仅文档）
- 改法：`deliverables/U-修复Skylight首次启动userData迁移-自测记录.md` §4 表格下新增脚注：13 条是未导出 `GIT_DIR` 口径（含 3 条 encoding 假红），10 条是导出 `GIT_DIR`/`GIT_WORK_TREE` 后的标准工作区口径，与 README 一致。README 未改（B 卡范围）。

## 2. 变异红证（5 组，全部「变异红 → 恢复绿」，恢复后 `cmp`/`sha256sum` 字节一致）

| # | 变异 | 命中用例与结果 |
|---|---|---|
| M1 | `acquireStorageMigrationLock` 直接 `return async () => {}`（去掉互斥锁） | `concurrency: the migration lock keeps a second process out of copy while it is held` → 🔴 `AssertionError: A 持锁期间 B 进入了 copy` |
| M2 | 标记条件去掉 `!disabled`（恢复旧行为） | `migration: a disabled side never gets a global completion marker…` → 🔴 `AssertionError: ssh: 单侧 disabled 不写整体标记` |
| M3 | `settleBothSidesHaveData` 直接 `report + conflict`（去掉 N-8 等待/重查） | `concurrency: the promote→delete window ends as completed-by-other…` → 🔴 `AssertionError: B 没等迁移锁就结束（窗口内会误报冲突）` |
| M4 | userData `if (!shell)` → `if (!shell && false)`（去掉真实新数据保护） | `userData migration: real new user data is never overwritten and skip is recorded` → 🔴 状态/内容断言失败 |
| M5 | 删除合并路径 `rm(legacy)` 前的重新 `readdir` 复查 | `userData migration: a new entry appearing in the legacy dir before delete aborts cleanup` → 🔴 `AssertionError: 发现白名单外新条目后放弃删除` |

恢复方式：变异前把两个源文件备份到 `/tmp/migrate.mjs.orig`、`/tmp/userdata-migration.mjs.orig`；每轮变异后 `cp` 还原并用 `cmp` + `sha256sum` 复核（`4a85d70a…` / `04bb0b5e…`）。

## 3. 全量 `npm test` 与基线对账（首轮提交 `dba8d99`）

- 命令：`export GIT_DIR=<主仓>/.git/worktrees/shag GIT_WORK_TREE=<worktree>; npm test`（即 `node --test --test-isolation=none "test/*.test.mjs"`）
- 首轮结果：**tests 1730 / pass 1713 / fail 7 / skipped 10**，`duration_ms 338652`（WSL2，另有 B 卡全量在并行跑）；返工第 1 轮重跑结果见 §6.3。
- 口径说明：新记录文件在跑最终全量前已 `git add`，encoding 守卫按 `git ls-files` 覆盖到它并通过。

| 口径 | 基线 main `5f321e2` | 本卡后 | 差 |
|---|---|---|---|
| tests | 1713 | 1730 | +17（新增测试） |
| pass | 1696 | 1713 | +17 |
| fail | 7 | 7 | 0（同一批环境项） |
| skipped | 10 | 10 | 0 |

- 7 红逐条与基线一致，无新增红：ensure-electron 4 条；host-composition 2 条；intermittent-tools 1 条（`serial_session open forwards presence options and permits an intermittent open without portPath`）。
- 新增测试落位：`test/storage-root-migration.test.mjs` 35 → **46**（+11）、`test/skylight-migration.test.mjs` 29 → **34**（+5）、`test/userdata-migration-electron.test.mjs` 2 → **3**（+1，真实 Electron 3/3 通过）。
- 预跑（`1729 / 1712 / 7 / 10`）与最终跑差 1 条，即最后补的 `concurrency: a live holder is never stolen, even when its lock mtime is older than 30s`；该预跑同时确认红名单未变。
- 已知 flake `test/client.test.mjs:727`、`test/shell-mount.test.mjs:124` 本次未红，不做单独复跑。

## 4. 变更文件

| 文件 | 变化 |
|---|---|
| `app/migrate.mjs` | +96 / −22 |
| `shell/userdata-migration.mjs` | +37 / −8 |
| `test/storage-root-migration.test.mjs` | +487 / −2（新增 11 条） |
| `test/skylight-migration.test.mjs` | +209 / −1（新增 5 条） |
| `test/userdata-migration-electron.test.mjs` | +35 / −4（新增 1 条 + fixture 支持自定义 marker 文件名） |
| `deliverables/U-批次清理-数据与迁移-自测记录.md` | 新增（本记录） |
| `deliverables/U-修复Skylight首次启动userData迁移-自测记录.md` | +2（§4 失败计数口径脚注） |

## 5. 遗留与说明

- 本卡 11 项全部「已修」：其中 N-2r 选了方案 ① 并在上面写明取舍，N-6 仅改文档脚注（按要求不动 README）。无静默略过、无转出项。
- 锁的 stale 判定采用「pid 存活」而非「心跳刷新 mtime」：活着的持有者 copy 再久也不会被抢锁，语义上覆盖了心跳方案；只有锁记录损坏/无 pid 的旧格式才用 mtime 30s 兜底。
- `settleBothSidesHaveData` 在「锁存在且被活进程持有」时最多等待 `STORAGE_LOCK_WAIT_MS`（默认 10s，可用 `lockWaitMs` 注入缩短）；这是 N-8 用等待换准确判定的有意代价。
- 已知 flake `test/client.test.mjs:727`、`test/shell-mount.test.mjs:124` 本次未出现单独处理。

## 6. 返工第 1 轮（评审 `review-batch-data` @ `863e980`：阻断 B1~B3、非阻断 N1~N6）

### 6.1 阻断项

#### B1 真实 Electron 第三场景对「真实数据保护被删」无判别力 → ✅ 已修
- 问题：原第三场景用 `--user-data-dir=目标` 让 Chromium 占住目标，整目录 rename 被迫走合并回退；旧目录与目标顶层同名（`Local Storage`/`Preferences`），逐项碰撞分支的状态/告警/数据与「真数据跳过」完全相同，删 `if (!shell)`（M7a）或再删 mergeIntoShell 守卫（M7b）时真实 Electron 仍 3/3 绿。
- 改法（`test/userdata-migration-electron.test.mjs`）：
  - 第三场景把 Chromium 的 userData 固定到独立临时 profile（`--user-data-dir` + fixture 新增 `userDataOverride` → `app.setPath('userData', chromiumProfile)`），迁移目标目录不再被 Electron 占用，正常实现必然走 `if (!shell)` 真数据跳过分支；
  - 旧目录真实数据改为目标中不存在的顶层条目 `LegacyOnly/leveldb/000001.ldb`：外层保护被删时整目录换名会把旧数据换进目标（新数据随备份一起删除），破坏结果不再与「同名碰撞跳过」同形，断言必红；Chromium profile 独立于目标，正常实现必然走 `if (!shell)` 分支，M7b 只作为 M7a+M7b 叠加复核（本场景不经过合并回退）；
  - fixture 的 marker 一律从迁移目标读，与 Chromium userData 放哪解耦。
- 变异红证（独立复跑，变异后恢复 sha256 见 6.4）：
  - **M7a**（`if (!shell)` → `if (!shell && false)`）：`node --test --test-isolation=none test/userdata-migration-electron.test.mjs` → **tests 3 / pass 2 / fail 1**；红：`real Electron: 目标已有真实新数据时跳过迁移、只告警一次且两份数据都保留`，`AssertionError: 真实新数据只告警一次`。
  - **M7a+M7b**（再删 `if (!isShellEntries(currentEntries))` 合并守卫）：同文件 → **tests 3 / pass 2 / fail 1**，同一用例同一断言红。
  - 恢复后 3/3 绿。

#### B2 备份残留清扫「不误删真实数据」无判别用例 → ✅ 已修
- 改法（测试，`test/skylight-migration.test.mjs`）：
  - `backup sweep never deletes a residue that holds real data`：匹配前缀的纯缓存残留被清；含 `Local Storage`/`Preferences` 的同名残留原样保留；无前导点、pid 非数字的名字不动。
  - `backup sweep failures never block the migration`：注入 `rm` 对残留抛 `EBUSY`、注入 `readdir(appData)` 抛 `EACCES` → 迁移仍 `moved`、零告警、目标数据完整。
- 变异红证：**M6**（删 `if (!(await isShell(target))) continue;`）→ `test/skylight-migration.test.mjs` **tests 36 / pass 35 / fail 1**；红：`backup sweep never deletes a residue that holds real data`，`Error: ENOENT … .Skylight.migration-backup-333-444-dir/Local Storage/leveldb/000005.ldb`（含真实数据的同名残留被删）。恢复后 36/36 绿。

#### B3 `cleanupLegacyShell` 删前复查用例把断言抛进生产 `catch` → ✅ 已修
- 问题：原用例在注入的 `rm` 里 `assert.notEqual`，`AssertionError` 被生产 `try/catch` 吞成“删除失败”，删掉复查行后用例仍绿。
- 改法：注入 `rm` 只计数并继续真正 `rm`，`legacyRmCalls === 0` 断言放到调用返回之后。
- 变异红证：**M5**（删 `if (!isShellEntries(await readdir(legacy))) return false;`）→ `test/skylight-migration.test.mjs` **tests 36 / pass 35 / fail 1**；红：`legacy shell cleanup re-checks entries before deleting`，`AssertionError: 目标真实数据保留，旧目录残渣保留`。恢复后 36/36 绿。

### 6.2 非阻断项处理

| 编号 | 处理方式 | 证据 |
|---|---|---|
| N1 心跳 | **以 pid 存活判定为等价实现并写清**（不实现字面心跳）：活着的持锁者 mtime 再旧也不被抢（copy >30s 安全）；进程死了立即可清，比心跳更早。pid 复用/僵尸边界：无关进程复用 pid 或持锁者成僵尸时按“活着”处理，等待方到 `waitMs` 上限后跳过本次迁移（旧源不动、不写标记、下次重试），不破坏数据。 | `app/migrate.mjs` 的 `acquireStorageMigrationLock` 头注释；`waiting on a live lock holder times out...` 用例用本进程 pid（非持锁者）模拟 pid 复用，断言超时跳过、旧源不动、活锁不删 |
| N2 dead 锁清理 rm 未捕获 | 死锁清理统一走 `retireStaleStorageLock`：rename 退役失败（如目录 EACCES）时报告并返回 `null`（调用侧 `failed`），不再抛出；mtime 分支的 stat/清理错误同口径报告并 `failed`。 | 新增 `failing to clean a dead lock reports failed instead of throwing`：`chmod 0555` + 死 pid 锁 → `ssh/logs: failed`、warning 含“清理失效迁移锁失败”与 `EACCES`、旧源不动、不写标记 |
| N3 祖先夹具名实不符 | 夹具改为真正祖先：`SKYLIGHT_HOME=$HOME`（`legacyRoot` 在 `$HOME` 内），并在 `$HOME/ssh` 建 symlink 指回旧根；断言 `result.newRoot === home`。 | `test/storage-root-migration.test.mjs` 同名用例改写，48/48 通过 |
| N4 复查与 rm 非原子 | 接受为已知余量；合并路径注释与本节记录写明“彻底关闭需先 rename 退役再核验删除”。 | `shell/userdata-migration.mjs` 合并路径注释 |
| N5 README 状态行滞后 | 本卡不改 README（B 卡负责）；README 的 1715/10 与当前基线 1713/7 有滞后，由协调者合并后统一处理。 | `git diff 5f321e2 HEAD -- README.md` 为空 |
| N6 dead-pid 锁多等待者竞争 | 清理改为“原子 rename 退役 + 身份核对”：先 stat 取身份、再读记录（反过来会留下“读到旧死锁、却拿到替换者新锁身份”的误删窗口），然后 rename 到本进程独占名，核对移走的确实是判定 stale 的那份（inode/dev/size/mtime 指纹，token 兜底）；身份不符则用 `link` 放回原位（原位已占则 EEXIST，不覆盖），绝不误删活锁。两个等待者同时清理时只有一个 rename 成功，其余 ENOENT 后重试。 | 新增 `a dead lock is cleaned once by two waiters starting together`：两个并发 `migrateStorageRoot`（跨盘 copy 路径）→ 零告警、数据完整、无 staging/`.stale-` 残渣、锁已释放；连跑 8 次稳定 |

### 6.3 返工后测试数与全量

- 新增声明测试：`test/storage-root-migration.test.mjs` 46 → **48**（+2：N2 清理失败、N6 并发死锁）；`test/skylight-migration.test.mjs` 34 → **36**（+2：B2 两条）；`test/userdata-migration-electron.test.mjs` 3 条（第三场景改写，数量不变）。本轮 +4。
- 全量（返工后重跑，命令同 §3）：**tests 1734 / pass 1717 / fail 7 / skipped 10**，`duration_ms 292326.903701`。7 红名单与基线完全一致：ensure-electron 4、host-composition 2、intermittent-tools 1，无新增红。

| 口径 | 首轮 `dba8d99` | 返工第 1 轮 | 差 | 相对 main `5f321e2` 累计 |
|---|---|---|---|---|
| tests | 1730 | 1734 | +4（本轮新增） | +21 |
| pass | 1713 | 1717 | +4 | +21 |
| fail | 7 | 7 | 0（同一批环境项） | 0 |
| skipped | 10 | 10 | 0 | 0 |

### 6.4 返工变异恢复核对

- 变异前备份：`/tmp/migrate.mjs.rework.orig`（sha256 `3de39639…`）、`/tmp/userdata-migration.mjs.rework.orig`（sha256 `2061b8da…`）。
- M7a、M7a+M7b、M6、M5 四组变异均只改 `shell/userdata-migration.mjs` 的临时副本；每组后 `cp` 还原并 `cmp` 字节一致，最终 sha256 与备份一致；恢复后三文件 **87/87** 通过（storage 48 + skylight 36 + electron 3）。
- `app/migrate.mjs` 本轮未做变异（N2/N6 为健壮性改动）；续跑时把死锁判定的「读记录 → stat」顺序改为「stat → 读记录」，关闭“读到旧死锁却拿到替换者身份”的误删窗口，文件 sha256 与备份 `3de39639…` 一致。
