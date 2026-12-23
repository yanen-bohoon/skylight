# U-存储根迁出 DSH · 红线评审报告（item 85）

- 评审对象（第 1 轮）：`move-storage-root` @ `03124ce39c3d232745da370276198abe49733f30`（提交「fix(storage): 存储根迁出 .dsh，改挂 Skylight 自有目录」）
- 返工复核对象：`move-storage-root` @ `205a59227fc1ccdbc4fa5c8b2af493dc0d8bb363`（父提交 `03124ce`；追加「fix(storage): 加固存储根迁移并发安全与失败重试（返工 1）」；基点仍 `4cf57cf`）
- 基线：`main` @ `4cf57cf63ceb657903bbaf8cf2e0ad944ff3faf0`；`git merge-base main move-storage-root` 复核一致（`4cf57cf`）
- 评审分支：`review-storage-root`（自 `main` @ `4cf57cf` 检出，仅新增/更新本报告；未 push、未建 PR、未修业务代码）
- 环境：WSL2（Linux 6.18.40.1-microsoft-standard-WSL2）+ Node v24.15.0 + npm 11.12.1
- 隔离声明：评审与独立验证全程只使用 `/tmp`、`/dev/shm` 下临时目录；评审前后确认真实 `~/.dsh`、`~/.local/state/skylight` 均不存在；未触碰真实 `%LOCALAPPDATA%\skylight` / `%APPDATA%\Skylight` / `%LOCALAPPDATA%\Programs\Skylight`、`kokanee`/`wrasse`/`packaging` 工作区、Orca 或安装包。变异后均从备份恢复并核对 `diff -q`，最终 `git status` 干净。

## 结论

**最终结论（返工第 1 轮复核后，评审对象 `205a592`）：🟢 通过（阻断项 0；剩余非阻断项 5：N-1 残留、N-2 保守重叠、N-6 测试缺口、N-7 锁 stale/所有权、N-8 promote→delete 告警窗口；N-3/N-4/N-5 复核通过）。**

> 第 1 轮评审对象 `03124ce` 的原始结论为 **🔴 不通过**（阻断项 2：B-1、B-2；非阻断项 6：N-1 ~ N-6）。B-1、B-2 已在返工提交 `205a592` 修复并独立复核通过；原始记录保留在 §1–§7，返工复核证据、N 项逐条状态、独立变异与全量数字见 §8。

### 第 1 轮原始结论（历史，对象 `03124ce`）

**🔴 不通过**（阻断项 **2**：B-1、B-2；非阻断项 **6**：N-1 ~ N-6）。

新根契约与生产接线本身成立：`SKYLIGHT_HOME`/平台默认根/`ssh` 与 `logs` 兄弟关系正确，生产代码 `DSH_HOME` 零读取，`app/announce.mjs` 转出后与 `4cf57cf` 逐分支等价（132 组 env/platform/home 组合零差异），全部调用点已切到新根，`client.js` 零漂移，独立全量 `npm test` 为 **1701 总 / 1681 过 / 10 红 / 10 跳过**，与基线 `1680 / 1660 / 10 / 10` 对账新增 21 条全部通过、10 红与基线环境失败逐条一致。

但**数据迁移红线不通过**：

- **B-1（严重，数据丢失）**：迁移发生在锁外，且 copy 失败分支无条件 `rm(targetDir, {recursive:true, force:true})`。两个主机进程同时首次启动时，B 的 rename/copy 因旧源已被 A 移走而报 ENOENT，随后 B 的回滚会把 A 刚迁好的新目录整棵删掉；A 已写完成标记，下一次启动静默跳过，旧源和新根都没有数据，**永久丢失** SSH 档案/审计/主机密钥/终端存档（对称交错下 `logs` 同样会丢）。已用确定性交错在临时目录独立复现。
- **B-2（迁移契约/自测记录不一致）**：新位置是文件或 `stat` 失败（`targetKind === 'other' | 'unknown'`）被归为 `conflict` 并写幂等标记；自测记录第 48/52 行写的是 `failed` 且「失败不写标记以便重试」。结果是首次启动只告警一次，之后永久静默跳过，即使修好路径也不会再迁移，旧数据留在 `~/.dsh` 不迁入（不删数据，但迁移被永久放弃）。

非阻断项集中在：只传一个显式目录时迁移条件、symlink/嵌套 `SKYLIGHT_HOME` 边界、幂等标记非原子与语义、既有 `sshDir = join(dataDir, 'ssh')` 怪异行为、README/注释小漂移、测试缺口。自测记录中「真实 Windows 跨盘/ACL/占用未验证」仍成立；本次在 Linux 上补了真实跨文件系统（`/tmp` ↔ `/dev/shm`）EXDEV 实跑（通过），但建议修完 B-1/B-2 后仍在真实 Windows 做一次一次性迁移冒烟。

## 1. 阻断项

### B-1 并发启动时迁移回滚删除另一进程已迁移的数据（永久数据丢失）

**位置**

- `app/migrate.mjs:486-507`：rename 失败（包括旧源已被另一进程移走的 `ENOENT`）一律进入 copy 回退；copy 失败 catch 中 `app/migrate.mjs:498` 无条件执行 `await rm(targetDir, { recursive: true, force: true })`，不区分 `targetDir` 是否本进程创建、也不区分 copy 失败原因是「源已消失」还是「写到一半」。
- `app/migrate.mjs:565-583`：先读标记，读不到（`ENOENT`/半截 JSON）就进入迁移；标记由 `app/migrate.mjs:618` 用 `writeFile` 非原子写。
- `app/main.mjs:600-609`：`storageMigration` 在 `acquire`（`app/main.mjs:627-639`）与 `services`（`app/main.mjs:653-654`）之前执行。生产入口 `app/main.mjs:901-905` 给 `acquire` 传的是 `async () => ({ ok: true, ... })` 桩，真正的互斥是更晚的管道 bind（`app/main.mjs:719`）——因此**即使把迁移挪到 `acquire` 之后，入口进程之间仍没有互斥**。
- 并发可达路径：`shell/main.mjs:315` 与 `mcp/proxy.mjs:373` 各自调用 `acquireInstance`（进程内 `launchInFlight` 只防本进程重复）；壳冷启动主机与 MCP 代理冷启动主机同时发生时，两边都可能通过 L1/L2 探测并各自 spawn 一个 `app/main.mjs`，两个主机进程都会先跑 `migrateStorageRoot`，再在管道 bind 处决出胜负。

**确定性复现（临时目录，未碰真实用户目录）**

复现脚本核心：B 在 `rename` 前暂停（此时 B 已读到旧源有数据、新目标不存在）；A 完整跑完迁移并写标记；再放行 B：

```js
// 旧源: legacyRoot/ssh/ssh-profiles.json, legacyRoot/logs/proj/sess/meta.json
const runB = migrateStorageRoot({ env: { SKYLIGHT_HOME: newRoot }, platform: 'linux', home, warn,
  rename: async (from, to) => { signalAtRename(); await gate; return nodeRename(from, to); } });
await atRename;                       // B 已通过 legacy/target 检查，停在 rename 前
const resultA = await migrateStorageRoot({ env: { SKYLIGHT_HOME: newRoot }, platform: 'linux', home, warn });
releaseB();                           // 放行 B：rename ENOENT -> cp ENOENT -> 回滚 rm(targetDir)
const resultB = await runB;
```

实际输出：

```text
B is paused at rename; legacy ssh still: {"version":1,"projects":{"old":{}}}
A result: {"ssh":"renamed","logs":"renamed","markerWritten":true,"warnings":[]}
after A: newRoot/ssh: {"version":1,"projects":{"old":{}}}
after A: newRoot/logs: {"sessionId":"sess"}
after A: marker: {"version":1,"doneAt":...,"ssh":"renamed","logs":"renamed"}
B result: {"ssh":"failed","logs":"absent","markerWritten":false,"warnings":["存储根迁移：ssh 迁移失败（rename: ENOENT; copy: ENOENT），继续启动"]}
AFTER B: newRoot entries: [ 'logs', 'storage-root-migration.json' ]
AFTER B: newRoot/ssh exists: false
AFTER B: legacyRoot/ssh exists: false
AFTER B: legacyRoot/logs exists: false
AFTER B: newRoot/logs exists: true
C (next start): {"skipped":true,"warnings":[]}
```

**后果**

- A 已把旧 `ssh` 迁到新根并写完成标记；B 的 `rename(legacy, target)` 因旧源已不存在报 `ENOENT`，`cp(legacy, target)` 同样 `ENOENT`，catch 中的 `rm(targetDir, {recursive:true, force:true})` 把 A 刚迁好的 `newRoot/ssh` 整棵删除。
- 旧 `legacyRoot/ssh` 已被 A rename 走，新 `newRoot/ssh` 被 B 删除，`storage-root-migration.json` 仍存在，下一次启动 `skipped:true` 零告警——SSH 档案、审计、主机密钥、终端存档**永久丢失**。
- 对称交错（B 的 `logs` 通过检查后 A 完成、B 才失败回滚）会删除 `logs`。若 B 在 A 写标记的瞬间读到半截 JSON，`app/migrate.mjs:566-571` 也会按未迁移继续，进入同一回滚路径。
- 现有测试没有并发用例；`test/storage-root-migration.test.mjs:361-391` 只覆盖单进程 copy 半途失败的回滚，无法暴露该竞态。

**建议（仅评审意见，未改业务代码）**

1. 迁移需要真正的互斥（独立锁文件/独占创建，或把迁移放到所有入口都经过的同一互斥点之后）；不能依赖 `acquire` 参数，因为生产入口传的是桩、真实互斥在管道 bind。
2. copy 回退先落到唯一的 staging 目录，全部成功后原子 rename 到 `targetDir`；回滚只清理本次创建的 staging/目标，绝不因 `ENOENT`（旧源已消失）去 `rm(targetDir)`。
3. 标记用已有的 `writeFileAtomically` 写；读取校验 `version`/形状。
4. 补一条两个 `migrateStorageRoot` 同时运行的并发测试（可用注入 rename 屏障确定性复现）。

### B-2 新位置不可用（文件 / `stat` 失败）被归为 `conflict` 并写幂等标记，迁移永久放弃且不再告警

**位置**

- `app/migrate.mjs:451-455`：`targetKind === 'other' || targetKind === 'unknown'` 时告警并 `return { status: 'conflict' }`。
- `app/migrate.mjs:599-609`：`conflict` 不算 `failed`、也不算 `allNoop`，因此进入 `if (!failed && !allNoop)` 写 `storage-root-migration.json`；下次启动 `app/migrate.mjs:572-583` 直接 `skipped:true` 零告警。
- 自测记录 `deliverables/U-存储根迁出DSH-自测记录.md:48` 写「旧源或新位置是文件/不可读等 | 告警并跳过（不覆盖） | `failed`」，`:52` 写「失败不写标记以便重试」；代码与该契约不一致，且没有测试覆盖「新位置是文件」。

**复现（临时目录）**

```text
seed legacyRoot/ssh/ssh-profiles.json = '{}'
newRoot/ssh = 普通文件 'i am a file'
migrateStorageRoot(...) ->
  ssh: "conflict", logs: "absent", markerWritten: true
  warnings: ["存储根迁移：新 ssh 位置 .../sky4/ssh 不可用（other），不覆盖，继续用新根"]
  marker: {"version":1,"doneAt":...,"ssh":"conflict","logs":"absent"}
第二次调用 ->
  skipped: true, ssh: "skipped", logs: "skipped", markerWritten: false, warnings: []
legacy ssh still: {}
```

`targetKind === 'unknown'`（如 `stat` 返回 `EACCES`/`ENOTDIR`）同样落这条分支。旧源是文件时走 `app/migrate.mjs:438-441` 返回 `failed`（不写标记），行为正确；只有「新位置」被误分类。

**后果**

- 首次启动只告警一次；标记写入后，即使之后用户清掉占位文件或修好权限，迁移也不会重试，旧数据永远留在 `~/.dsh/storages/io-workbench`，主机以空/不可用的新根启动（SSH 档案看起来像丢了）。没有删除旧数据，但违反迁移契约与自测记录，且告警只出现一次容易错过。
- 建议：`other`/`unknown` 返回 `failed`（不写标记，下次重试），或单独状态并在标记里区分；补「新位置是文件 / 不可读」测试；同步自测表。

## 2. 非阻断项

- **N-1（中）`usesDefaultStoragePaths` 要求 `dataDir`/`logsDir` 同时为 `undefined`，只显式传一个时整段迁移被跳过**：`app/main.mjs:528` 为 `dataDir === undefined && logsDir === undefined`。若调用方只传 `dataDir`（临时）而 `logsDir` 走默认新根，或反之，`ssh` 与 `logs` 两份迁移都不会执行；默认那一侧仍指向真实新根，旧数据不会迁入。当前生产唯一入口 `app/main.mjs:901-905` 两个都不传（已 grep 确认），既有测试都成对传入，因此不是当前生产缺陷；但接缝条件偏脆，建议按目录分别判断（`dataDir === undefined` 时迁移 ssh，`logsDir === undefined` 时迁移 logs），或至少加注释/测试锁定「只传一个」的行为。

- **N-2（中，边界）symlink / 嵌套 `SKYLIGHT_HOME` 未做 realpath 或包含关系防护**：`app/migrate.mjs:403-407` 的 `sameStoragePath` 只做 `path.resolve` + win32 小写比较，不解析 symlink。实测：
  - `SKYLIGHT_HOME` 是 `legacyRoot` 的符号链接时被判 `conflict`（安全，不删旧源，但会在旧根里写 `storage-root-migration.json` 并只告警一次）；`resolvePath` 对尾斜杠、`.`、`..` 的 `same` 判定正确（独立探针 4 组组合均 `same`，不删不写标记）。
  - `SKYLIGHT_HOME` 指向 `legacyRoot/ssh` 时 `rename`/`cp` 返回 `EINVAL`/`ERR_FS_CP_EINVAL`，回滚后旧源完整，安全。
  - `SKYLIGHT_HOME` 指向 `legacyRoot/logs` 时，`ssh` 会被 rename 到 `legacyRoot/logs/ssh`（进入旧根内部），`logs` 因目标在源内部失败并每次重试，留下混合状态；不丢数据，但语义怪异且无文档/测试。
  - `SKYLIGHT_HOME` 指向旧根父级（`~/.dsh/storages`）时会把 `ssh`/`logs` 移到父级下并留下空 `io-workbench` 目录，数据不丢。
  建议：`sameStoragePath` 用 `realpath`（存在时）比较；显式拒绝 `newRoot` 位于 `legacyRoot` 内部或与旧源重叠的配置并告警；补边界测试。

- **N-3（中）幂等标记的写入/读取/语义偏弱**：`app/migrate.mjs:618` 用普通 `writeFile` 而非原子写（项目已有 `writeFileAtomically`）；`app/migrate.mjs:566-571` 只要求 `JSON.parse` 结果是对象，`[]`、任意 `{version: 999}` 都会被当作已完成而跳过（实测 `marker=[]` → `skipped:true`，旧源仍在；`marker={"version":999}` → 跳过）；半截/损坏 JSON 则重跑迁移。`conflict` / `copied-kept-legacy` 也写标记：前者冲突告警只出现一次，用户之后清掉新根数据也不会再触发迁移；后者旧副本永久保留且只告警一次（自测记录已明确这是有意的取舍，属于可接受但应知晓的语义）。标记写入失败（注入 `EACCES`）会告警、`markerWritten:false`，已迁移数据仍在，下次启动因旧源已不存在而 `absent`，无数据丢失。建议：标记改原子写并校验 `version`/字段；区分「冲突」与「完成」标记；补标记写入失败/损坏/错误版本的测试。

- **N-4（低，基线既有）`migrate({ sshDir: join(resolvedDataDir, 'ssh') })` 实际是 `<root>/ssh/ssh`**：`app/main.mjs:613` 与 `4cf57cf:592` 完全一致（改前 `dataDir` 已是 `resolveSshDataDirectory()` 返回的 `<root>/ssh`），不是本分支引入；`app/migrate.mjs:246` 的默认 `sshDir = join(dataDir, 'ssh')` 也是同一既有写法。另生产入口 `app/main.mjs:901-905` 未传 `migrate` 参数（`createMainHost` 的 `migrate` 默认 `undefined`，基线同样如此），U6 迁移在生产是否另有接线不在本次改动范围。如实记录为既有怪异行为，不阻断本分支。

- **N-5（低，文档/注释）README 对 `SKYLIGHT_HOME` 覆盖时的发现目录写法不够明确；`host/log-archive.js:1308` 注释仍写旧路径**：`README.md:377,407` 写「发现文件在 `%LOCALAPPDATA%\skylight\`（`SKYLIGHT_HOME` 可覆盖……）」，未明说覆盖后是 `$SKYLIGHT_HOME/skylight`（存储根却是 `$SKYLIGHT_HOME` 本身）；自测记录第 28/165 行已写清该不对称，但 README 未展开。`host/log-archive.js:1308` 的 `get directory()` 注释仍写 `` `.../io-workbench/logs` ``，应为新根 `.../logs`；自测记录第 162 行「`.dsh/storages/io-workbench` 仅出现在 `app/migrate.mjs` 与 `app/main.mjs`」也因此不完全准确（该注释是路径描述，不是活路径）。建议同步 README/注释；不影响功能。

- **N-6（低，测试覆盖）新增测试缺少若干分支**：`test/storage-root-migration.test.mjs` 21 条覆盖了新根解析、rename/copy/删失败/冲突/同路径/空新目录/回滚/部分失败/幂等/DSH_HOME 忽略/平台默认根/调用顺序/真实 `createMainHost` + 真实 `createHostServices` 集成，质量总体好；但缺少：空旧目录、新位置是文件/不可读（B-2 因此漏测）、标记写入失败/损坏/错误版本、并发启动（B-1 因此漏测）、symlink/嵌套 `SKYLIGHT_HOME`、`SKYLIGHT_HOME` 指向旧根父级。集成测试对 `acquire`/`listen` 用桩（外部边界），但服务与组合根是真实实现，未遮住生产路径。建议补齐上述用例，尤其并发与 B-2。

## 3. 逐项红线核对

### 红线 1：新根契约 —— ✅ 通过（文档小项见 N-5）

| 核对点 | 证据 | 结论 |
|---|---|---|
| `SKYLIGHT_HOME`（trim 后非空）→ 存储根 = `$SKYLIGHT_HOME`，其下 `ssh/`、`logs/` | `host/storage-paths.js:21-27,58-62`；`host/ssh-storage.js:449-451`；`host/log-archive.js:220-222`；测试 `test/storage-root-migration.test.mjs:76-84` | ✅ |
| 未设 → Windows `%LOCALAPPDATA%\skylight`（`LOCALAPPDATA` 未设兜底 `~/AppData/Local/skylight`）；非 Windows `$XDG_STATE_HOME/skylight` 或 `~/.local/state/skylight` | `host/storage-paths.js:30-39,58-62`；测试 `:86-128,461-476`；`test/ssh-key-store.test.mjs:249-267`；`test/log-persist.test.mjs:284-298` | ✅ |
| `ssh` 与 `logs` 永远兄弟 | `resolveLogArchiveDirectory` 由 `dirname(resolveSshDataDirectory(...))` 拼 `logs`（`host/log-archive.js:220-222`）；测试 `:82` 断言 `dirname(ssh) === dirname(logs)` | ✅ |
| `DSH_HOME` 生产代码零读取 | `grep -rn DSH_HOME app host scripts mcp shell` 仅 4 处注释（`app/migrate.mjs:396`、`host/log-archive.js:211`、`host/ssh-storage.js:439`、`host/storage-paths.js:15`），均说明不读；无 `env.DSH_HOME` 读取 | ✅ |
| 旧数据源固定 `~/.dsh/storages/io-workbench` | `app/migrate.mjs:399-401`；不读 `DSH_HOME`；测试 `:438-459` 验证 `DSH_HOME` 下树原样不动、只迁 `~/.dsh` 固定源 | ✅ |
| `app/announce.mjs` 转出后与 `4cf57cf` 逐分支等价（含 `SKYLIGHT_HOME`/`IO_WORKBENCH_HOME`/`LOCALAPPDATA`/`XDG_STATE_HOME` 兜底） | 独立等价脚本对 11 组 env × 3 platform × 2 home × 2 函数共 **132 组**比较：`equivalence checked=132 diffs=0`；`app/announce.mjs:138-142` 改为原样转出 `../host/storage-paths.js`；既有 `test/skylight-migration.test.mjs` 通过 | ✅ 发现文件、`host.lock.json` 落点未变 |
| `SKYLIGHT_HOME` 覆盖时存储根 `$SKYLIGHT_HOME` vs 发现文件 `$SKYLIGHT_HOME/skylight` 不对称 | 这是 `4cf57cf` 既有契约（`hostStorageBase` 返回配置根，`resolveHostDirectory` 追加 `skylight`），新 `resolveStorageRoot` 沿用配置根语义；自测记录 `:28,165` 已说明；README 未写明追加 `/skylight`（N-5） | ✅ 与既有契约一致；文档可补 |
| `IO_WORKBENCH_HOME` 兼容回退是否既有 | `4cf57cf` 的 `app/announce.mjs` 原实现已有（diff 删除行含 `legacy = IO_WORKBENCH_HOME`）；新 `storage-paths.js:24-26` 原样保留，`SKYLIGHT_HOME` 优先、空白按未设。不违背「`DSH_HOME` 换 `SKYLIGHT_HOME`」 | ✅ 既有；注意它现在也参与存储根（旧实现只影响发现目录），属合理统一 |

### 红线 2：迁移正确性（数据迁移红线）—— 🔴 不通过（B-1、B-2）

| 分支 | 代码/测试证据 | 结论 |
|---|---|---|
| 全新（两处 absent） | `app/migrate.mjs:436-449,602,609`；测试 `:146-164`（不建新根、不写标记、零告警） | ✅ |
| rename 迁移 | `app/migrate.mjs:478-481`；测试 `:166-207`；独立验证新根内容、旧源消失、`other` 不碰 | ✅ |
| 跨盘 copy + 删 | `app/migrate.mjs:486-511`；测试 `:209-235`（注入 EXDEV）；独立 Linux 真实跨文件系统（`/tmp` ↔ `/dev/shm`）实跑：`ssh:"copied", logs:"copied", markerWritten:true`，旧源已删 | ✅（Windows 实机见 §6） |
| 删旧失败留副本告警 | `app/migrate.mjs:509-518`；测试 `:237-278`（`copied-kept-legacy`，告警一次，第二次静默） | ✅（副本永久保留，已知取舍见 N-3） |
| 双有数据冲突不覆盖不合并 | `app/migrate.mjs:456-467`；测试 `:280-321` 断言新/旧内容均原样、不合并、告警一次；独立变异 M1 变红 | ✅ |
| 同路径 no-op | `app/migrate.mjs:403-407,434`；测试 `:323-344`；独立探针尾斜杠/`./`/`..` 均 `same`、不删不写标记 | ✅ |
| 空新目录 | `app/migrate.mjs:456-474`；测试 `:346-359` | ✅ |
| 旧源是文件/不可读 | `app/migrate.mjs:438-448` 返回 `failed`；集成测试 `:559-591` 覆盖旧源 ssh 是文件、启动继续、不写标记 | ✅ |
| 新位置是文件/`stat` unknown | `app/migrate.mjs:451-455` 返回 `conflict` 并写标记，第二次静默跳过；与自测记录 `:48,52` 的 `failed`/不写标记矛盾；无测试 | 🔴 **B-2** |
| 复制失败回滚 | `app/migrate.mjs:495-507`；测试 `:361-391` 单进程通过；**并发时回滚 `rm(targetDir)` 删除另一进程已迁好的目标**，独立探针复现 | 🔴 **B-1**（单进程分支 ✅） |
| 部分成功部分失败重试 | `app/migrate.mjs:599-609`；测试 `:393-436`（ssh 成功 logs 失败 → 不写标记 → 下次只重试 logs） | ✅ |
| 幂等标记 | 位置 `newRoot/storage-root-migration.json`（`:390,564`）；内容 `{version,doneAt,ssh,logs}`（`:612-617`）；**非原子写**（`:618`）、读取接受任意对象（`:566-571`）；标记写失败告警不丢已迁数据（探针）；冲突/保留副本写标记 | ⚠️ 基本可用，N-3 |
| 丢数据路径 | 单进程未发现丢数据路径；并发 B-1 可永久删除已迁移数据；copy 成功后崩溃在删旧前，下次启动会判 `conflict` 保留两份并告警（不丢）；删旧半途失败时新副本完整 | 🔴 B-1 |
| 路径包含/嵌套/大小写/尾斜杠/`..`/symlink | `sameStoragePath` `resolvePath` + win32 小写（`:403-407`）；同根/尾斜杠/`..` 正确；symlink 指旧根 → `conflict` 安全；指 `legacyRoot/ssh` → `EINVAL` 安全；指 `legacyRoot/logs` → 混合/重试（不丢但怪异）；未 realpath/未拒绝重叠 | ⚠️ 无删除，N-2 |
| 顺序与接缝 | `app/main.mjs:600-609` 在 U6 `migrate`（`:612-615`）、`acquire`（`:627-639`）、`services`（`:653-654`）之前；顺序测试 `:480-510`；**在锁外**且生产入口 `acquire` 是桩（`:901-905`），真实互斥在 `:719` | 🔴 B-1 |
| 只默认路径条件 | `app/main.mjs:528` 要求 `dataDir`、`logsDir` 同时 `undefined`；生产 `main()` 两个都不传（`app/main.mjs:901-905`），既有测试均成对显式传入（已逐文件核对） | ✅ 当前生产不漏；单传一个会漏，N-1 |
| `createHostServices` 直接调用不触发迁移 | grep 生产调用点只有 `app/main.mjs:13,514`（作为默认 `services`）与测试；生产启动路径唯一为 `app/main.mjs:901` → `createMainHost` | ✅ 可接受 |
| `sshDir: join(dataDir,'ssh')` | `app/main.mjs:613` 与 `4cf57cf:592` 逐字一致，改前 `dataDir` 已是 `<root>/ssh`，结果 `<root>/ssh/ssh` 属既有行为 | 既有，N-4 |

### 红线 3：生产接线 —— ✅ 通过

| 核对点 | 证据 | 结论 |
|---|---|---|
| `app/main.mjs` | `:524-525` 默认解析新根；`:562` recordAudit、`:613` U6 migrate、`:654` services、`:753,774,778` closeShared 全部使用 `resolvedDataDir`/`resolvedLogsDir` | ✅ |
| `app/services.mjs` | 本分支**无 diff**（`git diff 4cf57cf 03124ce -- app/services.mjs` 为 0 行）；`:94` 既有 `logsDir = resolveLogArchiveDirectory({ env })` 自动走新根；`createSshStorage({ dataDir })` 用 main 解析后的目录 | ✅ 无需改动；任务卡把它列在改动文件里与事实不符，自测记录 diff 表是正确的 |
| `host/ssh-storage.js` | `:449-451` `resolveSshDataDirectory` → `<存储根>/ssh`；`:490-491` `createSshStorage` 默认 `dataDir = resolveSshDataDirectory()` | ✅ |
| `host/log-archive.js` | `:220-222` 由 ssh 目录父级推出 `logs`；`:1308` 注释旧路径（N-5） | ✅（注释 N-5） |
| `app/announce.mjs` | `:138-142` 转出 `host/storage-paths.js`；`hostStorageBase`/`resolveHostDirectory` 行为等价（132 组零差异） | ✅ |
| `host/serial-cli-bridge.js` | 仅注释更新（去掉 `DSH_HOME` 字样） | ✅ |
| grep 遗漏检查 | `grep -rn DSH_HOME app host scripts mcp shell` → 仅 4 处「不读」注释；`.dsh/storages/io-workbench` 仅在 `app/migrate.mjs` 旧源常量/注释与 `app/main.mjs` 注释；`storages`/`io-workbench` 其余命中是项目键/格式名/旧启动器 `.dsh-serial-log`；`resolveSshDataDirectory`/`resolveLogArchiveDirectory` 调用点全部已列 | ✅ |
| `app/migrate.mjs:299` `.dsh-serial-log` 旧启动器迁移源未动 | `:299-311` 仍为 `.dsh-serial-log`，本分支未改 | ✅ |
| 生产入口唯一性 | `grep -rn createMainHost` 生产只有 `app/main.mjs:901`；`shell/main.mjs:315`、`mcp/proxy.mjs:373` 经 `acquireInstance` spawn `app/main.mjs` | ✅ |

### 红线 4：测试质量 —— ✅ 基本通过（缺口见 N-6）

| 核对点 | 证据 | 结论 |
|---|---|---|
| 走生产路径 | 集成测试 `test/storage-root-migration.test.mjs:559,593,635` 用真实 `createMainHost` + 默认真实 `createHostServices`（未传 `services` 替身），断言 `host.logArchive.directory`、`host.profiles.list()` 读迁移后目录；`services.mjs` 默认解析测试 `:684` 用真实 `createHostServices` | ✅ |
| 启动顺序/异常不阻断 | `:480-510` 断言顺序 `storageMigration → migrate → acquire` 并核对参数；`:532-557` 抛错只告警继续 `acquire`；`:559-591` 迁移失败主机仍 `running` | ✅ |
| 临时目录/env/home/platform 注入 | `workspace()` 用 `mkdtemp(tmpdir)`；所有迁移用例传 `env.SKYLIGHT_HOME` + `home` 临时目录；`createSshStorage` 子进程测试只传 `SKYLIGHT_HOME`/`DSH_HOME` 临时值且只输出路径；全量测试前后真实 `~/.dsh`、`~/.local/state/skylight` 均不存在 | ✅ 未读写真实用户目录 |
| 既有测试更新 | `test/log-persist.test.mjs`、`test/real-ssh.test.mjs`（注释）、`test/ssh-key-store.test.mjs` 更新为 `SKYLIGHT_HOME`/忽略 `DSH_HOME`；全量仅基线 10 红 | ✅ |
| 是否被测试替身遮住 | 集成测试只桩 `acquire`/`listen`（外部进程/管道边界），服务与迁移是真实实现；未发现平行 helper 重写生产逻辑 | ✅ |
| 缺口 | 无并发、无新位置文件、无标记异常、无嵌套/symlink、无空旧源、无真实 Windows | ⚠️ N-6 |

### 红线 5：独立变异红证 —— ✅ 5 组全部按预期红/恢复绿（详见 §4）

### 红线 6：独立全量测试 —— ✅ 1701 / 1681 / 10 / 10，与基线对账一致（详见 §5）

### 红线 7：边界与铁律 —— ✅ 通过（小项 N-5）

| 检查 | 结果 |
|---|---|
| 只改必要文件、无无关 | `git diff --name-status 4cf57cf 03124ce` 共 13 文件（+1275/−71）：README、`app/announce.mjs`、`app/main.mjs`、`app/migrate.mjs`、自测记录、`host/log-archive.js`、`host/serial-cli-bridge.js`、`host/ssh-storage.js`、`host/storage-paths.js`、3 个既有测试、新测试；无无关改动 |
| 不过度抽象 | 新增仅一个 62 行 `host/storage-paths.js` 汇总平台根解析；`announce.mjs` 原样转出；迁移实现留在 `app/migrate.mjs` 与既有迁移风格一致 |
| 中文注释说清为什么 | `host/storage-paths.js:4-16`、`app/migrate.mjs:387-401,413-420,521-525`、`app/main.mjs:600-602`、`host/ssh-storage.js:437-441` 均说明原因 |
| `client.js` 零漂移 | `git diff --exit-code 4cf57cf 03124ce -- client.js` 通过；`node scripts/build-client.mjs` 输出「client.js generated regions already up to date」；`git diff --exit-code client.js` 通过 |
| 文档同步 | `README.md:377,407,423,440,530` 已更新数据位置/迁移/测试数（1701 与实测一致）；`CONTEXT.md` 是领域术语表，无存储路径条目，无需改；`host/log-archive.js:1308` 注释旧路径（N-5） |
| 版本/属性 | `package.json` 无 diff，版本仍 `0.4.0`；`package-lock.json`、`.gitattributes` 无 diff；新增 `.js`/`.mjs`/`.md` 均被 `.gitattributes` 既有 `*.js`/`*.mjs`/`*.md text eol=lf` 覆盖 |
| 行尾/编码 | 全量 `npm test` 中 `test/encoding.test.mjs` 通过（已按约定设置 `GIT_DIR`/`GIT_WORK_TREE`） |

## 4. 独立变异红证记录

均在评审对象 `03124ce` 上临时改坏 → 跑对应测试变红 → 从 `/tmp/review-scripts/backup/` 恢复 → `diff -q` 确认 → 复跑变绿。全部组结束后 `git status --short` 为空、`git diff 03124ce` 为空。

| 组 | 变异（改了什么） | 红证据（摘录） | 恢复后绿 |
|---|---|---|---|
| M1 | `app/migrate.mjs` 冲突分支：`if (targetEntries.length > 0)` → `if (false && targetEntries.length > 0)`（冲突时覆盖/合并） | `--test-name-pattern="both sides have data\|real createMainHost startup warns on conflict"`：`✖ migration: both sides have data ...`（`+ 'renamed' - 'conflict'`）、`✖ integration: real createMainHost startup warns on conflict ...`（告警断言 false）；`ℹ tests 2 / pass 0 / fail 2` | `tests 2 / pass 2 / fail 0` |
| M2 | `host/storage-paths.js` `configuredStorageBase` 顶部加 `DSH_HOME` 优先返回 | 三个测试文件 + 模式 `DSH_HOME never decides\|honors SKYLIGHT_HOME, ignores DSH_HOME\|DSH_HOME is ignored as a legacy source`：`✖ resolveSshDataDirectory...`（`+ 'C:\\dsh-home/ssh' - 'C:\\Users\\tester/AppData/Local/skylight/ssh'`）、`✖ resolvers: DSH_HOME never decides...`（`C:/dsh-home/ssh` vs `C:/Users/u/AppData/Local/skylight/ssh`）、`✖ migration: DSH_HOME is ignored as a legacy source...`；`tests 3 / pass 0 / fail 3` | `tests 3 / pass 3 / fail 0` |
| M3 | `app/migrate.mjs` 忽略幂等标记：`if (alreadyMigrated)` → `if (false && alreadyMigrated)` | 模式 `second run is silent\|second run quiet\|then stays quiet\|is silent next start`：4 条红（rename 第二次静默、删失败后静默、冲突第二次静默、集成冲突第二次静默 `冲突只告警一次，第二次启动不再告警`）；`tests 4 / pass 0 / fail 4` | `tests 4 / pass 4 / fail 0` |
| M4 | `app/migrate.mjs` 去掉 copy 失败回滚：`await rm(targetDir, { recursive: true, force: true })` → `if (false) await rm(...)`（仅 copy catch 块内那一处） | 模式 `copy failure rolls back`：`✖ migration: copy failure rolls back the partial target and leaves the legacy tree intact`（`AssertionError: 半成品目标已回滚`，actual true expected false）；`tests 1 / pass 0 / fail 1` | `tests 1 / pass 1 / fail 0` |
| M5 | `app/main.mjs` 只默认路径条件：`const usesDefaultStoragePaths = dataDir === undefined && logsDir === undefined;` → `= true;` | 只跑 `--test-name-pattern="explicit dataDir/logsDir skips storage migration"`（该用例注入 `storageMigration` 替身，不会触发真实迁移）：`✖ call site app/main.mjs: explicit dataDir/logsDir skips storage migration ...`（actual 1 expected 0）；`tests 1 / pass 0 / fail 1`；运行后确认真实 `~/.dsh`、`~/.local/state/skylight` 仍不存在 | `tests 1 / pass 1 / fail 0` |

补充说明：M5 特意只跑显式注入临时目录且带 `storageMigration` 桩的用例，未跑会调用真实迁移的测试，避免变异后触碰真实家目录；运行后再次检查真实目录不存在。

## 5. 独立全量测试数字

命令（在 `sawfish` worktree 检出 `03124ce` 后按约定设置 worktree 的 `GIT_DIR`/`GIT_WORK_TREE`）：

```sh
export GIT_DIR=/mnt/c/Users/Administrator/Documents/projects/dsh-io-workbench/.git/worktrees/sawfish
export GIT_WORK_TREE=/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/sawfish
npm test
```

结果（exit 1，仅因既有环境基线 10 红）：

```text
ℹ tests 1701
ℹ suites 0
ℹ pass 1681
ℹ fail 10
ℹ cancelled 0
ℹ skipped 10
ℹ todo 0
ℹ duration_ms 272934.432514
```

- 基线 `4cf57cf`：1680 总 / 1660 过 / 10 红 / 10 跳过。新增 21 条全部通过（1680+21=1701，1660+21=1681）。
- 10 红逐条与基线名单一致：`ensure-electron` 4（`版本一致 + 二进制在...`、`dist/version 缺失...`、`已装 45.7.0 / 固定 44.12.2...`、`重装后版本仍不对...`）、`host-composition` 2（`composition: every registered action...`、`composition: profiles, guard and log settings...`）、`serial-cli-launcher` 2（`serial-cli unit: 启动宿主用的环境...`、`serial-cli host: 启动宿主时传给它的 TEMP/TMP...`）、`intermittent-tools` 1（`serial_session open forwards presence options...`）、`ssh-profile-client` 1（`the SSH draft card offers...`）。
- 10 跳过：`@real-ssh` 2、命名管道/沙箱 5（本沙箱 named pipes 不可用）、`@real-device` 2、ensure-electron 子进程 1；与基线跳过口径一致。
- 已知 flake `test/client.test.mjs:727`、`test/shell-mount.test.mjs:124` 本轮未红。
- 运行前后确认真实 `~/.dsh`、`~/.local/state/skylight` 均不存在；`test/encoding.test.mjs` 通过（未出现 worktree 假红）。
- 新测试文件单跑：`node --test --test-isolation=none test/storage-root-migration.test.mjs` → `tests 21 / pass 21 / fail 0`。
- 真实跨文件系统补充验证（Linux）：`/tmp`（overlay/ext4）与 `/dev/shm`（tmpfs）之间迁移 `ssh`/`logs`，实际触发 EXDEV 回退 → `ssh:"copied", logs:"copied", markerWritten:true`，新根内容正确、旧源已删。

## 6. 对自测记录中未验证项的评价

自测记录 `deliverables/U-存储根迁出DSH-自测记录.md:163-167` 列出的未验证项：

1. **真实 Windows 跨盘（EXDEV）、ACL/占用（EBUSY）、`%LOCALAPPDATA%` 实机路径未实跑**：属实。单测用注入 `rename` 抛 EXDEV、注入 `cp`/`rm` 抛错覆盖分支，Windows 路径分支只做字符串断言；本次评审在 Linux 上补了真实跨文件系统 EXDEV（`/tmp` ↔ `/dev/shm`）实跑通过，但这不能替代 Windows 实机——Windows 上还有 `%LOCALAPPDATA%` 默认根、NTFS ACL/文件占用（杀毒/其他进程持有）、跨卷复制权限/时间戳、长路径、junction/symlink 等差异。对一次性迁移 SSH 私钥/审计/日志这种数据迁移红线，建议在 B-1/B-2 修复后、发版前用真实 Windows 做一次冒烟：在测试用户 `~/.dsh/storages/io-workbench` 放旧数据，验证 `%LOCALAPPDATA%\skylight\{ssh,logs}` 迁入、跨卷 `SKYLIGHT_HOME` 到另一盘、目标被占用/冲突告警、权限（0600/0700 语义）与幂等。**仅凭当前 Linux 单测 + 注入错误，不足以证明 Windows 实机迁移安全；但 Windows 实机未跑不是本次唯一的阻断理由（B-1/B-2 在 Linux 已可复现/判定）。**
2. **`SKYLIGHT_HOME` 覆盖时发现文件在 `$SKYLIGHT_HOME/skylight`、存储根在 `$SKYLIGHT_HOME`**：已由既有契约与自测记录说明；README 可补明确表述（N-5），不阻断。
3. **`createHostServices` 直接调用不触发迁移**：已 grep 确认生产唯一启动路径是 `app/main.mjs:901` → `createMainHost`，可接受；若未来有其它生产入口直接调用 `createHostServices` 需重新评估。
4. **未动 `package.json` 版本/安装包/其它工作区**：复核一致（`package.json` 无 diff、版本 0.4.0；未触碰其它工作区）。

## 7. 交回摘要

- 评审分支：`review-storage-root`（基于 `main` @ `4cf57cf`，仅新增本报告）
- 评审对象：`move-storage-root` @ `03124ce39c3d232745da370276198abe49733f30`
- 结论：**🔴 不通过**
- 阻断项：**2**（B-1 并发迁移回滚删数据；B-2 新位置不可用误判 conflict 并写标记）
- 非阻断项：**6**（N-1 ~ N-6）
- 独立变异：**5 组**（冲突覆盖、DSH_HOME 复活、忽略幂等标记、去掉回滚、破坏只默认路径条件），全部按预期变红，恢复后全部绿
- 独立全量 `npm test`：**1701 总 / 1681 过 / 10 红 / 10 跳过**（与基线 1680 / 1660 / 10 / 10 对账一致；10 红均为基线环境项）

## 8. 返工第 1 轮复核（对象 `205a592`）

- 复核对象：`move-storage-root` @ `205a59227fc1ccdbc4fa5c8b2af493dc0d8bb363`（父提交 `03124ce`；`git merge-base main 205a592` = `4cf57cf`）
- 返工 diff：`git diff 03124ce 205a592` = **6 文件 +1078/−128**（`app/migrate.mjs` +377/−107、`test/storage-root-migration.test.mjs` +596/−12、`app/main.mjs` +6/−5、`README.md` +3/−3、`host/log-archive.js` +1/−1、自测记录 +95/−0）
- 复核环境：WSL2 + Node v24.15.0；在 `sawfish` worktree 检出 `205a592` 独立验证；只使用 `/tmp`、`/dev/shm`；复核前后真实 `~/.dsh`、`~/.local/state/skylight` 均不存在；变异后全部从备份恢复并核对 `diff -q`，最终 `git status` 干净、`git diff 205a592` 为空。未触碰 `kokanee`/`wrasse`/`packaging` 工作区、Orca、安装包或真实用户目录。

### 8.1 B-1 复核：✅ 已修复（无数据丢失路径）

**代码核对（`205a592`）**

- **staging + 原子 promote**：`app/migrate.mjs:673-699` 把 copy 目标改为本进程独有的 `${targetDir}.migrating-${pid}-${time}-${rand}`；copy 失败只 `rm(stagingDir)`（`:685`），不再删除 `targetDir`；成功后 `rename(stagingDir, targetDir)`（`:702`）原子落位；promote 失败也只清理 staging（`:706`），并检查目标是否已被另一进程落好（`:710-716`）；删旧源只发生在 promote 成功之后（`:724-733`）。全文件已无 `rm(targetDir` / `rm(newRoot/ssh|logs)` 形式的目标删除（`grep` 仅见 `rm(stagingDir)` ×2 与 `rm(legacyDir)` ×1）。
- **completed-by-other 判定**：`app/migrate.mjs:578-587`（目标有数据且旧源已不存在/为空）、`:623-633`（rename 失败后再探）、`:642-647`（锁内重查标记/旧源/目标）、`:689-693`（copy 失败后复核）、`:710-716`（promote 失败后复核）。旧源仍在且目标有数据时仍返回 `conflict`，不覆盖不合并。
- **copy 回退互斥锁**：`app/migrate.mjs:396-400,487-525` 在 `<newRoot>/.storage-root-migration.lock` 用原生 `nodeWriteFile(..., { flag: 'wx' })` 独占创建；只覆盖 copy+promote+删旧源段（`:639-736`，`finally` 释放）；等待 10s / 25ms 轮询 / stale 30s；只用原生 fs，不被测试注入的 `rename`/`writeFile`/`rm` 钩子干扰。
- **标记原子写与校验**：`app/migrate.mjs:444-460` 校验非数组对象、`version === 1`、`doneAt` 有限数字、`ssh`/`logs` 非空字符串；`:877-887` 改用 `writeFileAtomically`（临时文件 + rename）；`:867-868` 写前再读一次，另一进程已写合法标记则不重复写。

**独立重跑上一轮确定性交错（ssh 向，原 `probe2.mjs` 原样运行）**

```text
B is paused at rename; legacy ssh still: {"version":1,"projects":{"old":{}}}
A result: {"ssh":"renamed","logs":"renamed","markerWritten":true,"warnings":[]}
after A: newRoot/ssh: {"version":1,"projects":{"old":{}}}
after A: newRoot/logs: {"sessionId":"sess"}
after A: marker: {"version":1,"doneAt":...,"ssh":"renamed","logs":"renamed"}
B result: {"ssh":"completed-by-other","logs":"absent","markerWritten":false,"warnings":[]}
AFTER B: newRoot entries: [ 'logs', 'ssh', 'storage-root-migration.json' ]
AFTER B: newRoot/ssh exists: true
AFTER B: legacyRoot/ssh exists: false
AFTER B: legacyRoot/logs exists: false
AFTER B: newRoot/logs exists: true
C (next start): {"skipped":true,"warnings":[]}
```

上一轮会丢 `ssh` 的同一交错，本轮 B 改为 `completed-by-other`，A 迁移的 `ssh`/`logs` 均保留、旧源已正常移走，**不再丢数据**。

**独立新写 logs 向 barrier（B 先迁 ssh、在 logs rename 前暂停；A 完成 logs 迁移；再放行 B）**

```text
logs-barrier A: {"ssh":"absent","logs":"renamed","warnings":[]}
logs-barrier B: {"ssh":"renamed","logs":"completed-by-other","markerWritten":false,"warnings":[]}
logs-barrier data: {"sessionId":"sess"} ssh: {"version":1,"projects":{"old":{}}} legacy logs exists: false legacy ssh exists: false
```

**独立并发跨盘（EXDEV 注入 + 真实 `cp`，A 在 cp 内用屏障暂停）**

```text
while A in cp: B cp calls = 0 lock exists = true
concurrent copy A: {"ssh":"copied","logs":"copied","warnings":[]}
concurrent copy B: {"ssh":"completed-by-other","logs":"absent","warnings":[]} B cp total = 0
concurrent copy data: {"v":1} {"s":1} entries: [ 'logs', 'ssh', 'storage-root-migration.json' ] legacy ssh: false legacy logs: false
```

锁确实让 B 等 A（B 的 `cp` 调用数为 0）；A 完成后 B 走 `completed-by-other`/`absent`，零告警、数据完整、锁已释放。

**锁与异常路径探针（独立临时目录）**

- copy 失败清理：`{"ssh":"failed","warnings":["存储根迁移：ssh 迁移失败（rename: EXDEV; copy: EACCES），继续启动"],"entries":[],"legacy":true}` —— staging 与锁均清理、目标未残留、旧源完整。
- 过期锁（`utimes` 设 60s 前）：`{"ssh":"copied","logs":"absent","markerWritten":true,"warnings":[],"lockExists":false,"data":"{\"v\":1}"}` —— stale 锁被清理后正常迁移并释放。
- 新锁等待上限：`{"ms":10008,"ssh":"failed","warnings":["存储根迁移：等待迁移锁超时（.../.storage-root-migration.lock），跳过本次迁移，继续启动"],"lockExists":true,"legacy":true,"newSsh":false}` —— 10s 后告警跳过，旧源不动、不写标记（残留观察见 N-7）。
- 持锁者超 30s 被抢锁（A 暂停在 cp，`utimes` 把锁改旧，B 抢锁完成迁移，再放行 A）：`A: {"ssh":"completed-by-other","logs":"absent","markerWritten":false,"warnings":[]}`、`B: {"ssh":"copied","logs":"copied","markerWritten":true,"warnings":[]}`、数据完整、锁最终消失 —— 数据仍安全，但互斥被打破（N-7）。
- promote 后删旧源前的窗口（A 暂停在 `rm(legacy ssh)`，B 同时启动）：`B: {"ssh":"conflict","logs":"completed-by-other","markerWritten":false,"warnings":["...同时有数据..."]}`、数据完整 —— 出现一次多余冲突告警，无数据丢失（N-8）。

**并发实现自查结论**

- 无死锁：锁为单文件、`ssh`/`logs` 顺序迁移不嵌套持锁；等待有 10s 上限；`finally` 在所有正常/异常返回路径释放锁；copy 失败与 promote 失败均清理 staging；锁文件位于 `newRoot`，不会落入旧源。
- 未发现新的数据丢失路径：全文件只有 staging 与旧源两处 `rm`；promote 原子且目标非空时不会覆盖；失败回滚不触碰目标。
- 新测试 `test/storage-root-migration.test.mjs:801-948` 含 ssh barrier、logs barrier、并发跨盘 3 条；单跑 35/35 通过。

### 8.2 B-2 复核：✅ 已修复

- 代码：`app/migrate.mjs:589-592` 新位置 `other`/`unknown`/`unreadable` 返回 `failed`；`:634-637` rename 失败后的目标不可用同样返回 `failed`；`failed` 状态不写标记（`:866`）。旧源是文件/不可读仍为 `failed`（`:568-575`）。
- 独立重跑上一轮 `probe1`（目标 `newRoot/ssh` 是普通文件）：

```text
target-is-file r1: {"ssh":"failed","logs":"absent","markerWritten":false,"warnings":["存储根迁移：新 ssh 位置 .../sky4/ssh 不可用（other），不覆盖，继续启动（下次重试）"]}
marker exists: ERR:ENOENT
target-is-file r2: {"skipped":false,"ssh":"failed","logs":"absent","markerWritten":false,"warnings":["...不可用（other）...（下次重试）"]}
legacy ssh still: {}
```

第二次仍重试并告警、不写标记；测试 `:547-591` 还验证清掉占位文件后第三次正常 `renamed`。`stat` 失败路径由测试 `:593-635` 覆盖（两次 `failed` + 告警，修复后 `renamed`）。自测记录原表 `:48` 与追加表「新位置是文件 / stat 失败 / readdir 失败 → failed、不写标记、下次重试」与代码一致。

### 8.3 N 项逐条复核

| 项 | 返工实现与测试 | 复核结论 |
|---|---|---|
| N-1 只传一个显式目录 | `app/main.mjs:524-529` 改为 `migrateSsh = dataDir === undefined`、`migrateLogs = logsDir === undefined`，`:604-606` 传 `migrateSsh/migrateLogs`；`app/migrate.mjs:764-765,839-854` 支持按目录 `disabled`；测试 `:1004-1114` 覆盖 spy 参数与真实 `createMainHost` 两个方向（只迁默认侧，另一侧旧源原样） | ✅ 主问题已落实；**残留 N-1r**：单侧 `disabled` 时另一侧迁移仍会写全局标记（见 §8.6，独立 probe7 复现） |
| N-2 realpath / 嵌套重叠 | `app/migrate.mjs:420-434` realpath 比较；`:557-564` 逐目录包含判断；`:803-821` 根级包含判断，返回 `overlap` 不迁不删不写标记；测试 `:710-799` 覆盖 symlink 指旧根（`same`）、symlink 指旧根子目录、`SKYLIGHT_HOME` 指 `legacyRoot/ssh`、`legacyRoot/logs`、旧根父级（`overlap`）；独立 probe1 复验 symlink→`same`、嵌套→`overlap` | ✅ 已落实；**备注 N-2r**：包含判断双向保守，`SKYLIGHT_HOME` 为旧根祖先（如 `$HOME`、`~/.dsh`）也 `overlap` 并每次启动告警（数据不动） |
| N-3 标记原子写/校验 | `app/migrate.mjs:444-460` 校验版本/形状；`:877-887` `writeFileAtomically`；测试 `:637-708` 覆盖损坏 JSON、数组、错误版本、缺字段、写失败；独立 probe1 `marker=[]` 重跑迁移；写失败只告警、已迁数据保留、下次静默 | ✅ 已落实（`conflict`/`copied-kept-legacy` 仍写标记的既有取舍保留，自测记录已声明） |
| N-4 `sshDir = join(dataDir,'ssh')` | `app/main.mjs:614` 与 `4cf57cf:592` 逐字一致；`.dsh-serial-log` 旧启动器迁移源未动 | ✅ 按要求保持原样（既有行为，非本次引入） |
| N-5 README/注释 | `README.md:377,407` 明写 `SKYLIGHT_HOME` 覆盖时发现目录 `$SKYLIGHT_HOME/skylight`、存储根 `$SKYLIGHT_HOME`；`README.md:530` 测试数 1715；`host/log-archive.js:1308` 注释改新根；生产代码 grep 旧 `io-workbench/logs` 路径注释仅剩迁移源说明 | ✅ 已落实 |
| N-6 测试补齐 | `test/storage-root-migration.test.mjs` 21 → **35 条**（+14）：并发 ssh/logs barrier、并发跨盘、新位置文件/stat 失败、标记 4 异常 + 写失败、空旧源、symlink 同路径、嵌套/包含、N-1 单传 spy + 真实两向、回滚不删他进程 target；全量 35/35 通过 | ✅ 已补齐；**残留 N-6r**：去掉锁的变异未被现有并发跨盘用例判红（§8.4 M5），仍缺 stale/所有权/超时、readdir 不可读、marker-disabled 用例 |

### 8.4 独立变异红证（返工新增关键逻辑，6 组）

均在 `205a592` 上临时改坏 → 跑对应测试 → 从 `/tmp/review-scripts/backup-r2/` 恢复 → `diff -q` 确认 → 复跑变绿；每组后真实 `~/.dsh`、`~/.local/state/skylight` 均不存在，最终 `git status --short` 为空。

| 组 | 变异（改了什么） | 红/绿结果（摘录） | 恢复后 |
|---|---|---|---|
| M1 | copy 失败回滚把 `rm(stagingDir)` 改成 `rm(targetDir)`（`app/migrate.mjs:685`） | 红 2 条：`✖ copy failure rolls back only its staging dir...`（`staging 已回滚清理` actual 数组非空）、`✖ copy failure rollback never deletes a target...`（`ENOENT .../sky/ssh/ssh-profiles.json`）；`ℹ tests 2 / pass 0 / fail 2` | `tests 2 / pass 2 / fail 0` |
| M2 | `targetAfterRename === 'data'` 的 `completed-by-other` 改成 `failed`（`app/migrate.mjs:626`） | 红 2 条：`✖ concurrency: ssh rename barrier...`、`✖ concurrency: logs rename barrier...`（均 `actual: 'failed', expected: 'completed-by-other'`）；`tests 2 / pass 0 / fail 2` | `tests 2 / pass 2 / fail 0` |
| M3 | 标记版本校验 `value.version === STORAGE_MIGRATION_VERSION` 改成 `typeof value.version === 'number'` | 红 1 条：`✖ corrupt / wrong-version / wrong-shape markers...`（`wrong version: 不能静默跳过` actual true expected false）；`tests 1 / pass 0 / fail 1` | `tests 1 / pass 1 / fail 0` |
| M4 | B-2 分类 `targetState other/unknown/unreadable` 的 `failed` 改回 `conflict`（`app/migrate.mjs:589-592`） | 红 2 条：`✖ a file at the new location is failed...`、`✖ stat failure on the new location is failed...`（均 `actual: 'conflict', expected: 'failed'`）；`tests 2 / pass 0 / fail 2` | `tests 2 / pass 2 / fail 0` |
| M5 | 去掉 copy 回退锁：`acquireStorageMigrationLock` 顶部直接 `return async () => {}` | **现有并发跨盘用例 3/3 仍绿**（`✔ concurrency: two cross-device migrations running together...`，run1/2/3 均 exit 0）；说明该用例不校验互斥、对「去掉锁」无判别力；但独立 probe8 证明有锁时 B 在 A 持锁期间 `cp` 调用数为 0，且数据仍因 staging+completed-by-other 不丢 | 恢复后 `tests 1 / pass 1 / fail 0` |
| M6 | 忽略 `migrateSsh=false`：`const ssh = migrateSsh` 改成 `const ssh = true` | 红 1 条：`✖ call site app/main.mjs: only the default logs directory is migrated when dataDir is explicit`；`tests 1 / pass 0 / fail 1` | `tests 1 / pass 1 / fail 0` |

说明：M5 是「变异后现有测试未红」的负结果，如实记录为 N-6r 测试判别力缺口；其余 5 组均按预期红、恢复后绿。

### 8.5 独立全量测试（`205a592`）

```sh
export GIT_DIR=/mnt/c/Users/Administrator/Documents/projects/dsh-io-workbench/.git/worktrees/sawfish
export GIT_WORK_TREE=/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/sawfish
npm test
```

结果（exit 1，仅因既有环境基线 10 红）：

```text
ℹ tests 1715
ℹ suites 0
ℹ pass 1695
ℹ fail 10
ℹ cancelled 0
ℹ skipped 10
ℹ todo 0
ℹ duration_ms 291343.488574
```

- 基线 `4cf57cf`：1680 总 / 1660 过 / 10 红 / 10 跳过；新增 35 条测试（1680+35=1715，1660+35=1695）全部通过。
- 10 红与基线名单逐条一致：`ensure-electron` 4、`host-composition` 2、`serial-cli-launcher` 2、`intermittent-tools` 1、`ssh-profile-client` 1；10 跳过同基线口径；已知 flake 未红。
- 新测试文件单跑：`node --test --test-isolation=none test/storage-root-migration.test.mjs` → `tests 35 / pass 35 / fail 0`。
- 运行前后真实 `~/.dsh`、`~/.local/state/skylight` 均不存在；`test/encoding.test.mjs` 通过。
- 范围/边界：`git diff 4cf57cf 205a592` 仍为 13 文件 +2227/−73，无无关文件；`app/services.mjs` 仍无 diff；`client.js` 零漂移（`node scripts/build-client.mjs` 输出 up to date，`git diff --exit-code client.js` 通过）；`package.json` 版本仍 `0.4.0`、`package-lock.json`/`.gitattributes` 无 diff；`.dsh-serial-log` 旧启动器迁移源未动。

### 8.6 最终结论与剩余项

**最终结论：🟢 通过（阻断项 0）**。第 1 轮 B-1、B-2 均已独立复核修复；返工未引入新的阻断问题。剩余非阻断项 **5** 条（均为残留观察/测试缺口/已知取舍，不构成合入阻断）：

- **N-1r（中，返工残留）单侧 `disabled` 时写全局标记导致后续默认启动跳过未迁侧**：独立 probe7 复现——`migrateStorageRoot({ migrateSsh:false, migrateLogs:true })` 输出 `{"ssh":"disabled","logs":"renamed","markerWritten":true}`，标记为 `{"version":1,...,"ssh":"disabled","logs":"renamed"}`；随后默认 `migrateStorageRoot()` 输出 `{"skipped":true,"ssh":"skipped","logs":"skipped"}`，旧 `legacyRoot/ssh` 仍在、新 `newRoot/ssh` 不存在。当前生产入口 `main()` 不传 `dataDir`/`logsDir`（两者默认都迁），故不影响生产主路径；但 `createMainHost` 支持单侧显式注入，建议任一状态为 `disabled` 时不写整体完成标记，或把标记改为按侧记录。
- **N-2r（低，保守行为）祖先目录也被判 `overlap`**：独立 probe7 `SKYLIGHT_HOME=home`（包含 `legacyRoot`）输出 `{"ssh":"overlap","logs":"overlap","markerWritten":false,"warnings":["...路径重叠...跳过迁移，不迁不删"]}`；旧源安全但每次启动都告警、不会迁入 `$HOME/{ssh,logs}`。若这是有意保守可保留，建议在 README/自测记录写明；否则把根级判断收窄为 `newRoot` 位于 `legacyRoot` 内或等于旧根（祖先方向仅在目标与旧源目录重叠时拒绝）。
- **N-6r（低，测试缺口）**：现有并发跨盘测试对「去掉锁」不红（§8.4 M5 3/3 绿），建议增加「持锁期间第二进程必须等待/不得进入 cp」断言或屏障；另缺 stale 锁/锁所有权/锁超时、`readdir` 不可读、`migrateSsh/migrateLogs` 禁用后标记语义的测试。
- **N-7（中，并发鲁棒性）stale 锁与锁所有权**：`app/migrate.mjs:510-515` 仅按 mtime >30s 判 stale，copy 超过 30s（大日志跨盘复制完全可能）时可被另一进程抢锁；`:497-503` 释放锁不校验 owner，原持锁者恢复后可能删掉新持锁者的锁（probe9 已复现抢锁，数据因 staging + completed-by-other 仍完整）；进程崩溃遗留锁时，30s 内的下次启动会等待 10s 后告警跳过迁移（probe8，旧源不动，但该次启动看不到 SSH/日志数据）。建议锁文件记录 pid/token，释放时校验归属；等待/心跳刷新 mtime；按 pid 存活清理死锁或缩短超时。
- **N-8（低，并发告警噪声）跨盘 promote 后删旧源前的窗口会误报 `conflict`**：probe10 在 A promote 完成、尚未 `rm(legacyDir)` 时启动 B，B 输出 `{"ssh":"conflict",...}` 并告警「同时有数据」，随后 A 完成删除；数据完整、下次启动静默，但用户会看到一次多余冲突告警。建议在判定 `conflict` 前重查标记/锁，或目标有数据且旧源在锁内即将删除时按 `completed-by-other` 处理。

已知取舍/未验证项不变：`conflict` 与 `copied-kept-legacy` 仍写幂等标记（第二次启动静默；用户之后清理新根/旧副本不会自动重触发迁移）；真实 Windows 实机跨盘 EXDEV、NTFS ACL/占用、`%LOCALAPPDATA%` 默认路径仍未实跑（自测记录 R6 已声明），建议修完上述非阻断项后在真实 Windows 做一次一次性迁移冒烟（旧 `~/.dsh` 数据、跨盘 `SKYLIGHT_HOME`、占用/冲突、0600/0700 权限、幂等）。

### 8.7 交回摘要（返工复核后）

- 评审分支：`review-storage-root`（基于 `main` @ `4cf57cf`，仅本报告文件变更；更新提交见分支 HEAD）
- 复核对象：`move-storage-root` @ `205a59227fc1ccdbc4fa5c8b2af493dc0d8bb363`（父 `03124ce`，基点 `4cf57cf`）
- 最终结论：**🟢 通过**
- 阻断项：**0**（第 1 轮 B-1、B-2 均已复核修复）
- 剩余非阻断项：**5**（N-1r、N-2r、N-6r、N-7、N-8；N-3/N-4/N-5 复核通过）
- 独立变异：**6 组**（回滚删 target、去 completed-by-other、弱化标记版本、B-2 改回 conflict、去锁、忽略 migrateSsh=false）：5 组红/恢复绿，M5（去锁）现有测试 3/3 绿并记为 N-6r
- 独立全量 `npm test`：**1715 总 / 1695 过 / 10 红 / 10 跳过**（基线 1680 / 1660 / 10 / 10；新增 35 条全过；10 红均为基线环境项）
