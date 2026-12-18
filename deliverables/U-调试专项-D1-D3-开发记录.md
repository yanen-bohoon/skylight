# 调试专项 D1–D3 开发记录（无板线）

- **日期**：2026-12-18（UTC 证据时间见 `deliverables/evidence/debug-d1/sha256-manifest.json`）。
- **分支**：`yanen-bohoon/debug-d0`。
- **本线提交**：`6f08967`（`feat(debug-d1): simulated debug session, fake-process fault injection, 3-state evidence`）。到达时基线为 `babaa71`；期间 S2/S3 证据线在同一分支追加了 `1baecd3`、`b7a841e`（只动 `deliverables/evidence/debug-d0/`、`deliverables/U-调试专项-S*.md` 与 `scripts/debug-d0/`），本线未改写、未移除这两个提交，自己的提交在其之上。
- **工作区**：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/debug-d0`。
- **性质**：只交开发线；未推送、未建 PR、未合入 main、未进入或连接稳定版 Host/安装目录。**模拟通过 ≠ 实机通过**；S2 驱动阻塞已解除、CPU0 真机链路已通（见 `deliverables/U-调试专项-S1-S2-ESP32-S3实测记录.md`，提交 `1baecd3`/`b7a841e`），真实调试适配器与开发版 MCP→Host→适配器→S3→窗口 e2e 未做，CPU1 未定、连接有 reset/halt 副作用，见 §8。

---

## 0. 结论摘要

1. **D1 完成（模拟闭环）**：`sim.debug` 以 F7 能力声明注册，`action:null`、`entries:['shell']`、`requires:{humanTerminalInput:true}`，默认关闭；真实 Host 中完成了 open → 进度 → cancel → close 的同 operation id 闭环，窗口既有设备摘要显示模拟设备与 `source=sim:debug` 六轴。默认关闭时 `sessions/timers/listeners/processes` 全为 0，且不创建模拟设备。
2. **D2 完成（受控假进程）**：与 D1 共用 `DebugSession` 的适配器接口；假进程注入拆帧、并帧、超长帧、晚到回应、崩溃、工具缺失、端口占用，全部映射到既有 `device/*`/`session/*` 错误码；超时后的晚到帧不会污染下一条，关闭只回收自己 spawn 的子进程。真工具只做 `--version` 与配置存在性/SHA256。
3. **D3 完成（三态与负例）**：未用/已用/关闭后 60 秒 + 默认关闭对照态；Host 进程树进程数三态相同（2：node + conhost），关闭后 `sessions/timers/listeners/processes` 归零；14 条模拟异常负例全部被校验器拒绝；原六场景与 GPU 套件未改。
4. **MCP 公开项未通过**：12 个工具、`JSON.stringify(TOOLS)=11,791 B`、余量 497 B 原样保留。第 13 个 `debug` 工具带可用描述（240 字符）需要 12,515 B（超 227 B）；只有 0–15 字符描述才贴边（15 字符恰好 12,288 B，零余量）；且仍需新增公开动作名（`ACTION_LIST` 41→42）。删除现有 12 条描述里的 Example 子句可省 1,176 字符，但这是对公开描述与既有断言的冻结面改写，需评审；本轮不实施。
5. **冻结面零扩展**：未新增公开动作、MCP 工具、`SESSION_KINDS`、日志 `source:"debug"`、审计 `debug` 词汇、`debug/` 错误族、调试 DOM、资源锁。契约决策与待评审项见 §2。

---

## 1. 交付物与变更清单

本线提交 `6f08967` 共 33 个文件（`git show --stat 6f08967`）：

| 类别 | 文件 | 说明 |
|---|---|---|
| 能力声明 | `host/drivers/debug-sim.js` | `sim.debug` F7 声明；参数 checks；只委托 `DebugService` |
| 装配 | `host/driver-catalog.js` | 驱动清单 +1 行 |
| 服务 | `host/debug-service.js` | 默认关闭门、模拟设备/端点、六轴观察、Run 创建/收尾、命令路由、`stats/dispose` |
| 会话 | `host/debug-session.js` | 状态机、generation、单在途命令、取消/超时/closeOnce、进度游标、紧凑摘要 |
| 适配器 | `host/debug-sim-adapter.js` | D1 模拟后端（进程内，短延迟，信号清理） |
| 适配器 | `host/debug-process-adapter.js` | D2 受控子进程：分帧/并帧/超长/晚到丢弃/崩溃/缺失/占用；有界尾巴复用 F3 |
| 组合根 | `app/services.mjs` | 装配 `debug` 服务并纳入 `dispose`；顺带把“39 个动作”文档漂移改为 41 |
| 测试 | `test/debug-session.test.mjs`、`test/debug-service.test.mjs`、`test/debug-process-adapter.test.mjs`、`test/fixtures/debug-fake-tool.mjs` | 21 条新用例 + 假进程夹具 |
| 既有测试 | `test/device-actions.test.mjs`、`test/device-shell-entry.test.mjs` | 壳能力名单从 2 个精确改为 3 个（仍逐字断言，不削弱） |
| 脚本 | `scripts/debug-d1/*.mjs` | e2e、三态资源、MCP 预算、真工具只读检查、证据校验、负例、变异红证 |
| 证据 | `deliverables/evidence/debug-d1/` | 见 §9 |

未改：`host/protocol.js`、`host/mcp-face.js`、`host/actions.js`、`host/device-model.js`、`host/device-service.js`、`host/device-observation.js`、`host/session-registry.js`、`host/log-archive.js`、`host/host-audit.js`、`host/operation-result.js`、`client-src/`、`client.js`、`shell/`、`scripts/runtime-perf/`、`scripts/runtime-gpu-*`、`package.json`、`.gitattributes`。

---

## 2. 契约决策（先决策，后实现）

| 面 | 决策 | 本轮是否改动 | 状态/是否需要评审 |
|---|---|---|---|
| Device / Endpoint / Run | 沿用 1A：模拟调试设备按 `board-id` 身份证据 + `user-binding` 探针端点登记为 `confirmed`；open/run 前用 `DeviceService.requireControl` 复核绑定、端点 generation、target 可达；Run 由 `createRun` 建、关闭时 `completeRun(outcome:'stopped')` | 否（只调用既有 API） | 已复用，无需冻结面评审 |
| Session | **不**新增 `SESSION_KINDS.DEBUG`；调试会话是 `DebugService` 内部对象，不进 `SessionRegistry`、不出现在 `sessions.list` | 否 | **待评审**：若要让窗口/日志按“会话”投影，需新增 kind 与 UI 分支 |
| Operation / 取消 / 期限 | 复用分派器 `OperationRegistry`、`x-skylight-operation-id`、`deadlineAt`、`signal`、单终态；`run` 为 `abortable`，close 先取消在途命令 | 否 | 已复用 |
| 日志 / Stream | **不**新增 `source:"debug"`、`LOG_RECORD_KINDS` 值、per-session `raw:false`、第二套日志/流/WS；进度是 16 条上限的内存摘要，经 `sim.debug read` 游标读取 | 否 | **待评审**：若要落盘/按日志查看器显示，需扩 `s` 值与归档映射 |
| 设备摘要 / 窗口 | 复用 `devices.state` 六轴与既有设备摘要；调试事实只以 `source:'sim:debug'` 的轴观察出现；不新增调试卡/DOM/隐藏组件/轮询 | 否（`client-src` 零改动） | 已复用；任何调试 UI 需评审 |
| 审计 | 只复用既有 `runs.create` 审计行（`sessionType:'device'`，`details:{runId,deviceId}`）；open/close/cancel/read 没有独立 debug 审计 | 否 | **待评审**：`debug` 动词/`sessionType:'debug'`/`HOST_AUDIT_DETAIL_KEYS` 扩展 |
| 错误族 | **不**新增 `debug/`；只用 `device/unsupported|busy|not-found|stale|ambiguous|target-absent|outcome-unknown`、`session/aborted|closed|validation-failed|already-active` | 否 | 已复用；若专家要求独立错误族，再评审 |
| 公开动作名 | **不**新增 `debug.*`；`ACTION_LIST` 仍 41 | 否 | **待评审**：公开动作名与授权分段 |
| MCP 工具 | **不**新增第 13 个工具；`TOOLS` 仍 12、11,791 B | 否 | **未通过**（测量见 §3.4）；需要评审压缩 + 公开动作 + 按项目协商 |
| 资源锁 / 探针租约 | 未实现真实探针租约/`device-operation-lock.js`；`DebugService` 只做单设备单活跃会话与最多 4 会话的本地限制 | 否 | **待评审/H1**：探针独占与目标控制分别仲裁 |
| 默认关闭开关 | `SKYLIGHT_DEBUG_SIM=1` **且**显式设置 `SKYLIGHT_HOME`（隔离根）才启用；缺一即 `device/unsupported` | 是（隔离开发入口） | 开发线开关，不是公开契约 |

**冻结面结论**：本轮没有硬改任何冻结守卫；所有扩展都以“内部实现 + 隔离开发入口”落地。上面的“待评审”项是下一批准入清单，不是已通过项。

---

## 3. D1 模拟闭环

### 3.1 实现

- **入口**：`sim.debug` 是 F7 能力，`action:null`、`entries:['shell']`、`requires:{humanTerminalInput:true}`、`mcp:null`。普通 `/rpc` 动作面、项目令牌、CLI、MCP 都不可达；只有 root token + 已验证 shell 身份经壳分派口可达。
- **DebugSession**：`open → closing → closed`；命令 `running → succeeded|failed|cancelled`；同一时刻只一条在途命令；每条命令带分派器 operation id；取消/期限只记录一次，由适配器在安全点返回；`close()` 幂等（并发两次只收尾一次、适配器只 close 一次）；进度环形缓冲 16 条、绝对游标、`dropped` 只增；摘要含 session/generation/device/endpoint/endpointGeneration/runId/source/command/progress/counters/cursor。
- **关闭释放**：取消在途命令 → 等它 settle → 适配器 `close()` → 状态 closed；`stats()` 的 timers/listeners/processes/pending 归零。设备轴在关闭后写 `cpu=unknown(debug-closed)`、`occupancy=idle`（source 仍 `sim:debug`），保留设备/端点记录供窗口摘要与历史浏览。
- **默认关闭零成本**：`createDebugService({enabled:false})` 只是一个小对象；`sim.debug stats` 可读，返回 `enabled:false` 与全 0；`probe/open` 返回 `device/unsupported{reason:'debug-sim-disabled'}`；不建模拟设备、不建计时器/监听/进程。
- **只产生假证据**：模拟设备 alias `[sim] <deviceId>`，身份证据值 `sim:<deviceId>`、端点 locator `sim://probe/<deviceId>`，所有轴 `source:'sim:debug'`，摘要 `simulated:true`；测试断言六轴来源与摘要，禁止把它标成真实设备。

### 3.2 一条命令复跑（D1 验收）

```powershell
# Windows 口径：真实 Host + 模拟适配器 + 真实 Electron 窗口/既有摘要（约 20–30 秒）
"C:\Program Files\nodejs\node.exe" scripts/debug-d1/run-d1-e2e.mjs

# 只跑 Host（无窗口；Linux/WSL 也可）
node scripts/debug-d1/run-d1-e2e.mjs --no-window
```

脚本在 `os.tmpdir()` 下建两个临时 `SKYLIGHT_HOME`（启用/默认关闭），重定向 HOME/USERPROFILE/APPDATA/LOCALAPPDATA/TEMP/TMP；结束后删除临时目录。只 kill 自己 spawn 的 Host/Electron。

### 3.3 验收证据（`deliverables/evidence/debug-d1/d1-e2e.json`）

- 同一 operation id `op-d1-e2e-run`：
  - 发起：`run` 请求带该头；
  - 进度：`state` 轮询到 step 0→1→2，均带 `operationId:'op-d1-e2e-run'`；
  - 取消：`cancel` 返回 `{cancelled:true, operationId:'op-d1-e2e-run'}`，`run` 终态 `{ok:false, cancelled:true, code:'session/aborted', details.operationId:'op-d1-e2e-run', reason:'caller'}`；
  - 游标：`read` 返回 `nextCursor:7`，阶段 `started, progress×3, cancel-requested, cancelled`，operationIds 只有 `op-d1-e2e-run`；
  - 关闭：`close` 返回 `{closed:true, state:'closed', simulated:true}`；关闭后 `state` 仍可读 closed 摘要，`occupancy=idle`；
  - 关闭后 `stats`：`sessions:0, timers:0, listeners:0, processes:0, pending:0`。
- 默认关闭的第二个 Host：`stats` 为 `enabled:false` + 全 0；`probe` 回 `device/unsupported{reason:'debug-sim-disabled'}`；`devices.list` 为空；Host 退出码 0。
- 真实窗口（Electron 44.12.2，隔离 `SKYLIGHT_HOME`/`--user-data-dir`，CDP 读取 DOM）：既有设备摘要显示
  `设备状态 · [sim] sim-board-1 / 已确认 / 真实运行 / interface=online · source=sim:debug / probe=available / target=reachable / cpu=running / firmware=unknown(simulated) / occupancy=busy`，
  截图 `window-device-summary.png`。
  **注意**：既有摘要的“操作者 / 当前动作 / 阶段 / 进度”仍是“未提供（批次 2）”；operation id 的闭环证据来自同一真实 Host 的 RPC 记录，**没有**为此新增调试卡（设计禁止）。这是“窗口既有摘要”路径的边界，不冒充已做调试 UI。

### 3.4 MCP 12 KB 测量（`mcp-budget-13.json`）

| 候选 | 条目 B | 13 工具总 B | ≤12,288？ | 需再省 B |
|---|---:|---:|---|---:|
| 现状 12 工具 | — | **11,791** | 是（余 497） | — |
| 完整 action 参数 schema + 空描述 | 481 | 12,273 | 是（余 15） | 0 |
| 完整 schema + 15 字符描述（"Simulated debug"） | 496 | 12,288 | 是（余 **0**） | 0 |
| 完整 schema + 240 字符可用描述 | 723 | 12,515 | **否** | **227** |
| 仅 action 枚举、空描述（**无 action 参数，不合规**） | 275 | 12,067 | 是 | 0 |

- 现有 12 条描述里的 `Example:` 子句合计 **1,176 字符**；删除它们后 13 工具（240 字符描述）为 **11,339 B**，字节上放得下。
- **但**：① 这是对 12 条公开描述与既有描述断言的冻结面改写；② 第 13 个工具仍必须新增公开动作名（`ACTION_LIST` 41→42）并写进 `TOOL_ACTIONS`，F7 装配期不允许凭空加工具；③ 设计要求无板模拟只向隔离测试客户端暴露，不把模拟能力标成公开可用。
- **结论：公开 MCP 项未通过**，保持 12 工具/11,791 B/12 KB 守卫原样。压缩方案与公开动作留作待评审契约变更。

---

## 4. D2 工具与异常

### 4.1 同一接口

`DebugSession` 只依赖适配器的 `request/close/stats`；D1 的 `createSimDebugAdapter` 与 D2 的 `createDebugProcessAdapter` 都实现它。`DebugSession` 不碰进程，进程所有权与回收在进程适配器内部完成。

### 4.2 注入结果（`test/debug-process-adapter.test.mjs`，8/8 绿）

| 注入 | 结果 |
|---|---|
| 拆帧（半帧 + 10ms 后半帧） | 正确拼成一帧并解析 |
| 并帧（两次请求的响应一次 write） | 按 `id` 各自配对 |
| 超长输出（>64 KiB 单帧） | `device/unsupported{reason:'frame-too-large'}`，丢弃该帧后下一条请求仍成功 |
| 晚到回应（第一条 500ms 晚到，第二条在途） | 晚到帧被丢弃并计数；第二条只拿自己的值；**变异 M2 下该用例变红** |
| 崩溃（写半帧后 exit 3） | `device/outcome-unknown{reason:'tool-crashed'}`；pending/timers/listeners 归零 |
| 工具缺失（不存在的 exe） | `device/unsupported{reason:'tool-missing'}` |
| 端口占用（夹具回 `busy`） | `device/busy{reason:'tool-busy', toolCode:'busy'}` |
| 关闭/孤儿 | 挂起请求以 `session/aborted{reason:'close'}` 结算；`close()` 只 kill 自己的子进程，另一个适配器的子进程仍存活；关闭后进程数 0、pid 不存在 |

所有失败码都经 `SERVICE_ERROR_PREFIXES` 断言，未新增 `debug/` 前缀或第二套码表。

### 4.3 真工具只读检查（`real-tool-check.json`）

- 工具：`C:\Espressif\tools\openocd-esp32\v0.12.0-esp32-20240318\openocd-esp32\bin\openocd.exe`，4,131,328 B，SHA256 `46ffe44c…d14d878`。
- 只执行 `--version`（`Open On-Chip Debugger v0.12.0-esp32-20240318`）；检查 `board/esp32s3-builtin.cfg`、`interface/esp_usb_jtag.cfg`、`target/esp32s3.cfg`、`target/esp_common.cfg`、`target/xtensa-core-esp32s3.cfg` 存在性与 SHA256（5/5 存在）。
- **未执行** `init/examine/reset/halt/resume/read_memory/load/flash`；未连接探针/目标；未枚举 USB/COM；未安装/下载/改驱动。

---

## 5. D3 资源与交付

### 5.1 方法

- `scripts/debug-d1/resource-3state.mjs`：Windows 口径（也可 Linux 用 `ps`），固定隔离 `SKYLIGHT_HOME`，进程树 = Host + 后代（模拟后端在 Host 进程内，预期无外部工具进程）；每态 5 个样本、间隔 500ms；关闭后**真实等待 60,000ms**；指标：进程数、工作集、私有字节、CPU 单核百分比、`sim.debug stats`。
- 对照态：默认关闭 Host（`SKYLIGHT_DEBUG_SIM` 不设）与启用但未用的 Host，作为 A/A 噪声带。
- 原六场景**未改**；未改 `scripts/runtime-perf/` 与 `scripts/runtime-gpu-*`；清单由 `scripts/runtime-perf/manifest.mjs` 生成。

### 5.2 数字（`resource-3state.json`，Windows，2026-12-18）

| 状态 | 进程数（中位） | 工作集 MB | 私有 MB | CPU 单核 % | sessions/timers/listeners/processes |
|---|---:|---:|---:|---:|---|
| 默认关闭 | 2 | 95.36 | 107.48 | 0.27 | 0/0/0/0 |
| 未用（启用、无会话） | 2 | 95.23 | 107.84 | 1.61 | 0/0/0/0 |
| 已用（会话 + 在途 run） | 2 | 89.02 | 93.48 | 0 | 1/1/2/0（pending 1） |
| 关闭后 60s | 2 | 89.29 | 93.33 | 0 | 0/0/0/0 |

- A/A（未用 vs 默认关闭）：工作集 −0.13 MB、私有 +0.36 MB、进程 0、CPU +1.34 pp → 作为噪声带；关闭后相对未用的 −6.23 MB/−15.22 MB 是 GC/启动波动，**没有正残留**，不能当收益宣传。
- CPU：已用/关闭后采样为 0%，但噪声带 1.34 pp，**不能据此证明“≤1 个百分点”已达成**；只能写“未检出增量”。
- 关闭后 `devices` 仍为 1：模拟设备/端点是设备模型的只读记录（供既有摘要/历史），不是会话/进程/计时器/订阅；`stats` 已归零。
- **未测**：GPU 私有提交、首屏 DOM 计时、真实 OpenOCD 进程/整树内存（模拟后端无外部进程）。窗口只验证了既有摘要能显示模拟事实（§3.3），不是 GPU 预算证据。

### 5.3 模拟异常负例（`negatives.json`）

14 条变异全部被 `evidence-checks.mjs` 拒绝：模拟冒充实机、六轴来源伪造、关闭后遗留计时器、默认关闭仍有会话、operation id 断裂、token 泄漏、游标丢操作号、窗口摘要没有模拟设备、关闭后遗留进程、关闭等待不是 60s、真实工具未验却标已验、第 13 个工具、公开动作 42、MCP 项未批准却写成通过。原件 `validation.json` 为 `ok:true`。

---

## 6. 测试与变异

| 项 | 结果 |
|---|---|
| 全量 `npm test`（WSL Node 24.15.0，`GIT_DIR`/`GIT_WORK_TREE` 指向同一 worktree） | **1893 总 / 1876 过 / 7 红 / 10 跳过**（370.7s） |
| 已知 7 红（与基线同名） | `ensure-electron` ×4、`host-composition` ×2（WSL 无 `udevadm`）、`intermittent-tools` ×1 |
| 已知 flake | `shell-mount`、`host-migration` 本轮**未红**；不靠削弱测试转绿 |
| 新增用例 | 21/21 绿（DebugSession 6、DebugService 7、进程适配器 8） |
| 受影响既有用例 | 58/58 绿（device-actions/device-shell-entry/driver-contract/demo-driver/mcp-face） |
| 架构守卫 | 全量通过（含 LAYERS、G1–G4、L0、编码） |
| 编码守卫 | 6/6 绿（新文件已先 `git add`，按 index 取样本） |
| 变异红证（`mutations.json`） | 3/3 红：关闭不关适配器、晚到帧错配第一条 pending、关闭不写 idle 轴；原件全绿、恢复成功 |

全量日志与摘要：`npm-test.log`、`npm-test-summary.txt`。

---

## 7. 回退开关与隔离

- **回退开关**：不设 `SKYLIGHT_DEBUG_SIM=1`（或没有隔离 `SKYLIGHT_HOME`）即回到默认关闭；`sim.debug` 只回 `device/unsupported`，`stats` 全 0。完全移除则删 `host/driver-catalog.js` 的 `debugSimDriver` 一行与 `app/services.mjs` 的 `debug` 装配/`dispose` 两处；没有数据迁移、没有落盘格式变更。
- **隔离**：
  - 未进入/连接稳定版 Host；未读写 `%APPDATA%\Skylight`、`%LOCALAPPDATA%\skylight`、`%LOCALAPPDATA%\Programs\Skylight`、真实 `~/.dsh`；未覆盖安装。
  - 未动 G030、真实串口/探针、驱动、注册表、PATH；未烧录/擦除。
  - 未操作 `seasnake`/`wrasse`/`packaging` 工作区、main 或稳定版；未 `git worktree add/prune/remove`；未推送/PR/合入。
  - e2e/资源脚本只在 `os.tmpdir()` 下建临时根并删除；跑全量前检查过本机无常驻 Skylight/Electron Host（未杀任何进程）。
- **同分支并发提交说明**：`1baecd3`、`b7a841e` 是 S2/S3 证据线在本线工作期间追加的，只动 `deliverables/evidence/debug-d0/`、`deliverables/U-调试专项-S*.md` 与 `scripts/debug-d0/`；本线提交 `6f08967` 在其上，未改写/删除它们。

---

## 8. 未验/阻塞

1. **真实调试适配器 / 开发版 e2e**：S2 的 Windows libusb/驱动阻塞已由协调方安装 oem37/libwdi WinUSB 解除，S2 已打通 CPU0 真机链路（CPU0 `Examination succeed`，PC/PS/A1 已读并 `resume`；提交 `1baecd3`），端口已改为 `disabled` 并在运行中/退出后采样验证无 TCP listener（提交 `b7a841e`）；仍未做的是**真实调试适配器**以及**开发版 MCP→Host→适配器→S3→窗口** 的 e2e。CPU1 为 `Unexpected OCD_ID=00000000`、`Examination failed`，原因未定；连接期间发生一次 reset/halt（Reset cause 21，USB UART reset）后 resume，**不能承诺无扰**。详见 `deliverables/U-调试专项-S1-S2-ESP32-S3实测记录.md` §5/§7。本线没有真实适配器连接 S3，**没有用模拟替代实机**。
2. **真实 OpenOCD 运行期**：本线 D2 的真工具检查只做 `--version` 与配置哈希，未执行 `init/examine/reset`；S2 线已另行执行 `init/examine` 并打通 CPU0（见上条），但仍未执行 reset/flash/load/内存写/断点，真实 OpenOCD 的进程/内存/端口影响本线 D3 三态未测。
3. **U5A5/STM32 第二适配目标**：未接板、未验。
4. **GPU/首屏数值**：未新增调试 DOM、未改 `client-src`；窗口只证明既有摘要能显示模拟事实，未做 GPU 私有提交/首屏计时测量。
5. **公开 MCP 第 13 个工具/公开动作名**：未通过；压缩后虽可放下，但需要改写 12 条公开描述并新增公开动作，属待评审冻结面。
6. **会话种类/日志 source/审计词汇/`debug/` 错误族**：未扩展；当前只有内部 `DebugSession` 与既有 `runs.create` 审计行。
7. **探针租约/资源仲裁**：未实现真实探针独占/目标控制仲裁；`withFlashSuspended` 之外没有新锁。
8. **窗口中的 operation id**：既有摘要没有调试字段，显示“未提供（批次 2）”；operation id 闭环证据在 RPC/JSON，不在窗口。
9. **运行记录持久化**：Run 在 DeviceService 内存中收尾为 `stopped`；Host 重启后不保留（与 1A 现状一致）。

---

## 9. 证据与复跑命令

### 9.1 证据索引（`deliverables/evidence/debug-d1/`）

| 文件 | 内容 |
|---|---|
| `d1-e2e.json` / `d1-e2e.log` | 真实 Host + 模拟适配器 + 窗口/既有摘要；同 operation id 闭环；默认关闭对照 |
| `window-device-summary.png` | 真实 Electron 窗口的既有设备摘要（`[sim] sim-board-1`，`source=sim:debug`） |
| `mcp-budget-13.json` / `.md` | 12 工具 11,791 B、候选 13 工具测量、压缩实验、未通过结论 |
| `resource-3state.json` | 默认关闭/未用/已用/关闭后 60s 的逐样本与汇总 |
| `real-tool-check.json` | OpenOCD `--version`、5 个脚本存在性与 SHA256；未执行清单 |
| `validation.json` | 三份证据的统一校验（原件通过） |
| `negatives.json` | 14 条模拟异常负例全部被拒绝 |
| `mutations.json` / `mutations.txt` | 3 条生产实现变异全部变红、恢复成功 |
| `npm-test.log` / `npm-test-summary.txt` | 全量 1893/1876/7/10 的原始输出与摘要 |
| `sha256-manifest.json` | 证据目录逐文件 SHA256（`skylight-runtime-retest-sha256/1`，复用 runtime-perf 清单格式） |

### 9.2 复跑

```bash
cd /mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/debug-d0

# 新增用例（21 条）
node --test --test-isolation=none test/debug-session.test.mjs test/debug-service.test.mjs test/debug-process-adapter.test.mjs

# 全量（WSL 需导出同一 worktree 元数据；Windows 侧不需要）
GIT_DIR=/mnt/c/Users/Administrator/Documents/projects/dsh-io-workbench/.git/worktrees/debug-d0 \
GIT_WORK_TREE=$PWD npm test

# D1 闭环（Windows 口径，含真实窗口）
"C:\Program Files\nodejs\node.exe" scripts/debug-d1/run-d1-e2e.mjs

# D3 三态（Windows 口径，约 80s，其中关闭后真实等待 60s）
"C:\Program Files\nodejs\node.exe" scripts/debug-d1/resource-3state.mjs

# MCP 预算
node scripts/debug-d1/mcp-budget-13.mjs

# 真工具只读检查
"C:\Program Files\nodejs\node.exe" scripts/debug-d1/real-tool-check.mjs

# 证据校验 + 负例 + 变异红证
node scripts/debug-d1/validate-evidence.mjs
node scripts/debug-d1/negatives.mjs
node scripts/debug-d1/run-mutations.mjs

# 证据清单（复用 runtime-perf 的格式）
node scripts/runtime-perf/manifest.mjs --evidence deliverables/evidence/debug-d1 \
  --output deliverables/evidence/debug-d1/sha256-manifest.json
```

---

## 10. 结论口径

- **D1/D2/D3：模拟通过**（真实 Host、真实窗口、真实子进程夹具、真实三态资源），有复跑命令、负例与变异红证。
- **实机未验**：S2 已通 CPU0 链路（链路预检，不等于本线 e2e）；真实调试适配器与开发版 MCP→Host→适配器→S3→窗口 e2e、CPU1 状态、连接 reset/halt 副作用的接受边界、寄存器/内存/烧录控制、U5A5/STM32、GPU/首屏数值均未做；不得把本记录的模拟结果写成实机通过。
- **发布决定**：D3 只交开发线，可用于接板前评审；不自动纳入稳定版，不推送、不合入 main。
