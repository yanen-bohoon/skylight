# 第五单元报告（评审收口：隔离护栏 + 只读守卫 + 解析收紧 + 交付清单）

## ① 分支 / HEAD / 基准 / range / 文件清单

| 项 | 值 |
|---|---|
| 分支 | `rune-recon` |
| 交付提交 | 本报告所在提交（`git log -1 --format=%H -- deliverables/rune-prototype/REPORT-第五单元.md`）；提交信息「第五批：评审收口（隔离护栏 + 只读守卫 + 解析收紧 + 最终交付清单）」 |
| 基准（main / merge-base） | `73120cf4386108dd919562fcb21afcdbd33b5a5f` |
| 第四批交付（本批父提交） | `ed211b178154d57313b9d237de81a35bd8ada0f3` |
| git range | `main..HEAD`（8 个提交：前四批 + 本批）；本批 diff 以 `ed211b1..HEAD` 为准 |
| 工作区 | 干净（`git status --short` 空；第四批评审报告 `REVIEW-第四单元.md` 本批随交付入档） |

本批文件清单（`ed211b1..HEAD`）：

- 代码：`app/main.mjs`（隔离护栏 `instanceIsolationRefusal`、隔离实例跳过存储根/launcher 迁移、
  `instanceFrom` 精确解析、JSDoc 归属修正）
- 原型：`deliverables/rune-prototype/app/src/host_source.rs`（`ALLOWED_RPC_ACTIONS` 运行期白名单 +
  `readonly_guard` 4 条测试）
- 脚本：`deliverables/rune-prototype/scripts/host-isolated.ps1`（所有权标记、PID/命令行身份校验、
  `-Clean` 拒绝、实例名校验）
- 测试：`test/host-instance.test.mjs`（边界补测）、`test/host-isolation.test.mjs`（新）
- 文档：`deliverables/rune-prototype/app/README.md`、
  `deliverables/rune-prototype/evidence/p4/REPORT.md`、`deliverables/rune-prototype/03-原型实施计划.md`、
  `deliverables/rune-prototype/README.md`、`deliverables/rune-prototype/REVIEW-第四单元.md`（入档）、
  `REPORT-第五单元.md`、`FINAL-DELIVERY.md`、`evidence/p5/REPORT.md`
- 证据：`deliverables/rune-prototype/evidence/p5/`（`isolation/`、`readonly/`、`tests/`、`SHA256SUMS.txt`）

## ② 收口项逐项

### 1. 隔离护栏（评审问题①，中低）

**问题**：`--instance` 只改管道后缀；单独使用时锁/发现目录仍在平台默认根，并行会互覆盖锁，
退出时 `closeShared` 会 `rm(host.lock.json)`，可能删掉生产锁。

**改动**（`app/main.mjs`）：

- 新增导出 `instanceIsolationRefusal({instance, directory, env, platform, home})`：实例非空且实际
  锁/发现目录等于平台默认根（先剥掉 `SKYLIGHT_HOME`/`IO_WORKBENCH_HOME` 再算）时返回拒绝原因；
  `SKYLIGHT_HOME` 恰好指回默认根、大小写/斜杠变体也算未隔离。win32 用 `path.win32.resolve` +
  小写比较，其它平台用本机 `resolve`。
- `createMainHost` 在**任何迁移/建目录/拿锁之前**检查，抛 `TypeError`（`code='EINSTANCE_ISOLATION'`），
  入口 `main()` 捕获后打印 `[host] 启动失败：…` 并 `exitCode=1`。
- 缺省 `directory` 改为 `resolveHostDirectory({env, platform, home})`（与 `env` 参数一致；生产入口
  `env === process.env`，行为不变）；`resolveLockPaths`/`createAnnouncement` 都使用解析后的目录。

**测试**（`test/host-isolation.test.mjs`）：

- 纯函数：win32/POSIX 默认根拒绝、`SKYLIGHT_HOME` 指回默认根拒绝、大小写/斜杠变体拒绝、
  显式根放行、无实例永远放行；
- `createMainHost`：默认根 + `instance` 拒绝，且 `migrate/storageMigration/launcherMigration/acquire`
  桩零调用、默认根目录不存在；
- 真实入口子进程：`--shell=never --instance=standalone`（无 `SKYLIGHT_HOME`，HOME/LOCALAPPDATA
  指向临时目录）退出码 1、stderr 含 `--instance`/`SKYLIGHT_HOME`，默认根与整个临时 HOME 无任何文件。

**隔离 e2e**（`evidence/p5/isolation/`）：加固后的 `host-isolated.ps1 start/status/stop -Clean`
（`D:\rune-p5-host\home`、`--instance=p5`）启动（pid 44700，`http://127.0.0.1:58776`，/health
`state=running version=0.4.0`）→ shutdown `{"accepted":true,"total":0}` → home 删除；真实用户目录
（`%LOCALAPPDATA%\skylight`、`skylight-cli`、`dsh-serial-log`、`%APPDATA%\skylight`）启停前后
文件数/字节/路径树哈希一致（`user-dirs-before.txt` 与 `user-dirs-after.txt`）。

### 2. 隔离外写入（评审问题②，中低）

**触发路径确认**（`test/host-isolation.test.mjs`「触发路径」用例）：`createMainHost` 默认会无条件
调用 `migrateLauncherPrefs({env, warn})`，其新位置解析为 Windows `%LOCALAPPDATA%\skylight-cli\launcher.json`、
其它平台 `~/.skylight-cli/launcher.json`，旧位置为 `%LOCALAPPDATA%\dsh-serial-log\launcher.json`/
`~/.dsh-serial-log/launcher.json`，都在 `SKYLIGHT_HOME` 之外；用例直接调用 `migrateLauncherPrefs`
复现 `status='moved'`（旧文件被移走、新文件写出）。同类的 `migrateStorageRoot` 迁移源为
`~/.dsh/storages/io-workbench/{ssh,logs}`，也在隔离根之外。

**改动**（`app/main.mjs`）：`instance !== ''`（隔离实例）时跳过 `storageMigration` 与
`launcherMigration`，并 `warn('[host] 隔离实例（--instance）：跳过存储根与启动器偏好迁移（迁移源在隔离存储之外）')`；
`migrate`（只作用于 `dataDir`/`logsDir`，已由 `SKYLIGHT_HOME` 隔离）与 `acquire` 照常。

**证据**：

- `createMainHost` 隔离实例用例：`calls === ['migrate','acquire']`（storage/launcher 桩未调用），
  `host.paths.pipe` 以 `.p4` 结尾、`host.paths.lockFile` 在隔离目录；
- 真实入口隔离实例用例：`SKYLIGHT_HOME=iso-home` + `--instance=p5iso`，预置隔离外
  `dsh-serial-log/launcher.json`；启动后旧文件逐字节原样、`skylight-cli/launcher.json` 不存在，
  隔离外用户 HOME 目录树 SHA256 前后一致；`sessions.list` 可答、`host.shutdown` 后退出 0；
- 真实用户目录前后快照见上条（`%LOCALAPPDATA%\skylight-cli` 仍 MISSING）。

### 3. 脚本校验（评审问题③，低）

**改动**（`deliverables/rune-prototype/scripts/host-isolated.ps1`）：

- `start` 校验实例名（`^[A-Za-z0-9._-]{1,64}$` 且非 `.`/`..`），并写所有权标记
  `$HostHome\.host-isolated.json`（`tool/instance/hostHome/hostEntry/pid/startedAt`）；已有标记属于
  别的实例时拒绝覆盖。
- `Test-OwnedProcess`：仅当进程名 `node`、`Win32_Process.CommandLine` 同时含本仓库 `app\main.mjs`
  绝对路径与 `--instance=<本次实例>` 时认为归属本脚本；`stop` 只在通过时发 `host.shutdown` 或
  `Stop-Process -Force`，否则打印 `REFUSE_SHUTDOWN`/`REFUSE_KILL` 不动进程。
- `-Clean` 前 `Assert-OwnedHome`：标记必须存在、`instance` 与 `hostHome` 都匹配，否则
  `REFUSE_CLEAN …` 且 exit 1、不删除目录。

**证据**（`evidence/p5/isolation/ownership-refusals.txt` + `e2e-*.txt`）：

- 未带标记目录 `stop -Clean` → `REFUSE_CLEAN D:\rune-p5-refuse\home 没有本脚本的隔离标记…`，
  exit=1，`keep.txt` 保留；
- 标记实例名 `other`、`-Instance p5 -Clean` → `REFUSE_CLEAN 标记实例 'other' 与 -Instance 'p5' 不一致`，
  exit=1，`keep.txt` 保留；
- pid 文件与 discovery 指向无关 node 进程（pid 19676）→ `REFUSE_SHUTDOWN discovery pid=19676 …`
  与 `REFUSE_KILL pid=19676 …`，无关进程存活（`UNRELATED_ALIVE`）；
- 正常隔离实例：`STARTED` → `RUNNING … version=0.4.0` → `SHUTDOWN_REQUESTED {"accepted":true,"total":0}`
  → `CLEANED` → home 目录 GONE。

### 4. 只读守卫（评审问题④，低）

**改动**（`deliverables/rune-prototype/app/src/host_source.rs`）：

- `const ALLOWED_RPC_ACTIONS: &[&str] = &["host.status", "sessions.list"]`；`rpc()` 在发 HTTP 前
  强制检查，白名单外返回 `Err("只读守卫：不允许的 Host 动作 …")`（运行期守卫）。
- `#[cfg(test)] mod readonly_guard` 4 条测试（只扫描 `#[cfg(test)]` 之前的生产源码）：
  1. `whitelist_is_exactly_two_readonly_actions`：白名单冻结为两条；
  2. `rpc_call_sites_stay_readonly`：解析每个 `rpc(...)` 第 4 参数，去重后必须恰为两条白名单动作
     （动态表达式记为 `<dynamic:…>` 按红处理）；
  3. `production_source_has_no_write_tokens`：生产源码不得含 `serial.write/open/close/reset/setSignals`、
     `sessions.open/close/activate`、`host.shutdown/restart`、`ssh.open/write/close`；
  4. `rpc_rejects_write_action_before_network`：对写动作在不发起连接（刚释放的本地端口）时即返回
     `只读守卫` 错误。

**验证与变异自证**（`evidence/p5/readonly/`）：

- 干净：`cargo test --target-dir "D:\rune-target" --bin rune-skylight-prototype readonly` → **4 passed**；
  `overflow_keeps_stable_line_keys` → **1 passed**（`guard-clean-and-overflow.txt`）。
- 变异：在 `run()` 的 `host.status` 调用后插入
  `let _ = rpc(&host, port, &discovered.token, "serial.write", "{\"sessionId\":\"serial-1\",\"data\":\"00\"}");`
  → **2 passed / 2 failed**，`production_source_has_no_write_tokens` 报「生产代码出现写动作
  serial.write」、`rpc_call_sites_stay_readonly` 差异 `["host.status","serial.write","sessions.list"]`
  vs `["host.status","sessions.list"]`，EXIT=101（`guard-mutation-red.txt`）。已还原，还原后重跑 4/4
  通过（见 `guard-clean-and-overflow.txt`；随后全量测试也基于还原后的源码）。

### 5. 解析收紧（评审问题⑤，建议）

**改动**（`app/main.mjs` `instanceFrom`）：只接受两种完整形式 `--instance=NAME` 与 `--instance NAME`；
任何以 `--instance` 开头但既不是 `--instance` 也不以 `--instance=` 开头的参数（`--instancefoo`、
`--instancefoo=bar`、`--instancex=1`、`--instance-ish=p4`）直接抛 `TypeError`，不再把后续 token 当作
实例名；空格形式的下一 token 若以 `-` 开头或缺值则报 `needs a value`；值仍限制 `1..64 [A-Za-z0-9._-]`，
并拒绝单独的 `.`/`..`。

**测试**（`test/host-instance.test.mjs` 第二条 + `test/host-isolation.test.mjs`）：
`--instancefoo bar` 等报错、`--xinstance=p4` 忽略、`--instance` 缺值/后跟开关报错、`.`/`..` 拒绝、
64 位通过、65 位拒绝、两种形式后值覆盖。

### 6. 文档（评审问题⑥）

- `deliverables/rune-prototype/app/README.md`：把「只使用确定性夹具…未接 Host」改为「默认夹具，
  `SKYLIGHT_SOURCE=host` 时为真实 Host 只读接入」，并补充第五批护栏/只读守卫说明；
- `deliverables/rune-prototype/evidence/p4/REPORT.md`：更新「生产只认 `--shell=never|auto`」为第四批
  新增 `--instance` 与第五批单独使用拒绝护栏；
- `app/main.mjs`：把被 `instanceFrom` 隔开的 `shellModeFrom` JSDoc 移回 `shellModeFrom` 上方，
  `instanceFrom` 保留并更新自己的注释；
- 同步更新 `03-原型实施计划.md`（§0.3 第五批状态、§6 未覆盖项）、`deliverables/rune-prototype/README.md`
  （第五批摘要、evidence/p5、最终交付链接），并写本报告、`evidence/p5/REPORT.md` 与 `FINAL-DELIVERY.md`；
  因 `evidence/p4/REPORT.md` 有改动，同步更新 `evidence/p4/SHA256SUMS.txt` 对应行（复验 32/32 OK），
  新生成 `evidence/p5/SHA256SUMS.txt`（12/12 OK）。

### 7. 交付清单

`deliverables/rune-prototype/FINAL-DELIVERY.md` 已按联合评审五项组织（①工作区/版本/文件分类；
②Windows 构建/隔离 Host/原型/性能/测试复跑；③入口与截图/性能索引；④未验项与 Host 接口缺口；
⑤边界声明与证据索引含 `REVIEW-第四单元.md`、各 `REPORT-*.md`、`SHA256SUMS`）。

## ③ 验证命令与结果（Windows 11，本机）

| 命令 | 结果 | 证据 |
|---|---|---|
| `node --test test\host-instance.test.mjs test\host-isolation.test.mjs` | 9 pass / 0 fail（1.4s） | `evidence/p5/tests/host-instance-isolation.txt` |
| `node --test test\host-lock.test.mjs test\host-rpc.test.mjs` | 50 pass / 0 fail（72.5s） | 本报告 |
| `node --test test\encoding.test.mjs` | 6 pass / 0 fail | 本报告 |
| `node --test test\host-entry.test.mjs test\architecture.test.mjs test\architecture-guard-mutations.test.mjs` | 65 pass / 0 fail | 本报告 |
| `cargo test --target-dir "D:\rune-target" --bin rune-skylight-prototype readonly` | 4 pass / 0 fail | `evidence/p5/readonly/guard-clean-and-overflow.txt` |
| `cargo test --target-dir "D:\rune-target" --bin rune-skylight-prototype overflow_keeps_stable_line_keys` | 1 pass / 0 fail | 同上 |
| `node --test --test-isolation=none "test/*.test.mjs"` 第 1 次 | 1881 tests / 1872 pass / 5 fail / 4 skipped（281s） | `evidence/p5/tests/npm-test.txt` |
| 同上第 2 次 | 1881 tests / 1872 pass / 5 fail / 4 skipped（283s） | `evidence/p5/tests/npm-test-rerun.txt` |
| 两项偶发红单独复跑 | `host-migration` 6/6、`userdata-migration-electron` 3/3 | `evidence/p5/tests/flaky-standalone.txt` |
| `host-isolated.ps1 start/status/stop -Clean` | 启停/健康/清理通过；用户目录不变 | `evidence/p5/isolation/` |
| `host-isolated.ps1` 拒绝场景 | 未标记/实例不符 `REFUSE_CLEAN`；无关 PID `REFUSE_SHUTDOWN`+`REFUSE_KILL` | `evidence/p5/isolation/ownership-refusals.txt` |
| `sha256sum -c evidence/p5/SHA256SUMS.txt` | 12/12 OK | `evidence/p5/SHA256SUMS.txt` |
| `sha256sum -c evidence/p4/SHA256SUMS.txt` | 32/32 OK（同步更新 REPORT.md 行后） | `evidence/p4/SHA256SUMS.txt` |

全量测试说明：两次都含第四批已确认的 4 项既有红（`host-composition`、`intermittent-tools`、
`skylight-migration`、`storage-root-migration`）；第 5 项两次不同（第 1 次 `userdata-migration-electron.test.mjs:154`，
第 2 次 `host-migration.test.mjs:187`），单独跑均全绿，且二者导入的 `app/migrate.mjs`、
`shell/userdata-migration.mjs` 本批未改动；属 `--test-isolation=none` 全量串行共享进程下的既有偶发，
本批改动无新增红。测试数 1881 = 第四批 1874 + 本批新增 7（`host-instance` +1、`host-isolation` +6）。

## ④ 未验项 / 限制

- Host：原型仍只读、固定第一个串口会话；无写动作、SSH 终端流、多会话切换、`since` 回放；隔离实例需
  独立 `SKYLIGHT_HOME` + 唯一 `--instance`（单独 `--instance` 现已拒绝启动）；同一 `SKYLIGHT_HOME`
  下不同 `--instance` 仍共享锁/发现目录（文档要求每实例独立根）。
- UI/交互：过滤/归档/历史/查看器/退出/黑名单规则表、SSH 终端、真实设备/烧录未做；IME 候选窗、
  三键最小化/还原与拖拽自动化、无障碍、浅色其余浮层未验；4K/高 DPI 性能与长时 soak 未测。
- 性能：仍为第四批单次参考口径（未做冻结后重复/配对矩阵）；本次未重采。
- `host-isolated.ps1` 的 WSL 直接调用注意：从 WSL 调 `powershell.exe -File ... start` 时，interop 会等到
  后台 Host 退出才返回（期间脚本已输出 `STARTED`）；在 Windows 终端或以后台任务方式运行不受影响。

## ⑤ 建议 / 结论

1. 第四批独立评审的 6 项（①–⑤ 问题 + ⑥ 文档）均已收口，另有脚本/解析边界与只读静态+运行期守卫；
   未发现阻塞项。
2. 只读守卫现为「运行期白名单 + 测试冻结」：若后续要加 `serial.open`/`sessions.close` 等写能力，
   必须同步改 `ALLOWED_RPC_ACTIONS` 与 `EXPECTED_RPC_ACTIONS`（测试会强制红），并在独立评审后再开。
3. 最终交付按 `FINAL-DELIVERY.md` 执行；不合并 main、不替换安装、不接真实设备/私钥/生产数据。
