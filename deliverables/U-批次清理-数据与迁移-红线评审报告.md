# U-批次清理 A（存储根 / userData 迁移非阻塞项，item 88）红线评审报告

> 返工第 1 轮复核（对象 `509e037`，2026-12-17）：B1~B3 已修复；最终结论见文末「返工第 1 轮复核」，**🟢 通过（阻断 0，剩余非阻断 4 项）**。

- 评审对象：`batch-cleanup-data` @ `dba8d99`（`fix(migrate): 收口存储根与 userData 迁移的非阻塞项（批次清理 A）`）
- 基点（实测 `git merge-base main batch-cleanup-data`）：`5f321e2e3bf5686b22ca42710ce0f9faa15dc831`（`main` @ `5f321e2`）
- 评审分支：`review-batch-data`，自 `main` @ `5f321e2` 检出，只新增本报告
- 评审工作区：`/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/review-batch-data`（Windows Orca worktree 的 `.git` 指向 Windows gitdir，WSL git 直接打开报 `not a git repository`；按卡片允许方式在 WSL 侧 `git worktree add` 自建路径；测试与变异另用临时 detached worktree `review-batch-data-test` / `review-batch-data-mut`，未改 `shag` 工作区）
- 环境：WSL2 + Node v24.15.0 + Electron 44.12.2（Windows `electron.exe`，WSL interop）
- 方法：逐文件读 diff/全文 + 独立场景脚本（含真实子进程持锁与 SIGKILL 崩溃）+ 16 组独立变异（改坏 → 跑对应生产测试 → `git checkout` 恢复 → sha256 核对；最终统一复跑 83/83 绿）+ 独立全量 `npm test`
- 铁律：未改业务代码（变异均在临时 worktree 且已恢复；两生产文件 sha256 与 `shag` 一致：`app/migrate.mjs` `4a85d70a…`，`shell/userdata-migration.mjs` `04bb0b5e…`）；未 `push`/建 PR；未碰 `wrasse`/`packaging`；未动真实 `%APPDATA%\Skylight` / `%LOCALAPPDATA%\skylight` / `~/.dsh`；`package.json` 仍 `0.4.0`；`README.md` 未改；所有变更文件（含新增自测记录）无 CR（LF）

## 结论

🔴 **不通过：阻断 3 项（B1~B3），非阻断 6 项（N1~N6）。**

生产实现总体成立：存储根 5 项（N-1r / N-2r / N-6r / N-7 / N-8）与 userData 的 N-2 / N-4 / N-5 / N-6 逐项复核通过；独立场景（真实子进程持锁超 stale 阈值、真实 SIGKILL 留锁、备份清扫安全、v1 标记、祖先根）全部通过；独立全量 **1730 / 1713 / 7 / 10**，delta **+17** 逐项复算一致；7 红逐条核对仍是 ensure-electron 4、host-composition 2、intermittent-tools 1。

但「**数据安全实现错了，哪条用例会红？**」有三处答案不成立，且都在本卡新增的测试里：

- **B1（N-1）**：新增的真实 Electron 第三场景拦不住「真实数据保护被删」变异。独立把 `shell/userdata-migration.mjs:333` 的 `if (!shell)` 改恒假（上轮评审 N-1 的 M2 原变异）后，`test/userdata-migration-electron.test.mjs` 仍 **3/3 全绿**（只有 `skylight-migration.test.mjs` 单测红 6 条）；再把 `shell/userdata-migration.mjs:155` 的 `mergeIntoShell` 真数据守卫也改恒假，真实 Electron 仍 **3/3 绿**。原因：第三场景用 `--user-data-dir=目标` 让 Chromium 占住目标，整目录 rename 被迫走合并回退，而目标与旧目录顶层同名（`Local Storage`/`Preferences`），逐项 `exists` 碰撞分支给出与「真数据跳过」完全相同的状态、告警与数据，断言无法区分。
- **B2（N-3）**：备份残留清扫的「只清确认过的缓存/空壳、不误删真实数据」无任何判别用例。删掉 `shell/userdata-migration.mjs:265` 的 `if (!(await isShell(target))) continue;` 后，`test/skylight-migration.test.mjs` **34/34 全绿**；同名备份里若有真实数据会被直接删除。现有唯一新用例只覆盖「纯缓存残留被清」，前缀不匹配不误删、清扫失败不阻断也无固化用例。
- **B3（N-4）**：`cleanupLegacyShell` 的删前复查用例无效。删掉 `shell/userdata-migration.mjs:243` 的 `if (!isShellEntries(await readdir(legacy))) return false;` 后，`test/skylight-migration.test.mjs` **34/34 全绿**；原因是 `test/skylight-migration.test.mjs:906-910` 在注入的 `rm` 里用 `assert.notEqual` 抛错，而生产 `cleanupLegacyShell` 的 `try/catch`（`:240-248`）把错误吞掉并返回 false，测试随后观察到的状态与正常拒绝删除完全相同。

**需返工的点**：为 B1/B2/B3 补上真正有判别力的用例（具体修法见各阻断项），返工后重跑对应变异必须红、恢复后绿。生产逻辑本身未发现丢数据缺陷（B1 的三种保护叠加下行为仍安全，但「保护被删」时测试不会红，按卡片红线 6/13 判阻断）；其余 6 条为偏差/健壮性/文档类非阻断项。

## 阻断项（可复现证据）

### B1 真实 Electron 第三场景对「真实数据保护被删」变异无判别力

- 相关实现：`shell/userdata-migration.mjs:333`（外层真数据跳过）、`:155`（合并回退里的真数据跳过）、`:177`（逐项 `exists` 碰撞保护）。
- 相关测试：`test/userdata-migration-electron.test.mjs:207-234`（新增第三场景）、`test/skylight-migration.test.mjs:356-377`（单测真数据跳过）。

**独立变异 M7a**（与上轮评审 N-1 的 M2 同形）：

```diff
--- a/shell/userdata-migration.mjs
+++ b/shell/userdata-migration.mjs
@@ -333,7 +333,7 @@
-  if (!shell) {
+  if (!shell && false) { // M7a
```

结果（在临时变异 worktree 上跑生产测试）：

- `node --test --test-isolation=none test/skylight-migration.test.mjs` → **28 pass / 6 fail**（红：`skips when new directory already exists`、`real new user data is never overwritten...`、`mixed cache and user data target...`、`target lock/unknown file...`、`locked shell cleanup failure...`、`legacy shell cleanup re-checks...`）
- `node --test --test-isolation=none test/userdata-migration-electron.test.mjs` → **tests 3 / pass 3 / fail 0**（第三场景 `目标已有真实新数据…` **仍绿**）

**独立变异 M7b**（M7a 基础上再把 `:155` 守卫改恒假）：

```diff
-    if (!isShellEntries(currentEntries)) {
+    if (false) { // M7b
```

- 真实 Electron 仍是 **3/3 全绿**。

**独立变异 M7c**（再把 `:177` 的逐项碰撞检查改恒假，相当于把三层真数据保护全删）：

- 真实 Electron **2 pass / 1 fail**，第三场景才红：`warnings[0]` 变成 `[shell] userData 目录迁移失败（EPERM），继续启动`，不匹配 `/已存在且含用户数据/`。

**机制**：第三场景传 `userDataDir: target, pinUserData: false`，Electron 运行中占住 `Skylight` 目标目录，`shell/userdata-migration.mjs:213` 的 `rename(current, backup)` 8 次 EPERM 后回退 `mergeIntoShell`；`:155` 守卫把真实数据拦住。即使同时删掉 `:333` 和 `:155`，因为目标与旧 `dsh-pane` 顶层条目同名，`:177` 的 `if (await exists(destination))` 立即 `collided → reportSkipReal`，输出与正常跳过逐字段相同（状态 `skipped-new-exists`、恰 1 条同一文案告警、目标/旧目录数据原样），所有断言仍通过。因此第三场景实际上只验证了「碰撞回退与真数据跳过在真实 Electron 下输出相同」，并没有钉住真数据保护分支。

**修复方向（任一）**：
1. 第三场景改成与第二场景相同的隔离方式（`userDataDir` 用单独的临时 Chromium profile，`pinUserData: true`），让目标目录不被 Chromium 占用，走 `if (!shell)` 分支，M7a 才会变红；或
2. 让旧目录包含一个目标里不存在的顶层真实条目（如 `LegacyOnly/…`），这样删掉 `:333`+`:155` 时合并会把该条目搬进目标或删除旧目录，断言会失败；并在卡面/注释说明要覆盖哪一层保护。
3. 无论选哪种，独立变异 M7a（以及删两层守卫）必须让真实 Electron 用例红。

**「数据安全实现错了，哪条用例会红？」**：删 `if (!shell)` 或同时删 `:155` 守卫——**当前无真实 Electron 用例会红**（仅单测红）；删到 `:177` 才红。

### B2 备份残留清扫的「不误删真实数据」守卫无判别用例

- 实现：`shell/userdata-migration.mjs:250-272`，关键守卫 `:265`：`if (!(await isShell(target))) continue;`。
- 现有用例：`test/skylight-migration.test.mjs:792-834` 仅构造一个只含 `ShaderCache` 的残留备份，验证恢复失败残留能被下一次启动清掉并正常迁移；没有构造过「匹配前缀但含真实数据」的备份残留。

**独立变异 M6**：删掉 `:265` 的 `isShell` 守卫（对任何匹配 `^\.Skylight\.migration-backup-\d+-\d+-dir$` 的条目直接 `rm`）：

```diff
@@ shell/userdata-migration.mjs
-        if (!(await isShell(target))) continue; // 不是纯缓存就不动，宁可留下残渣。
+        // M6: removed isShell guard
```

- `node --test --test-isolation=none test/skylight-migration.test.mjs` → **tests 34 / pass 34 / fail 0**。
- 无任何其它测试文件创建 `.Skylight.migration-backup-*` 残渣（全仓 grep 仅此一例），因此该变异在全量下也不会被抓住。

**独立脚本验证当前实现本身是正确的（S6）**：临时目录里同时放：

- `.Skylight.migration-backup-111-222-dir/ShaderCache/index`（纯缓存）→ 被清掉；
- `.Skylight.migration-backup-333-444-dir/Local Storage/leveldb/000005.ldb`（真实数据）→ **保留**，文件原样；
- `Skylight.migration-backup-111-222-dir`（少前导点）、`.Skylight.migration-backup-abc-dir`（非数字）→ **保留**；
- 注入 `rm` 对残留抛 `EBUSY`、注入 `readdir(appData)` 抛 `EACCES` → 迁移仍返回 `moved`，零告警，目标数据正确。

所以是「实现正确但测试完全没钉住」，正是卡片 item 13 点名的「备份清扫误删」变异：改坏后没有用例红。

**修复方向**：在 `test/skylight-migration.test.mjs` 增加：① 匹配前缀但含 `Local Storage`/`Preferences` 的残留备份启动后仍在且内容完整（补上 M6 必红）；② 前缀不匹配/非数字 pid 的目录不被清；③ 注入 `rm` 或 `readdir` 失败时清扫失败但不阻断本次迁移（可断言状态 `moved`、告警 0、目标数据齐全）。

### B3 `cleanupLegacyShell` 删前复查用例把断言抛错抛进了生产 `catch`，变异不红

- 实现：`shell/userdata-migration.mjs:239-249`；删前复查在 `:243`。
- 用例：`test/skylight-migration.test.mjs:884-919`。

**独立变异 M5**：删掉 `:243` 的复查行：

```diff
@@ shell/userdata-migration.mjs
-      if (!isShellEntries(await readdir(legacy))) return false;
+      // M5: removed cleanupLegacyShell pre-delete re-read
```

- `node --test --test-isolation=none test/skylight-migration.test.mjs` → **tests 34 / pass 34 / fail 0**（其中 `legacy shell cleanup re-checks entries before deleting` 仍是 ✔，约 13ms）。

**机制**：用例在注入的 `rm` 里写 `assert.notEqual(target, legacy, '不得删除…')`。生产 `cleanupLegacyShell` 的 `try { … await rm(legacy, …); } catch { return false; }` 会把 `AssertionError` 当作删除失败吞掉并返回 false；随后 `migrateUserDataDirectory:335` 走 `reportSkipReal()`，最终状态、1 条告警、旧目录仍在、文件内容都与「复查返回 false」完全一致，测试因此全绿。即 `:243` 的复查即使被删除，该用例也不会红。

对比：合并路径的新用例 `:836-882` 用计数器 `legacyRmCalls` 断言（不在注入函数里 `assert`），删掉 `:200-201` 复查时能红（见 M4）。

**修复方向**：把 `:906-910` 注入的 `rm` 改成「记数 + 继续真正 `rm`」（或仅记数并抛一个普通错误后，在调用返回后用外部计数器断言 `legacyRmCalls === 0`）；删掉 `:243` 时必须红。

## 非阻断项

| 编号 | 项 | 证据与说明 | 建议 |
|---|---|---|---|
| N1 | N-7「等待期间心跳刷新」未实现，改用 pid 存活判定 | 实现 `app/migrate.mjs:512-561` 写 `{pid, token, startedAt}`；stale 按 `isProcessAlive(pid)`（`process.kill(pid,0)`，EPERM 按活着），仅 pid 缺失/损坏锁退回 mtime 30s。无心跳刷新 mtime 的代码。独立场景：S4（真实活子进程 pid + 锁 mtime 回拨 60s，`lockWaitMs:200` → 两侧 `failed`、2 条超时告警、锁 token 仍 `live-A`、旧源不动）；S5（真实子进程持锁卡在 cp 被 SIGKILL，下一次启动 35ms 内清死锁并迁完，无告警）。语义覆盖了「copy 超过 30s 不被抢锁」与「崩溃锁按 pid 存活清理」，自测 §5 已声明取舍；但字面心跳项缺失，且 pid 复用/僵尸进程时活判定会让锁等到超时（未构造复现） | 在自测/注释保留取舍说明；若卡面坚持心跳，可加心跳刷新或明确定义 pid 判定为等价实现；补 pid 复用/僵尸边界说明 |
| N2 | 死锁清理分支 `nodeRm` 未包 `try/catch`，极端权限下 `migrateStorageRoot` 会抛错而非返回 `failed` | 新代码 `app/migrate.mjs:538-543`：`if (!isProcessAlive(record.pid)) { await nodeRm(lockPath, { force: true }); continue; }` 未捕获异常；旧实现把 `nodeRm` 放在 `try` 内（`catch` 吞掉非 ENOENT）。独立探针：`newRoot` 目录 `chmod 0555` + 该死 pid 锁 → `migrateStorageRoot` **抛 `EACCES`**（不再返回 `{ssh:'failed'}` 告警）。生产调用点 `app/main.mjs:604-609` 有 `try/catch`，启动不影响；但与 `migrateStorageRoot` 头注释「只告警，绝不抛给启动流程」及旧健壮性有回退 | 把 pid 分支的 `nodeRm` 包 `try/catch`（与 mtime 分支同口径），失败时报告并返回 `failed` |
| N3 | 「an ancestor root whose target actually overlaps…」用例夹具并不是祖先根 | `test/storage-root-migration.test.mjs:858-890` 里 `newRoot = join(root, 'sky')`，与 `legacyRoot = join(root, 'home', '.dsh', ...)` 是兄弟目录，不是祖先；实际命中的是逐目录 symlink 重叠判断。独立用真正的祖先根构造：`SKYLIGHT_HOME=$HOME` 且 `$HOME/ssh → legacyRoot` → `ssh:'overlap'`、`logs:'renamed'`、`markerWritten:false`，旧 ssh 数据不动、logs 正常迁，符合预期；`newRoot=legacyRoot/nested-root` → 两侧 `overlap`；`newRoot=dirname(legacyRoot)` → 两侧 `renamed` 且零告警 | 夹具改为 `SKYLIGHT_HOME=home` 或 `dirname(legacyRoot)` 并在 `home/ssh` 建 symlink，名实一致 |
| N4 | N-4 第二次 `readdir` 与 `rm` 之间仍有非原子窗口 | 合并路径 `:197-203` 与 `cleanupLegacyShell` `:240-244` 都是「复查白名单 → `rm`」，复查与删除之间仍可插入新条目（比原来「用旧清单」收窄了很多，属卡片要求的方案）；未做原子换名/逐项删 | 接受为已知余量，后续如需彻底关闭可将旧目录先 rename 到一次性名字再核验删除 |
| N5 | README 状态行与当前实测基线不一致（既有文档滞后，本卡未改） | README 未被改（`git diff 5f321e2 dba8d99 -- README.md` 为空）；新增脚注写明旧记录 13（未导出 `GIT_DIR`，含 3 条 encoding 假红）与 10（导出后）口径一致。当前分支独立全量实测基线口径为 **7** 红（1713 条基线，3 条历史项已在后续提交修复），README `v0.4.0` 行仍写 1715 条 / 10 条失败。脚注针对旧记录历史口径成立，但「与 README 一致」在当前数字上已有滞后 | B 卡/后续同步 README 状态行；本卡不动 README 符合 N-6 要求 |
| N6 | N-7 stale 锁清理存在同一 dead-pid 锁多等待者竞争的理论窗口 | `app/migrate.mjs:538-542` 两名等待者同时读到死 pid 时都会 `rm(lockPath)`；若 B 先 rm 并成功 `wx` 建新锁、C 的 rm 随后执行，可能误删 B 的新锁，短暂出现双持有（代码审阅观察，未构造稳定复现；即使发生，promote 冲突检查与 staging 保护下未发现丢数据路径） | 清理 dead 锁时校验记录/文件身份或改用 rename 退役后再删；补并发死锁启动用例 |

## 逐项红线核对（11 项）

| # | 项 | 核对证据（代码/测试/独立验证） | 结论 |
|---|---|---|---|
| 1 | A1 N-1r 标记按侧 | `app/migrate.mjs:932,940` 任一 `disabled` 不写整体标记；测试 `test/storage-root-migration.test.mjs:1314-1364` 两向循环（只迁 ssh / 只迁 logs）：首轮 disabled 侧旧源不动、`markerWritten:false`、无标记文件；第二轮默认启动补迁、已迁侧 `absent`、无告警、最终标记写入且数据完整。独立 S3 复现同一输出；旧 v1 标记兼容：预置 `{version:1,doneAt,ssh,logs}` 后 `skipped:true`、零告警（独立脚本 + 既有损坏/错误版本用例）。变异 M3（去掉 `!disabled`）红 1 条 | ✅ |
| 2 | A1 N-2r 祖先重叠 | `app/migrate.mjs:875-891` 根级只拒 `newRoot` 在旧根内；`:594-601` 逐目录 realpath 双向包含兜底。测试 `:832-856`（`SKYLIGHT_HOME=$HOME` → 两侧 `renamed`、0 告警、写标记）、`:858-890`（目标 symlink 回旧根 → ssh `overlap`、logs 照常 `renamed`、不写标记）、`:775-830`（新根在旧根内/软链指旧源 → overlap）。独立 S1/S2 + 真祖先重叠 A（`$HOME/ssh→legacyRoot` → ssh overlap、logs renamed、marker false）、B（`legacyRoot/nested-root` → both overlap）、C（`dirname(legacyRoot)` → renamed）。无「旧根内部路径」误放行。变异 M9 红 1 条（夹具命名小瑕见 N3） | ✅ |
| 3 | A1 N-6r 锁判别力 | 测试补齐：stale（死 pid 立即清、损坏锁按 mtime、活锁 mtime 旧不抢）、所有权（释放不删接管锁）、超时（活锁 120ms 超时告警、旧源不动、不写标记、锁保留）、`readdir` 不可读（旧源/目标）、禁用标记语义。独立变异：M1a（去掉锁）红 7 条、M1b（去掉等待/轮询）红 3 条、M2（退回 mtime-only stale）红 2 条、M10（去掉释放归属校验）红 1 条 | ✅ |
| 4 | A1 N-7 锁所有权/心跳 | 锁记录 `{pid,token,startedAt}`、释放校验 `token`、按 pid 存活清理（EPERM 按活）、损坏/旧格式退回 mtime 30s；copy 再久不被抢。真实 Electron/Node 独立场景 S4（活子进程持锁 + mtime 60s 旧 + 限 200ms → 超时不抢、锁原样）与 S5（子进程 SIGKILL 留锁 → 下次 35ms 内清理并迁完）。**偏差**：未实现字面「等待期间心跳刷新」，以 pid 存活取代（语义覆盖，自测 §5 声明）；`nodeRm` 异常路径未捕获（N2）。变异 M2 红 2 条、M10 红 1 条 | ⚠️ 通过（字面心跳缺失，非阻断） |
| 5 | A1 N-8 conflict 窗口 | `app/migrate.mjs:609-633` `settleBothSidesHaveData`：先查标记再查锁存在，等锁后重查标记/旧源，旧源缺失或空按 `completed-by-other`，仍数据才 `conflict`，等锁超时按 `failed` 不写标记；三处「两侧有数据」入口（`:656,:672,:699`）统一收口。测试 `:1366-1435` 真实复现窗口：A 阻塞在已 promote 后的 `rm(legacy ssh)`（持锁），B 启动后先进入锁等待（第 2 次轮询信号）才放行 A，最终 B `ssh: completed-by-other`、0 告警、数据完整、旧源已由 A 删、无 staging/锁残留。独立变异 M8（去掉窗口等待/重查）红 1 条 | ✅ |
| 6 | A2 N-1 真实 Electron 第三场景 | 用例 `test/userdata-migration-electron.test.mjs:207-234` 确实预置真实 `Local Storage/leveldb/000003.ldb` + `Preferences`，跑真实 Electron，`warnings.length===1`、目标 marker/偏好原样、`dsh-pane` 旧数据都在、无备份残渣；全量中 3/3 真实 Electron 通过；隔离为 Windows %TEMP% 临时目录（`--user-data-dir` + `app.setPath('appData', temp)`），实测前后真实 `%APPDATA%\Skylight`、`%LOCALAPPDATA%\skylight` mtime 未变、`~/.dsh` 不存在。**但**独立变异证明该用例拦不住「真实数据保护被删」（M7a/M7b 均 3/3 绿，见 B1） | ❌ 阻断（B1） |
| 7 | A2 N-2 死预检 / collided 用例 | 死预检已删并留说明 `shell/userdata-migration.mjs:166-168`；逐项 `exists` 复查保留 `:177`。用例 `test/skylight-migration.test.mjs:748-790` 注入 `stat`（内部调用真实 `stat`，只在第 2 次目标项检查前写新文件），其余 `readdir/rm/rename` 为真实实现（`rename` 仅对 `current` 注入 EPERM），断言 `skipped-new-exists`、恰 1 告警、新数据不被覆盖、已搬条目回滚、旧目录完整；非宽松替身。独立变异 M12（去掉逐项碰撞检查）红 1 条 | ✅ |
| 8 | A2 N-3 备份残留清扫 | 实现 `shell/userdata-migration.mjs:250-272`：正则精确匹配 `.newName.migration-backup-<digits>-<digits>-dir`、`isShell` 复核只删白名单空壳/缓存、每项 try/catch、`readdir(appData)` 失败静默。独立 S6 实测匹配前缀/真实数据保留/前缀不匹配保留/`rm` 或 `readdir` 失败不阻断全部正确。用例 `test/skylight-migration.test.mjs:792-834` 覆盖恢复失败残留清扫；但**「不误删真实数据」/前缀/失败不阻断无固化用例，删 `:265` 守卫后 34/34 全绿**（M6，见 B2） | ❌ 阻断（B2） |
| 9 | A2 N-4 删前重新 readdir | 合并路径 `:197-203` 删前重读并在非白名单时返回 `moved`；测试 `:836-882` 注入第二次 `readdir(legacy)` 返回新条目，断言 `rm` 未调用、状态 `moved`、真实条目已搬入目标、残渣保留（M4 红 1 条）。`cleanupLegacyShell` 也在 `:243` 加了二次复查，但对应测试 `:884-919` 因注入 `rm` 的断言被生产 catch 吞掉而无效（M5 全绿，见 B3） | ⚠️ 主路径通过；`cleanupLegacyShell` 用例失效 → 阻断（B3） |
| 10 | A2 N-5 重试集合收窄 | `shell/userdata-migration.mjs:42` `TRANSIENT_RENAME_CODES = Set(['EPERM','EBUSY'])`，注释说明 `ENOTEMPTY` 确定性冲突。新用例 `test/skylight-migration.test.mjs:921-954`：整目录 rename 抛 ENOTEMPTY 只调用 1 次、立即走合并成功、<500ms（M13 重新加入 ENOTEMPTY 红 1 条）；既有 EPERM 8 次重试用例仍绿，删掉 EPERM 会红（M14 红 1 条）。必要瞬时错误未被误删；EBUSY 无单独用例但保留在集合内 | ✅ |
| 11 | A2 N-6 文档口径 | `README.md` 零 diff；`deliverables/U-修复Skylight首次启动userData迁移-自测记录.md` 仅 +2 行脚注（§4 表下），说明旧记录 13 条为未导出 `GIT_DIR` 口径（含 3 条 encoding 假红），10 条为导出后口径。README 状态行仍按历史写「10 条失败」，当前实测基线为 7 条（3 条历史红已在后续提交修复），属既有文档滞后，非本卡引入（见 N5）；新增自测记录 LF/UTF-8 | ✅（文档滞后见 N5） |

## 独立场景验证（自有脚本，非仓库测试）

| 场景 | 构造 | 结果 |
|---|---|---|
| S1 祖先根 `SKYLIGHT_HOME=$HOME` | 旧 `~/.dsh/.../{ssh,logs}` 有数据 | `ssh: renamed / logs: renamed / markerWritten: true / warnings: []`，数据完整、旧源删除 |
| S2 新根在旧根内 | `SKYLIGHT_HOME=legacyRoot/ssh` | 两侧 `overlap`、`markerWritten:false`、旧源不动 |
| S3 单侧 disabled 两轮 | 首轮 `migrateSsh:false`，次轮默认 | 首轮 `disabled/renamed`、无标记、ssh 旧源仍在；次轮 `renamed/absent`、写标记、零告警、数据完整 |
| S4 活持锁者超 stale 阈值 | 真实活的子 node 进程 pid 写入锁记录，mtime `utimes` 回拨 60s，`lockWaitMs:200` | 两侧 `failed`、2 条超时告警、锁 token 仍 `live-A`、旧源不动、耗时约 440ms |
| S5 真实崩溃留锁 | 子 node 进程按生产 `migrateStorageRoot` 跨盘 cp 持锁，父进程 `SIGKILL`；父再跑迁移 | 下一次迁移 35ms 内清死锁并完成两侧 `copied`、写标记、零告警、无锁残留、数据完整 |
| S6 备份清扫安全 | 纯缓存残留 / 含 `Local Storage` 残留 / 无前导点 / 非数字名 / `rm` 失败 / `readdir` 失败 | 缓存残留被清；真实数据残留、前缀不匹配均保留且内容完整；失败注入下仍 `moved`、零告警 |
| v1 标记兼容 | 预置 `{version:1,doneAt:123,ssh:'renamed',logs:'renamed'}` | `skipped:true`、`ssh/logs: skipped`、`markerWritten:false`、零告警、旧源不动 |
| N-2r 真祖先重叠 | `SKYLIGHT_HOME=$HOME` 且 `$HOME/ssh → legacyRoot` | `ssh: overlap / logs: renamed / markerWritten:false`，ssh 旧源不动、logs 迁入 `$HOME/logs` |
| N-2r 嵌套新根 | `legacyRoot/nested-root` | 两侧 `overlap`、不写标记、旧源完整 |
| N-2r 祖先无重叠 | `SKYLIGHT_HOME=dirname(legacyRoot)` | 两侧 `renamed`、写标记、零告警 |

## 独立变异记录（16 组，均在本评审自建变异 worktree 上执行）

恢复方式：每组变异后 `git checkout -- app/migrate.mjs shell/userdata-migration.mjs`，核对 sha256 `4a85d70a08029f72c5c4be2f5f480339e5e9c34ea936316a9d801cb2c9520add` / `04bb0b5ecc3d48fec7cde79e95f292c8523f507f7745c3b2187e37bd94ddf095`，复跑绿；最终在恢复后的变异 worktree 复跑三文件 **83/83 通过**，两文件 sha256 与 `shag` 一致。

| # | 变异（改坏点） | 运行测试与结果 | 恢复后 |
|---|---|---|---|
| M1a | `acquireStorageMigrationLock` 开头直接 `return async () => {}`（去掉锁） | `test/storage-root-migration.test.mjs`：46 例 **39 过 / 7 红**（持锁隔离、死锁清理、损坏锁、超时、活锁旧 mtime、所有权、N-8 窗口全红） | 46/46 绿 |
| M1b | 拿到 EEXIST 后不再轮询等待，直接超时返回 null（去掉锁等待） | 46 例 **43 过 / 3 红**（两进程并发跨盘、持锁隔离、N-8 窗口） | 46/46 绿 |
| M2 | stale 判定改回只看 mtime（忽略 pid 存活） | 46 例 **44 过 / 2 红**（死锁立即清理等待 20s 失败、活锁 mtime 旧被抢） | 46/46 绿 |
| M3 | 标记条件去掉 `!disabled`（恢复 N-1r 旧行为） | 46 例 **45 过 / 1 红**（disabled side marker 用例） | 46/46 绿 |
| M4 | 删除合并路径 `:200-201` 的删前 `readdir` 复查 | `test/skylight-migration.test.mjs`：34 例 **33 过 / 1 红**（a new entry… aborts cleanup） | 34/34 绿 |
| M5 | 删除 `cleanupLegacyShell` `:243` 的删前复查 | 34 例 **34 过 / 0 红**（**变异存活**，见 B3） | 34/34 绿 |
| M6 | 删除 `cleanupBackupResidues` `:265` 的 `isShell` 守卫 | 34 例 **34 过 / 0 红**（**变异存活**，见 B2） | 34/34 绿 |
| M7a | `:333` `if (!shell)` → `if (!shell && false)`（删外层真数据保护） | 单测 **28 过 / 6 红**；真实 Electron **3/3 绿**（**Electron 用例存活**，见 B1） | 与 M7b/M7c 叠加后统一恢复，83/83 绿 |
| M7b | M7a 基础上删 `:155` 合并真数据守卫 | 真实 Electron **3/3 绿**（**仍存活**，见 B1） | 与 M7c 叠加后统一恢复，83/83 绿 |
| M7c | M7b 基础上删 `:177` 逐项碰撞检查（三层保护全删） | 真实 Electron **2 过 / 1 红**（第三场景报 EPERM 告警不符） | 恢复后 83/83 绿（含 Electron 3/3） |
| M8 | `settleBothSidesHaveData` 不再等锁重查（改直接 conflict） | 窗口用例 **0/1，红 1** | 1/1 绿 |
| M9 | 去掉逐目录 realpath 重叠守卫 | overlap 相关 4 例 **3 过 / 1 红**（ancestor target overlap） | 4/4 绿 |
| M10 | 释放锁不校验 token（无条件删锁） | 所有权用例 **红 1** | 1/1 绿 |
| M12 | 删除合并循环里的 `if (await exists(destination))` 碰撞检查 | 34 例 **33 过 / 1 红**（entry appearing… collision） | 34/34 绿 |
| M13 | `TRANSIENT_RENAME_CODES` 重新加入 `ENOTEMPTY` | ENOTEMPTY 用例 **红 1** | 1/1 绿 |
| M14 | 从瞬时集合删掉 `EPERM` | Electron-locked shell target 用例 **红 1** | 2/2 绿 |

> 说明：卡片提到「去掉心跳」变异——本分支没有心跳实现（见 N1），无对应代码可删；M2 是对应的 stale 判定变异。上述 M5/M6/M7a/M7b 四组是「改坏后测试不红」的负结果，如实列为阻断项 B1~B3；其余 12 组按预期红并已恢复。

## 独立全量测试与 delta

- 工作区：`/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/review-batch-data-test`（detached @ `dba8d99`；自建 WSL worktree）
- 命令：`export GIT_DIR=<主仓>/.git/worktrees/review-batch-data-test GIT_WORK_TREE=<该工作区>; npm test`
- 最终结果：**tests 1730 / pass 1713 / fail 7 / skipped 10 / cancelled 0**，`duration_ms 358385.2`（约 358s）
- 7 红逐条核对（与卡面预期完全一致，无新增红）：
  1. ensure-electron 4 条：
     - `dist/version 缺失但包版本对 → 调一次 install.js，装后复验通过`
     - `已装 45.7.0 / 固定 44.12.2 → npm install --no-save --ignore-scripts electron@44.12.2，旧 dist 不算就绪`
     - `版本一致 + 二进制在 → 不调用安装，结果 ok`
     - `重装后版本仍不对 → 结果失败，原因含实际版本与固定版本`
  2. host-composition 2 条：
     - `composition: every registered action reaches a real dependency (no *-unavailable)`
     - `composition: profiles, guard and log settings are real files, not placeholders`
  3. intermittent-tools 1 条：
     - `serial_session open forwards presence options and permits an intermittent open without portPath`
- 真实 Electron：全量中 `userdata-migration-electron.test.mjs` 3/3 通过（第三场景 1024ms），`shell-close-electron` 2 条通过。
- delta 复算：
  - 宣言测试数（`git show` 逐文件 `^test(` 计数）：`test/storage-root-migration.test.mjs` 35 → 46（**+11**；其中 1 条嵌套用例改写为新根在旧根内、新增 11 条），`test/skylight-migration.test.mjs` 29 → 34（**+5**），`test/userdata-migration-electron.test.mjs` 2 → 3（**+1**）；合计 **+17**。
  - 全仓 `^test(` 声明 1673 → 1690（+17）；全量运行 1713 → 1730（+17）；pass 1696 → 1713（+17）；fail 7 → 7；skipped 10 → 10。与工人声明和卡面预期一致（基线数字取卡面给定，未在 `main` 重跑第二遍全量；分支新增声明计数与全量实测独立复算吻合）。
- 口径说明：第一次在测试 worktree 用 WSL symlink 指向 `node_modules` 跑全量得到 9 红（多出 `shell-close-electron` 2 条真实 Electron，Windows Electron 看不到 WSL symlink 的 `ws` 包）；改为 Windows junction 指向主仓 `node_modules` 后重跑得上述 **1730 / 1713 / 7 / 10**，2 条环境红消失。最终数字以 junction 重跑为准。

## 未验证项

1. **真实 Windows 原生环境迁移未实跑**：本次为 WSL2 + Windows `electron.exe`；真实 Windows 卷上的跨盘 EXDEV、NTFS ACL/占用（EBUSY/EPERM）、默认 `%LOCALAPPDATA%\skylight` 根路径与打包版启动未验证（工人自测也声明只做了 WSL2 + Windows Electron）。单测用注入 `rename` 抛 EXDEV 与注入 fs 失败覆盖分支；独立的真实跨盘/崩溃场景在 Linux 临时目录完成。
2. **`main` 基线全量未独立重跑**：基线 1713 / 1696 / 7 / 10 采用卡面给定；本次只独立跑了分支全量，并用声明计数与新增计数复算 delta +17；7 个失败名与预期三类完全一致。
3. **N-7 字面心跳刷新未实现**（以 pid 存活判定替代，见 N1）；pid 复用/僵尸进程场景未实测；stale 锁多等待者并发清理窗口（N6）未构造稳定复现。
4. **离线未验证远端口径**：本地 `git branch -r` 无 `batch-cleanup-data`，未见 push 痕迹；未联网查 PR/远端。
5. **真实 Electron 下备份清扫与 `rm` 抛错无实机用例**：由独立 Node 脚本 S6 覆盖 `migrateUserDataDirectory` 生产函数（非真实 Electron）。

## 交回摘要

- 结论：**🔴 不通过**（阻断 3 项：B1~B3；非阻断 6 项：N1~N6）
- 阻断项：
  - **B1**：N-1 新增真实 Electron 第三场景拦不住「真实数据保护被删」变异（删 `if (!shell)` 以及再删 `mergeIntoShell` 守卫后，真实 Electron 3/3 仍绿；只有把逐项碰撞保护也删掉才红）——上轮 N-1 的 M2 变异并未真正被真实 Electron 测试堵住。
  - **B2**：N-3 备份残留清扫的 `isShell` 守卫（防误删含真实数据的同名备份）删掉后 34/34 仍全绿；前缀/清扫失败等也无固化用例（实现本身经独立脚本验证正确）。
  - **B3**：N-4 `cleanupLegacyShell` 删前复查用例无效，删掉复查行后 34/34 仍全绿（注入 `rm` 里的断言被生产 `try/catch` 吞掉）；合并路径主用例有效（删掉复查红 1）。
- 通过项：生产实现的 N-1r / N-2r / N-6r / N-7（pid-liveness 语义）/ N-8 / userData N-2 / N-4(合并路径) / N-5 / N-6 复核通过；独立场景 10 组全过；独立变异 16 组中 12 组按预期红且恢复绿、4 组负结果为 B1~B3 相关（M5/M6/M7a/M7b）；全量 **1730 / 1713 / 7 / 10**、delta +17。
- 剩余：按 B1~B3 补有判别力的用例并复跑变异（建议同时处理 N2 `nodeRm` 异常捕获与 N3 夹具命名）；其余 N1/N4/N5/N6 为记录/边界项。
- 「数据安全实现错了，哪条用例会红？」简答：存储根锁/超时/所有权/stale/重叠/禁用标记/N-8 窗口、userData 碰撞分支与合并路径删前复查、ENOTEMPTY/EPERM 都有用例红（见变异 M1a/M1b/M2/M3/M4/M8/M9/M10/M12/M13/M14）；**但**删真数据保护（真实 Electron 第三场景不红，单测红）、删备份清扫 `isShell` 守卫（无一条红）、删 `cleanupLegacyShell` 删前复查（无一条红）是三处未守住的数据安全回归点（B1~B3）。

## 返工第 1 轮复核（对象 `509e037`）

- 复核对象：`batch-cleanup-data` @ `509e037`（父 `dba8d99`，提交 `fix(migrate): 返工批次清理 A 的测试判别力与锁健壮性`）
- 基点（实测）：`git merge-base main batch-cleanup-data` = `5f321e2e3bf5686b22ca42710ce0f9faa15dc831`（`main` 已前进到 `e17d267`，不影响分支基点）
- 变更规模：`git diff --stat dba8d99 509e037` = 6 文件 **+366 / −29**；已逐节读自测记录新增 §6
- 复核环境：WSL2 + Node v24.15.0 + Electron 44.12.2（Windows `electron.exe`，WSL interop）；评审工作区 `review-batch-data`（追加本节前 HEAD `863e980`），代码测试/变异在自建 detached `509e037` worktree `review-batch-data-test2` / `review-batch-data-mut2`
- 结论：**🟢 通过（阻断 0；剩余非阻断 4 项，均为记录/边界类，不构成合入阻断）**

### 返工结论摘要

B1、B2、B3 三条阻断项均已独立复核修复：新夹具/新断言能在对应生产代码被改坏时变红，恢复后全绿；N1–N6 逐项处置到位。返工后的独立全量 **1734 / 1717 / 7 / 10**，与卡面预期完全一致；相对 `dba8d99` 的 1730 / 1713 恰为 **+4 测试 / +4 通过**，逐项复算吻合。未发现测试被改软或生产代码夹带无关改动。

### B1 复核：✅ 已修复

**新夹具合法**：
- `test/userdata-migration-electron.test.mjs:211-260` 第三场景把 Chromium 的 userData 固定到独立临时 profile（`--user-data-dir=chromiumProfile` + 新增 fixture `userDataOverride` → `app.setPath('userData', chromiumProfile)`），并断言 `result.userData === chromiumProfile`，证明迁移目标 `appData/Skylight` 不被 Electron 占用；正常实现走 `if (!shell)` 分支，不再落入「目标被占用 → 合并碰撞」路径。
- 旧目录真实数据改为目标中不存在的顶层条目：`dsh-pane/LegacyOnly/leveldb/000001.ldb`（另保留 `ShaderCache` 缓存）；断言目标 marker/Preferences 原样、`LegacyOnly` 仍在旧目录、目标没有 `LegacyOnly`、无备份残渣。这样删除外层真数据保护后整目录换名会把旧数据换进目标并删除新目标数据，断言必红，不再与「同名碰撞跳过」同形。
- 第一、第二场景未削弱：只改了 fixture 的 marker 读取路径（从 `result.userData` 改为迁移目标 `target`；这两个场景两者相同），原断言全部保留；定向全量 3/3 真实 Electron 通过。

**独立变异（本评审自己动手，非只读工人记录）**：

| 变异 | 结果 | 恢复后 |
|---|---|---|
| M7a：`shell/userdata-migration.mjs:334` 的 `if (!shell)` → `if (!shell && false)` | `test/userdata-migration-electron.test.mjs`：tests 3 / pass 2 / **fail 1**；红：`real Electron: 目标已有真实新数据时跳过迁移、只告警一次且两份数据都保留`，`AssertionError: 真实新数据只告警一次 0 !== 1` | 3/3 绿 |
| M7a+M7b：再删 `:155` 的 `if (!isShellEntries(currentEntries))`（`if (false)`） | 同文件：tests 3 / pass 2 / **fail 1**，同一第三场景同一断言红 | 3/3 绿 |

说明：**只删 `:155` 而保留 `:334` 外层保护时**真实 Electron 仍 3/3 绿（外层先拦截，合并回退不会发生）；这是冗余保护的正确行为。按卡面「再删」的叠加变异 M7a+M7b 已红，满足复核判据。

### B2 复核：✅ 已修复

- 新用例 `test/skylight-migration.test.mjs:836-878`（`backup sweep never deletes a residue that holds real data`）：同时放纯缓存残留、含 `Local Storage`/`Preferences` 的同名真实数据残留、无前导点、非数字 pid 四类；断言缓存残留被清、真实残留内容原样、前缀不匹配不动、迁移正常完成。
- 新用例 `:874-928`（`backup sweep failures never block the migration`）：注入 `rm` 对残留抛 `EBUSY`、注入 `readdir(appData)` 抛 `EACCES`；迁移仍 `moved`、零告警、目标数据完整；`residueRmCalls === 1` 采用外部计数器，不依赖注入函数内的 assert。
- 独立变异 **M6**：删 `shell/userdata-migration.mjs:266` 的 `if (!(await isShell(target))) continue;` → `test/skylight-migration.test.mjs`：tests 36 / pass 35 / **fail 1**；红：`backup sweep never deletes a residue that holds real data`，`ENOENT … .Skylight.migration-backup-333-444-dir/Local Storage/leveldb/000005.ldb`（真实残留被误删）。恢复后 36/36 绿。

### B3 复核：✅ 已修复

- `test/skylight-migration.test.mjs:978-1016` 的 `legacy shell cleanup re-checks entries before deleting` 已按返工要求改为：注入 `rm` 只计数并继续真正 `rm`，`legacyRmCalls === 0` 断言放在调用返回之后；不再把 `AssertionError` 抛进生产 `try/catch` 被吞掉。
- 独立变异 **M5**：删 `shell/userdata-migration.mjs:244` 的 `if (!isShellEntries(await readdir(legacy))) return false;` → `test/skylight-migration.test.mjs`：tests 36 / pass 35 / **fail 1**；红：`legacy shell cleanup re-checks entries before deleting`，`AssertionError: 目标真实数据保留，旧目录残渣保留 0 !== 1`（且 `legacyRmCalls` 会为 1）。恢复后 36/36 绿。

### N1–N6 复核

| 项 | 返工实现/记录 | 复核结论 |
|---|---|---|
| N1 心跳 | `app/migrate.mjs:574-582` 头注释明确「以 pid 存活判定为等价实现」，说明活持锁者 mtime 再旧不被抢、死锁立即清理、pid 复用/僵尸时等待上限后跳过且不破坏数据 | ✅ 等价说明落实；字面心跳仍未实现，见剩余非阻断 |
| N2 死锁清理抛错 | 新增 `retireStaleStorageLock`（`:531-575`）统一 rename 退役；清理失败由 `:631-637` 报告「清理失效迁移锁失败」并 `return null`（调用侧 `failed`），不再抛出；mtime/身份检查错误同口径 | ✅ 独立变异：把 catch 改回 `throw error` → `failing to clean a dead lock reports failed instead of throwing` 红（`EACCES` 直接抛出）；恢复后 1/1 绿 |
| N3 祖先夹具 | `test/storage-root-migration.test.mjs:858-893` 改为真正的祖先 `SKYLIGHT_HOME=$HOME`，`$HOME/ssh` symlink 回旧根，新增 `result.newRoot === home` 断言；断言 ssh overlap、logs 照常迁移、不写标记、旧 ssh 不动 | ✅ 定向 48/48 通过；无削弱 |
| N4 复查/删除非原子余量 | `shell/userdata-migration.mjs:198-200` 注释明确“复查与 rm 之间仍有非原子窗口（已知余量）；彻底关闭需先 rename 退役再核验删除” | ✅ 记录到位，保留为已知余量 |
| N5 README | `git diff 5f321e2 509e037 -- README.md package.json` 为空；README 未改，符合 B 卡负责同步的约定 | ✅ |
| N6 dead-pid 多等待者竞争 | 新增 `storageLockIdentity` / `sameLockIdentity` / `retireStaleStorageLock`：先 stat 取 inode/dev/size/mtime 身份、再读记录；rename 退役后核对身份（token 兜底），不符用 `link` 放回；并发等待者只有一个 rename 成功，其余 ENOENT 后重试。新增 `a dead lock is cleaned once by two waiters starting together`（`:1156-1194`） | ✅ 实现与用例均在；本评审连跑 **8/8** 绿，并另做 **3/3 跨进程**（两个真实子 node 进程同时启动、跨盘 copy 路径、死锁共享）数据完整、零告警、无 `.stale-`/staging 残渣 |

### 独立变异与恢复核对（返工第 1 轮）

| # | 变异 | 红证 | 恢复 |
|---|---|---|---|
| M7a | 删 `shell/userdata-migration.mjs:334` 外层真数据保护 | Electron 3 例：2 过 / **1 红**（第三场景，`真实新数据只告警一次 0 !== 1`） | 3/3 绿 |
| M7a+M7b | 再删 `:155` mergeIntoShell 真数据守卫 | Electron 3 例：2 过 / **1 红**（同一第三场景） | 3/3 绿 |
| M6 | 删 `:266` 备份清扫 `isShell` 守卫 | skylight 36 例：35 过 / **1 红**（真实残留被删，`ENOENT …000005.ldb`） | 36/36 绿 |
| M5 | 删 `:244` `cleanupLegacyShell` 删前复查 | skylight 36 例：35 过 / **1 红**（`0 !== 1`，且 `legacyRmCalls=1`） | 36/36 绿 |
| N2 | 把死锁清理失败的 `return null` 改回 `throw error` | N2 用例 0 过 / **1 红**（`EACCES` 抛出） | 1/1 绿 |

- 全部变异在临时 `review-batch-data-mut2` worktree 的 `shell/userdata-migration.mjs` / `app/migrate.mjs` 上进行，逐组 `git checkout --` 恢复；恢复后 sha256 与 509e037 一致：`app/migrate.mjs` `3de39639f2a6…`、`shell/userdata-migration.mjs` `2061b8da…`；最终三文件 **87/87** 绿。
- 负结果观察（非阻断）：把 `retireStaleStorageLock` 整体退化为旧的无条件 `nodeRm(lockPath,{force:true})` 后，N6 新并发用例仍绿（单次独立探测 1/1；正常实现另连跑 8/8 绿）。`a dead lock is cleaned once by two waiters…` 不判别 rename/身份核对机制，只能判别行为层结果；实现本身仍按 N6 要求工作，仅记录该用例对机制的判别力有限。

### 测试质量/断言完整性

- 新增/改写测试均为生产函数路径：B2/B3 走 `migrateUserDataDirectory` 真实临时文件系统（仅对 `rm`/`readdir` 注入失败），B1 走真实 Electron 进程和 `prepareElectronShell`；未用只调用辅助函数的替身。
- B2/B3 的失败注入均使用“外部计数器 + 返回后断言”，没有再把 assert 放进会被生产 `try/catch` 吞掉的注入函数；M6/M5 变异均已实证红。
- 第一、第二真实 Electron 场景的断言逐条保留；fixture 的唯一变化是 marker 从迁移目标读取，正常场景等价；未发现断言放软、跳过或删除。
- 生产两文件相对 `dba8d99` 的 diff：`app/migrate.mjs` 仅 N1 注释、N2/N6 锁清理实现；`shell/userdata-migration.mjs` 仅 N4 注释；无无关改动。`package.json`/README 未改，新记录仍为 LF。

### 独立定向与全量

- 定向三文件（自建 WSL worktree `review-batch-data-test2`，detached `509e037`）：`storage-root-migration` + `skylight-migration` + `userdata-migration-electron` = **87 / 87 通过**（storage 48、skylight 36、electron 3）。
- 独立全量 `npm test`（`GIT_DIR=<主仓>/.git/worktrees/review-batch-data-test2 GIT_WORK_TREE=<worktree>`）：**tests 1734 / pass 1717 / fail 7 / skipped 10 / cancelled 0**，`duration_ms 291484.7`。
- 7 红逐条与预期一致，无新增红：ensure-electron 4（`dist/version 缺失…`、`已装 45.7.0…`、`版本一致 + 二进制在…`、`重装后版本仍不对…`）、host-composition 2（`composition: every registered action…`、`composition: profiles, guard and log settings…`）、intermittent-tools 1（`serial_session open forwards presence options…`）。
- 真实 Electron 全量 3/3 通过（第三场景 772ms）；`shell-close-electron` 2 条通过。真实 `%APPDATA%\Skylight` / `%LOCALAPPDATA%\skylight` 的 mtime 在评审前后均为 `2026-12-17 01:44:54`，`~/.dsh` 不存在。
- delta 复算：`dba8d99` 1730 / 1713 / 7 / 10 → `509e037` 1734 / 1717 / 7 / 10，差 **+4 / +4 / 0 / 0**；逐文件声明数 `storage 46→48`（+2：N2 清理失败、N6 并发死锁）、`skylight 34→36`（+2：B2 两条）、`electron 3→3`（第三场景改写，数量不变），合计 **+4**，与全量吻合。

### 剩余非阻断（4 项）与未验证项（1 条环境限制）

1. **N1 字面心跳仍未实现**：以 pid 存活判定为等价说明（见 `app/migrate.mjs` 头注释）；pid 复用/僵尸进程只是文档化边界，没有独立用例证明其“等到上限后跳过”的实际耗时/行为。属既定取舍，不阻断。
2. **N4 复查与 `rm` 之间仍非原子**：已按 N4 要求注释为已知余量；彻底关闭需后续改为 rename 退役后核验删除。
3. **N5 README 状态行仍滞后**：README 未改（符合卡面），其 `v0.4.0` 状态行仍写 1715 条 / 10 条失败，与当前分支实测 1730/1734 条、7 条失败有历史滞后；由协调者/ B 卡统一同步。
4. **N6 并发用例的机制判别力有限**：无条件 `rm` 退化版本仍能通过（见上），但生产实现、8 次同进程连跑与 3 次跨进程实测均通过；作为非阻断测试增强建议记录。
5. **真实 Windows 原生环境仍未实跑**：与首轮相同，WSL2 + Windows `electron.exe` 下完成；跨盘 EXDEV/ACL/占用、默认 `%LOCALAPPDATA%\skylight` 与打包版启动仍需真实 Windows 冒烟（OS 级环境限制，不是本轮返工引入）。

### 返工交回摘要

- 复核对象：`batch-cleanup-data` @ `509e037`（父 `dba8d99`，基点 `5f321e2`）
- 评审分支：`review-batch-data`（本报告追加提交；追加前 HEAD `863e980`；`merge-base main review-batch-data` = `5f321e2`）
- 最终结论：**🟢 通过，阻断 0；剩余非阻断 4 项（N1 心跳等价说明、N4 非原子余量、N5 README 滞后、N6 并发用例机制判别力）**
- B1/B2/B3：均已独立复核修复；M7a、M7a+M7b、M6、M5 均按预期红、恢复绿；N2 变异红、恢复绿；N6 8/8 同进程 + 3/3 跨进程通过
- 全量：**1734 / 1717 / 7 / 10**（duration 291484.7ms）；定向 87/87；7 红与预期逐条一致；相对 `dba8d99` +4/+4
- 边界：未 push/PR、未改业务代码（变异已恢复，sha256 与 `509e037` 一致）、未动真实数据目录、未碰其他工作区/`wrasse`/`packaging`
