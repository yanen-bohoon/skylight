# 第五批证据索引（隔离护栏 + 隔离外写入 + 脚本校验 + 只读守卫 + 解析收紧）

日期：2026-12-19（本机 Windows 11 / Node v24.15.0 / Rust 1.100.1 / PowerShell 5.1）。
所有 cargo 命令显式 `--target-dir "D:\rune-target"`；隔离实例只用 `D:\rune-p5-host\home` +
`--instance=p5`，未触碰/重启生产 Host，未写真实用户目录。

## 1. 隔离护栏（评审①）

| 证据 | 内容 |
|---|---|
| `tests/host-instance-isolation.txt` | 9/9 pass：`instanceFrom` 边界 2 条、`instanceIsolationRefusal` 纯函数、`createMainHost` 拒绝/放行、真实入口退出 1、launcher 触发路径、隔离实例启动 |
| `isolation/user-dirs-before.txt` / `user-dirs-after.txt` | 真实用户目录（`%LOCALAPPDATA%\skylight`、`skylight-cli`、`dsh-serial-log`、`%APPDATA%\skylight`）在隔离实例启动/停止前后逐项一致（文件数/字节/路径树哈希） |

实现：

- `app/main.mjs` 新增 `instanceIsolationRefusal({instance, directory, env, platform, home})`：
  `instance !== ''` 且实际锁/发现目录等于「忽略 `SKYLIGHT_HOME`/`IO_WORKBENCH_HOME` 后的平台默认根」
  时返回拒绝原因；`SKYLIGHT_HOME` 指回默认根、大小写/斜杠变体同样拒绝。
- `createMainHost` 在**任何迁移/建目录/拿锁之前**检查并抛 `EINSTANCE_ISOLATION`；`instance === ''`
  时行为不变（`host-lock`/`host-rpc` 50/50）。
- 真实入口 `node app\main.mjs --shell=never --instance=standalone`（无 `SKYLIGHT_HOME`，HOME/
  LOCALAPPDATA 指临时目录）退出码 1，stderr 含 `--instance` 与 `SKYLIGHT_HOME` 提示；
  默认存储根与整个临时 HOME 都没有任何文件（`snapshotTree === []`）。

## 2. 隔离外写入（评审②）

| 证据 | 内容 |
|---|---|
| `tests/host-instance-isolation.txt` 后 2 条 | 「触发路径」：不隔离时 `migrateLauncherPrefs` 返回 `moved` 并改写隔离外的 `%LOCALAPPDATA%\skylight-cli\launcher.json`；「隔离实例」：真实入口启动后旧文件逐字节原样、隔离外新位置不存在，隔离外用户 HOME 目录树 SHA256 前后一致 |
| `isolation/user-dirs-before.txt` / `user-dirs-after.txt` | 真实隔离实例（`p5`）启停前后真实用户目录树哈希不变（`skylight-cli` 仍 MISSING） |

实现：`createMainHost` 在 `instance !== ''` 时跳过 `storageMigration`（旧源 `~/.dsh/storages/io-workbench`）
与 `launcherMigration`（旧/新 `%LOCALAPPDATA%\dsh-serial-log|skylight-cli\launcher.json`），并发出一条
`[host] 隔离实例（--instance）：跳过存储根与启动器偏好迁移（迁移源在隔离存储之外）` 告警。
测试断言 `storageMigration`/`launcherMigration` 桩未被调用，`migrate`（隔离根内）与 `acquire` 照常。

## 3. 脚本校验（评审③）

| 证据 | 内容 |
|---|---|
| `isolation/e2e-start.txt`、`e2e-status-stop.txt` | 加固后的 `host-isolated.ps1 start`（写入 `.host-isolated.json` 标记）→ `status`（`RUNNING pid=44700 ... version=0.4.0`）→ `stop -Clean`（`SHUTDOWN_REQUESTED {accepted:true,total:0}`、`CLEANED`、home 删除） |
| `isolation/ownership-refusals.txt` | （a）未带标记的目录 `stop -Clean` → `REFUSE_CLEAN ...`、exit 1、目录文件保留；（b）pid 文件与 discovery 指向无关 node 进程 → `REFUSE_SHUTDOWN` + `REFUSE_KILL`、无关进程存活；（c）标记实例名与 `-Instance` 不一致 → `REFUSE_CLEAN ... 不一致`、exit 1、文件保留 |

实现：`start` 写 `$HostHome\.host-isolated.json`（`tool/instance/hostHome/hostEntry/pid/startedAt`），
入口校验实例名 `1..64 [A-Za-z0-9._-]` 且非 `.`/`..`；`stop` 通过 `Win32_Process.CommandLine`
核对「本仓库 `app\main.mjs` + `--instance=<本次实例>`」才发 shutdown/`Stop-Process -Force`；
`-Clean` 前要求标记存在、实例名与 `hostHome` 都匹配才递归删除。

## 4. 只读守卫（评审④）

| 证据 | 内容 |
|---|---|
| `readonly/guard-clean-and-overflow.txt` | `cargo test --bin rune-skylight-prototype readonly` → **4 passed**；`overflow_keeps_stable_line_keys` → **1 passed** |
| `readonly/guard-mutation-red.txt` | 变异：在 `run()` 的 `host.status` 调用后插入 `rpc(..., "serial.write", ...)` → **2 passed / 2 failed**（`production_source_has_no_write_tokens`、`rpc_call_sites_stay_readonly`），exit 101；已还原 |

实现：`host_source.rs` 新增 `ALLOWED_RPC_ACTIONS = ["host.status", "sessions.list"]`，`rpc()` 在发起
连接前拒绝白名单外动作；`readonly_guard` 测试模块（只扫描 `#[cfg(test)]` 之前的生产代码）：
1. `whitelist_is_exactly_two_readonly_actions`：白名单冻结为两条只读动作；
2. `rpc_call_sites_stay_readonly`：解析所有 `rpc(...)` 第 4 参数，去重后必须恰为两条白名单动作；
3. `production_source_has_no_write_tokens`：生产源码不得出现 `serial.write/open/close/reset/setSignals`、
   `sessions.open/close/activate`、`host.shutdown/restart`、`ssh.open/write/close`；
4. `rpc_rejects_write_action_before_network`：`rpc(...,"serial.write",...)` 在不连接端口的情况下返回
   `只读守卫：不允许的 Host 动作`。

## 5. 解析收紧（评审⑤）

`tests/host-instance-isolation.txt` 第 2 条：`instanceFrom` 只认 `--instance=NAME` / `--instance NAME`；
`--instancefoo`、`--instancefoo=bar`、`--instancex=1`、`--instance-ish=p4` 报错（不再把后续 token 当实例名）；
`--instance` 缺值/后跟开关报错；拒绝 `.`/`..`；64 位允许、65 位拒绝；无关参数 `--xinstance=p4` 忽略。

## 6. 回归（Windows node / cargo）

| 命令 | 结果 | 证据 |
|---|---|---|
| `node --test test\host-instance.test.mjs test\host-isolation.test.mjs` | 9 pass / 0 fail | `tests/host-instance-isolation.txt` |
| `node --test test\host-lock.test.mjs test\host-rpc.test.mjs` | 50 pass / 0 fail（72.5s） | 最终报告记录 |
| `node --test test\encoding.test.mjs` | 6 pass / 0 fail | 最终报告记录 |
| `node --test test\host-entry.test.mjs test\architecture.test.mjs test\architecture-guard-mutations.test.mjs` | 65 pass / 0 fail | 最终报告记录 |
| `cargo test --target-dir "D:\rune-target" --bin rune-skylight-prototype readonly` | 4 pass / 0 fail | `readonly/guard-clean-and-overflow.txt` |
| `cargo test --target-dir "D:\rune-target" --bin rune-skylight-prototype overflow_keeps_stable_line_keys` | 1 pass / 0 fail | 同上 |
| 全量 `node --test --test-isolation=none "test/*.test.mjs"` 第 1 次 | 1881 tests / 1872 pass / 5 fail / 4 skipped | `tests/npm-test.txt` |
| 全量第 2 次 | 1881 tests / 1872 pass / 5 fail / 4 skipped | `tests/npm-test-rerun.txt` |

全量两次都含第四批已记录的 4 项既有红（`host-composition`、`intermittent-tools`、`skylight-migration`、
`storage-root-migration`）；第 5 项两次各不相同（第 1 次 `userdata-migration-electron.test.mjs:154`，
第 2 次 `host-migration.test.mjs:187`），单独跑均全绿（`tests/flaky-standalone.txt`：6/6 与 3/3），
且两者导入的模块（`app/migrate.mjs`、`shell/userdata-migration.mjs`）本批未改动；按 `--test-isolation=none`
串行共享进程下的既有偶发红处理，与本批改动无关。

## 7. 本轮验证时的环境观察

- WSL 直接调用 `powershell.exe -File host-isolated.ps1 start` 时，WSL interop 会等到后台 Host 退出
  才返回（期间脚本已输出 `STARTED`）；从 Windows 终端运行时不受影响。采集证据时用后台任务启动、
  另起进程 `status`/`stop`。
- PowerShell 5.1 输出中文经管道到 WSL 时是 CP936，证据文件已转 UTF-8（`iconv -f CP936 -t UTF-8`）。
