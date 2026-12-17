# U-修复 Skylight 首次启动 userData 迁移 · 自测记录

- 任务卡：`task_7257dc9ae730`（Orca worker `orca_session_id:6cd414ff-8a62-4554-9d8e-d617e66c6fa6`）
- 分支：`fix-userdata-migration`
- 基线：`main` @ `dedcac301e6a4991352dc543f035d5d7e9e0d34a`
- 环境：WSL2 + Node v24.15.0 + Electron 44.12.2（Windows 版 `electron.exe`，WSL interop 启动）
- 本机真实 `%APPDATA%` / 已安装 `Skylight.exe` 全程未读写、未触碰

## 1. 根因

### 1.1 结论

Electron/Chromium 会在主脚本执行前或执行同时，按 `--user-data-dir` / 解析后的 userData 路径创建 `<appData>\Skylight`，并在最初几十毫秒内打开、写入、锁定其中的 Chromium 缓存（实测 `GPUPersistentCache`、`GrShaderCache`、`ShaderCache`、`Local State` 等）。旧实现只有一条 `exists(current) → rename(dsh-pane → Skylight)`：

1. 目标目录存在（哪怕是 Electron 刚建的纯缓存空壳）→ 直接 `skipped-new-exists`，旧数据永远不迁；
2. 目标目录在检查后、rename 前出现，或 rename 时 Chromium 正持有目录/缓存句柄 → Windows 返回 `EPERM`，旧实现只告警，旧数据仍留在 `dsh-pane`。

两种路径都不会丢旧数据，但新 profile 是空的，用户升级后会话历史/设备/SSH 草稿/设置/外观/树状态全部“消失”。

### 1.2 真实 Electron 探针时间线

探针均为 `/tmp` 下一次性脚本（未入库），通过 `--user-data-dir` 指向 Windows 临时目录、fixture 内 `app.setPath('appData', <temp>)` 隔离，只使用临时 appData；`APPDATA` 环境变量覆盖经实测不被 Electron 44.12.2 采纳，因此没有用它做隔离。

| 时点 | 实测 |
|---|---|
| Electron 启动、主脚本执行前 | `--user-data-dir=<appData>\Skylight` 时目标目录已存在（fixture 首行读到 `targetAtStart=true`），可为空目录，也可已有缓存在异步写入 |
| `app.setName('Skylight')` 后 | 未观察到目录创建；仅改内存中的应用名 |
| `app.getPath('appData')` 后 | 未观察到目标目录创建；解析 `app.getPath('userData')` 会立即创建/落定 profile 目录 |
| 迁移尝试的 0–150ms | 整目录 `rename(current → backup)` 连续 8 次 × 20ms 重试全部 `EPERM`；逐项挪 `GPUPersistentCache` 成功，`GrShaderCache` 持续 `EPERM`；恢复已挪条目成功，旧目录原封不动 |
| `whenReady()` 后 | 目标内出现 `GPUPersistentCache`、`GrShaderCache`、`Local State`、`ShaderCache` 等 Chromium 缓存 |

关键探针：

- `/tmp/proto-electron.mjs`：预创建缓存目标 + `--user-data-dir=target`，旧实现迁移失败 `EPERM`，告警 1 条，目标仍是缓存，旧目录未动。
- `/tmp/proto-lock.mjs`：空目标 + `--user-data-dir=target`，脚本首行目标条目 `[]`；`rename(current→backup)`、`rename(legacy→current)` 都成功。
- `/tmp/proto-lock2.mjs` / `/tmp/proto-lock3.mjs`：目标被缓存填充后，整目录和逐项 rename 会 `EPERM`；先逐项 drain 再 `rmdir` 才可能换名成功。
- `/tmp/proto-debug.mjs`：重复确认整目录 rename 8 次全 `EPERM`、`GrShaderCache` 逐项 rename 持续 `EPERM`。
- `/tmp/proto-merge4.mjs`：反向验证——把旧目录的真实条目搬进**已存在且被锁**的目标可以成功；旧目录残留的 `Local State` 会让 `rmdir(legacy)` 报 `ENOTEMPTY`，因此需要后续清理。
- `/tmp/proto-run.mjs`：修复后真实 Electron 复跑，`cache` / `absent` 两种场景均 `warnings: []`、旧数据出现在 `Skylight`、`dsh-pane` 消失。

## 2. 修复方案

新增 `shell/userdata-migration.mjs`，`shell/main.mjs` 只保留调用与既有导出（`PRODUCT_NAME`、`migrateUserDataDirectory`），状态集合保持不变：`moved | skipped-new-exists | absent | skipped-invalid | failed`。

### 2.1 迁移决策

1. **目标不存在、旧目录存在**：整目录 `rename(dsh-pane → Skylight)`（原路径）；若 rename 期间 Electron 抢建目标，则重新分类：真实数据 → 跳过并告警；空壳/纯缓存 → 进入空壳流程。
2. **目标存在、旧目录不存在**：`skipped-new-exists`，静默（幂等）。
3. **目标存在、旧目录存在**：
   - 目标顶层条目**全部**在 `ELECTRON_SHELL_ENTRIES` 白名单内（空目录也算）→ 空壳/纯缓存，允许迁移；
   - 任意非白名单条目（`Local Storage`、`Preferences`、`IndexedDB`、`LOCK`、普通文件等）→ 视为真实新数据，`skipped-new-exists` + 告警，**绝不覆盖**；
   - 白名单定义在文件内，中文注释明确“空壳/纯缓存”判据：Electron/Chromium 在窗口加载前可能生成的缓存与引导项；保守优先，无法确认就跳过。

### 2.2 空壳目标的两种搬运

- **快路径（目标未被锁）**：`rename(current → backup)` → `rename(legacy → current)` → 删备份；任一步失败恢复备份并保留旧目录。
- **合并回退（目标被 Chromium 锁住）**：Windows 不允许 rename 打开中的目录/条目，因此不再挪目标：
  1. 再次确认目标全部为白名单；
  2. 预检旧目录真实条目在目标中无同名冲突；
  3. 逐项 `rename(legacy/<entry> → current/<entry>)`，每项前再查一次目标是否被 Electron 抢先创建；
  4. 出现同名/中途错误 → 按相反顺序回滚已搬条目，旧目录保留；同名视为真实新数据，跳过 + 告警；
  5. 全部搬完后，旧目录只剩白名单缓存/引导项（或已空），整目录 `rm` 删除；删不掉只留下缓存残渣，下次启动按“旧目录只剩空壳”静默清理。
- `rename` 对 `EPERM/EBUSY/ENOTEMPTY` 做 8 次 × 20ms 瞬时重试（实测 Chromium 启动初期约 20ms 自行释放）；其他错误不重试、安全失败。
- 迁移失败只告警（`warn` 自身抛错也被吞掉），不阻断启动；不删除任何未确认安全的目录。
- `prepareElectronShell` 固化顺序：`setName(productName)` → `getPath('appData')` → 迁移 → `whenReady()`；`shell/main.mjs` 的 `createElectronShell` 调它，真实 Electron 集成测试也调它，保证测的就是生产路径（不导入 `main.mjs`，避免底部自启完整壳）。

### 2.3 红线段落对照

| 红线 | 实现 |
|---|---|
| 首次启动旧数据完整落到 `Skylight`，旧目录消失/清空 | 快路径整目录换名；合并回退搬真实条目后删旧目录；真实 Electron 测试断言 marker 在 `Skylight`、`dsh-pane` 不存在 |
| 第二次启动幂等，不重复搬/覆盖 | 旧目录不存在直接 `skipped-new-exists`；旧目录只剩白名单缓存时静默清理 |
| 新目录已有真实数据绝不覆盖 | 顶层非白名单即跳过 + 告警；合并中同名即回滚 + 告警 |
| Electron 预建空壳/纯缓存仍迁移 | 白名单分类 + 快路径/合并回退；真实 Electron 预创建缓存场景已覆盖 |
| 失败只告警、不阻断、旧目录保留 | 所有失败分支 `reportFailure` 后返回；回滚已搬条目；`prepareElectronShell` 捕获异常只 `warn` |
| 不改无关契约 | 状态集合、导出面、存储根、错误码均未改 |

## 3. 测试

### 3.1 单元 / 调用点测试

`test/skylight-migration.test.mjs`：13 条既有断言原样保留，新增 16 条，共 29 条，全绿（约 3.5s）：

- 空壳、纯缓存空壳被旧数据整体替换；
- 真实新数据跳过 + 告警；缓存与真实数据混合时整体跳过；
- `LOCK`/未知文件、目标为非目录时保守跳过；
- 检查后目标以空壳/真实数据出现两条竞态分支；
- 快路径换名失败恢复空壳、备份 rename 失败保留双方；
- Electron 锁住目标时合并成功且无告警；合并中途失败回滚旧目录；清理失败下次启动静默清掉；合并途中目标出现同名真实数据不覆盖；
- 调用点：fake electron 断言事件严格为 `setName:Skylight → getPath:appData → whenReady`，迁移在 ready 前完成，`getPath` 抛 EPERM 只告警不抛；
- 调用点：`createMainHost` 的 `launcherMigration` 在 `migrate` 之后、`acquire` 之前恰好调用一次，参数 `{ env, warn }` 同一引用，失败只告警仍继续 acquire。

`test/serial-cli-launcher.test.mjs`：新增 2 条（共 51 条）——临时 HOME 下旧 `launcher.json` 的迁移发生在 `readPrefs` 之前（`askBeforeLaunch:false` 直接走启动分支，退出码 4）；设置 `DSH_SERIAL_LAUNCHER_PREFS` 覆盖时跳过迁移、旧文件与新默认位置都不动。

### 3.2 真实 Electron 集成测试

新增 `test/userdata-migration-electron.test.mjs`（2 条，`npm test` 自动纳入）：

- 使用真实 `electron.exe`、真实文件系统、真实生产迁移函数 `prepareElectronShell`；
- Chromium profile 全部圈在 Windows `%TEMP%` 下新建临时目录，`--user-data-dir` 指向临时目录，绝不读写真实 `%APPDATA%`；
- 场景 A：`dsh-pane` 预置 `Local Storage/leveldb/000005.ldb` marker + `Preferences`，`Skylight` 预置缓存空壳，`--user-data-dir=Skylight`（Electron 会锁住缓存）；
- 场景 B：`Skylight` 启动时不存在，Chromium profile 放另一临时目录，fixture 仅把 userData 固定到生产路径做隔离；
- 每个场景跑两次：第一次断言 `warnings=[]`、marker 能从应用解析到的 userData 读到、`Preferences` 落到 `Skylight`、`dsh-pane` 不存在、appData 只剩 `Skylight`；第二次断言幂等、不覆盖、无新告警；
- 结果：2/2 通过，约 2.4s。

### 3.3 变异红证（回滚修复 → 红；恢复 → 绿）

把 `shell/userdata-migration.mjs` 临时替换为修复前逻辑（目标存在即跳过；rename 失败告警），保留同名 `prepareElectronShell`：

```text
✖ real Electron: 目标已被 Electron 预建成纯缓存空壳时仍迁移旧 userData
  AssertionError: 应用解析到的 userData 里能读到旧数据
  + actual: null
  - expected: 'OLD-LOCAL-STORAGE-MARKER'

✖ real Electron: 首次启动目标不存在时把 dsh-pane 整目录迁到 Skylight
  AssertionError: Expected values to be strictly deep-equal:
  + [ '[shell] userData 目录迁移失败（EPERM），继续启动' ]
  - []
ℹ tests 2 / pass 0 / fail 2
```

恢复修复文件（`cmp` 字节一致）后：

```text
✔ real Electron: 目标已被 Electron 预建成纯缓存空壳时仍迁移旧 userData (1165ms)
✔ real Electron: 首次启动目标不存在时把 dsh-pane 整目录迁到 Skylight (1157ms)
ℹ tests 2 / pass 2 / fail 0
```

变异文件仅存在于 `/tmp/userdata-migration.fixed.mjs` 备份与临时替换过程，恢复后未留残余；红/绿日志在 `/tmp/userdata-electron-red.log`、`/tmp/userdata-electron-green.log`。

## 4. 全量 `npm test` 与基线对账

| 口径 | 基线 dedcac3 | 本次修复后 | 差 |
|---|---|---|---|
| tests | 1649 | 1669 | +20（新增测试） |
| pass | 1626 | 1646 | +20 |
| fail | 13 | 13 | 0（同一批环境项） |
| skipped | 10 | 10 | 0 |
| duration | 242232ms | 234994ms | 正常波动 |

> 脚注（两种「失败计数」口径）：本记录的 **13 条**是**未导出 `GIT_DIR`** 的测量口径，其中 3 条是 `test/encoding.test.mjs` 的假红（本 worktree 的 `.git` 指向 Windows 路径，`git check-attr` / `git ls-files` 子进程退出 128）；导出 `GIT_DIR`/`GIT_WORK_TREE` 后的标准工作区口径是 **10 条**，与 README 状态行一致。两者差的就是这 3 条 encoding 假红，不是代码差异。

基线 13 条红与本次逐条一致：

- ensure-electron 4 条；
- host-composition 2 条；
- serial-cli-launcher 2 条（`TEMP/TMP 还原成稳定目录` 两条）；
- intermittent-tools 1 条（`serial_session open forwards presence options...`）；
- ssh-profile-client 1 条（SSH 草稿卡 profile 字段）；
- 工作区 git 环境导致的 encoding 3 条（`.gitattributes` / 跟踪文本 LF 断言）：本 worktree 的 `.git` 指向 Windows 路径，`npm test` 未带 `GIT_DIR` 时 git 子进程退出 128；按基线同样方式导出 `GIT_DIR`/`GIT_WORK_TREE` 后 `test/encoding.test.mjs` 6/6 通过。

已知 flake `test/client.test.mjs:727`、`test/shell-mount.test.mjs:124` 本次未红，无需单独复跑。架构守卫 `test/architecture.test.mjs` 29/29 通过。

## 5. 变更文件与新测试数

| 文件 | 变化 |
|---|---|
| `shell/userdata-migration.mjs` | 新增 340 行（迁移实现 + 启动准备；从 `shell/main.mjs` 抽出并重写） |
| `shell/main.mjs` | +7 / -79（改为调用 `prepareElectronShell`，保留导出面） |
| `test/skylight-migration.test.mjs` | +564 / -2（新增 16 条；既有 13 条未改断言） |
| `test/serial-cli-launcher.test.mjs` | +55（新增 2 条调用顺序/覆盖测试） |
| `test/userdata-migration-electron.test.mjs` | 新增 203 行（2 条真实 Electron 集成测试） |
| `README.md` | +6 / -6（N-2 计数、N-4 非 Windows 旧路径、迁移语义与测试总数） |
| `deliverables/U-修复Skylight首次启动userData迁移-自测记录.md` | 本记录 |

新增测试 20 条：userData 单元/调用点 16 + serial-cli 调用顺序 2 + 真实 Electron 集成 2。

评审遗留项：N-1 两条调用点测试已补；N-2 `README.md` 两处 “5” 已改（4/这几个）；N-4 非 Windows 旧 launcher 路径已补；N-3 按卡片要求未动。

## 6. 未验证项与残余风险

1. **未启动完整壳窗口验证 localStorage 实际读回**：真实 Electron 测试验证了迁移函数、文件落位与应用解析到的 userData；没有开窗让渲染层真正读取 LevelDB。原因是完整壳会拉起主机/占用真实管道，超出本段可隔离范围。
2. **未触碰真实 `%APPDATA%` / 已安装 `Skylight.exe` / 已修好的本机 profile**（任务红线）。因此“真实用户机器上从 0.4.0 升级”的场景只由临时目录 fixture 覆盖。
3. **只在 WSL 里跑 Windows 版 Electron**；原生 Windows 与 Linux/macOS Electron 未实跑。代码只用跨平台 `fs/promises` 与 `path.join`，但非 Windows 的目录 rename/锁行为未实测。
4. **已用过有 bug 0.4.0 且新 profile 里已有更多真实数据的用户**：按红线保守跳过 + 告警，不合并旧数据。白名单只认 Chromium 缓存/引导项；`Local Storage`/`Preferences` 等一律视为真实新数据。
5. **合并回退的中途回滚是尽力而为**：若回滚 rename 本身失败（极端权限/占用），旧数据可能一部分已在新目录、一部分留在旧目录；不会删除未确认数据，但会告警。真实 Electron 测试中未出现。
6. **同名条目竞态窗口**：合并前/每项搬运前会检查目标同名条目，但 Windows `rename` 语义本身可覆盖已存在文件；生产顺序是迁移完成前不 `whenReady()`，渲染层尚未创建 `Local Storage`/`Preferences`，实测未触发。若未来在 ready 后才迁移，需要改用排他复制方案。
7. **旧目录只剩缓存但删除失败**：本次仍返回 `moved` 且不告警，下一次启动静默清理；期间旧目录可能短暂存在，但里面只有白名单缓存，不含真实用户数据。
