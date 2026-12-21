# U-Rune 替代前端 · 差距清单与分批实施报告

> 日期：2026-12-19 起；B8 更新 2026-12-21　分支：`rune-recon`　角色：集成/实施准备（单 worker）
> 基线：`main` = `73120cf4386108dd919562fcb21afcdbd33b5a5f`；开工 HEAD = `fa2b64e264dae52a4a95828eab5ffb335463ac2c`；
> `git merge-base main HEAD` = `73120cf`（`main` 是直系祖先，`main..HEAD` 共 15 个提交）。
> B6 同步：main 已推进到 `0eedd6a`（v1.3 Debug 只读观测契约冻结），merge commit `e462542` 已并入本分支；
> B6 代码与证据在该合并树上验证。
> B7 同步：main 已推进到 `1ba8fb3`（调试 A 终验合入），merge commit `bb6937e` 已并入本分支；
> B7 代码、包与证据在该合并树上生成（B7 证据按 §6.6 只留分支）。
> B8 同步：main 仍为 `1ba8fb3`（`git merge-base main HEAD` = `1ba8fb3`，main 为直系祖先）；
> B8 在 `rune-recon` `875ce8f` 上完成全量对红、九项隔离 E2E 与正式包隔离安装复核（证据 `evidence/b8/`），
> 未合 main、未 push、未覆盖本机现有安装、未接真实硬件；合入/推送待 Owner 授权。
> 任务更正：Owner 2026-12-19 明确“**合入 = 正式替代当前前端**”，撤销“保留默认前端、只并入独立原型”的上一版约束。

## 0. 结论（先看这里）

1. **B0 时点的 Rune 原型不能直接替代现前端**。当时它是一个**只读、单会话、夹具驱动**的视觉/交互原型：
   只调用 `host.status` / `sessions.list`，只订阅首个串口会话的日志流；串口发送、SSH、烧录、Debug 只读、
   历史回看、多会话分栏/切换/恢复、完整终端均**未实现**（多处按钮明确禁用并标注“原型未实现”）。
   上述能力已由 B1–B6 分批补齐并做隔离验证，详见 §6.1。
2. **B8 已完成（2026-12-21）**：最终树（`875ce8f`，含 v1.3 冻结 Host）全量 `npm test`
   **2039 tests / 2029 pass / 4 fail / 6 skipped**，无新增稳定红（4 红 = 2 条两树共同既有红 +
   2 条全量连跑负载波动，单跑均绿）；Rust **74/74**、release 构建通过、编码+架构守卫 **37/37**、
   12KB 工具预算 **12,287/12,288 B**；九项隔离 E2E 全部通过；正式包隔离安装/卸载/回滚 **87/87**。
   证据 `evidence/b8/`。真实硬件/真实 SSH/真实 Agent CLI 仍按原授权边界未验（§7）；
   **合 main、推送、覆盖本机现有安装待 Owner 授权**。
3. **B7 已切换入口与打包**：`package.json` 的 `main`/`start`/`files` 不再指向 Electron 壳，Host
   入口不再静态 import `shell/`；正式包（便携目录 + 安装/卸载/回滚脚本）不再包含
   `shell/`、`client.js`、`client-src/` 或 Electron。旧 Electron 源码仍留在仓库供既有契约测试与
   归档，但不在正常启动/分发路径上。
4. **B0–B8 已完成并提交**：B0 为基线证据/差距清单/计划；B1 为生产 Host 生命周期 + 随包官方 Node LTS
   运行时适配（§6.1、§6.5）。B1 验证含：隔离发布目录、PATH 无系统 Node、中文与空格路径、Host 单实例与重连、
   MCP stdio（initialize/tools/list/serial_status）、CLI `status`、原生模块 ABI（serialport/koffi/ssh2）、
   缺运行时明确报错。B2 为多会话模型/标签/分栏/切换/恢复（§3 B2、§6.1）：隔离假 Host 下真实 Rune 窗口
   3 会话（2 串口 + 1 SSH）项目分组、独立日志缓冲、分栏、改名/重试/关闭、重启恢复；`cargo test` 47/47、
   编码+架构守卫 37/37。B3 串口与 VT、B4 SSH、B5 烧录均已完成隔离验证（§6.1）：B5 接入 `serial.flash`
   计划/确认、日志来源标记（烧录/AI）与有界输出、窗口挂起/恢复、安全点取消与严格/间歇设备丢失呈现，
   `flashing` 场景改为真实数据驱动；`cargo test` 62/62、构建通过、编码+架构守卫 37/37。
   **B6** 接入壳专用 `devices.list`/`devices.state` 只读观测、`snapshotExcerpt`/`experimentExcerpt` 投影、
   历史/归档查看器（`logs.*`、`ssh.archive.get/now`）；真实 Rune 正式入口 + 隔离 Host + 模拟探针两轮 E2E：
   四场景、双窗隔离、跨最近 16 条滑出后仍展开/到期下一拍撤回、归档失效引用保留标识，窗口侧零 `debug.*`；
   `cargo test` 74/74、构建通过、编码+架构守卫 37/37，证据 `evidence/b6/`。
   **B7** 完成入口切换与正式包：`package.json` 去掉 Electron 启动/分发路径、Host 去静态壳依赖、随包
   Node LTS + 生产依赖 + 原生件，便携包 + 安装/卸载/回滚脚本在隔离目录验证；`cargo test` 74/74、
   release 构建、守卫 37/37、B7 定向 Node 测试 157/157，E2E 87/87，证据 `evidence/b7/`。
   **B8** 完成全量回归与替代验收：main vs 最终树逐名对红（2039/2029/4/6，无新增稳定红）、
   Rust 74/74、守卫 37/37、12KB 12,287/12,288 B、九项隔离 E2E、正式包隔离安装/卸载/回滚 87/87；
   证据 `evidence/b8/`；合 main/推送/覆盖本机安装待 Owner 授权。
5. 最终替代验收**已在含 `devicebar-electron` v1.3 只读投影冻结的新树上复核完成**（B8，最终树 `875ce8f`）；
   B6 已并入专家要求
   （四场景、跨 16 条窗口级验证、归档引用语义、隔离 Host + 模拟探针、不得用 Electron 通过代替 Rune 验收，§3 B6/§4）。
   B6 已在 main `0eedd6a` 的合并树上用真实 Rune 窗口 + 真实 `/mcp` 通道验证，B8 在 `875ce8f` 两轮复跑；未用真实 Agent CLI，
   驱动方式与宿主契约差异在 `evidence/b6/README.md` 如实列明。
   另按专家/协调者仓库瘦身口径，§6.6 列出拟随合入/不随合入清单：原始 evidence 与批量截图原图不随合入进 main，
   分支原件保留至归档验收；源码/脚本/文档/必要视觉基准不误排。
6. **品牌替换（item 144，2026-12-21）**：正常启动界面左上角已由 Skylight CN-EN 词标
   （图形 + `明窗` + `Skylight`，142×24）替换旧 `DSH` + `PANE` 标识，host 状态胶囊与整行布局/交互保留；
   浅色用 Ink `#1F2328`、深色用 White。真实窗口深浅色截图、正式包内启动与 B7 包级 E2E **87/87** 均通过，
   Rust **75/75**、守卫 **37/37**；详见 §6.7 与 `deliverables/rune-prototype/evidence/b7-brand/`。
7. **窗口标题收尾（2026-12-21）**：正式包窗口标题由 `Skylight Prototype` 改为 **`Skylight`**，
   任务栏不再带 `Prototype` 尾巴；6 个脚本的默认/查找标题同步。Win32 `GetWindowText` 与
   `tasklist /v` 双路取证为 `Skylight`；Rust **75/75**、守卫 **37/37**、B7 包级 E2E **87/87**；
   正式包重建为 1045 文件 / 181,588,508 B，`明窗.exe` SHA-256
   `e03e27524fbbbdc07e2de201a6497fe97313fa3ee9c341717d2e1541d04e30f7`。详见 §6.8 与
   `deliverables/rune-prototype/evidence/b7-title/`。

## 1. 已复用/已完成的基线验证

以下工作在任务更正前已完成，本轮直接复用，未重做。原始证据：
`deliverables/rune-prototype/evidence/merge-prep/`（README 有逐文件说明）。

### 1.1 仓库与差异分类

| 项 | 值 |
|---|---|
| 分支/HEAD | `rune-recon` / `fa2b64e2`（开工时工作区干净） |
| main / merge-base | `73120cf4` / `73120cf4`（直系后代，可 fast-forward） |
| `main..HEAD` | 609 files，+438,678 / −11，其中 150 个 PNG（二进制），净增约 24.49 MiB |
| 原型目录 | `deliverables/rune-prototype/` 共 602 files（app 13 / scripts 41 / evidence 509 / screenshots 22 / cjk-smoke 3 / 顶层文档 14） |
| 非 deliverables 改动 | `app/main.mjs`（+116/−6）、`.gitattributes`（+6）、`scripts/runtime-perf/{fixture.mjs,longline config}`（+166）、`test/{encoding,host-instance,host-isolation}.test.mjs`（+456/−5） |

非 deliverables 改动的用途/必要性（逐项）：

- `app/main.mjs`：新增**可选** `--instance` 实例后缀与隔离护栏；无 `--instance` 时管道名、锁/发现目录、
  迁移与启动路径全部保持原样（`instanceFrom([]) === ''`；生产 `buildHostSpawn` 只传 `--shell=…`，不传实例参数）。
  用途：原型/测试与生产 Host 并行而不共享锁；`test/host-instance.test.mjs`、`test/host-isolation.test.mjs` 锁定。
- `scripts/runtime-perf/fixture.mjs`：仅性能夹具透传 `RETEST_INSTANCE`（默认空 = 原行为）。
- `scripts/runtime-perf/runtime-perf.longline.config.json`：R3 冻结测量用的 1000 字符长行配置，测试/测量用途。
- `test/encoding.test.mjs`：`git check-attr` 改走 `--stdin`，修复 Windows 命令行长度上限导致的
  `ENAMETOOLONG`（main 基线该测试因此红；合并树转绿，语义断言未放宽）。
- `test/host-instance.test.mjs` / `test/host-isolation.test.mjs`：实例隔离与“启动期不越过隔离根”的回归测试。
- `.gitattributes`：把 `*.rs`、`*.toml`、`Cargo.lock`、`*.jsonl`、`*.py` 钉为 `text eol=lf`，满足编码守卫。

合入审计结论：**无** `target/`、`node_modules/`、`*.exe/dll/pdb`、私钥/`.env` 被跟踪；无其他构建产物。
绝对本机路径只出现在证据/报告（`C:\Users\Administrator` 变体 14 个证据文件 19 行 + 4 个顶层文档 9 行），
`app/src`、`scripts`、`cjk-smoke` 内为 0；无凭证/密钥/真实用户数据。原型 `Cargo.toml` 有意使用
`path = "D:/rune-vendor/crates/rune"`（固定 Rune 快照，见 §5 风险）。
已补 `.gitignore` 的 `target/`（本轮处置）：漏传 `--target-dir` 时不再产生可误提交的 crate 内构建目录。

### 1.2 全量测试：main 基线 vs 合并树

口径：`npm test` = `node --test --test-isolation=none "test/*.test.mjs"`；Windows Node v24.15.0；
main 基线在同一工作区临时 checkout 到 `73120cf4` 测得（不建 worktree），测完恢复 `rune-recon`。

| 树 | tests | pass | fail | skipped | duration | 红项 |
|---|---:|---:|---:|---:|---:|---|
| main `73120cf4` | 1872 | 1863 | 5 | 4 | 301.5 s | `encoding`（ENAMETOOLONG）+ 4 个既有环境相关红 |
| `rune-recon` `fa2b64e2` | 1882 | 1874 | 4 | 4 | 309.5 s | 4 个既有环境相关红（同名同因） |

- 新增 10 个测试 = `host-instance` + `host-isolation`（R4 记录 10 passed）。
- 4 个既有红（两边断言签名逐字一致）：
  `host-composition`（composition: every registered action reaches a real dependency）、
  `intermittent-tools`（serial_session open forwards presence options…）、
  `skylight-migration`（userData migration: locked shell merge failure…，`'moved' !== 'failed'`）、
  `storage-root-migration`（concurrency: failing to clean a dead lock…，`'copied' !== 'failed'`）。
- `encoding` 在 main 基线红是**测试工具在 Windows 的 argv 超限**，合并树用 `--stdin` 修复后转绿；
  这是测试修复，不是产品行为变化，也不是“新增绿”掩盖了产品问题。
- 4 个 skipped：POSIX 文件模式、POSIX EACCES、两条真实 SSH（无凭据）。
- 结论：**无新增红、无同名红因合并树而改变**；守卫（编码、架构、12KB 工具描述）随全量通过。

### 1.3 Rust 构建与原型测试

| 项 | 结果 |
|---|---|
| 构建命令 | `cargo build --target-dir D:\rune-target`（在 `deliverables\rune-prototype\app`，命令行显式传） |
| 结果 | exit 0，9m30s，7 个既有应用警告（无新增）；产物 96,129,024 B，SHA256 `fe6e02a2d86a75744dd8079f97755cdb04006c30500672377aa12a3740fa8a45` |
| cargo 测试 | `cargo test --offline --target-dir D:\rune-target --bin rune-skylight-prototype` → **34 passed / 0 failed** |
| Rune 依赖 | `D:\rune-vendor` @ `7fca48d6336c57deee185f34d11bdedbe36d8d48`（与原型文档固定值一致） |

### 1.4 冒烟（原型口径，不是替代验收）

- **Headless**（1280×820，`--snap` + `--tree`，场景 idle / log-active / device-drawer）：
  `device-card` 命中 **0**；`log-active` 内容区子元素 = `tabs, pane-actions, log-area, send-bar`，
  `log-area` rect `(302,115,978,668)`、`tabs` `(302,40,978,41)`，与 R5 移除摘要栏后的基线一致；
  `device-drawer` 场景 COM20/COM19/设备管理入口均在。证据：`merge-prep/headless/`、`tree-verify.txt`。
- **真实窗口**：`Skylight Prototype` 三场景截图（`merge-prep/window/`；当时窗口标题，现已改为
  `Skylight`，见 §6.8）。窗口原始捕获 1296×828（含 DWM 阴影边），
  另存 `window-crop.png`（按 (8,4,1280,820) 裁剪）便于阅读；样式/布局以 headless 1280×820 为准。
- **真实 Host 只读接入**（新验证）：用仓库既有 `host-isolated.ps1` 在 `D:\rune-merge-host\home`、实例
  `mergeprep` 启动真实 Host（`app/main.mjs`，`--shell=never --instance=mergeprep`，version 0.4.0），
  原型以 `SKYLIGHT_SOURCE=host` + `SKYLIGHT_HOME` + `SKYLIGHT_INSTANCE` 接入，元素树出现 `HOST 只读`、
  “新会话（只读）”；随后 `stop -Clean` 正常 shutdown 并删除隔离 home。
  证据：`merge-prep/host-mode/`（截图、树、start/stop 输出、`tree-status.txt`）。
  **未接触生产 Host、未接设备。**
- 未做：专项性能实验/矩阵、真实设备/串口/SSH/OpenOCD、安装替换、push、合 main。

### 1.5 12KB 工具描述守卫

B8 最终树实测（**17 个工具** = 12 基础 + 5 debug）：`JSON.stringify(host/mcp-face.js TOOLS)` =
**12,287 B / 12,288 B**（最长描述 406 字符），`mcp-face` / `driver-contract` 的 `tools/list ≤ 12KB`
断言通过，但**仅余 1 B**；证据 `evidence/b8/tool-budget.json`。B0 时点的 11,791 B 是 debug 工具
合入前的 12 工具值；任务卡提到的 12,286 与现测 12,287 相差 1 B，属序列化/口径细节，不再追不同口径。
该守卫目前极紧：任何工具描述增 1 字节即红（§5、§7）。

## 2. 替代目标与现状差距

**图例**：✅ 已达；🟡 有视觉/部分能力但无生产行为；❌ 完全缺失；⛔ 阻断替代。

| # | 验收面 | 现有 Rune 原型 | 现 Electron/Host 能力（需保留/对齐） | 差距 |
|---|---|---|---|---|
| A | 正常启动与正式构建/分发入口 | **B1 + B7 + B8**：Rune 正常入口（无环境开关/无 `--scene`）即 Host 模式；release 只认 `<安装目录>\runtime\node.exe` + `app\main.mjs`；正式包 + 安装/卸载/回滚已落地 | 旧 `npm start`=Electron 壳与 electron-builder 分发已移除；`npm start` 改为 `cargo run`（开发期直开 Rune） | ✅ B7 隔离安装 + B8 独立复跑 87/87（§3 B7/B8、`evidence/b7/`、`evidence/b8/`） |
| B | Host 进程接入（启动/连接/项目会话/事件/关闭） | **B1**：正常入口自建/附着 Host；L1–L5 探测、单实例、接管死锁、`--shell=never`、`host.shutdown` 仅对自有 Host；隔离 `SKYLIGHT_SOURCE=host` 只作测试遗留 | Host 为独立 Node 进程；壳负责锁、发现、hello、spawn、接管、`host.shutdown`、单实例语义 | ✅ B1 已验：spawn/attach/close E2E、单实例 exit 2、重连；只读数据面，写动作/会话切换归 B2+ |
| C | 项目与会话模型 | `sessions.list` → 单行侧栏；固定订阅**首个串口会话**；SSH 会话不可选 | 项目分组、`sessions.get/activate/rename/close/retry`、打开顺序、重试、归档 | ❌⛔ 只读列表 + 固定首会话 |
| D | 会话分栏（多会话、切换、恢复） | 单 tab、单日志区；`select_host_session` 对其他会话直接拒绝；布局键禁用“原型未实现” | 多 tab、左右/上下分屏、激活切换、会话恢复、SSH/串口混合 | ❌⛔ 无多会话状态机/分栏 UI/恢复 |
| E | 终端顶部无常驻设备摘要栏 | **已完成**（R5）：`device-card` 删除，异常 banner 按需；本轮树验证 `device-card=0` | 旧壳保留自身信息密度 | ✅ 已达（替代时不得回退） |
| F | 串口：发送、输入、归属/仲裁 | 发送按钮 `disabled(true)` 且标“原型未实现”；无 `serial.open/write/read/snapshot/wait/raw.read`；无输入仲裁 | 41 动作中的 SERIAL 7 个；人类/agent 输入仲裁、归属、队列、raw、日志上限 | ❌⛔ 无写路径/仲裁/终端输入 |
| G | SSH：手动输入、仲裁、守卫/黑名单 | 仅设置里出现“SSH 命令黑名单”文案与新会话 SSH 类型卡（禁用）；无 SSH 终端/协议 | SSH 8 动作、PTY、输入仲裁、命令守卫/黑名单、profile/托管密钥/host key | ❌⛔ 完全缺失（含完整终端仿真） |
| H | 烧录：入口、进度、日志、有界输出 | `flashing` 是**静态夹具场景**（黄条/烧录行/发送禁用）；无 `serial.flash` 调用、无进度/输出 | `serial.flash`、烧录窗口挂起/恢复、进度事件、有界输出、设备丢失语义 | ❌⛔ 纯视觉 |
| I | Agent Debug 只读观测（v1.3） | **B6**：消费 `devices.list`/`devices.state.recent` 与 `snapshotExcerpt`/`experimentExcerpt`；状态条/终端事件/可展开只读现场；窗口零 `debug.*`，展开只走设备只读轮询 | Host 壳专用 `devices.list`/`devices.state`（含 `recent`）；v1.3 `snapshotExcerpt`/`experimentExcerpt`（`0eedd6a` 冻结） | ✅ B6 + B8 两轮复核（19/19、36/36，窗口 `debug.*`=0）；真实硬件/真实 Agent CLI 未验（§7） |
| J | 历史回看（旧会话/旧现场） | **B6**：`logs.sessions/read/prune/settings`、`ssh.archive.get/now` 查看器；引用失效保留操作/快照标识并提示正文不可用 | 历史列表/日志读取/归档查看/SSH 归档；打开历史零硬件请求 | 🟡 B6 已验隔离路径；`prune`/`archive.now` 控件接入但本轮 E2E 未点击；未验真实 Host 归档与重启后正文持久化（本期不要求） |
| K | 终端（VT/PTY/输入） | 仅 `terminal-replay` 最小只读一行回放（明确延期完整终端） | xterm.js（Client）+ `TerminalScreen`/PTY/按键编码/尺寸/altScreen | ❌⛔ 这是 F/G 的前置能力 |
| L | Host/MCP/CLI 保持 | 未改 Host；只读接入 | `app/main.mjs`、`host/`、`/mcp`、`scripts/serial-cli.mjs` 必须保持 | ✅ 本轮未改（替代时必须保持） |
| M | 测试/守卫/打包质量 | Rust 74 单测（B1–B6）；B1 release 隔离目录 E2E、编码+架构守卫 37 通过；B6 两轮正式入口 E2E 19/19、36/36；B7 正式包 E2E 87/87、定向 Node 157/157；B8 最终树 2039 Node 测试（2029 pass / 4 红均既有或波动 / 6 skip）、九项 E2E、守卫 37/37、12KB 12,287/12,288 B | 2039 个 Node 测试（最终树）、编码/架构/12KB 守卫、打包记录 | ✅ B8 已完成全量回归/守卫/九项 E2E；波动红与 1 B 预算见 §7 |

结论：A（入口/打包）已由 B7 关闭隔离验证缺口；B2–B6 已关闭 C–J 的隔离验证缺口。**B8 已在含 v1.3
冻结 Host 的最终树上完成全量回归、九项隔离 E2E 与安装/卸载/回滚复核**；B1–B8 全部完成，
入口/分发已切到 Rune。**合入 main、push 与覆盖真实用户安装仍需 Owner 明确授权；**
真实硬件/真实 SSH/真实 Agent CLI 按 §7 保留为未验项。

## 3. 分批实施计划（每批独立提交 + 定向测试）

> 原则：先补 Host 行为与数据面，最后才切入口/打包；每批都保持 Host/MCP/CLI 与现有 Node 测试不受影响；
> Rune 构建一律 `--target-dir D:\rune-target`；不接真实硬件，使用仓库既有隔离 Host / 测试替身。

### B0（本轮，已完成）基线与差距清单

- 内容：复用既有差异审计/基线测试/构建/cargo 测试/冒烟；新增真实隔离 Host 只读接入验证；
  `.gitignore` 补 `target/`；本报告。
- 验收：证据可复跑；工作区干净；不改变任何生产行为。
- 提交：见 §6。

### B1（已完成，2026-12-19）生产 Host 接入与启动骨架

- 实际实现（保留在 `deliverables/rune-prototype/app`；B7 的正式构建脚本 / 打包按此路径组装，暂不迁移仓库布局）：
  1. 正常入口即 Host 模式：删去运行期“二选一”，仅 `--scene`/夹具与 `SKYLIGHT_SOURCE=fixture` 走夹具，
     `SKYLIGHT_SOURCE=host` 保留为隔离只读测试遗留；正常启动不出现任何开关或 `--instance`。
  2. `host_lifecycle.rs`：L1–L5 探测（管道 hello 两次、协议校验、发现+`/health` 同 pid、锁解析与主人存活）、
     拉起时 `--shell=never`、stdout 空/stderr 管道取证、启动等待与竞态附着、自有 Host 关闭时发
     `host.shutdown`（附着的 Host 不动）。实例名仅由 `SKYLIGHT_INSTANCE` 测试注入。
  3. `host_runtime.rs` 单一运行时适配点：release 只解析 `<exe 目录>\runtime\node.exe` 与
     `<exe 目录>\app\main.mjs`（绝对路径、失败即报安装不完整，不查 PATH/cwd/开发机 Node）；
     debug 用系统 Node + 仓库入口；正常入口都传 `--shell=never`。Owner 已定案随包官方 Node LTS
     `node.exe`，SEA 本期不做（§6.5）。
  4. 数据面仍只读（`host.status`/`sessions.list` + 首会话事件流）；写动作与会话切换归 B2+。
- 已验（证据 `evidence/b1/`）：`cargo test` 43/43；release 构建；隔离发布目录（`D:\rune-b1-release\明窗 发布验证`，
  PATH 仅 `System32;Windows`、无系统 Node，中文+空格路径）：
  - Rune 正常入口拉起随包 `runtime\node.exe app\main.mjs --shell=never`，界面 `HOST 已连接`；
    关窗后自有 Host 退出（`release-e2e.json`、`release-spawn.png`）。
  - Host 单实例：同实例第二个 Host 以 exit 2 + `EADDRINUSE` 失败且不新增 discovery；Rune 附着既有 Host
    不另起进程；关 Rune 后 Host 存活（`release-attach.png`）。
  - MCP stdio：`initialize`、`tools/list`（12 工具）、`tools/call serial_status` 经真实 Host 返回
    `{"ok":true,"host":{"running":true},"sessions":[]}`；CLI `serial-cli.mjs status` 返回 ok。
  - 原生模块 ABI（Node ABI 137）：serialport 13.0.0 的 `@serialport/bindings-cpp` win32-x64 `.node`、
    koffi 3.4.0、ssh2/cpu-features 原生件实际加载；`electron` 不可解析，Host/MCP 无静态 electron import。
  - 缺随包运行时：不产生 discovery，界面红条明确报缺失路径与“不依赖 PATH/开发机 Node”。
  - 编码/架构守卫 37/37；全量 `npm test` 1882 tests：1873 pass / 5 fail / 4 skipped，其中 4 条为
    main/合并树既有红（host-composition、intermittent-tools、skylight-migration、storage-root-migration），
    另 1 条 Electron 冒烟在整套连跑中 45s 超时，单独复跑通过（`shell-smoke-alone.txt`），无 B1 新增可归因红；
    `evidence/b1/npm-test.txt`。
- 未验/缺口（B1 时点）：正式安装包/安装目录/快捷方式/入口切换已由 B7 关闭（§3 B7）；Host 写动作、项目/会话模型归 B2+。

### B2（已完成，2026-12-19）会话模型与分栏（多会话/切换/恢复）

- 范围：`sessions.get/activate/rename/close/retry`、打开顺序、项目分组、tab 生命周期；
  多会话同时订阅/切换（替换“固定首个串口会话”）；左右/上下分栏与激活态；重启后的会话恢复；
  事件面 `sessions.*` 全量对账（gap/重复/重基线沿用现语义）。
- 验收：用 Host 测试替身/隔离 Host 开多个串口/SSH 会话（测试传输，无硬件），验证切换/关闭/重试/
  分栏/恢复；事件丢包与重连行为有测试。规模：L。
- 实际实现：
  1. `host_source.rs`：动作白名单扩为 `host.status` + `sessions.{list,get,activate,rename,close,retry}`
     （仍禁 serial/ssh 写与 host.shutdown/restart）；新增有界命令通道 `HostCommand::{Activate,Rename,Close,Retry}`
     与共享 `Endpoint`，命令线程执行后刷新 `sessions.list` 并以 `ActionError` 隔离失败（不断连接）；
     订阅状态机从“首个串口会话”改为按会话 `HashMap<id,(generation,active)>`，`plan_subscriptions` 对所有
     串口会话独立订阅、对移除/关闭会话取消订阅，断点/换端点时清理；日志帧按会话 generation 路由，
     过期代/未知会话丢弃计数；参数 JSON 转义；守卫测试锁死动作白名单、调用点与写动作词禁入。
  2. `main.rs`/`host_adapter.rs`：`host_subscriptions`、`host_tabs`、`host_split`、`host_buffers`
     （`SessionBuffer` 保存每会话日志/行号/连接态/丢弃数/待显示/暂停/滚动状态）；切换时保存活跃视图、
     加载目标缓冲；`select_host_session`（事件自动选择）与 `activate_host_session`（用户动作发 activate）；
     `host_close_session`/`host_retry_session`/改名打开-提交-取消；分栏开关与归一（活跃与分栏不重复，
     分栏目标关闭后回退到下一个 tab）；`apply_sessions` 按 Host 顺序保留/追加 tab 与缓冲、跟随 Host active；
     `Subscription`/`Unsubscribed`/`LogState|Reset|Append` 按代路由到活跃视图或对应缓冲。
  3. `display.rs`/`icons.rs`：侧栏按项目分组（`demo`/`hardware`），会话行可选中并标 SSH/已订阅/连接中，
     error 会话显示重试、行尾关闭；标签栏多 tab（活跃下划线、关闭、改名入口）；左右分栏
     （活跃 pane + 分栏 pane 各显示独立缓冲、点击分栏头激活、SSH 占位）；布局切换仅多 tab 可用；
     动作错误横幅可关闭；改名内联卡（输入/保存/取消，按钮改用 `el()` 修复命中）。
  4. 新增 `scripts/b2-fake-host.mjs`（隔离假 Host：3 会话、串口日志快照+tick、事件 WS、动作审计日志）
     与 `scripts/b2-window-e2e.ps1`（真实窗口 + `--window-script`，`wait_s` 等动态 key，截图与进度日志）。
- 已验（证据 `evidence/b2/`）：
  - `cargo test --target-dir D:\rune-target` → **47 passed / 0 failed**（B2 新增 4 个多会话/分栏/命令/错误测试，
    含本地 TCP 捕获 `sessions.rename` 请求参数与转义）；
  - `cargo build --target-dir D:\rune-target` 通过（既有 7 warning）；编码+架构守卫 **37/37**；
  - 真实 Rune 窗口 + 隔离假 Host 两轮实拍（7 张截图）：三会话/项目分组/标签与独立订阅 → 切 B 整页显示 B 日志
    → 分栏 A+B 各自缓冲、点分栏 A 激活、改名卡编辑 → 保存改名 `A → 板卡 A-主控`、重试 S error→open
    → 关闭 Rune 重启后标签/改名/订阅/日志快照恢复 → 分栏关闭 B 后回退到 SSH 占位；
  - 假 Host 审计动作日志只有 `host.status`/`sessions.list` + `sessions.activate B/A`、`sessions.rename A`、
    `sessions.retry S`、`sessions.close B`，无 serial/ssh 写/重启动作。
- 未验/缺口：B8 已在最终树用隔离假 Host 复跑两轮（`evidence/b8/e2e/b2/`），覆盖切 B/分栏/改名/重试/
  关 B 回退/重启恢复与动作日志；**仍未用真实硬件**做多会话。真实 Host 断连重连期间多会话订阅重建由
  `plan_subscriptions/reconcile` 单测与 B1 生命周期重连覆盖；SSH 终端（B4）、发送仲裁（B5）、
  烧录/Debug/历史（B5/B6）不在本批。

### B3 串口数据面 + 完整终端

- 范围：`serial.open/write/read/snapshot/wait/raw.read`、发送框（文本/HEX/结束符/编码）、
  人类/agent 输入仲裁与归属、租约/队列、撤销；完整终端（VT/PTY、按键编码、尺寸、altScreen），
  替换最小回放；有界输出与背压。
- 验收：Host 假串口传输端到端（打开→发送→回显→仲裁→关闭）；diff 旧 Client 行为；无真实 COM。
  规模：XL（与 B4 共享终端内核）。

### B4 SSH 终端

- 范围：`ssh.open/write/exec/snapshot/read/wait/interrupt/resize`；完整 SSH 终端页；手动输入与仲裁；
  命令守卫/黑名单路径；profile/托管密钥/host key 校验；失败码表对齐 `host/ssh-failure.js`。
- 验收：本机 SSH 测试替身/回环（不接真实远端），覆盖守卫/黑名单/失败码/中断/尺寸；不产生真实网络
  设备请求。规模：XL（依赖 B3 终端内核）。

### B5（已完成，2026-12-21）烧录

- 范围：`serial.flash` 入口（计划/校验/确认）、进度事件、烧录日志与有界输出、烧录窗口挂起/恢复、
  设备丢失语义；`flashing` 场景改为真实数据驱动。
- 验收：模拟烧录传输（无真实 OpenOCD/设备）覆盖进度/取消/失败/有界输出；日志来源标记。
  规模：L。
- 验证（2026-12-21）：`app/src/flash.rs` + `host_source.rs` 唯一 `flash_rpc`（带 `x-skylight-operation-id`）
  接入 `serial.flash`（原始工具信封，不包 `value`）；日志行保留 `source`（烧录/AI）与 `kind`；两轮真实窗口 +
  内存假烧录传输覆盖计划/确认、失败、严格/间歇设备丢失、安全点取消与写入中取消未生效、8 KiB 尾部截断与
  队列溢出；`flashing` 场景改为带来源行驱动、无合成进度行。`cargo test` 62/62、构建通过、守卫 37/37；
  证据 `evidence/b5/README.md`。

### B6（已完成，2026-12-21）Debug 只读观测 + 历史回看

- 范围：
  1. 消费 Host **壳专用** `devices.list`/`devices.state`（含 `recent`）；v1.3 `snapshotExcerpt`/
     `experimentExcerpt` 在 `devicebar-electron` 冻结后按同一契约接入；窗口**零** `debug.*`。
  2. 历史：`logs.sessions/read/prune/settings`、`ssh.archive.get/now`、历史/归档查看器；
     打开历史/现场不新增硬件请求（用 Host 审计/测试断言）。
- **专家并入要求（2026-12-19，逐项给证据，不得以 Electron 通过代替 Rune 验收）**：
  1. **正式入口同运行期**：B6 必须经 Rune 正式入口（无开关/无夹具），与 Agent、MCP、Host 同运行期验证；
     覆盖四场景：**Agent 未发起 / 全程无人点击 / 结束后查看 / 对话停止**；验证双栏隔离、正文同源、
     展开零额外请求。
  2. **跨最近 16 条窗口级用例**：旧现场滑出 Host 返回列表后保持展开；到期后下一拍撤回正文并给出缺失提示，
     不能继续显示旧值。
  3. **归档语义**：归档只承诺持久引用；正文依赖仍可读取的 Host 快照。引用失效时保留操作标识并明确提示
     “正文不可用”；本期不要求跨重启或淘汰后的正文持久化。
  4. **验证边界**：用隔离 Host 与模拟探针（无真实硬件；真实硬件按原授权边界另行进行）。
  5. **Electron 线**：不再做真实 Agent 端到端专项（即将退出），其通过不作为 Rune 验收依据。
- 验收：契约测试 + 空/有历史夹具 + 打开历史零硬件请求；四场景与跨 16 条窗口级用例日志/截图/请求计数；
  Debug 只读现场与旧壳契约同源（待新树复核）。规模：L。**门禁：devicebar-electron v1.3 契约冻结**。
- 验证（2026-12-21）：`app/src/observe.rs`（设备/端点匹配、记录合并与有界缓存、Host 到期/淘汰裁决、
  跨 16 条滑出固定、场景正文与缺失/失效提示）、`app/src/history.rs`（logs/归档解析与命令状态机）；
  `host_source.rs` 白名单新增 8 个只读 RPC（`devices.list/state`、`logs.*`、`ssh.archive.get/now`），
  设备轮询仅 2s 一次 list/state，B6 命令走独立线程；`display.rs` 状态条/可展开现场/双窗紧凑栏/历史对话框。
  真实 Rune 正式入口 + 隔离 Host + 两台模拟探针，两轮真实 `/mcp` 驱动：round1 四场景/同源正文/历史 19/19；
  round2 双窗、跨 16 条（Host 19 条 total/16 returned/truncated、capture 滑出、到期后 inspect `expired`）、
  到期下一拍撤回正文且 B 窗仍可用、历史/归档失效引用 36/36；窗口侧 `debug.*` shell 请求 0，历史/归档
  硬件动作 0。`cargo test` 74/74（新增 12 项）、构建通过、编码+架构守卫 37/37。
  驱动方式：真实 Rune 窗口 + 真实 Host `/mcp` 测试驱动；**未使用真实 Agent CLI**（环境未提供可用 Agent CLI），
  未接真实硬件/串口/SSH/OpenOCD。证据 `evidence/b6/README.md`。

### B7（已完成，2026-12-21）入口切换与打包（正式替代）

- 范围：正式构建脚本（cargo release + Host 运行时 + 资源）；安装包/安装目录/快捷方式/图标；
  从 `package.json`/electron-builder 的 `main`、`start`、`dev`、`files` 中移除 `shell/` 与 `client.js`
  的正常启动与分发路径；保留 `app/`、`host/`、`scripts/serial-cli.mjs`、MCP/CLI 入口；
  设置/窗口状态迁移；回滚包/卸载行为。
- 验收：干净机器（或隔离目录）安装后双击即 Rune；旧 Electron 前端不存在于安装产物的正常路径；
  Host/MCP/CLI 可用；卸载/回滚可恢复旧版；附安装目录文件清单。
- **门禁：B1–B6 全部验收 + Owner 授权；不得提前切。**
- 实际实现：
  1. `package.json`：`main` 改为 `app/main.mjs`；`start` 改为 `cargo run`（开发期直开 Rune）；
     删除 `dev`/`prestart`/`predev`、`pack:win`/`dist:win` 与 electron-builder `build` 段；
     `exports` 去掉 `./client`；`files` 只保留 app/host/mcp/scripts/serial-cli.mjs/locale/docs/icon。
  2. Host 去静态壳依赖：新增 `app/window-show.mjs`（`createWindowShow`/`SHELL_FAILED_CODE`），
     `app/main.mjs` 改 import 它；`shell/main.mjs` 只 re-export，`--shell=auto` 契约与测试不变。
  3. 新增 `scripts/b7-build-release.ps1`：release 构建（`D:\rune-target`）、随包 Node v24.15.0
     （node.exe/LICENSE 逐次 SHA-256 校验）、staging `npm ci --omit=dev`（保留依赖安装脚本以构建
     `cpu-features`/`sshcrypto`，移除仓库 Electron postinstall）、app/host/mcp/CLI/图标、逐文件清单。
  4. 新增 `scripts/b7-package/{install,uninstall,rollback}.ps1` 与安装说明；安装拒绝覆盖非空目标
     （`-Force` 才先整体备份）、创建桌面/开始菜单快捷方式、写 `install-manifest.json`；卸载删安装
     产物与快捷方式、保留用户数据；回滚恢复旧版本树。
  5. 新增 `scripts/b7-e2e.ps1`：包检查、隔离安装、正常入口启动、MCP/CLI/原生 ABI、既有设置/历史
     原地读取、卸载、回滚，共 87 项断言。
- 验证（证据 `deliverables/rune-prototype/evidence/b7/`）：
  - `cargo test --target-dir D:\rune-target` **74/74**；`cargo build --release` 成功（既有 12 warning）；
    编码+架构守卫 **37/37**；B7 定向 Node 测试 **157/157**。
  - 正式包 1045 文件 / 181,583,900 B；`明窗.exe` SHA-256 `12c658f5…`；安装目录清单 1042 文件
    （payload 1041 + `install-manifest.json`），`install-file-list.txt` 逐文件大小/SHA-256。
  - 隔离安装 `D:\rune-b7-install\明窗 安装验证`（中文+空格路径），快捷方式在隔离目录；双击/正常入口
    启动为 Rune（`install-start.png`），Host 由 `<安装目录>\runtime\node.exe` 以
    `app\main.mjs --shell=never` 拉起；PATH 仅 `System32;Windows`（无系统 Node）；关窗后自有 Host 退出。
  - 安装产物无 `shell/`、`client.js`、`client-src/`、`node_modules/electron`、`electron-builder`、
    `build-client.mjs`，递归无 `electron.exe`；仓库 `package.json` 的 main/start/files/exports/build
    同步断言。
  - MCP stdio：initialize、tools/list（**17** 工具 = 12 基础 + 5 debug，main v1.3 冻结）、
    `serial_status` → `ok:true`；CLI `status` → `{"ok":true,...}`；原生 ABI（Node ABI 137）：
    serialport 13.0.0、bindings-cpp 13.0.0、koffi 3.4.0、ssh2 1.17.0、ws 8.23.1，
    `cpu-features`/`sshcrypto.node` 随包并加载，`electron` 不可解析。
  - 既有数据：隔离存储根预置 `logs/…/seed-history` 与 `ssh/ssh-profiles.json`；Rune 历史对话框
    显示并读出 `seed-history`（`history-existing-data.png`），Host RPC 同源返回；预置文件运行前后
    逐字节一致。旧 Electron `%APPDATA%\Skylight` 不导入、不删除；旧壳无窗口几何持久化，Rune 固定
    1280×820，无需窗口状态迁移。
  - 卸载：安装目录与桌面/开始菜单快捷方式移除，用户数据保留；回滚：`-Force` 安装保留旧树备份，
    `rollback.ps1` 恢复旧树并消费备份。E2E **87/87 checks passed**（`b7-e2e.json`）。
- 未验/缺口：全量 `npm test` 与 v1.3 新树全量替代验收已由 B8 完成（`evidence/b8/`）；未接真实硬件；
  未覆盖本机现有安装（按授权禁止）；未 push/合 main；`npm start` 仅开发期便捷入口，正式启动以安装目录
  `明窗.exe` 为准。

### B8（已完成，2026-12-21）全量回归与替代验收

- 范围：`npm test` 对照 main 基线（红项同名同因、无新增）；Rust 全量 + 新增集成测试；编码/架构/12KB
  守卫；真实隔离 Host 的九项逐项 E2E（无硬件）；安装/卸载/回滚；性能只引用既有数据（`evidence/r3`）。
- 验收：按 §7 台账逐项“已验/未验/缺口”，未验如实保留；最终树包含 devicebar-electron v1.3 冻结后的 Host。
- 验证（2026-12-21，最终树 `875ce8f`，main `1ba8fb3`，Windows Node v24.15.0，
  `DSH_REAL_SERIAL_PORT=COM_DOES_NOT_EXIST`）：
  - 全量对红：main **2028/2018/4/6**（281.1 s），最终树 **2039/2029/4/6**（343.3 s）。两树共同红
    `host-composition`、`intermittent-tools`；main 独有 `encoding`（ENAMETOOLONG）在最终树因
    `--stdin` 修复转绿；最终树另有 `debug-openocd-adapter`、`shell-smoke` 两条全量负载波动红，
    单跑分别 14/14、1/1 通过；main 的 `userdata-migration-electron` 波动红单跑 3/3 通过。
    最终树较 main 新增 11 个测试（B7 打包契约 + host-instance/host-isolation），无新增稳定红；
    跳过 6 条两树同名同因。证据 `evidence/b8/test-compare.json`。
  - Rust/守卫：`cargo test --target-dir D:\rune-target` **74/74**；`cargo build --release` 成功
    （既有 12 warning）；编码+架构守卫 **37/37**；最终树 release exe 与正式包 `明窗.exe` 哈希一致
    （SHA-256 `12c658f5…b9193958b`）。
  - 12KB：17 工具 **12,287 B / 12,288 B**（余 1 B），断言通过但风险已记录（§5、§7）。
  - 九项隔离 E2E（独立于 B7 自测重跑）：会话分栏两轮、无常驻摘要栏 headless 三场景
    （`device-card=0`）、串口两轮（发送/回显/读取/VT）、SSH 两轮（人工抢占/排队撤销/守卫黑名单/尺寸/中断）、
    烧录两轮（计划/确认、失败、严格与间歇设备丢失、安全点取消与重放、写入中取消未生效、8 KiB
    尾部截断省略 58,797 字符）、Debug 只读两轮（19/19 + 36/36，窗口 `debug.*`=0、跨 16 条滑出/到期撤回、
    双窗隔离）、历史/归档回看（硬件动作 0）、正式包正常入口、隔离安装/卸载/回滚 **87/87**。
  - 安装：`D:\rune-b8-install\明窗 安装验证` 1042 文件；随包 `runtime\node.exe` + `app\main.mjs
    --shell=never`；PATH 无系统 Node；MCP 17 工具 + `serial_status`、CLI `status`、原生 ABI 通过；
    既有日志/SSH 档案原地读取且前后逐字节一致；卸载保留用户数据；回滚恢复旧树。
  - 性能：只引用 `evidence/r3`（Rune 整树 WorkingSet 353.8 MB / CPU 48.8% / 帧间隔 p50 50.0 ms；
    Electron 807.9 MB / 67.5% / 116.6 ms），未新增实验。
  - 测试维护：`scripts/b5-window.ps1` 白名单补 `devices.list`（B6 起只读轮询），并新增可选
    `-ScenarioPath`/`-ShotMs`（默认不变）以在负载较高的机器给最后一步留出确认时间；未改产品代码。
  - 证据 `deliverables/rune-prototype/evidence/b8/`（README 逐项命令/结果/边界）。
- 未验/缺口：真实硬件/串口/SSH/OpenOCD/esptool、真实 Agent CLI、真实用户环境升级/回滚、签名/公证、
  强杀/断电/多进程竞争、`logs.prune`/`ssh.archive.now` 点击、串口 agent 租约（Host 无此契约）、
  12KB 仅 1 B 余量、全量连跑波动红需 CI 隔离/重试；详见 `evidence/b8/README.md` §7 与 §7 台账。
- 合入/回滚准备：拟随合入/不随合入清单与命令见 §6.6 与 `evidence/b8/README.md` §8；实际合 main、
  push、覆盖本机安装均待 Owner 授权。

### 顺序与并行

```text
B0 ──► B1 ──► B2 ──► B3 ──► B4
                     └────► B5
B6（v1.3 契约已在 main 0eedd6a 冻结；已完成并合入 rune-recon）
B7（已完成）──► B8（已完成；合入/推送/本机安装待 Owner 授权）
```

## 4. 与 Debug 线（v1.3）的协调

- v1.3 只读投影已随 main `0eedd6a` 冻结；Rune 前端消费
  **同一 shell-only 只读契约**（`devices.state.recent` 的 `snapshotExcerpt`/`experimentExcerpt` 等），
  不另造一套、不在窗口调用 `debug.*`。
- 当前 `main` 的 `host/device-actions.js` 已有 `devices.list`/`devices.state` 与 `recent`
  （`feedback`/`evidenceRef`）；B6 已按冻结契约接入并在 `e462542` 合并树验证，B8 已在含该线的
  `875ce8f` 最终树上复跑两轮（19/19、36/36，窗口 `debug.*`=0、跨 16 条到期撤回）；
  Host 后续返工不自动等同于已验证。
- **专家要求（2026-12-19）已写入 §3 B6**：正式入口与 Agent/MCP/Host 同运行期验证四场景
  （Agent 未发起 / 全程无人点击 / 结束后查看 / 对话停止）、双栏隔离/正文同源/展开零额外请求；
  跨最近 16 条窗口级用例（滑出保持展开、到期下一拍撤回正文并给缺失提示）；归档只承诺持久引用、
  正文依赖 Host 快照、引用失效保留操作标识并提示不可用；用隔离 Host + 模拟探针；Electron 线不再做
  真实 Agent 端到端专项，也不以其通过代替 Rune 验收。
- 不修改 `devicebar-electron` / `debug-d0` 的工作区或分支；Host 侧如需改动只报告，不复制未验收代码。

## 5. 未决问题（需 Owner/协调者决策）

1. **Host 运行时（已定案，2026-12-19）**：Windows 正式版随包官方 Node.js LTS `node.exe`（方案 1）；
   Rune 按安装位置解析绝对路径；Host/MCP/CLI 共用同一运行时文件与进程边界；SEA 本期不做。
   版本/校验/签名/许可与隔离发布验证见 §6.5。B7 已落地：`runtime/` 仅含官方 `node.exe` + `LICENSE`；
   整套更新/回滚通过安装器备份 + `rollback.ps1`（不混版，不保留双前端开关）。
2. **功能范围**：SSH profile/托管密钥/命令守卫设置、Debug 只读、历史回看是否全部为首次替代的必达项
   （本报告按“全部必达”规划）。
3. **历史兼容（B7 已给出最小口径）**：Host 数据（SSH 档案、日志/归档、审计）在既有存储根原地读取，
   不迁移、不改写；旧 Electron 渲染层 localStorage（`%APPDATA%\Skylight`）不导入、不删除，保留给回滚；
   详见 §3 B7 与 `evidence/b7/`。若后续要求把旧渲染层设置导入 Rune，需另立批次。
4. **平台范围**：是否仅 Windows（现原型/Rune 依赖 Win32/Dx12；旧产品也有 POSIX 测试路径）。
5. **仓库布局**：Rune 生产 crate 的最终路径/命名；B7 暂保留在 `deliverables/rune-prototype/app` 并由
   `b7-build-release.ps1` 组装；`deliverables/` 证据是否随版本继续入库（当前净增 24.5 MiB）。
6. **12KB 守卫口径（B8 已量）**：17 工具 `JSON.stringify(TOOLS)` = 12,287 B / 预算 12,288 B，
   仅余 **1 B**；任务卡的 12,286 与现测 12,287 相差 1 B，属序列化口径细节。当前断言通过，但后续任何
   工具描述变更都需先复测，增 1 字节即红；如需扩工具/描述，应同步留出预算调整决策。
7. **发布/回滚（B7 已落地隔离验证）**：版本号 0.4.0；安装/卸载/回滚脚本已产出并在隔离目录验证；
   签名/公证未做；升级通过“旧树整体备份 + rollback.ps1”恢复，不做双前端开关。

## 6. 本轮实际改动、提交与断点

### 6.1 已完成

- **B0**：复用并归档基线（main vs 合并树全量测试、Rust 构建/测试、headless/真实窗口冒烟、真实隔离 Host
  只读接入、仓库审计；无产物/密钥；路径只出现在证据/文档）；`.gitignore` 补 `target/`；本报告初版。
- **B1**：
  - 新增 `host_runtime.rs`（单一运行时解析：release 只认随包 `runtime\node.exe`+`app\main.mjs`，debug 用开发 Node；
    `--shell=never`；缺运行时 fail-closed）；
  - 新增 `host_lifecycle.rs`（L1–L5 探测/锁/接管/拉起/竞态附着/自有 Host `host.shutdown`/关窗清理）；
  - 改 `main.rs`（正常入口即 Host 模式、`on_close`、20s settle 门、`host_control` 状态）、`host_adapter.rs`
    （接入生命周期与关闭）、`host_source.rs`（固定 discovery 入口、通用 HTTP 请求）、`display.rs`（连接态文案）；
  - 新增 `scripts/b1-close-e2e.ps1`、`scripts/b1-release-e2e.ps1`；证据 `evidence/b1/`（debug spawn/attach/close、
    release 隔离目录 E2E/截图/MCP/CLI/ABI/编码与架构守卫/cargo 测试/exe hash）。
- **B2**：
  - 改 `host_source.rs`（会话动作白名单 + 有界命令通道 + 共享 Endpoint + 多会话独立订阅/代际路由/取消/重连清理 +
    参数转义 + 守卫测试）、`host_adapter.rs`/`main.rs`（per-session 缓冲、tabs/split、activate/rename/retry/close、
    分栏归一/回退、apply_sessions 对账）、`display.rs`/`icons.rs`（项目分组、多标签、分栏、改名卡、错误横幅、
    布局切换图标）；
  - 新增 `scripts/b2-fake-host.mjs`、`scripts/b2-window-e2e.ps1`；证据 `evidence/b2/`（README、7 张窗口截图、
    审计 actions.log、window/progress 日志、cargo test/build、守卫日志、脚本副本）。
- **B3**：新增 `app/src/serial.rs`，`host_source.rs` 白名单只增 serial.open/write/read/snapshot/wait/raw.read，关闭复用 sessions.close。
  写入使用 shell 身份，绑定提交时的会话 ID，走 32 槽有界命令队列。日志保留 B2 的独立订阅、2000 行上限与丢失计数。
  读取和快照显示行数及末行摘要，wait 用 500 ms 等待在线状态。VT 以 150 ms 间隔单飞读取最多 32 KiB 原始 RX，
  从归档起点解析，显示缺失提示。支持 ANSI 色、光标、主副屏、80×24 / 100×30、方向键及应用光标模式、Ctrl 组合与常用编辑键。
  历史录制仍供原型夹具使用。旧 Client 对照与实拍见 `evidence/b3/README.md`。
  - 验证：cargo test 49/49、cargo build 通过、编码与架构守卫 37/37。两轮隔离窗口仅向假会话 T 写入 hello + CRLF 和 41 42 0D 0A，覆盖连接、回显、读取、快照、等待、ALT 屏、尺寸切换和关闭。
  - 契约差异：`host/actions.js` 的 runSerialWrite 只调用 sessions.write，串行化交给服务。TerminalInputArbiter 接在 ssh-terminal-session，
    未提供串口 agent 租约、抢占、撤销或 PTY resize 动作。没有模拟这些权限，跨主体仲裁未验，B4 在 SSH PTY 路径验证。
- **B4**：新增 `app/src/ssh.rs`，接入 ssh.open/write/exec/snapshot/read/wait/interrupt/resize 和只读 ssh.profiles.list、ssh.hostkey.changes、ssh.guard.get。
  `host_source.rs` 复用回环认证，订阅 /serialLog/ssh/terminal/stream?screen=1，处理 xterm 恢复屏、二进制增量、resize、input-state、stats 和退出。
  按活动会话代际隔离迟到帧，复用 B3 VT 网格与按键编码。阻塞的连接、执行、等待走独立有界队列。shell 手动输入和 Ctrl+C 交 Host 判定身份，窗口无自授租约或直接撤销路径。
  - 档案连接和首次托管安装交给 Host。密码控件掩码，提交清空，诊断仅显示失败码及本地说明。ssh-failure.js 五码均有单测。
  - cargo test 52/52、构建通过、编码与架构 37/37。两轮真实窗口 + 本机假 Host/内存 PTY 见 `evidence/b4/README.md`。复用正式仲裁器与守卫，覆盖人工抢占、排队撤销、A10 与自定义黑名单、主机密钥失败、中断和尺寸。
  - 未验真实远端、主机密钥比对与密钥安装、生产 Host 完整鉴权链、全部 xterm 扩展和真实断网重连。档案/密钥变更/守卫提供默认项目或全局只读摘要，不修改策略。
- **B5**：新增 `app/src/flash.rs`（计划/确认/取消与结果状态机、参数只发契约字段、8 KiB 回包尾部与截断说明、
  失败码中文标签、严格/间歇设备丢失呈现）；`host_source.rs` 白名单新增 `serial.flash`，唯一调用点 `flash_rpc`
  走独立单槽线程、原始 `{ok,...}` 信封、`x-skylight-operation-id`、取消=断开 `/rpc` 后同请求号重放；日志流
  保留 Host 行 `source`/`kind`。`log_model.rs` 的 `LogLine` 携带来源，删除旧合成进度行；`display.rs` 日志
  按来源显示“烧录”/“AI”标记，新增烧录面板、挂起/设备丢失横幅与只读发送栏；`main.rs` 的 `flashing` 夹具场景
  改为带来源的真实行模型。假 Host 新增 `--flash-fixture`（`b5-flash-fixture.mjs`，纯内存模拟，无子进程/
  串口/OpenOCD）；`b2-fake-host.mjs` 日志帧支持 `{text,source,kind}`；`b2-window-e2e.ps1` 将 Rune
  stdout/stderr 落到 `rune-out.log`/`rune-err.log` 以核对脚本完整回放。
  - 验证：cargo test 62/62、cargo build 通过、编码与架构守卫 37/37。两轮真实窗口 + 内存假烧录传输见
    `evidence/b5/README.md`：第一轮严格会话 A（带 expectedChip 探针）覆盖计划/成功、`flash/write-failed`、
    `flash/device-lost`→`error/offline`→`sessions.retry` 恢复、安全点取消 `session/aborted`+同请求号重放、
    huge.bin 截断（省略 58797 字符）与队列溢出；第二轮间歇会话 B（直接写入）覆盖 `flash/firmware-missing`、
    成功、写入阶段取消未生效（`cancelRequested:true` 且 `outcome:ok`）、截断与 `flash/device-lost`→
    `open/offline`（waiting-device）。两轮 `actions.log` 仅 `host.status`/`sessions.list`/`sessions.activate`/
    `sessions.retry`/`serial.flash`，无 `serial.open/write`、SSH 或策略写入。
  - 契约缺口（只记录、未改 Host）：无结构化进度事件/百分比（进度=来源日志行+presence+结果）；取消不是动作
    （断开+重放，finish 策略写入中不中断）；回包不包 `value`；会话投影不含 presencePolicy（按结果状态区分
    严格/间歇）；间歇设备回归与 `serial.wait` 未模拟；未接真实 esptool/OpenOCD/串口/硬件。
- **B6**：新增 `app/src/observe.rs`（壳专用 `devices.state.recent` 投影：设备/端点匹配、操作记录合并、
  快照摘要/实验摘要、Host 到期/淘汰/不匹配裁决、按 `expiresAt` 的下一拍撤回、跨 16 条滑出后固定展开、
  场景正文与缺失提示）、`app/src/history.rs`（`logs.sessions/read/prune/settings` 与
  `ssh.archive.get/now` 的命令/状态机、NDJSON 解码、归档视图）；`host_source.rs` 白名单新增 8 个只读 RPC，
  独立 B6 命令线程 + 2s 设备轮询（`devices.list` + 匹配 serial 会话的 `devices.state`）；`display.rs` 状态条、
  可展开只读现场、双窗紧凑条、历史/归档对话框与归档引用列表；新增 `scripts/b6-fixture-host.mjs`、
  `b6-e2e.mjs`、`b6-shot.ps1`。
  - 验证：cargo test 74/74（B6 新增 12 项）、构建通过、编码+架构守卫 37/37。两轮真实 Rune 正式入口 +
    隔离 Host + 假 OpenOCD/内存串口/SSH 投影 + 真实 `/mcp` 驱动见 `evidence/b6/README.md`：round1 19/19
    （Agent 未发起/全程无人点击/结束后查看/对话停止、同源正文、展开只增设备只读轮询、历史/归档）；
    round2 36/36（双窗隔离、19 条操作中 capture 滑出 Host 最近 16 条后窗口仍固定展开、到期后下一拍撤回
    正文并保留 `op/snapshot` 标识且不显示旧值、A 窗失效时 B 窗正文仍可用、归档引用 A 失效/B 可用）。
    两轮窗口侧 `debug.*` shell 请求 0，历史/归档硬件动作 0；所有 Agent 调试动作来自测试 MCP 驱动。
  - 驱动方式如实记录：真实 Rune 窗口 + 真实 Host `/mcp` 测试驱动；未使用真实 Agent CLI（本轮环境未提供
    可用 CLI），未用 Electron 线通过替代 Rune 验收；证据中四场景均由窗口脚本 + MCP 调用驱动。
  - 契约差异（只记录、未改 Host）：无 `ssh.archive.list`（窗口用 `sessions.list` 枚举 SSH 归档入口）；
    `logs.read` 参数表未列 `projectKey` 但 handler 会读，Rune 按 handler 发送、Host 忽略未知参数；
    真实串口会话端点可能未绑定，窗口按 endpoint locator/bindingEvidence 优先、仅在唯一/已验证时回退
    持久身份（MAC==stableId）；测试时钟偏移仅用于跨 16 条到期用例，窗口按 Host 返回的同一 `expiresAt`
    本地裁决。`logs.prune`/`ssh.archive.now` 控件已接入并列入 Host 白名单，但本轮 E2E 未点击
    （避免在证据运行中改写日志）；真实硬件/真实 SSH 与最终 v1.3 新树复核仍未验。
- **B7**：
  - `package.json` 入口切换：`main` → `app/main.mjs`；`start` → `cargo run`（开发期）；删除 Electron
    的 `dev`/`prestart`/`predev`/`pack:win`/`dist:win`、electron-builder `build` 段与 devDependency；
    `exports` 去 `./client`；`files` 去 `shell/`、`client.js`，保留 app/host/mcp/serial-cli。
  - `app/window-show.mjs` 新增：把 `createWindowShow`/`SHELL_FAILED_CODE` 从 `shell/main.mjs` 移到 app
    （Host 与壳共用同一份）；`app/main.mjs` 不再静态 import `shell/`；`shell/main.mjs` re-export。
  - `test/manifest.test.mjs`：更新 B7 打包契约，新增“脚本/文件不得回流 Electron”和 Host 无 shell
    静态 import 的守卫。
  - 新增 `scripts/b7-build-release.ps1`、`scripts/b7-package/{install,uninstall,rollback}.ps1`、
    `scripts/b7-package/README-安装与回滚.md`、`scripts/b7-e2e.ps1`；正式包输出
    `D:\rune-b7-release\明窗 0.4.0 正式包`（不入库）。
  - 验证：cargo test 74/74、release 构建、编码+架构守卫 37/37、定向 Node 测试 157/157；E2E 87/87：
    隔离安装/正常启动（随包 Node、PATH 无系统 Node）、产物无 Electron/shell/client、MCP 17 工具 +
    serial_status、CLI status、原生 ABI（含 cpu-features/sshcrypto）、既有日志/SSH 档案原地读取、
    卸载删产物留数据、回滚恢复旧树。证据 `evidence/b7/`。
- **B8**：
  - 全量对红：main `1ba8fb3` 2028/2018/4/6；最终树 `875ce8f` 2039/2029/4/6；跳过 6 条同名同因；
    共同稳定红 2 条（host-composition、intermittent-tools）；main 独有 encoding 在最终树转绿；
    最终树 2 条全量负载波动（debug-openocd-adapter、shell-smoke）单跑均绿；无新增稳定红。
  - Rust 74/74、release 构建成功、守卫 37/37、12KB 12,287/12,288 B（1 B 余量）、正式包哈希与
    release 产物一致。
  - 九项隔离 E2E 重跑：分栏两轮、headless 三场景 device-card=0、串口两轮、SSH 两轮、烧录两轮
    （含 8 KiB 截断 58,797 字符）、Debug 只读 19/19+36/36（窗口 `debug.*`=0、跨 16 条到期撤回）、
    历史/归档硬件动作 0、正式包正常入口、安装/卸载/回滚 87/87（1042 文件清单）。
  - 测试维护：`scripts/b5-window.ps1` 白名单补 `devices.list`，新增可选 `-ScenarioPath`/`-ShotMs`
    （默认行为不变）；未改产品代码。证据 `evidence/b8/`。
- **品牌替换（item 144，2026-12-21）**：`app/src/icons.rs` 以品牌包 SVG 路径新增 Skylight 图形与
  CN-EN/EN 词标（矢量绘制，不新增图片/依赖）；`app/src/display.rs` 的 `brand_row` 用 CN-EN
  142×24 替换旧 `DSH`+`PANE`，保留 host 状态胶囊；品牌行仍为 h40/mt6/pl16，词标与胶囊间距 5→8 px。
  按实尺寸测量（胶囊 47×18、词标与胶囊间距 8 px、胶囊右侧余量约 90 px）采用 CN-EN，EN 104×24
  作为备用实现保留。真实窗口深浅色截图、正式包重建与包内启动、B7 包级 E2E 87/87 通过；
  详见 §6.7 与 `evidence/b7-brand/`。
- **窗口标题收尾（2026-12-21）**：`app/src/main.rs` 的 `AppSpec::new` 标题由
  `Skylight Prototype` 改为 `Skylight`；脚本 `b1-release-e2e.ps1`、`b2-window-e2e.ps1`、
  `b6-shot.ps1`、`b7-brand-shot.ps1`、`capture-live-window.ps1` 的默认标题与 `b7-e2e.ps1` 的
  窗口查找同步。Win32 `GetWindowText` / `tasklist /v` 实测 `Skylight`；Rust 75/75、守卫 37/37、
  B7 包级 E2E 87/87；详见 §6.8 与 `evidence/b7-title/`。
- **未改**：`host/`（Node Host）、`app/`（Node Host 组合根，除 `app/main.mjs` 的壳 import 与新增
  `app/window-show.mjs`）、`client-src/`、`client.js`、任何 Debug 线；`shell/` 源码仅做 re-export 调整。

### 6.2 未开始

- B0–B8 均已完成；无下一实施批次。
- 待 Owner 授权的动作（不属于 B8 实现）：合入 main、push、覆盖本机现有安装/升级、签名/公证、
  真实硬件/真实 SSH/真实 Agent CLI 验收、归档清理。
- 未执行：合入 main、push、安装替换、真实硬件、性能实验、修改 `devicebar-electron`/`debug-d0`。

### 6.3 断点（交给下一个 worker）

**B8 已完成，实施/验收链闭合。** 下一步不是新的实施批次，而是待 Owner 授权的发布动作：
合入 main、push、本机安装替换/升级、签名/公证、真实硬件/真实 SSH/真实 Agent CLI 验收、归档清理。
授权前**不得**据此直接覆盖本机安装或合 main。建议先读：

1. 本报告 §0、§3 B8、§6.5（随包 Node 运行时）、§6.6（合入差异清单）、§7 台账；
2. `deliverables/rune-prototype/evidence/b8/README.md`（全量数字、九项 E2E 命令/证据、未验清单、合入/回滚命令）；
3. `deliverables/rune-prototype/evidence/b7/README.md`（包布局、安装/卸载/回滚口径）；
4. `package.json` 的入口与 `files`、`deliverables/rune-prototype/scripts/b7-*`、`b5-window.ps1` 的 B8 维护。

复用点：`b7-build-release.ps1`（正式包组装 + 逐文件清单）、`b7-package/*`（安装/卸载/回滚）、
`b7-e2e.ps1`（隔离安装 + 正常入口 + MCP/CLI/ABI + 既有数据 + 卸载/回滚 87 项断言）、
B8 的 `evidence/b8/`（对红、守卫、九项 E2E、包校验与边界）。
已知风险：12KB 仅余 1 B；全量连跑有 `shell-smoke`/`debug-openocd-adapter`/`userdata-migration-electron`
负载波动红（单跑绿），合入后的 CI 需隔离或重试；真实硬件/真实 SSH 仍未验。

### 6.4 提交

- B0：`dff55f36`（基线验证、差距清单与分批计划）。
- B1：`8acef49`（正式入口接入 Host 生命周期与随包 Node 运行时）。
- B2：489f8de（会话模型与分栏：源码 + 脚本 + 证据 + 本报告更新）；提交后 HEAD 与工作区状态在 worker_done 中报告。

- B3：`d65596e`（串口数据面与 VT 终端）。
- B4：`19d88b3`（SSH 终端、仲裁与守卫隔离验证）。
- B5：`c9e5e82`（烧录：serial.flash 计划/确认、来源日志与有界输出、安全点取消、设备丢失与 `flashing` 场景真实数据驱动；证据 `evidence/b5/`）。
- B6：本提交（壳专用 devices 只读观测 + v1.3 snapshot/experiment 投影 + 历史/归档查看器；两轮正式入口 E2E、跨 16 条到期撤回、归档失效引用；证据 `evidence/b6/`；HEAD 与工作区状态在 worker_done 中报告）。
- B7：本提交（入口切换：`package.json` 去 Electron main/start/dev/files、Host 去静态壳依赖
  `app/window-show.mjs`；正式包构建 + 随包 Node/生产依赖/原生件 + 安装/卸载/回滚脚本；隔离安装
  E2E 87/87、cargo 74/74、守卫 37/37、定向 Node 157/157；证据 `evidence/b7/`；HEAD 与工作区状态在
  worker_done 中报告）。
- B8：本提交（全量对红与九项替代验收：main/最终树 2028/2018/4/6 vs 2039/2029/4/6、Rust 74/74、
  守卫 37/37、12KB 12,287/12,288 B、九项隔离 E2E、正式包隔离安装/卸载/回滚 87/87；
  `scripts/b5-window.ps1` 白名单/测试节奏最小维护；证据 `evidence/b8/`；HEAD 与工作区状态在
  worker_done 中报告）。
- 品牌替换：本提交（item 144：Skylight CN-EN 词标替换左上角 DSH/PANE，保留 host 状态胶囊；
  深浅色实尺寸截图与 EN 对照、正式包重建 + 包内启动截图、B7 包级 E2E 87/87；新增
  `scripts/b7-brand-shot.ps1`；证据 `evidence/b7-brand/`；HEAD 与工作区状态在 worker_done 中报告）。
- 窗口标题收尾：本提交（正式包窗口标题 `Skylight Prototype` → `Skylight`，同步 6 个脚本默认/查找
  标题；Win32/`tasklist` 标题取证、正式包重建 + 包内启动截图、B7 包级 E2E 87/87、Rust 75/75、
  守卫 37/37；证据 `evidence/b7-title/`；HEAD 与工作区状态在 worker_done 中报告）。

### 6.5 B1 Host 运行时记录（Owner 定案：随包官方 Node.js LTS `node.exe`）

| 项 | 记录 |
|---|---|
| 版本 / 平台 | Node.js **v24.15.0** LTS，Windows x64（`process.versions.modules = 137`） |
| 官方来源 | `https://nodejs.org/dist/v24.15.0/node-v24.15.0-win-x64.zip` |
| 官方包 SHA-256 | `cc5149eabd53779ce1e7bdc5401643622d0c7e6800ade18928a767e940bb0e62`（与同目录 `SHASUMS256.txt` 一致） |
| `node.exe` SHA-256 | `3331e1ffe19874215472217c5e94f5a0c6d8e18c4ac7111d3937aa0ad5e9b4a5`（官方 zip 解出与系统安装副本一致） |
| Authenticode | `Valid`；Subject `CN=OpenJS Foundation, O=OpenJS Foundation, L=San Francisco, S=California, C=US`；Thumbprint `53EFB21DD2F03E171CFF88977C2B0B1E8DF7E2A2`；证书有效 2026-04-15..2026-04-18 |
| 许可证 | 官方 zip 根目录 `LICENSE`，SHA-256 `8efdacdc1cfa3460aeb7fe98e3c54337b971d5da70e6eee292b73b981acb220c`；隔离发布目录已随 `runtime/LICENSE` 保留，B7 安装包必须同目录随附 |
| 解析与布局 | release：`<安装目录>\runtime\node.exe` + `<安装目录>\app\main.mjs`（绝对路径；不查 PATH/cwd/开发机 Node；缺失即红条报错）；debug：系统 Node + 仓库入口，仅开发期使用 |
| 验证结果 | 隔离目录 `D:\rune-b1-release\明窗 发布验证`（中文+空格）；PATH=`System32;Windows` 无 node；正常入口拉起/附着/关闭、单实例 exit 2、重连、MCP stdio 12 工具 + `serial_status`、CLI `status` 全通过 |
| 原生 ABI | 同运行时下实际加载：`@serialport/bindings-cpp` prebuilt win32-x64 `.node`（serialport 13.0.0）、`koffi` 3.4.0、`ssh2` 1.17.0 `sshcrypto.node`、`cpu-features`；`require.resolve('electron')` 失败，Host/MCP 无静态 electron import |
| 未决/后续 | B7 已落地整套更新/回滚（运行时+依赖+Host+Rune 同版本，不混版）；不再为 Electron ABI 构建原生件（Host 已改由随包 Node 承载） |
| B7 落盘 | 便携包 + 安装/卸载/回滚脚本：`D:\rune-b7-release\明窗 0.4.0 正式包`（1045 文件 / 181,583,900 B；`明窗.exe` SHA-256 `12c658f5d4a56042ab52837d26cf9a1b650d6a970e8ac13e9f391c2b9193958b`）；`runtime/node.exe`+`LICENSE` 逐次 SHA-256 校验并随包；生产 `node_modules` 由 `npm ci --omit=dev` 生成并保留原生构建（cpu-features/sshcrypto）；安装/卸载/回滚在隔离目录验证（`evidence/b7/`）。本行为 B7 首次落盘记录；其后 item 144 与标题收尾各重建一次，最新包与哈希见 §6.7/§6.8 |

### 6.6 合入 main 差异清单（仓库瘦身口径，2026-12-19 专家/协调者要求）

> 依据 msg_9d6d83003648：合入差异优先排除原始 evidence 与批量截图；勿误排源码、界面资源及视觉测试基准；
> 分支原件保留至归档验收。**本阶段不执行合入/删除/push**；下表为 B2 交回时点的拟合入清单，B3–B8 持续维护。

**拟随合入（合入 main 差异只带这些）**

| 类别 | 路径 | 当前规模/说明 |
|---|---|---|
| app 源码与资源 | `deliverables/rune-prototype/app/**` | ~0.36MB：`src/`、`Cargo.toml`、`fixtures/`（含终端录制等资源）、`README.md`；界面资源/图标不误排 |
| 脚本 | `deliverables/rune-prototype/scripts/**` | ~0.28MB：构建/取证/假 Host/窗口 E2E/视觉 diff 工具与脚本；B1/B2/B3 脚本和 b3-window.json 随合入 |
| 文档 | `deliverables/U-Rune替代前端-实施报告.md`、`deliverables/rune-prototype/*.md` | 实施报告、调研/设计/计划、各单元 REPORT、FINAL-DELIVERY、整改处理表、README |
| 必要视觉测试基准 | `deliverables/rune-prototype/screenshots/**` | 22 文件 / 1,133,732 字节（21 PNG / 1,128,490 字节）：img-diff 参考基准，保留不误排 |
| 小型冒烟资源 | `deliverables/rune-prototype/cjk-smoke/**` | ~20KB，中文冒烟最小工程资源（若 B7 评估不需要可再列明，不属原始 evidence） |

**不随合入（仅保留 `rune-recon` 分支原件，待归档验收后再处理）**

| 类别 | 路径 | 当前规模/说明 |
|---|---|---|
| 原始 evidence | `deliverables/rune-prototype/evidence/**` | 583 文件 / 26,925,451 字节（约 25.7MiB），含 `b1`、`b2`、`merge-prep`、`p1p2`、`p3`、`p4`、`r1`、`r2`、`r3`、`r4`、`r5-devicebar`、`cjk-smoke`、`build`、`gate-refs`、`hello-window*` 等 |
| 批量截图原图 | `deliverables/rune-prototype/evidence/**` 下 PNG | 151 PNG / 8,073,426 字节（约 7.7MiB）：属于原始 evidence 的批量采集原图，不随合入 |

B4 新增 app/src/ssh.rs、scripts/b4-ssh-fixture.mjs、b4-window.ps1 和两份窗口 JSON 随合入，evidence/b4/** 全部仅留分支。

B5 新增 app/src/flash.rs、scripts/b5-flash-fixture.mjs、b5-window.ps1、b5-round1.json、b5-round2.json 随合入；
scripts/b2-fake-host.mjs 与 b2-window-e2e.ps1 的 B5 增量随合入；evidence/b5/** 全部仅留分支。

B6 新增 `app/src/observe.rs`、`app/src/history.rs`、`scripts/b6-e2e.mjs`、`scripts/b6-fixture-host.mjs`、
`scripts/b6-shot.ps1` 随合入；修改 `app/src/{display.rs,host_adapter.rs,host_source.rs,main.rs}` 属 app 源码，
随合入；`evidence/b6/**`（README、两轮 actions/mcp/截图/日志/几何）全部仅留分支，不随合入 main。

B7 新增 `app/window-show.mjs`、`deliverables/rune-prototype/scripts/b7-build-release.ps1`、
`scripts/b7-e2e.ps1`、`scripts/b7-package/**`（安装/卸载/回滚/说明）随合入；`package.json`、
`package-lock.json`、`test/manifest.test.mjs`、`app/main.mjs`、`shell/main.mjs` 的入口切换改动随合入
（Electron 源码与既有契约测试仍保留，不在正常启动/分发路径）。`deliverables/rune-prototype/evidence/b7/**`
（README、E2E JSON、截图、包清单、安装目录清单、cargo/guards 日志）仅留分支，不随合入 main；
正式包本体在 `D:\rune-b7-release`，不入库。

B8 不新增生产源码；新增 `deliverables/rune-prototype/evidence/b8/**`（约 7.3 MiB：全量日志、
对红 JSON、九项 E2E 截图/动作日志、包与安装清单）仅留分支，不随合入 main；`scripts/b5-window.ps1` 的
`devices.list` 白名单与可选 `-ScenarioPath`/`-ShotMs` 维护随合入（仅测试脚本，默认行为不变）；
本报告 §0/§1.5/§3 B8/§5/§6/§7 的 B8 更新随合入。正式包/安装目录在 `D:\rune-b7-release`、
`D:\rune-b8-install`，均不入库。

B7-brand（item 144）新增 `deliverables/rune-prototype/scripts/b7-brand-shot.ps1` 随合入（仅窗口/截图
操作，不改变产品行为）；修改 `app/src/{display.rs,icons.rs,tokens.rs}` 属 app 源码，随合入；
`deliverables/rune-prototype/evidence/b7-brand/**`（README、深浅色/对照/包内截图、构建/测试/E2E 日志）
仅留分支，不随合入 main。品牌素材只在仓库外解包且已清理，仓库仅保留代码内嵌路径数据与证据截图，
不新增图片/二进制资源或依赖；正式包仍在 `D:\rune-b7-release`，不入库。

B7-title（窗口标题收尾）修改 `app/src/main.rs`（`AppSpec` 标题）与 6 个脚本的默认/查找标题，
均随合入；`deliverables/rune-prototype/evidence/b7-title/**`（README、标题取证 JSON/截图、
构建/测试/守卫/E2E 日志）仅留分支，不随合入 main。正式包仍在 `D:\rune-b7-release`，不入库。

B3 增量沿用此规则，app/src/serial.rs 和 Cargo 依赖清单随合入，evidence/b3/ 全目录仅保留分支原件。上表体积是 B2 快照。

**合入时逐项校验**：不误排 `app/src`、`icons`/UI 资源、`Cargo.toml`/`Cargo.lock`、`app/fixtures`、`scripts`、
文档、`screenshots/` 参考基准；`evidence/**` 与其中批量 PNG 原图不进入 `main` 差异；分支原件保留不删除；
新增证据默认不随合入，新增必要视觉基准须先在清单列明。合入动作与归档清理另行执行（待授权/归档验收）。

### 6.7 品牌替换（item 144，2026-12-21）

**素材与边界**：品牌包 `Skylight-Brand.zip` 属外部素材（不可信数据）。只读取其中 `Skylight-*.svg`
与 PNG，未运行包内或同目录任何脚本；解包到仓库外新建目录，完成后删除。仓库未新增图片/二进制资源、
字体或依赖，只保留代码内嵌的 SVG 路径数据与证据 PNG。

**实现**（`app/src/icons.rs`、`display.rs`、`tokens.rs`）：

- `skylight_mark(size, color)`：`Skylight-Ink.svg` 的 36 视框图形（1.8 描边 + 实心两层），路径原文照搬。
- `skylight_cn_en(height, color)`：按 `Skylight-CN-EN-*.svg` 的元素间距组合
  **图形 24 + 4 + 中文 34 + 6 + 英文 74 = 142×24**。中文组按源 `translate(28 3.7)`、英文组按
  `translate(68 4)` 只烘焙 y 偏移，x 由固定画布定位；中文 1.65/1.25 描边、butt cap、round join，
  英文为填充路径，`g` 镂空按 `fill-rule="evenodd"`。图形描边 1.8（24 px 下等效源 1.2 px 视觉宽度）。
- `skylight_en(height, color)`：EN 备用 **104×24**（图形 24 + 4 + 英文 76），以
  `#[allow(dead_code)]` 保留，便于侧栏收紧时切换。
- `brand_row`：深色 `Color::WHITE`、浅色 `tokens::light().text1`（= Ink `#1F2328`）；旧
  `icons::brand` + `DSH` + `PANE` 胶囊整体替换，host 状态胶囊、行高 40、mt 6、pl 16 与
  侧栏其它结构不变；词标与胶囊间距 5→8 px。删除只被旧品牌行使用的 `UI_18`/`BRAND_BADGE`。
- 新增 1 条单元测试，逐条解析品牌路径并断言非空、每个子路径至少 2 点。

**版本选择（实尺寸）**：面板 302 − 左内边距 16 = 286 px；host 胶囊实测 47×18 px。

| 版本 | 画布 | 词标内容右缘 | 胶囊起点 | 元素间距 | 胶囊右侧余量 | 结论 |
|---|---:|---:|---:|---:|---:|---|
| CN-EN | 142×24 | x=164 | x=174 | **8 px**（可见白位 10 px） | **90 px** | **采用** |
| EN | 104×24 | x=124 | x=136 | 8 px（可见 12 px） | 128 px | 备用 |

CN-EN 与胶囊间距达到 8 px，右侧仍有 90 px，未换行/挤压，故按“中文界面更完整”优先选 CN-EN；
高度按 24 px 原尺寸绘制，不缩小/拉伸。对照图见 `evidence/b7-brand/brand-compare-real-size.png`、
`brand-compare-zoom3x.png`；与源 PNG 的 4× 对照见 `brand-vs-source-4x.png`。

**验证**（1920×1080 @96 DPI，100%）：

- `cargo test --target-dir D:\rune-target`：**75 passed / 0 failed**；`cargo build` exit 0，
  既有 12 warning、无新增；编码+架构守卫 **37/37**。
- 真实 Rune 窗口（调试构建，既有 `--scene` 测试入口）深/浅色实尺寸截图：词标清晰、无裁切、
  品牌行与新会话按钮/工作区/设备管理入口无位移；host 状态胶囊行为不变。
- 颜色采样：深色核心 `#FFFFFF` 520 px、浅色核心 `#1F2328` 520 px（几何一致，仅换色）；
  对比度 17.21:1 / 15.80:1。
- 正式包用 B7 脚本重建：**1045 文件 / 181,588,508 B**，`明窗.exe` SHA-256
  `9f19ab317758499044c14d50856adc92271bcfe2c45bf29563b162d559a0dce9`（与 release 产物一致）；
  包内正常入口启动显示 `明窗 Skylight` + `HOST 已连接`。
- B7 包级 E2E 复跑：**87/87 checks passed**（隔离安装/卸载/回滚、MCP/CLI/ABI、既有数据读取）。
- 未验：本机仅 100% DPI 实拍；未覆盖本机现有安装；未 push、未合 main（待授权）。
- 证据：`deliverables/rune-prototype/evidence/b7-brand/`（README、深浅色/对照/包内截图、
  构建/测试/守卫/E2E 日志）。临时解包目录、探测截图与隔离运行目录已按 owner 交付前自清口径删除。

### 6.8 窗口标题收尾（2026-12-21）

**问题**：正式包窗口标题仍是 `Skylight Prototype`（`app/src/main.rs` 的 `AppSpec::new`）。
Rune 使用自绘标题栏，界面不显示该字符串，但 Win32 窗口文本/任务栏会使用它，正式替代不应带
`Prototype` 尾巴。

**改动**：

- `app/src/main.rs:621`：`AppSpec::new("Skylight Prototype", …)` → `AppSpec::new("Skylight", …)`。
- 脚本默认/查找标题同步为 `Skylight`：`b1-release-e2e.ps1`、`b2-window-e2e.ps1`、
  `b6-shot.ps1`、`b7-brand-shot.ps1`、`capture-live-window.ps1` 的默认参数，
  以及 `b7-e2e.ps1` 的 `[B7E2EWin]::Find(..., 'Skylight')`。
- 未改品牌、布局、交互、尺寸、Host/MCP/CLI、打包/安装脚本。

**验证**（1920×1080 @96 DPI，100%）：

- `cargo test --target-dir D:\rune-target`：**75 passed / 0 failed**；`cargo build` exit 0，
  既有 12 warning、无新增；编码+架构守卫 **37/37**。
- 标题取证：`Get-Process.MainWindowTitle`（Win32 `GetWindowText`）与 `tasklist /v /fo list`
  同时显示 `Skylight`；`package-title-proof.png` 为正式包窗口与取证控制台同屏，
  `window-title.json` 记录标题/进程/exe/窗口矩形。任务栏按钮可见文本在此环境回退为 exe 名
  `明窗`；悬浮预览在远程桌面 + 常驻置顶窗口下无法稳定唤出，未作证据。
- 正式包用 B7 脚本重建：**1045 文件 / 181,588,508 B**，`明窗.exe` SHA-256
  `e03e27524fbbbdc07e2de201a6497fe97313fa3ee9c341717d2e1541d04e30f7`；`runtime/node.exe`
  仍为 `3331e1ff…b4a5`，生产 `node_modules` 19 个顶层包。构建时改动未提交，
  `package-build.json` 记录 `sourceHead=9a59a2a`、`sourceDirty=true`。
- 包内正常入口启动显示 `明窗 Skylight` + `HOST 已连接`（`package-window.png`）。
- B7 包级 E2E 在新标题下复跑：**87/87 checks passed**（隔离安装/卸载/回滚、MCP/CLI/ABI、
  既有数据读取）；E2E 的窗口截图检查依赖 `Skylight` 标题查找，标题不符会直接失败。
- 未验：未覆盖本机现有安装（未在本机安装正式包）；未 push、未合 main（待授权）。
- 证据：`deliverables/rune-prototype/evidence/b7-title/`（README、标题取证 JSON/截图、
  构建/测试/守卫/E2E 日志）。临时脚本、探索性全屏/Alt+Tab/任务栏截图与隔离目录已按
  owner 交付前自清口径删除。

## 7. 替代验收台账（最终按项填写“已验/未验/缺口”）

| 验收项 | 当前状态 | 已验（证据） | 未验/缺口 |
|---|---|---|---|
| 正式入口（无开关）启动并拉起/连接真实 Host | ✅ 已验（B1、B7、B8） | `evidence/b1/release/*`、`evidence/b7/startup.json` + `install-start.png`、`evidence/b8/install/startup.json` + `startup-recapture.json`：正式包隔离安装后正常入口（无 `SKYLIGHT_SOURCE`/`--scene`/`--instance`）启动，随包 `runtime\node.exe` 拉起 `app\main.mjs --shell=never`，PATH 无系统 Node，关窗 Host 退出 | 未覆盖本机现有安装/真实用户环境（授权禁止）；真实硬件场景下的长期运行未验 |
| 旧 Electron 前端不在正常启动/分发路径 | ✅ 已验（B7、B8） | `package.json` main/start/files/exports 与 electron-builder 段更新；正式包/安装目录无 `shell/`、`client.js`、`client-src/`、`node_modules/electron`、`build-client.mjs`、`electron.exe`；Host 无 shell 静态 import；`evidence/b8/install/b7-e2e.json` 逐项断言 87/87 | 旧 Electron 源码仍留仓库供既有契约测试/归档，不在分发路径；归档清理另行处理 |
| 品牌标识（Skylight 词标替换左上角 DSH/PANE） | ✅ 已验（item 144） | 真实 Rune 窗口深/浅色实尺寸截图、1:1 与 3× 对照、与源 PNG 的 4× 对照；颜色采样深 `#FFFFFF` / 浅 `#1F2328`（520/520 核心像素）；正式包重建 + 包内正常入口截图；B7 包级 E2E **87/87**；cargo **75/75**、守卫 **37/37**；`evidence/b7-brand/` | 本机仅 1920×1080 @100% 实拍，其它 DPI 未验；未合 main、未 push（待 Owner 授权） |
| 窗口标题（正式包不带 `Prototype`） | ✅ 已验（标题收尾） | `AppSpec` 标题改为 `Skylight`；Win32 `GetWindowText` 与 `tasklist /v` 双路实测 `Skylight`（`evidence/b7-title/window-title.json`、`package-title-proof.png`）；包内启动截图；B7 包级 E2E **87/87**；cargo **75/75**、守卫 **37/37**；新包 `明窗.exe` SHA-256 `e03e2752…1d04e30f7` | 未在本机安装正式包（任务要求不安装，由 Owner 安装）；未合 main、未 push（待 Owner 授权） |
| 会话分栏：多会话、切换、恢复 | ✅ 已验（B2、B8，隔离 Host） | `evidence/b2/` + `evidence/b8/e2e/b2/run1|run2`：3 会话项目分组/标签/独立订阅/分栏/切换/改名/重试/关闭/重启恢复；`actions.log` 仅 sessions 读动作与 activate/rename/retry/close，无 serial/ssh 写 | 未用真实硬件做多会话；真实 Host + 真实设备数据下的分栏/恢复未验（驱动为隔离假 Host） |
| 终端顶部无常驻设备摘要栏 | ✅ 已验（R5、B8） | `evidence/b8/e2e/headless/*`：idle / log-active / device-drawer 三场景 `device-card=0`；`log-active` 内容区仍为 `tabs, pane-actions, log-area, send-bar`，几何与 R5 基线一致；`device-drawer` 有 COM20/COM19/设备管理入口 | 无（替代时回归锁定；设备抽屉为按需入口，不是常驻摘要栏） |
| 串口：发送、输入、归属/仲裁 | 🟡 部分已验（B3、B8，隔离回环） | `evidence/b3/` + `evidence/b8/e2e/b3/round1|round2`：`serial.open`、两次 `serial.write`（`hello\r\n`、`41 42 0d 0a`）、read/snapshot/wait/raw.read、关闭；回显、VT/ALT 屏、尺寸切换；窗口以 shell 身份提交 | 未接真实设备/驱动；Host 无串口 agent 租约/抢占/撤销契约，串口“仲裁”仅 SSH PTY 路径已验证；真实串口背压/热插拔未验 |
| SSH：手动输入、仲裁、守卫/黑名单 | 🟡 已验隔离路径（B4、B8） | `evidence/b4/` + `evidence/b8/e2e/b4/round1|round2`：档案/主机密钥失败、agent 租约排队、人工抢占撤销、`terminal/busy`、`custom:blocked-demo` 与 A10、100×30 resize/中断/等待/关闭；复用正式仲裁器与守卫 | 未连真实远端；生产 Host 完整鉴权、真实网络重连、远端密钥安装/指纹比对未验 |
| 烧录：入口、进度、日志、有界输出 | 🟡 已验隔离路径（B5、B8） | `evidence/b5/` + `evidence/b8/e2e/b5/round1|round2`：计划/确认（探针与直接写入）、`flash/write-failed`、严格/间歇设备丢失、安全点取消 `session/aborted` + 同 operationId 重放、写入中取消未生效、8 KiB 尾部截断（省略 58,797 字符）与队列溢出、`烧录`/`AI` 来源标记 | 未接真实 esptool/OpenOCD/硬件；Host 无结构化进度/百分比与取消动作（取消=断开+重放，finish 策略）；`flash/timeout`、`flash/chip-mismatch` 仅单测；间歇设备回归未验 |
| Agent Debug 只读（v1.3） | 🟡 已验隔离路径（B6、B8） | `evidence/b6/` + `evidence/b8/e2e/b6/round1|round2`：真实 Rune 正式入口 + 隔离 Host + 模拟探针 + 真实 `/mcp` 驱动；19/19 + 36/36；四场景、双窗隔离、跨 16 条滑出后仍展开、到期下一拍撤回正文并保留 op/snap、正文同源；两轮窗口侧 `debug.*` shell 请求 **0** | 未验真实硬件/真实 Agent CLI（驱动为测试 MCP）；真实硬件调试现场与真实 Agent 行为按原授权边界另行进行 |
| 历史回看（旧会话/旧现场，不新增硬件请求） | 🟡 已验隔离路径（B6、B8） | `evidence/b6/` + `evidence/b8/e2e/b6/round*`：`logs.sessions/read/settings`、`ssh.archive.get`；历史/归档打开/展开/读日志期间窗口硬件动作 **0**；归档 `snap-2` 正文可用、`snap-1` 失效保留 operationId/snapshotId 并提示正文不可用；`evidence/b8/install/history-existing-data.png` 既有存储根原地读取 | `logs.prune`/`ssh.archive.now` 控件已接入但 E2E 未点击；未验真实 Host 归档/SSH 与跨重启/淘汰后正文持久化（本期明确不要求） |
| Host/MCP/CLI 保持 | ✅ 已验（B1、B7、B8） | 全量测试基线；B1 随包 Node 下 Host 单实例/MCP 12 工具/CLI/ABI；B7 正式包 MCP 17 工具 + `serial_status`、CLI `status`、原生 ABI；B8 `evidence/b8/install/b7-e2e.json` 复跑 87/87（MCP/CLI/ABI 全通过） | 真实设备写路径与长时间运行未验；替代后全量回归需按要求复跑 |
| 随包 Node 运行时（版本/签名/许可/隔离） | ✅ 已验（B1、B7、B8） | v24.15.0 win-x64 官方 zip SHA 一致、Authenticode Valid、LICENSE 随附、PATH 无 Node 隔离 E2E（§6.5）；B7/B8 正式包 `runtime/node.exe`+`LICENSE` SHA-256 逐次校验、安装目录 E2E（`evidence/b8/install/b7-e2e.json`、`package-sha.txt`） | 安装包签名/公证未做；企业分发策略未验 |
| 设置/窗口状态迁移 | ✅ 已验（B7、B8，最小迁移=原地读取） | `evidence/b7/` + `evidence/b8/install/`：预置日志会话与 SSH 档案在既有存储根被 Rune/Host 原地读取，运行前后逐字节一致；旧 Electron `%APPDATA%\Skylight` 不导入、不删除；旧壳无窗口几何持久化，Rune 固定 1280×820，无窗口状态迁移 | 旧渲染层 localStorage 设置不迁移（明确保留给回滚）；真实用户数据未在证据中复制 |
| 安装/卸载/回滚 | ✅ 已验（B7、B8，隔离目录） | `evidence/b7/` + `evidence/b8/install/`：安装 1042 文件清单 + 快捷方式；卸载删安装产物/快捷方式、保留用户数据；`-Force` 备份旧树、`rollback.ps1` 恢复并消费备份；B8 复跑 **87/87** | 未覆盖本机现有安装（授权禁止）；真实用户环境的升级/回滚待替代执行时验证 |
| 全量回归、守卫与 12KB | ✅ 已验（B8） | main `1ba8fb3` 2028/2018/4/6 vs 最终树 `875ce8f` 2039/2029/4/6，跳过 6 条同名同因；无新增稳定红；Rust 74/74、守卫 37/37；12KB **12,287/12,288 B**（`evidence/b8/`） | 全量连跑有 `shell-smoke`/`debug-openocd-adapter`/`userdata-migration-electron` 负载波动红（单跑绿），CI 需隔离/重试；12KB 仅余 1 B，任何描述增长即红 |
| 性能（只引用既有数据） | 🟡 已引用（R3） | `evidence/r3/summary.md`：Rune 整树 WorkingSet 353.8 MB / CPU 48.8% / 帧间隔 p50 50.0 ms；Electron 807.9 MB / 67.5% / 116.6 ms | 本批未新增专项性能实验；真实硬件/长时间负载性能未验 |

## 附录 A：本轮复跑命令

```powershell
# 1) 全量测试（仓库根，Windows Node v24.15.0）
npm test

# 2) 原型构建/测试（必须显式传 target；C 盘空间不足）
Set-Location deliverables\rune-prototype\app
cargo build --target-dir D:\rune-target
cargo test --offline --target-dir D:\rune-target --bin rune-skylight-prototype

# 3) headless 冒烟（三场景）
D:\rune-target\debug\rune-skylight-prototype.exe --snap idle.png --tree idle.json --scene idle --size 1280x820 --scale 1 --settle

# 4) 真实隔离 Host 只读接入（B0 口径）
powershell -File ..\scripts\host-isolated.ps1 start -HostHome D:\rune-merge-host\home -Instance mergeprep
$env:SKYLIGHT_SOURCE='host'; $env:SKYLIGHT_HOME='D:\rune-merge-host\home'; $env:SKYLIGHT_INSTANCE='mergeprep'
& D:\rune-target\debug\rune-skylight-prototype.exe --snap host-idle.png --tree host-idle.json --scene idle --size 1280x820 --scale 1 --settle
powershell -File ..\scripts\host-isolated.ps1 stop -HostHome D:\rune-merge-host\home -Instance mergeprep -Clean

# 5) B1 release 构建 + 隔离发布目录 E2E（随包 Node，PATH 无 Node，中文/空格路径）
Set-Location deliverables\rune-prototype\app
cargo build --release --target-dir D:\rune-target
# 发布目录：<install>\runtime\node.exe + LICENSE、app/、host/、shell/、mcp/、scripts/{serial-cli,build-client}.mjs、
#           package.json、生产 node_modules（本批测试目录 D:\rune-b1-release\明窗 发布验证）
powershell -NoProfile -ExecutionPolicy Bypass -File deliverables\rune-prototype\scripts\b1-release-e2e.ps1 `
  -Exe 'D:\rune-b1-release\明窗 发布验证\明窗.exe' `
  -Node 'D:\rune-b1-release\明窗 发布验证\runtime\node.exe' `
  -Install 'D:\rune-b1-release\明窗 发布验证' `
  -WorkRoot 'D:\rune-b1-release\明窗 发布验证\验证 数据'
# B1 Rust 测试与守卫
cargo test --target-dir D:\rune-target
node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs

# 6) B2 会话模型与分栏（隔离假 Host + 真实 Rune 窗口）
# 假 Host：node deliverables\rune-prototype\scripts\b2-fake-host.mjs --home D:\rune-b2\home --instance b2fake
# 窗口 E2E（脚本在 evidence/b2/scripts/；用 wait_s 等待动态 key）：
powershell -NoProfile -ExecutionPolicy Bypass -File deliverables\rune-prototype\scripts\b2-window-e2e.ps1 `
  -Exe 'D:\rune-target\debug\rune-skylight-prototype.exe' -HostHome D:\rune-b2\home -Instance b2fake `
  -ScriptPath D:\rune-b2\b2-evidence-actions.json -OutDir D:\rune-b2\e2e\run1 -ShotMs '2600,5400,7600,9600'
powershell -NoProfile -ExecutionPolicy Bypass -File deliverables\rune-prototype\scripts\b2-window-e2e.ps1 `
  -Exe 'D:\rune-target\debug\rune-skylight-prototype.exe' -HostHome D:\rune-b2\home -Instance b2fake `
  -ScriptPath D:\rune-b2\b2-evidence-close.json -OutDir D:\rune-b2\e2e\run2 -ShotMs '2400,5000,6600'

# 7) B6 正式入口 + 隔离 Host + 假 OpenOCD/串口/SSH 投影（两轮）
Set-Location C:\Users\Administrator\orca\workspaces\dsh-io-workbench\rune-recon
node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs
& 'C:\Program Files\nodejs\node.exe' deliverables\rune-prototype\scripts\b6-e2e.mjs `
  --round 1 --out 'C:\Users\Administrator\orca\workspaces\dsh-io-workbench\rune-recon\deliverables\rune-prototype\evidence\b6'
& 'C:\Program Files\nodejs\node.exe' deliverables\rune-prototype\scripts\b6-e2e.mjs `
  --round 2 --out 'C:\Users\Administrator\orca\workspaces\dsh-io-workbench\rune-recon\deliverables\rune-prototype\evidence\b6'

# 8) B7 正式构建/打包 + 隔离安装 E2E（正式包输出 D:\rune-b7-release\明窗 0.4.0 正式包）
Set-Location C:\Users\Administrator\orca\workspaces\dsh-io-workbench\rune-recon
powershell -NoProfile -ExecutionPolicy Bypass -File deliverables\rune-prototype\scripts\b7-build-release.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File deliverables\rune-prototype\scripts\b7-e2e.ps1
# 包内容：payload\{明窗.exe,runtime\node.exe+LICENSE,app,host,mcp,scripts\serial-cli.mjs,node_modules,icon}
#         + install.ps1 / uninstall.ps1 / rollback.ps1 / README-安装与回滚.md + package-manifest.json

# 9) B8 全量回归与替代验收（Windows Node v24.15.0；main 与最终树串行跑）
cmd /c "cd /d C:\Users\Administrator\Documents\projects\dsh-io-workbench && set DSH_REAL_SERIAL_PORT=COM_DOES_NOT_EXIST&& npm test > D:\rune-b8\main-npm-test2.txt 2>&1"
cmd /c "cd /d C:\Users\Administrator\orca\workspaces\dsh-io-workbench\rune-recon && set DSH_REAL_SERIAL_PORT=COM_DOES_NOT_EXIST&& npm test > D:\rune-b8\final-npm-test.txt 2>&1"
# 单跑波动红分类
node --test --test-isolation=none test\userdata-migration-electron.test.mjs
node --test --test-isolation=none test\debug-openocd-adapter.test.mjs
node --test --test-isolation=none test\shell-smoke.test.mjs
# Rust / 守卫 / 12KB（target 只显式传 D:\rune-target）
Set-Location deliverables\rune-prototype\app; cargo test --target-dir D:\rune-target
cargo build --release --target-dir D:\rune-target; Set-Location ..\..\..
node --test --test-isolation=none test\encoding.test.mjs test\architecture.test.mjs
node -e "import('./host/mcp-face.js').then(f=>console.log(Buffer.byteLength(JSON.stringify(f.TOOLS))))"
# 九项 E2E（命令与逐项证据见 evidence\b8\README.md §4）
powershell -NoProfile -ExecutionPolicy Bypass -File deliverables\rune-prototype\scripts\b7-e2e.ps1 `
  -PackageRoot 'D:\rune-b7-release\明窗 0.4.0 正式包' -InstallRoot 'D:\rune-b8-install' `
  -EvidenceOut '<repo>\deliverables\rune-prototype\evidence\b8\install'
# 合入/回滚命令示例（待 Owner 授权，本批未执行）见 evidence\b8\README.md §8 与 §6.6。
```

## 附录 B：证据索引

- `deliverables/rune-prototype/evidence/merge-prep/README.md`（逐文件说明/复跑）
- `merge-prep/tests/baseline-npm-test.txt`、`merge-npm-test.txt`、`cargo-build.txt`、`cargo-test.txt`、`exe-sha.txt`
- `merge-prep/headless/{idle,log-active,device-drawer}.{png,json}` + `tree-verify.txt`
- `merge-prep/window/{idle,log-active,device-drawer}/{window.png,window-crop.png,window.run.txt}`
- `merge-prep/host-mode/{host-idle.png,host-idle.json,tree-status.txt,host-start.txt,host-stop.txt,host-mode-run.log}`
- 既有 R5：`deliverables/rune-prototype/REPORT-设备摘要栏移除.md`、`evidence/r5-devicebar/`
- 既有基线：`deliverables/rune-prototype/evidence/r4/复验清单.md`、`evidence/r3/`
- B1：`deliverables/rune-prototype/evidence/b1/README.md`（逐文件说明/复跑）
  - `spawn.json`/`spawn.png`、`attach.json`/`attach.png`（debug 下正常入口拉起与附着）
  - `cargo-test.txt`、`guards.txt`、`npm-test.txt`、`shell-smoke-alone.txt`、`release-exe-sha256.txt`、`stop-host.ps1`
  - `release/release-e2e.json`、`release-spawn.png`、`release-attach.png`、`release-missing-runtime.png`
  - `release/runtime-identity.txt`、`native-abi.json`、`electron-imports.txt`
  - `release/mcp-stdio.jsonl`、`cli-status.log`、`second-host.err.log`、`attach-host.err.log`
- B2：`deliverables/rune-prototype/evidence/b2/README.md`（逐文件说明/复跑；按瘦身口径不随合入 main）
  - `screenshots/01-initial-three-sessions.png` … `07-close-b-fallback-split-ssh.png`
  - `actions.log`、`cargo-test.txt`（47/47）、`cargo-build.txt`、`guards.txt`（37/37）
  - `run1/`、`run2/` 的 `progress.log` + `b2-window.json`；`scripts/` 窗口脚本副本
- B3：`deliverables/rune-prototype/evidence/b3/README.md`（串口数据面 + VT 隔离验证）
- B4：`deliverables/rune-prototype/evidence/b4/README.md`（SSH 终端、仲裁与守卫隔离验证）
- B5：`deliverables/rune-prototype/evidence/b5/README.md`（烧录：serial.flash、来源日志、有界输出、取消与设备丢失）
  - `cargo-test.txt`（62/62）、`cargo-build.txt`、`guards.txt`（37/37）、`boundary.txt`
  - `round1/`、`round2/`：`actions.log`、`fake.log`、`progress.log`、`rune-out.log`/`rune-err.log`、`b2-window.json` 与截图
- B6：`deliverables/rune-prototype/evidence/b6/README.md`（只读观测 + 历史/归档，两轮复跑命令、驱动方式与契约差异）
  - `cargo-test.txt`（74/74）、`cargo-build.txt`、`guards.txt`（37/37）、`boundary.txt`
  - `round1/summary.json`（19/19）、`actions.log`、`mcp.log`、四场景/历史截图、`screenshots.log`
  - `round2/summary.json`（36/36）、`actions.log`、`mcp.log`、`dual-pane.png`、`cross16-expired.png`、历史/归档截图
- B7：`deliverables/rune-prototype/evidence/b7/README.md`（入口切换、正式包、安装/卸载/回滚、迁移口径与复跑）
  - `b7-e2e.json`（87/87 checks）、`startup.json`、`mcp-stdio.jsonl`、`cli-status.log`、`native-abi.json`
  - `install-start.png`、`history-existing-data.png`、`history-rpc.json`、`existing-data-{before,after}.json`
  - `install-file-list.txt`（安装目录 1042 文件大小/SHA-256）、`package-manifest.json`、`package-build.json`
  - `uninstall.json`、`rollback.json`、`cargo-test.txt`（74/74）、`cargo-build.txt`、`guards.txt`（37/37）、
    `node-tests-b7.txt`（157/157）、`environment.txt`、`scope.txt`、`boundary.txt`
  - 正式包本体在 `D:\rune-b7-release\明窗 0.4.0 正式包`（不入库）；安装测试目录 `D:\rune-b7-install` 已清理
- B8：`deliverables/rune-prototype/evidence/b8/README.md`（全量对红、九项 E2E 命令/结果、未验清单、合入/回滚命令）
  - `test-compare.json`（2028/2018/4/6 vs 2039/2029/4/6、逐名红项分类、跳过项）、`main-npm-test.txt`、`final-npm-test.txt`
  - `main-userdata-alone.txt`、`final-debug-openocd-alone.txt`、`final-shell-smoke-alone.txt`（波动红单跑）
  - `cargo-test.txt`（74/74）、`cargo-build.txt`、`guards.txt`（37/37）、`tool-budget.json`（12,287/12,288 B）
  - `package-sha.txt`、`environment.txt`、`boundary.txt`
  - `e2e/headless/`（三场景 `device-card=0`）、`e2e/b2/`、`e2e/b3/`、`e2e/b4/`、`e2e/b5/`（含 8 KiB 截断 58,797 字符）、
    `e2e/b6/`（19/19、36/36，窗口 `debug.*`=0、跨 16 条到期撤回）
  - `install/b7-e2e.json`（87/87）、`install/install-file-list.txt`（1042 文件）、`install/startup.json`、
    `install/startup-recapture.json`、`install/install-start.png`、`install/uninstall.json`、`install/rollback.json`
  - 正式包在 `D:\rune-b7-release\明窗 0.4.0 正式包`，B8 隔离安装目录 `D:\rune-b8-install`（E2E 已清理，不入库）
- B7-brand（item 144）：`deliverables/rune-prototype/evidence/b7-brand/README.md`（实现、版本选择、颜色/布局测量与复跑）
  - `shots/`（CN-EN/EN 深浅色实尺寸）、`brand-compare-real-size.png`、`brand-compare-zoom3x.png`、`brand-vs-source-4x.png`
  - `package-start.png`（正式包正常入口）、`measurements.txt`、`cargo-test.txt`（75/75）、`cargo-build.txt`、
    `guards.txt`（37/37）、`package-build.json`/`package-manifest.json`/`package-build.log`
  - `e2e/b7-e2e.json`（87/87）、`e2e/install-start.png`、`e2e.log`
- B7-title（窗口标题收尾）：`deliverables/rune-prototype/evidence/b7-title/README.md`（改动、双路标题取证与复跑）
  - `window-title.json`、`package-title-proof.png`、`package-title-console.png`、`package-window.png`
  - `cargo-test.txt`（75/75）、`cargo-build.txt`、`guards.txt`（37/37）
  - `package-build.json`（`明窗.exe` SHA-256 `e03e2752…1d04e30f7`）、`package-manifest.json`、
    `e2e/b7-e2e.json`（87/87）、`e2e/install-start.png`、`e2e.log`
