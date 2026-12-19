# U-Rune 替代前端 · 差距清单与分批实施报告

> 日期：2026-12-19　分支：`rune-recon`　角色：集成/实施准备（单 worker）
> 基线：`main` = `73120cf4386108dd919562fcb21afcdbd33b5a5f`；开工 HEAD = `fa2b64e264dae52a4a95828eab5ffb335463ac2c`；
> `git merge-base main HEAD` = `73120cf`（`main` 是直系祖先，`main..HEAD` 共 15 个提交）。
> 任务更正：Owner 2026-12-19 明确“**合入 = 正式替代当前前端**”，撤销“保留默认前端、只并入独立原型”的上一版约束。

## 0. 结论（先看这里）

1. **当前 Rune 原型不能直接替代现前端**。它是一个**只读、单会话、夹具驱动**的视觉/交互原型：
   只调用 `host.status` / `sessions.list`，只订阅首个串口会话的日志流；串口发送、SSH、烧录、Debug 只读、
   历史回看、多会话分栏/切换/恢复、完整终端均**未实现**（多处按钮明确禁用并标注“原型未实现”）。
2. 九个验收面里，**只有“终端顶部无常驻设备摘要栏”已完成并有 R5 证据**；其余八项均为缺口，其中
   生产入口/打包、Host 生命周期、会话分栏、串口发送/仲裁、SSH、烧录、Debug 只读、历史回看属于**阻断项**。
3. 本轮**没有改动任何生产行为/入口/打包**：Electron 仍是正常启动与分发前端，Rune 仍是 `deliverables/`
   下的独立原型。原因见 §3 的顺序约束——在 B1–B6 补齐前切默认入口会把可用产品换成一个只读原型。
4. 本轮完成并提交：既有基线验证证据（main vs 合并树测试、构建、cargo 测试、headless/真实窗口冒烟、
   **真实隔离 Host 只读接入**）、仓库合入审计、本差距清单与分批计划。断点：**B1 生产 Host 接入与启动骨架**。
5. 最终替代验收**必须在含 `devicebar-electron` v1.3 只读投影冻结的新树上复核**；本轮已按现有契约列出
   待同源复验项（§4）。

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
- **真实窗口**：`Skylight Prototype` 三场景截图（`merge-prep/window/`）。窗口原始捕获 1296×828（含 DWM 阴影边），
  另存 `window-crop.png`（按 (8,4,1280,820) 裁剪）便于阅读；样式/布局以 headless 1280×820 为准。
- **真实 Host 只读接入**（新验证）：用仓库既有 `host-isolated.ps1` 在 `D:\rune-merge-host\home`、实例
  `mergeprep` 启动真实 Host（`app/main.mjs`，`--shell=never --instance=mergeprep`，version 0.4.0），
  原型以 `SKYLIGHT_SOURCE=host` + `SKYLIGHT_HOME` + `SKYLIGHT_INSTANCE` 接入，元素树出现 `HOST 只读`、
  “新会话（只读）”；随后 `stop -Clean` 正常 shutdown 并删除隔离 home。
  证据：`merge-prep/host-mode/`（截图、树、start/stop 输出、`tree-status.txt`）。
  **未接触生产 Host、未接设备。**
- 未做：专项性能实验/矩阵、真实设备/串口/SSH/OpenOCD、安装替换、push、合 main。

### 1.5 12KB 工具描述守卫

全量测试中 `mcp-face` / `driver-contract` 的 `tools/list ≤ 12KB` 断言通过。当前树直接量：
`JSON.stringify(host/mcp-face.js TOOLS)` = **11,791 B / 12,288 B**（12 个工具，最长描述 887 字符）。
任务卡提到的 `12,286/12,288` 未在本树复现（可能是另一种外层信封/序列化口径）；无论口径如何，
当前断言均通过，合并树未破坏该守卫。建议后续统一记录口径，避免误读。

## 2. 替代目标与现状差距

**图例**：✅ 已达；🟡 有视觉/部分能力但无生产行为；❌ 完全缺失；⛔ 阻断替代。

| # | 验收面 | 现有 Rune 原型 | 现 Electron/Host 能力（需保留/对齐） | 差距 |
|---|---|---|---|---|
| A | 正常启动与正式构建/分发入口 | 独立 cargo exe，位于 `deliverables/`；需手工构建/运行；无安装包 | `npm start`/`dev` = `electron shell/main.mjs`；electron-builder 分发 `app+host+shell+client.js` | ❌⛔ 无 Rune 入口、无打包/Host 运行时、无迁移/回滚 |
| B | Host 进程接入（启动/连接/项目会话/事件/关闭） | 只能连**已存在**的隔离 Host，且必须 `SKYLIGHT_SOURCE=host` + `SKYLIGHT_HOME` + `SKYLIGHT_INSTANCE` + `.host-isolated.json`；只读白名单 `host.status`/`sessions.list`；不会 spawn/接管/关闭 Host | Host 为独立 Node 进程；壳负责锁、发现、hello、spawn、接管、`host.shutdown`、单实例语义 | ❌⛔ 生产 discovery/锁/启动/关闭/接管全缺；隔离门槛与正常产品互斥 |
| C | 项目与会话模型 | `sessions.list` → 单行侧栏；固定订阅**首个串口会话**；SSH 会话不可选 | 项目分组、`sessions.get/activate/rename/close/retry`、打开顺序、重试、归档 | ❌⛔ 只读列表 + 固定首会话 |
| D | 会话分栏（多会话、切换、恢复） | 单 tab、单日志区；`select_host_session` 对其他会话直接拒绝；布局键禁用“原型未实现” | 多 tab、左右/上下分屏、激活切换、会话恢复、SSH/串口混合 | ❌⛔ 无多会话状态机/分栏 UI/恢复 |
| E | 终端顶部无常驻设备摘要栏 | **已完成**（R5）：`device-card` 删除，异常 banner 按需；本轮树验证 `device-card=0` | 旧壳保留自身信息密度 | ✅ 已达（替代时不得回退） |
| F | 串口：发送、输入、归属/仲裁 | 发送按钮 `disabled(true)` 且标“原型未实现”；无 `serial.open/write/read/snapshot/wait/raw.read`；无输入仲裁 | 41 动作中的 SERIAL 7 个；人类/agent 输入仲裁、归属、队列、raw、日志上限 | ❌⛔ 无写路径/仲裁/终端输入 |
| G | SSH：手动输入、仲裁、守卫/黑名单 | 仅设置里出现“SSH 命令黑名单”文案与新会话 SSH 类型卡（禁用）；无 SSH 终端/协议 | SSH 8 动作、PTY、输入仲裁、命令守卫/黑名单、profile/托管密钥/host key | ❌⛔ 完全缺失（含完整终端仿真） |
| H | 烧录：入口、进度、日志、有界输出 | `flashing` 是**静态夹具场景**（黄条/烧录行/发送禁用）；无 `serial.flash` 调用、无进度/输出 | `serial.flash`、烧录窗口挂起/恢复、进度事件、有界输出、设备丢失语义 | ❌⛔ 纯视觉 |
| I | Agent Debug 只读观测（v1.3） | 无 `devices.list`/`devices.state`、无 Debug 面板/历史；窗口零 `debug.*` 是“没有功能”而非“按契约只读” | Host 已有壳专用 `devices.list`/`devices.state`（含 `recent`）；v1.3 `snapshotExcerpt`/`experimentExcerpt` 在 `devicebar-electron` 返工 | ❌⛔ 待 Host 契约冻结后实现（§4） |
| J | 历史回看（旧会话/旧现场） | 侧栏“历史会话”按钮禁用；无 `logs.sessions/read/prune/settings`、无 archive viewer | 历史列表/日志读取/归档查看/SSH 归档；打开历史零硬件请求 | ❌⛔ 完全缺失 |
| K | 终端（VT/PTY/输入） | 仅 `terminal-replay` 最小只读一行回放（明确延期完整终端） | xterm.js（Client）+ `TerminalScreen`/PTY/按键编码/尺寸/altScreen | ❌⛔ 这是 F/G 的前置能力 |
| L | Host/MCP/CLI 保持 | 未改 Host；只读接入 | `app/main.mjs`、`host/`、`/mcp`、`scripts/serial-cli.mjs` 必须保持 | ✅ 本轮未改（替代时必须保持） |
| M | 测试/守卫/打包质量 | Rust 34 单测；无真实 Host E2E 写路径；无打包测试 | 1882 个 Node 测试、编码/架构/12KB 守卫、打包记录 | 🟡 基线可复用；替代功能无测试 |

结论：A–D、F–K 均为阻断缺口。**在 B1–B6 完成前，不得把默认入口/分发切到 Rune。**

## 3. 分批实施计划（每批独立提交 + 定向测试）

> 原则：先补 Host 行为与数据面，最后才切入口/打包；每批都保持 Host/MCP/CLI 与现有 Node 测试不受影响；
> Rune 构建一律 `--target-dir D:\rune-target`；不接真实硬件，使用仓库既有隔离 Host / 测试替身。

### B0（本轮，已完成）基线与差距清单

- 内容：复用既有差异审计/基线测试/构建/cargo 测试/冒烟；新增真实隔离 Host 只读接入验证；
  `.gitignore` 补 `target/`；本报告。
- 验收：证据可复跑；工作区干净；不改变任何生产行为。
- 提交：见 §6。

### B1 生产 Host 接入与启动骨架

- 范围：
  1. 新增 Rune 生产入口（建议从 `deliverables/rune-prototype/app` 提升为仓库级 crate，例如 `rune/`；
     原型/证据继续留在 `deliverables/`），无 `SKYLIGHT_SOURCE` 二选一——**正常运行即 Host 模式**。
  2. 实现生产 discovery/lock/hello/单实例/接管语义，与 `app/lock.mjs`、`app/announce.mjs` 契约逐字对齐；
     隔离实例逻辑保留为测试/并行模式，不进入正常启动判断。
  3. 决定并实现 Host 运行时供给：随包 `node.exe` / Node SEA / 仍由 Electron 以 `ELECTRON_RUN_AS_NODE`
     承载（三选一，需 Owner 决策，§5）。启动/退出/`host.shutdown`/窗口关闭语义对齐旧壳。
  4. 只读→写能力的边界先只开 `host.status`/`sessions.list`/`sessions.get`/事件流；写动作留到 B3+。
- 验收：正常入口启动 Rune → 自动拉起/接管 Host → 显示真实项目/会话 → 关闭无残留；Host/MCP/CLI
  既有测试与全量 `npm test` 不新增红；真实隔离 Host E2E 日志/截图；旧 Electron 前端不在该入口路径上。
- 依赖：Owner 的运行时决策。规模：L。

### B2 会话模型与分栏（多会话/切换/恢复）

- 范围：`sessions.get/activate/rename/close/retry`、打开顺序、项目分组、tab 生命周期；
  多会话同时订阅/切换（替换“固定首个串口会话”）；左右/上下分栏与激活态；重启后的会话恢复；
  事件面 `sessions.*` 全量对账（gap/重复/重基线沿用现语义）。
- 验收：用 Host 测试替身/隔离 Host 开多个串口/SSH 会话（测试传输，无硬件），验证切换/关闭/重试/
  分栏/恢复；事件丢包与重连行为有测试。规模：L。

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

### B5 烧录

- 范围：`serial.flash` 入口（计划/校验/确认）、进度事件、烧录日志与有界输出、烧录窗口挂起/恢复、
  设备丢失语义；`flashing` 场景改为真实数据驱动。
- 验收：模拟烧录传输（无真实 OpenOCD/设备）覆盖进度/取消/失败/有界输出；日志来源标记。
  规模：L。

### B6 Debug 只读观测 + 历史回看

- 范围：
  1. 消费 Host **壳专用** `devices.list`/`devices.state`（含 `recent`）；v1.3 `snapshotExcerpt`/
     `experimentExcerpt` 在 `devicebar-electron` 冻结后按同一契约接入；窗口**零** `debug.*`。
  2. 历史：`logs.sessions/read/prune/settings`、`ssh.archive.get/now`、历史/归档查看器；
     打开历史/现场不新增硬件请求（用 Host 审计/测试断言）。
- 验收：契约测试 + 空/有历史夹具 + 打开历史零硬件请求；Debug 只读现场与旧壳同源（待新树复核）。
  规模：L。**门禁：devicebar-electron v1.3 契约冻结**。

### B7 入口切换与打包（正式替代）

- 范围：正式构建脚本（cargo release + Host 运行时 + 资源）；安装包/安装目录/快捷方式/图标；
  从 `package.json`/electron-builder 的 `main`、`start`、`dev`、`files` 中移除 `shell/` 与 `client.js`
  的正常启动与分发路径；保留 `app/`、`host/`、`scripts/serial-cli.mjs`、MCP/CLI 入口；
  设置/窗口状态迁移；回滚包/卸载行为。
- 验收：干净机器（或隔离目录）安装后双击即 Rune；旧 Electron 前端不存在于安装产物的正常路径；
  Host/MCP/CLI 可用；卸载/回滚可恢复旧版；附安装目录文件清单。
- **门禁：B1–B6 全部验收 + Owner 授权；不得提前切。**

### B8 全量回归与替代验收

- 范围：`npm test` 对照 main 基线（红项同名同因、无新增）；Rust 全量 + 新增集成测试；编码/架构/12KB
  守卫；真实隔离 Host 的九项逐项 E2E（无硬件）；安装/卸载/回滚；性能只引用既有数据（`evidence/r3`）。
- 验收：按 §7 台账逐项“已验/未验/缺口”，未验如实保留；最终树包含 devicebar-electron v1.3 冻结后的 Host。

### 顺序与并行

```text
B0 ──► B1 ──► B2 ──► B3 ──► B4
                     └────► B5
B6（等 v1.3 契约冻结，可与 B3–B5 并行开发，验收需新树）
B7（B1–B6 完成 + Owner 授权）──► B8
```

## 4. 与 Debug 线（v1.3）的协调

- v1.3 只读投影的 Host 侧正在 `devicebar-electron`（dispatch `ctx_727880ed2852`）返工；Rune 前端必须消费
  **同一 shell-only 只读契约**（`devices.state.recent` 的 `snapshotExcerpt`/`experimentExcerpt` 等），
  不得另造一套、不得在窗口调用 `debug.*`。
- 当前 `main` 的 `host/device-actions.js` 已有 `devices.list`/`devices.state` 与 `recent`
  （`feedback`/`evidenceRef`）；v1.3 字段尚在返工线。B6 先按现有契约搭 UI/接线，报告单列
  “待 Host 冻结后同源复验”，最终 B8 在含该线的新树上复核。
- 不修改 `devicebar-electron` / `debug-d0` 的工作区或分支；Host 侧如需改动只报告，不复制未验收代码。

## 5. 未决问题（需 Owner/协调者决策）

1. **Host 运行时**：随 Rune 包分发 `node.exe`（体积/签名/许可）、Node SEA、还是保留 Electron 仅作
   `ELECTRON_RUN_AS_NODE` 承载？最后一种与“移除 Electron 正常分发路径”的措辞需确认边界。
2. **功能范围**：SSH profile/托管密钥/命令守卫设置、Debug 只读、历史回看是否全部为首次替代的必达项
   （本报告按“全部必达”规划）。
3. **历史兼容**：旧 Client 的历史/设备/设置数据格式与迁移策略；首次启动迁移失败的回滚。
4. **平台范围**：是否仅 Windows（现原型/Rune 依赖 Win32/Dx12；旧产品也有 POSIX 测试路径）。
5. **仓库布局**：Rune 生产 crate 的最终路径/命名；`deliverables/` 证据是否随版本继续入库（当前净增 24.5 MiB）。
6. **12KB 守卫口径**：任务卡的 12,286 与本树测得的 11,791 需统一（当前断言均通过）。
7. **发布/回滚**：版本号、安装/卸载、签名、是否保留一个旧版回退包（不做双前端开关）。

## 6. 本轮实际改动、提交与断点

### 6.1 已完成

- 复用并归档基线：main vs 合并树全量测试、Rust 构建/测试、headless/真实窗口冒烟、真实隔离 Host
  只读接入、仓库审计（无产物/密钥；路径只出现在证据/文档）。
- `.gitignore` 增加 `target/`，避免漏传 `--target-dir` 时误提交 Rust 构建目录。
- 新增本报告 + `deliverables/rune-prototype/evidence/merge-prep/` 全部证据。
- **未改**：`shell/`、`client-src/`、`client.js`、`app/`、`host/`、`package.json` 启动/打包、任何 Debug 线。

### 6.2 未开始

- B1–B8 的任何生产实现：无 Rune 生产入口、无 Host 生命周期、无串口/SSH/烧录/Debug/历史、无打包切换。
- 未执行合入 main、未 push、未安装替换、未接硬件、未跑专项性能。

### 6.3 断点（交给下一个 worker）

从 **B1** 开始。建议先读：

1. 本报告 §2/§3；
2. `CONTEXT.md`（Host/动作面/事件面/会话/SSH/烧录定义）；
3. `app/lock.mjs`、`app/announce.mjs`、`app/main.mjs`（生产启动/锁/发现）；
4. `deliverables/rune-prototype/app/src/host_source.rs`（现有只读 discovery/RPC/WS 实现）；
5. `deliverables/rune-prototype/evidence/merge-prep/README.md`（复跑命令与基线数字）。

B1 的第一个可验收切片：**Rune 进程以正常入口启动后自行拉起/接管真实 Host（隔离 home 验证），
显示 `host.status`/`sessions.list` 并干净关闭**；此切片不需要任何 UI 新功能，也不需要切打包。
若 Owner 未定 Host 运行时方案，先用开发期 `node` 路径实现并在报告标注“运行时待定”，不阻断后续。

### 6.4 提交

本轮提交（中文提交信息）包含本报告、`merge-prep/` 证据与 `.gitignore`；提交后 HEAD 与工作区状态在
worker_done 中报告。

## 7. 替代验收台账（最终按项填写“已验/未验/缺口”）

| 验收项 | 当前状态 | 已验（证据） | 未验/缺口 |
|---|---|---|---|
| 正式入口（无开关）启动并拉起/连接真实 Host | ❌ 未开始 | 原型只能只读连接预启动隔离 Host（`merge-prep/host-mode/`） | 生产 discovery/lock/spawn/关闭/接管；B1 |
| 旧 Electron 前端不在正常启动/分发路径 | ❌ 未开始 | 现状仍是 `electron shell/main.mjs`（`package.json`） | 打包/入口切换；B7 |
| 会话分栏：多会话、切换、恢复 | ❌ 未开始 | 单 tab/固定首串口会话（`host_source.rs` `plan_subscription`） | 多会话状态机/分栏/恢复；B2 |
| 终端顶部无常驻设备摘要栏 | ✅ 已验 | R5 证据 + 本轮 `--tree`：`device-card=0`，`tabs`/`log-area` 几何一致 | 替代时回归锁定（B8） |
| 串口：发送、输入、归属/仲裁 | ❌ 未开始 | 发送按钮禁用（`display.rs`） | 写路径/仲裁/终端；B3 |
| SSH：手动输入、仲裁、守卫/黑名单 | ❌ 未开始 | 仅设置文案/类型卡（`display.rs`） | SSH 协议/终端/守卫；B4 |
| 烧录：入口、进度、日志、有界输出 | ❌ 未开始 | 静态 `flashing` 场景 | `serial.flash`/进度/有界输出；B5 |
| Agent Debug 只读（v1.3） | ❌ 未开始 | 无 `devices.*` 调用 | 壳专用契约 + v1.3 冻结；B6 |
| 历史回看（旧会话/旧现场，不新增硬件请求） | ❌ 未开始 | 历史按钮禁用 | `logs.*`/归档/零硬件请求断言；B6 |
| Host/MCP/CLI 保持 | ✅ 本轮未改 | 全量测试通过；隔离 Host 可启停 | 替代后回归；B8 |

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

# 4) 真实隔离 Host 只读接入
powershell -File ..\scripts\host-isolated.ps1 start -HostHome D:\rune-merge-host\home -Instance mergeprep
$env:SKYLIGHT_SOURCE='host'; $env:SKYLIGHT_HOME='D:\rune-merge-host\home'; $env:SKYLIGHT_INSTANCE='mergeprep'
& D:\rune-target\debug\rune-skylight-prototype.exe --snap host-idle.png --tree host-idle.json --scene idle --size 1280x820 --scale 1 --settle
powershell -File ..\scripts\host-isolated.ps1 stop -HostHome D:\rune-merge-host\home -Instance mergeprep -Clean
```

## 附录 B：证据索引

- `deliverables/rune-prototype/evidence/merge-prep/README.md`（逐文件说明/复跑）
- `merge-prep/tests/baseline-npm-test.txt`、`merge-npm-test.txt`、`cargo-build.txt`、`cargo-test.txt`、`exe-sha.txt`
- `merge-prep/headless/{idle,log-active,device-drawer}.{png,json}` + `tree-verify.txt`
- `merge-prep/window/{idle,log-active,device-drawer}/{window.png,window-crop.png,window.run.txt}`
- `merge-prep/host-mode/{host-idle.png,host-idle.json,tree-status.txt,host-start.txt,host-stop.txt,host-mode-run.log}`
- 既有 R5：`deliverables/rune-prototype/REPORT-设备摘要栏移除.md`、`evidence/r5-devicebar/`
- 既有基线：`deliverables/rune-prototype/evidence/r4/复验清单.md`、`evidence/r3/`
