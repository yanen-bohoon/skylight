# 明窗启动体验优化独立复核报告

- 复核范围：`b9dac62..70a181f`（`05fb0ee` Host 45s 空闲保活 + `70a181f` 启动首帧/布局/未知态/分级提示）
- 复核方式：只读代码走查 + 定向单测 + 全量 grep（未启动真实窗口、未截图、未接真机；未改产品代码/测试/脚本/配置）
- 测试环境：WSL2 Linux（node v24.15.0）；Rune `cargo test --offline --target-dir D:\rune-target`（调用 Windows `cargo.exe`，测试输出写 D 盘临时目录，复核结束已清理）
- 最终结论：**🔴 需返工**（2 项阻塞、若干非阻塞；见下）

## 结论摘要

| 清单项 | 结论 | 摘要 |
| --- | --- | --- |
| 1. 首帧与并行启动 | 🔴 需返工（阻塞 B1） | 生产路径首帧不等待、后台并行发现/启动成立；但 `--scene r1-startup` 会拉起真实 Host 生命周期并改变 `--settle` 语义 |
| 2. 布局持久化与恢复对账 | 🔴 需返工（阻塞 B2） | 存储/清洗/原子写/损坏回默认/对账剔除与补入成立；未确认窗口收到 `Subscription{None}` 会清掉恢复的选中会话 |
| 3. 未知态语义 | 🟢 通过（含非阻塞观察） | `confirmed`/`can_operate` 定义一致；主入口、树、tab、F2/右键、新建/编辑/重命名/发送/历史/串口/SSH 均已拦截；空态仅 confirmed-empty |
| 4. 分级提示、重试与诊断 | 🟢 通过（含非阻塞） | 1/3/10s 阈值、wake_at、重试、诊断、恢复自动撤下、指标默认静默均成立；指标 env 判定与文档不一致 |
| 5. Host 45s 空闲保活 | 🟢 通过（含非阻塞边界） | 单一 45s 窗口、占用/受保护任务清零、重开复用取消退出、信号/exit 同步清理自有锁与发现文件成立；无旧双轨；计时起点存在慢启动边界 |
| 6. 回归风险 | 🟢 通过（含非阻塞） | 等待页/旧标识/会话编辑副标题已删；既有测试未改；已知测试隔离与 UX 细节见非阻塞项 |
| 7. 测试覆盖 | 🟡 通过但有缺口 | cargo 161/161（1 ignored，4 次全量中 1 次 theme 全局竞态偶发失败）、host-liveness 17/17、守卫 37/37；新增 Rune 用例为状态级直测，未覆盖 `setup_host` 场景分支与重试中 `Subscription{None}` 路径 |
| 8. 报告与提交 | 🟢 通过（除上述阻塞） | 提交范围 14 个文件，未 push/未合 main；提交信息与改动基本一致；本报告随复核单独提交 |

---

## 1. 首帧与并行启动

**结论：生产路径成立；`--scene r1-startup` 夹具回归，需返工（阻塞 B1）。**

已核实（正面）：

- 首帧不等待 Host：`State::default` 只做同步小文件布局读取与 `layout::apply`（`main.rs:1054-1082`），不阻塞首帧；`setup_host` 只建通道/起线程（`host_adapter.rs:33-75`），数据面 `spawn_shared`（`host_source.rs:487-516`）在 Host 未就绪时静默等待 100ms（`host_source.rs:1109-1124`）。
- 后台并行发现/启动：生命周期线程每轮先清共享发现再 `ensure_host`，成功后 `install` 并写入共享发现，失败 `publish(HostEvent::Error)` 后等重试通道（`host_adapter.rs:41-75`）；窗口在启动中关闭时 `install` 返回 false 即退出且不再写共享发现（`host_adapter.rs:48-52`，注释说明不杀子进程）。
- 首帧完整框架、不再有等待页：内容区先渲染 `startup_banner` 再渲染 `content_skeleton`（`display.rs:3439, 3524-3529`，骨架 `display.rs:3036+`，提示条 `display.rs:2962+`）；Rune 源码中「正在启动主机…」仅剩注释与断言（`main.rs:1394, 4379`）。
- 旧壳与 `Scene`：`host_mode` 默认在 `--scene` 下为 false（`main.rs:816-827`），生产入口无 `--scene` 时为 true。

### 阻塞 B1：`--scene r1-startup` 触发真实 Host 发现/启动线程，且 `--settle` 等待真实 Host 确认

- **现象**：`r1-startup` 场景把 `host_mode=true, host_running=false` 写入状态（`main.rs:1392-1415`）。`setup_host` 的唯一提前返回条件是 `!s.host_mode || s.host_running`（`host_adapter.rs:15-19`），因此场景启动后会走生产分支：`spawn_shared` + 生命周期线程 + `ensure_host()`（`host_adapter.rs:33-75`），可真实拉起/附着 Host 并写锁/发现文件、发 RPC。同时 `--settle` 的 `settle_ready` 谓词在 `host_mode` 下要等 `confirmed || host_error || host_stopped`，超时 20s（`main.rs:2554-2560`）。
- **证据**：
  - 场景设置：`deliverables/rune-prototype/app/src/main.rs:1392-1415`
  - `setup_host` 守卫与生产分支：`deliverables/rune-prototype/app/src/host_adapter.rs:15-19, 33-75`
  - `setup` 注册：`deliverables/rune-prototype/app/src/main.rs:2509`
  - Rune 在应用 `--scene` 之后无条件调用 `setup`：`/mnt/d/rune-vendor/crates/rune-host/src/app/run.rs:432-443`（先 `init`、再 `scene_fn`）、`/mnt/d/rune-vendor/crates/rune-host/src/app/runtime_init.rs:60-78`（`spec.setup` 调用）；headless 路径同样经 `runtime_for_configured`（`headless_stepper/stepper.rs:185`），且 headless settle 循环会读取 `settle_ready`（`headless_stepper/stepper/frame.rs:49-78`，`settle.rs` 文档称仅 `--settle` 时生效，但 `config.settle_passes` 只约束布局 pass，不约束该循环）。
  - 基线对比：`b9dac62` 的 `r1-startup` 不设置 `host_mode`（仅置 `startup_skeleton` 等），在 `--scene` 下 `host_mode=false`，`setup_host` 直接返回；新实现使场景失效。
- **为何阻塞**：该场景的声明目的就是「未知态首帧」视觉/证据夹具（`main.rs:1393-1394`，对应测试 `main.rs:4379` 断言无「正在启动主机…」）。现在运行该场景会产生真实副作用（拉 Host、锁/发现文件、可能的 20s 等待与真实网络 RPC），且截图/证据取决于本机 Host 状态：可能确认成功显示已连接帧、或错误/≥10s 重试条，无法确定性得到未知态首帧。
- **建议修法**：为 `r1-startup` 增加显式夹具标记（例如 `s.host_preview = true`，或在 `State` 上记录 `scene_requested`），`setup_host` 与 `settle_ready` 对该标记直接返回/视为 ready；或让 `setup_host` 对 `scene_requested` 一律提前返回（生产入口无 `--scene`，不受影响；`SKYLIGHT_SOURCE=host` 旧路径仍可用）。补一条纯函数单测（如 `should_setup_host(&State)`）覆盖场景态，并用 grep/脚本断言场景不经过生产分支。

---

## 2. 布局持久化与恢复对账

**结论：存储与对账主体成立；未确认重试窗口存在选中丢失（阻塞 B2）；窗口尺寸读取有夹具隔离泄漏（非阻塞）。**

已核实（正面）：

- 路径与隔离：`SKYLIGHT_LAYOUT_FILE` → `SKYLIGHT_HOME`/`IO_WORKBENCH_HOME` 下 `skylight/io-workbench.shell.layout` → `LOCALAPPDATA`/XDG（`layout.rs:98-150`）。
- 清洗：宽度夹 240..560、tab 去空去重、选中必在 tab、分栏≠选中且在 tab、无分栏清方向、窗口尺寸夹 1024..8192 非法丢弃（`layout.rs:47-94`）。
- 读写健壮性：`read_to_string` 失败（含非 UTF-8）、非对象/损坏 → `None`；坏字段回默认；缺失 → `None`（`layout.rs:152-192`）；`save_to` 先写 `<name>.tmp-<pid>` 再 `rename`，失败清理并回退直接写（`layout.rs:221-239`）。
- 首帧恢复与持久化：`State::default` 在 `layout_enabled = host_mode && !host_legacy && !cfg!(test)` 时加载并 `apply`（`main.rs:840, 1056-1082`），`apply` 写入 sidebar/tabs/selected/split/window 且 `selected=tab_open=open`（`layout.rs:250-265`）；`view` 记录当前窗口尺寸（`display.rs:31-35`）；`poll` 250ms 防抖落盘（`main.rs:2172-2190`）；关窗 `on_close_request`/`on_close` 同步 `layout::persist`（`host_adapter.rs:80-96`，`layout.rs:282-300`）。
- 恢复对账：`apply_sessions` 保留并去重 tab（追加缺失）、`host_buffers/queue_drops/observe_reading` 按现存 id 收敛、`previous` 若仍在列表则保留选中、否则按 host active / 首个 serial / 首个 id 回退、`selected=true, tab_open=true`、`normalize_split`、`note_startup_confirmed`（`host_adapter.rs:579-656`）；对账过程无 activate/open/close 发送（函数体内仅有本地状态变更）。
- 空态仅 confirmed-empty：未确认时走骨架，确认后空列表才走 `empty_state`（`display.rs:3527-3534`；树侧 `display.rs:1616-1645`）。

### 阻塞 B2：未确认窗口收到 `HostEvent::Subscription{session_id: None}` 会清空恢复的 `host_selected/selected/tab_open`

- **现象**：`Subscription{None}` 分支无条件用当前 `host_sessions` 计算 `active_present`，不在其中就清空 `host_selected`、`selected`、`tab_open`（`host_adapter.rs:931-939`）。恢复布局时 `host_sessions` 初始为空，选中会话只在 `host_tabs/host_selected` 中；若在首个 `Sessions` 事件到达前发生端点失效/重试，则会清掉恢复选中，之后 `apply_sessions` 以 `previous=None` 回退到 host active/首个 serial/首个 id（`host_adapter.rs:581, 613-625`），恢复的选中丢失（tab 保留但选中跳变）。
- **触发路径（可达）**：恢复布局 → 生命周期拿到 endpoint（`last_endpoint=Some`）→ `fetch_sessions` 失败发 `Error`（`host_source.rs:1171-1193`，`host_sessions` 仍空）→ 用户点重试（`retry_host`，`host_adapter.rs:99-125`）→ 生命周期置共享发现为 None（`host_adapter.rs:42-44`）→ 数据面 `ws_read_text` 15s 读超时/连接退出后回到外层 `load()` 得 `Ok(None)`（`host_source.rs:1215, 1269, 1109-1124`）；因 `last_endpoint.is_some()`，`cancel_all_subscriptions` 即使订阅表为空也发送 `Subscription{None}`（`host_source.rs:1112-1114, 1274-1290`）→ 命中 `host_adapter.rs:935-939` 清空选中。Host 重启/端点 token 变化但会话拉取尚未成功时同理（`host_source.rs:1150-1153`）。
- **为何阻塞**：第 2 项明确要求恢复后保留选中/分栏。该缺陷恰在「恢复 + 失败重试」的核心新路径上丢失恢复选中（并且未确认期间 `tab_open=false` 还改变了骨架/标签呈现，确认后选中的是 active/first 而不是恢复项）。新增测试 `startup_restores_layout_unknown_then_reconciles_without_rpc`（`main.rs:4388`）未覆盖重试插入路径。
- **建议修法**：`Subscription{None}` 分支仅在 `confirmed(s)` 时做 `active_present` 清理；未确认时保留 `host_selected/selected/tab_open`（或至少不要把仅存在于 `host_tabs` 的恢复 id 判为不存在）。补单测：恢复 `selected=s2` → `host_sessions_loaded=false` → `apply_host_event(Subscription{None})` → 断言选中仍为 `s2` → `Sessions([s1,s2,s4])` → 断言仍选 `s2`。
- **测试补充**：现有 `main.rs:4388` 直测恢复与对账；请加「重试中 Subscription None」用例。

非阻塞：

- **N2 夹具/测试隔离泄漏**：`main()` 无条件调用 `layout::initial_window_size()`（`main.rs:2505`，`layout.rs:245-247`），而 `layout_enabled` 只在 `State::default` 内计算（`main.rs:840`）。因此 `--scene`、`SKYLIGHT_SOURCE=fixture`、`host_legacy` 以及 cfg(test) 下的运行仍会读取用户真实布局文件或 `SKYLIGHT_LAYOUT_FILE` 决定窗口尺寸。建议将「是否启用布局」的判定提为纯函数并同时用于 `initial_window_size` 与 `State::default`，或对场景/夹具/legacy 返回 `DEFAULT_WINDOW`。
- **N11** `save_to` 同进程并发写共享同一 `.tmp-<pid>` 文件名；当前写入点只有 `poll`（单线程）与 `on_close/persist`（同线程），风险低；如未来多线程写，建议加计数器/唯一后缀。
- `initial_window_size` 返回 `DEFAULT_WINDOW` 当无持久化窗口；与 `apply` 默认 `DEFAULT_WINDOW` 一致。无问题。

---

## 3. 未知态语义

**结论：通过。** 未发现漏网的可写操作入口能发出 RPC。

- 定义一致：`confirmed = !host_mode || (host_running && host_sessions_loaded && host_error.is_none() && !host_stopped)`（`startup.rs:49-55`）；`can_operate = confirmed`（`startup.rs:58-60`）；`phase` 在 error/stopped 为 `Failed`，否则未确认 `Starting`，确认 `Ready`（`startup.rs:62-74`）。
- 不误报在线/离线/空态：状态标签/胶囊确认前「恢复中」且未知态不显示在线/失败（`display.rs:1115-1143, 2347-2350`，`startup.rs:22`）；未知会话行「恢复中 · 状态未知」（`display.rs:1541-1578`）；树在未确认时只出骨架/未知行，空态仅 confirmed（`display.rs:1614-1645`）；流 banner 与 presence banner 未确认一律不显示（`display.rs:2600-2607, 2778, 2885`）。
- 入口拦截：
  - 会话/重命名/编辑/关闭：`send_command` 守卫（`host_adapter.rs:222-234`）；`host_open_rename`/`host_submit_inline_rename`/`host_open_session_edit`/`submit_session_edit`/`open_project_rename`/`submit_project_rename` 前置 `can_operate`（`host_adapter.rs:300, 311, 337, 352, 414, 431`）；UI 侧菜单/按钮 disabled 与 help 文案（`display.rs:1990, 2124-2166, 2189-2228`）；F2 重命名与 tab 关闭在 `host_read_only` 下禁用（`display.rs:4162-4163, 4250`）；提交入口 `display.rs:1521-1526, 7389-7391, 7685-7687`。
  - 新建/编辑/项目/发送/历史/串口/SSH：`submit_new_session` 守卫（`display.rs:7685`）；串口 `target/enqueue` 守卫（`serial.rs:37-58`）；SSH `enqueue` 守卫（`ssh.rs:118-130`）；历史 `history.rs:364-374`；输入占位在未确认时为「本地服务恢复中」（`log_model.rs:252`，`display.rs:3922-3923, 4767`）。
  - 后台轮询：`ProjectsList` 仅 `confirmed` 才发（`main.rs:2192-2209`）；`PortsList` 仅 `can_operate` 且草稿打开才发（`main.rs:2213-2225`）；`apply_sessions`/重试对账不发控制命令。
- 数据面：`retry_host` 是唯一允许的主动入口（`host_adapter.rs:99-125`），重试会重置指标、记诊断、清错误并发送重试令牌。
- **N10** 观察（非阻塞）：`device_poll_loop` 在 `shared_endpoint` 已建立但未确认窗口仍会周期发只读 `devices.list`/`devices.state`（`host_source.rs:2258-2315`，spawn 于 `spawn_with_commands` 502-516，基线 `b9dac62` 已存在）。它是背景只读观察、非用户操作入口，且确认前窗口短；若严格按「未确认不发任何设备 RPC」口径，可在未确认时让该线程等待 `shared_sessions` 非空/共享确认标记。

---

## 4. 分级提示、重试与诊断

**结论：通过（含非阻塞）。**

- 阈值与唤醒：常量 1/3/10s（`startup.rs:13-15`）；`hint_level` 由 `phase`+`elapsed` 推导（`startup.rs:85-102`）；`next_wake` 给出下一阈值（`startup.rs:105-116`）；`poll` 在级别切换时标脏并 `wake_at`（`main.rs:2161-2171`）；`startup_epoch` 在首拍对齐进程启动时间（`main.rs:1988-1996`，配合 `process_elapsed_ms`/`watch`）。（场景 `r1-startup` 设 `startup_epoch=0`，见 B1，属夹具问题。）
- 提示条：`startup_banner_state` 未确认且非 None/非诊断关闭才出；Light→muted「正在恢复本地服务…」，Recovering→warn「本地服务正在恢复」，Retry→stopped/error/pending 对应「已停止/连接失败/正在恢复」并可重试+诊断（`display.rs:2883-2936`）；确认后返回 None，自动撤下（`display.rs:2885-2887`）；`note_startup_confirmed` 同时收起诊断并记一次 `sessions_confirmed`（`host_adapter.rs:518-543`）。
- 重试：`retry_host` 清 `host_error/host_stopped/host_running/host_sessions_loaded/host_projects_requested/host_action_error`，重置周期指标，`push_diag("retry attempt=N")`，发 `retry` 指标，`host_retry.send(())`，保留内容与布局（`host_adapter.rs:99-125`）；生命周期失败后等待重试通道；尝试期间点过重试会在成功后吸收/失败后立即重来（`host_adapter.rs:60-74`）。
- 诊断：`toggle_diagnostics` 标脏并记指标（`startup.rs:181-193`）；`diagnostics_lines` 输出阶段/等待/重试、Host 状态版本/确认会话/tab、最近错误、lifecycle 诊断、最近 8 条事件（`startup.rs:197-235`）；`host_lifecycle::diagnostics_lines` 仅报管道/锁存在性/发现目录 host-*.json 数量/实例，不输出 token 或发现文件内容（`host_lifecycle.rs:118-155`）。
- 指标：默认静默（`metrics_enabled` 仅 env 存在且非空非 "0" 才开，`startup.rs:118-128`）；`emit`/`emit_first_frame_presented`/`reset_cycle_metrics`（`startup.rs:142-179`）；事件覆盖 `layout_restored`（`main.rs:1063-1081`）、`retry`（`host_adapter.rs:113-119`）、`host_ready`（`host_adapter.rs:861`）、`host_error`（`host_adapter.rs:1186-1192`）、`sessions_confirmed`（`host_adapter.rs:531-537`）、log attach/first line（`host_adapter.rs:546-575`）、`first_frame_presented`（`main.rs:2592-2614`）。
- 非阻塞：
  - **N5 文档/实现不一致**：`startup.rs:7` 注释写「仅 `SKYLIGHT_STARTUP_METRICS=1`」，实现接受任意非空且非 `"0"` 值（`startup.rs:121-126`），因此 `=false` 也会开启 stderr 指标。建议只接受 `"1"`（或明确写清允许值）。
  - **N7 诊断打开时首秒提示**：`startup_banner_state` 在 `HintLevel::None` 且 `startup_diag_open` 时回退到 Light 文案「正在恢复本地服务…」（`display.rs:2888-2898`），打开诊断的最初 <1s 就出现轻提示。可接受；如要严格，可在 None 时用中性标题并仍展示诊断。
- 未发现诊断文本泄露完整 token；lifecycle 错误信息可能包含发现文件路径（其中含 pid+token8，见 N8/第 5 节），属既有设计。

---

## 5. Host 45s 空闲保活

**结论：通过（含非阻塞边界）。**

已核实（正面）：

- 单一窗口：`IDLE_KEEP_ALIVE_MS = 45_000`（`host/host-liveness.js:18`），`createHostLiveness` 默认取它、`createMainHost` 参数 `idleKeepAliveMs = IDLE_KEEP_ALIVE_MS`（`app/main.mjs:555`），构造于 `app/main.mjs:598`。旧 `idleGraceMs`/`idleExitDelayMs`/`idleTimer`/二段延时已从 `app/main.mjs` 删除（grep 无残留），仅保留 `idlePoll` 500ms（`app/main.mjs:965-969`，`unref`）。
- 占用语义：`touch`/`operationBegin` 清 `unoccupiedSince`（`host-liveness.js:87, 117`）；`snapshot` 有占用→null，首次无占用且 null→记时，`idle = !occupied && unoccupiedSince!==null && now-unoccupiedSince >= idleKeepAliveMs`（`host-liveness.js:130-190`）；`beginStop` 原子复核+关闸门（`host-liveness.js:190-212`）；`cancelStop` 重记无占用起点（`host-liveness.js:215-219`）；`lastOccupiedAt` 已删除。
- 组合根行为：`evaluateIdle` 仅 `host.state==='running' && !stopping && !inFlight` 时评估（`app/main.mjs:901-902`）；`canIdleExit` 才 `requestShutdown(ROOT_SHELL_IDENTITY,{reason:'idle'})`（`:907-913`）；失败/未受理/判停中分别 `cancelStop`（`:914-945`）；成功 `host.shutdown.run`→`closeShared`→`onIdleExit`/`onShutdownDone`（`:930-935`）。
- 保活期重开复用：`liveness.onOccupancyChange` 发布 `host.state` 并 `evaluateIdle`（`:950-954`）；`host.events.publish` 包装调用 `evaluateIdle`（`:955-962`）；新连接/重开窗口使 `snapshot` 清 `unoccupiedSince`，不会进入 stopping。
- 信号/退出清理：`cleanupOwnHostFilesSync` 仅当锁文件 JSON 的 `pid === 当前 pid` 才删锁；发现文件按路径删（`app/main.mjs:1009-1033`）；`installProcessSignalCleanup` 先 `dispose`（正常清发现/锁）再同步兜底再 `exit(0)`，重复信号幂等；win32 含 SIGBREAK（`app/main.mjs:1039-1065`）；`main()` 安装信号清理与 `process.once('exit')` 同步兜底（`app/main.mjs:1254-1262`）。
- 无主串口/受保护任务：`protectedWorkOf`（flash/debug/operations）计入占用（`app/main.mjs:591-597`，`host-liveness.js:154-173`）；无主会话到期退出并释放会话/端口/锁由测试覆盖（`test/host-liveness.test.mjs:572`）。
- 测试：`host-liveness.test.mjs` 新增 3 个用例覆盖 45s 默认、保活期重开复用与取消退出、无主会话到期清理、信号/退出同步清理（`:517, 572, 607`），17/17 通过。

非阻塞：

- **N3 计时起点早于 Host running**：`unoccupiedSince` 在 `createHostLiveness` 构造时就初始化为 `now()`（`host-liveness.js:50`），而 `evaluateIdle` 在 `host.state !== 'running'` 时直接返回（`app/main.mjs:902`），`idlePoll` 也不 `refresh`（`:966`）。若 Host 从创建到进入 `running`（迁移、服务初始化、慢盘）超过 45s，进入 running 后第一次 500ms 巡检就会判定 idle 并退出，此时壳/客户端尚未来得及附着。建议在 `snapshot`/显式 `markRunning()` 时于 running 转换处重置 `unoccupiedSince = now()`，并补虚拟时钟测试（构造→推进 60s→置 running→首拍不应立即 idle）。
- **N8 发现文件删除无内容归属校验**：`cleanupOwnHostFilesSync` 对 `announcementFile` 直接 `rmSync`（`app/main.mjs:1021-1031`），不像锁那样校验 pid（正常文件名含自身 pid+token8，风险低）。建议同时校验文件内 pid（若格式允许）或文件名前缀为 `host-<pid>-`。此外空闲退出成功后未清理 `idlePoll`（`app/main.mjs:930-935` vs `:965-978`）；间隔已 `unref`，`dispose`/`runShutdown` 会清理，属轻微。
- **N6 重试通道与重试生效时延**：`channel::<()>()` 无界（`host_adapter.rs:36`），连点重试会累积令牌；失败分支仅 `try_recv` 一次（`host_adapter.rs:63-68`），多余令牌可能导致后续连续 `ensure_host`。建议 `sync_channel(1)` 并在失败/成功路径 `while try_recv().is_ok() {}` 清空。另在数据面仍有活跃 WS 时（`ws_read_text` 读超时 15s，`host_source.rs:2399-2401`）点重试，数据面最多 ~15s 才回到 `load()→None` 清端点，期间 `shared_endpoint` 为 None 但 UI 已显示重试中/最终恢复快照；如希望更快，可在 `retry_host` 侧通知数据面立即中止流（非必须）。

---

## 6. 回归风险

**结论：通过（含非阻塞）。**

- 等待页删除：`startup_skeleton` 字段与「正在启动主机…」文案已从生产代码删除（仅注释/测试断言，`main.rs:1394, 4379`）。
- 会话编辑弹窗说明性副标题删除：`session-edit-head` 仅保留标题「编辑会话」（`display.rs:7540-7549`）。
- 既有交互未误伤：tab 关闭在未确认态禁用但确认后正常（`display.rs:4250` 条件含 `host_read_only`）；`reset_buffer` 保留已有日志行、仅重置连接代次/状态/计数（`host_adapter.rs:209-220`）；`apply_host_event Subscription Some` 对已选中会话保留日志直到 `LogReset`（`host_adapter.rs:891-903`）；`normalize_split` 清理无替代的竖 split；旧 `host_legacy` 路径保留（`host_adapter.rs:26-32`）。
- SSH `open` 失败行为：`ssh::open` 先清 `password/error` 再 `enqueue`（`ssh.rs:226-228`），未确认时 enqueue 被守卫但密码已被清空且无可见反馈（见 N4）；正常确认后行为与基线一致（enqueue 只在队列满返回 false，此时密码也已清空，基线如此）。建议作为 UX 改进：仅在 enqueue 成功后清密码，或把 `host_action_error` 展示出来。
- N4（UX/可观测性）：`host_action_error` 在 Rune 中只写不读（写入点 `display.rs:1522, 1526`、`host_adapter.rs:224, 229, 232`、`serial.rs:48, 57, 156`、`ssh.rs:120, 129`；`display.rs` 无任何读取/渲染，基线同）。未确认时主入口按钮已 disabled/带 help，作为兜底的守卫错误不可见；内联重命名/项目重命名在未确认时提交会静默返回或关闭编辑（`display.rs:1521-1526, 7389-7391`）。建议在启动提示条或顶部 toast 展示 `host_action_error`，或未确认时保持编辑/弹窗不关闭。
- 测试隔离（N9）：新增 `render_view` 测试直接调用 `display::view`，而 `view` 会 `theme::set_system_dark(cx.system_dark())` 修改进程级全局 `SYSTEM_DARK`（`display.rs:30`）；既有 `theme::tests::system_mode_reads_the_system_preference_and_explicit_wins` 依赖该全局。4 次全量 cargo 测试中第 1 次出现该测试失败（`rune-test.log`：`FAILED. 160 passed; 1 failed; 1 ignored`，`theme.rs:140` 附近），单跑该测试通过（`rune-theme.log`），随后 3 次全量均 161/161（`rune-test-1/2/3.log`）。建议新测试序列化（共享 Mutex）或在 `render_view` 前后保存/恢复 `SYSTEM_DARK`，或把 `view` 改为不写全局（传入 dark）。这是测试稳定性问题，不影响生产逻辑。
- 既有单测/脚本改动仅 `test/host-liveness.test.mjs`（`git diff --name-only b9dac62..70a181f` 共 14 个文件，其余为 `app/main.mjs`、`host/host-liveness.js` 与 `deliverables/rune-prototype/app/src/*`）；`shell/` 未改。

---

## 7. 测试覆盖与验证结果

**命令与结果（WSL2 Linux，node v24.15.0；Rune 走 Windows `cargo.exe --target-dir D:\\rune-target`，输出写 `/mnt/d/rune-review-tmp` 并在复核后清理）：**

| 套件 | 结果 | 说明 |
| --- | --- | --- |
| Rune：`cargo test --offline --target-dir D:\rune-target` | 4 次全量：3 次 **161 passed, 0 failed, 1 ignored**；第 1 次 160 passed / 1 failed（theme 全局竞态，见 N9，单跑通过） | 新增用例：`startup.rs` 5、`layout.rs` 4、`main.rs` 6 个启动体验状态/渲染测试（`main.rs:4254-4713`） |
| Host 定向：`node --test test/host-liveness.test.mjs` | **17/17 pass** | 新增 3 个保活/信号用例（`:517, 572, 607`） |
| 守卫：`node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs` | **37/37 pass** | — |
| 全量 node：`node --test --test-isolation=none test/*.test.mjs` | 2075 tests：**2054 pass / 11 fail / 10 skipped** | 全部失败文件均未在本次 diff 中改动；明细见下 |

全量 node 11 个失败的性质：

- 2 个在单独重跑时通过（59/59，`flaky.log`）：`test/client.test.mjs:738`（burst 重绘）、`test/debug-process-adapter.test.mjs:217`（N4 晚到帧）——并发负载下的时序抖动，文件未改。
- 9 个在同环境稳定失败，均为未改动文件且呈平台/环境/既存状态差异（WSL Linux 无法复现 Windows 基线口径）：
  - `test/ensure-electron.test.mjs:59/66/75/89`（4 个：测试用 win32 平台桩与 `C:\repo` 路径，在 Linux 下期望不调用/调用 `npm.cmd` 与实际不符，如期望 `[]` 实得 `[{command:'npm.cmd', args:['install',...]}]`）
  - `test/host-composition.test.mjs:161/305`（2 个：`:161` `false !== true` 的环境依赖断言；`:305` 断言消息 `{"code":"port/list-failed","message":"spawn udevadm ENOENT"}`，Linux 无 udevadm）
  - `test/host-isolation.test.mjs:240`（1 个：Linux 管道路径 `/tmp/skylight.*.p4.sock` 对 `/\.p4$/` 不匹配）
  - `test/intermittent-tools.test.mjs:95`（1 个：实际参数多出 `agent`/`scope` 字段）
  - `test/manifest.test.mjs:98`（1 个：icon.svg 为 256 viewBox，期望 36）
- 说明：任务提到的 Windows 基线 9 红无法在本 WSL 环境逐条对照；但可确认本次 diff 只改了 `test/host-liveness.test.mjs`，其余 9 个失败文件在 `b9dac62..70a181f` 中无改动，且失败原因不涉及本次修改的模块（host-liveness/启动/布局）。另：`--test-isolation=none` 全量跑完后 node 进程在输出完整汇总后仍不退出（疑似未关闭句柄），已在 04:20 手工终止，日志已完整落盘。

**覆盖评估与缺口：**

- 正面：Rune 侧对阈值（`startup.rs` 单测 `thresholds_are_one_three_and_ten_seconds` 等）、首帧框架（`main.rs:4352`）、恢复对账无 RPC（`:4388`）、未知态拦 RPC 与空态仅 confirmed-empty（`:4502`）、失败保留内容与恢复撤下提示/诊断（`:4572`）、重试清错误保内容（`:4636`）、poll 阈值（`:4686`）有直接测试；`layout.rs` 有清洗/损坏/非 UTF-8/原子写/apply-snapshot 往返测试（`layout.rs:384+`）；Host 侧保活/信号用真实 loopback Host 与虚拟时钟（`test/host-liveness.test.mjs`）。
- 缺口（建议补）：
  1. 无测试覆盖 `setup_host` 对 `--scene`/夹具应跳过（可直接测从 `State::default`/场景后的纯谓词），导致 B1 未被发现。
  2. 无测试覆盖未确认时 `Subscription{None}` 保留恢复选中（B2）。
  3. 无测试覆盖 `layout::persist`/`on_close` 关窗落盘（`cfg(test)` 下 `layout_enabled=false`，防抖 250ms 与同步 persist 只在 `layout.rs` 纯函数级被测）。
  4. 无测试覆盖 `SKYLIGHT_STARTUP_METRICS` 开关语义/只输出一次 `first_frame_presented`（`OnceLock` + `AtomicBool`）。
  5. 无测试覆盖 `retry_host` 与生命周期线程/`host_retry` 通道交互（Rune 测试均直接改状态/应用事件，不经过真实线程；生产 `setup_host` 路径仅由 host-liveness 侧间接覆盖）。
  6. Host 侧信号清理测试（`:607`）断言 disposal 调用与 `exit(0)`，未在该用例断言锁/发现文件在 handler 后实际被删除（`cleanupOwnHostFilesSync` 的文件删除由其他用例/实现直接覆盖）；建议补断言。
  7. 无虚拟时钟用例覆盖慢启动 >45s 的 N3 边界。

---

## 8. 报告与提交

**结论：提交范围与信息基本符合；阻塞项修复前不建议合入 main。**

- 提交范围：`git diff --stat b9dac62..70a181f` 共 14 个文件（`app/main.mjs`、`host/host-liveness.js`、`test/host-liveness.test.mjs`、`deliverables/rune-prototype/app/src/{display,history,host_adapter,host_lifecycle,host_source,layout,log_model,main,serial,ssh,startup}.rs`），无 `shell/`、无脚本、无配置改动；`05fb0ee` 与 `70a181f` 主题拆分清晰（Host 保活 / 启动体验）。
- 提交信息：`05fb0ee` 与实现一致；`70a181f` 描述的「首帧即完整框架、后台并行、布局持久化、未知态禁用、分级提示与诊断、指标、删除等待页与说明性副标题」均可对应到代码，但 `r1-startup` 场景的回归（B1）与提交说明的「启动体验场景」意图相悖，修复前场景证据不可复现。
- 工作树：复核开始/结束均为 clean（除本报告新增文件）；未 push、未合 main、未动 worktree；测试临时目录 `/mnt/d/rune-review-tmp` 已清理。
- 本报告位置：`deliverables/rune-prototype/evidence/startup-exp/REVIEW.md`（仅本文件入库）。

---

## 阻塞项清单（需修复后复核）

1. **B1** `--scene r1-startup` 触发真实 Host 生命周期 + `--settle` 等真实确认：`main.rs:1392-1415`、`host_adapter.rs:15-19, 33-75`、`main.rs:2509, 2554-2560`、vendor `run.rs:432-443` / `runtime_init.rs:60-78` / `headless_stepper/stepper.rs:185`、`frame.rs:49-78`。修法：夹具标记/`scene_requested` 在 `setup_host` 与 `settle_ready` 直接跳过；补谓词单测。
2. **B2** 未确认窗口 `HostEvent::Subscription{None}` 清空恢复的选中：`host_adapter.rs:931-939`（对比要求与 `apply_sessions` `:579-656`; 触发链 `host_adapter.rs:99-125`、`host_source.rs:1112-1114, 1274-1290, 1150-1153`）。修法：仅 `confirmed(s)` 才清理；补「恢复选中→重试→Subscription None→Sessions 对账」单测。

## 非阻塞项清单

- **N2** `layout::initial_window_size()` 在场景/夹具/legacy/test 下仍读用户布局文件（`main.rs:2505`、`layout.rs:245-247`、`main.rs:840`）。
- **N3** Host liveness 计时从构造开始，慢启动 >45s 可能在进入 running 后立即空闲退出（`host-liveness.js:50`、`app/main.mjs:598, 902, 966`）。
- **N4** `host_action_error` 在 Rune 中只写不渲染；未确认时内联重命名/项目重命名静默返回，`ssh::open` 先清密码再 enqueue（`display.rs:1521-1526, 7389-7391`、`ssh.rs:226-228`、`host_adapter.rs:222-234`）。
- **N5** `SKYLIGHT_STARTUP_METRICS` 接受任意非空非 `"0"` 值，与文档「仅 =1」不一致（`startup.rs:7, 118-128`）。
- **N6** 重试通道无界且失败后只 `try_recv` 一次；活跃 WS 下重试最多等 15s 读超时才清端点（`host_adapter.rs:36, 63-68`、`host_source.rs:2399-2401`）。
- **N7** 诊断打开时在 <1s 内提前显示轻提示文案（`display.rs:2888-2898`）。
- **N8** 发现文件按路径删除未校验归属；空闲退出成功后未清 `idlePoll`（`app/main.mjs:1009-1033, 930-935, 965-978`）。
- **N9** 新增 `render_view` 测试与 `theme` 测试共享全局 `SYSTEM_DARK` 导致一次偶发失败（`display.rs:30`、`theme.rs:140`；日志 `rune-test.log` vs `rune-test-1/2/3.log`）。
- **N10** 未确认窗口（endpoint 已建但会话未确认）`device_poll_loop` 仍发只读 `devices.list`/`devices.state`（既有行为，`host_source.rs:2258-2315`）；严格口径可延后到确认后。
- **N11** `save_to` 的临时文件名按 pid 固定，极端并发写同进程会互踩（当前写入点单线程，风险低；`layout.rs:233-238`）。

## 建议修复顺序

1. 修 B1（场景夹具隔离）并补测试；
2. 修 B2（未确认不清恢复选中）并补测试；
3. 顺带处理 N2、N5、N9（均为小改动、降低夹具/指标/测试噪声）；
4. 按需处理 N3、N4、N6、N8；
5. 修复后仅需重跑 `cargo test --offline --target-dir D:\rune-target`、`node --test test/host-liveness.test.mjs`、守卫测试与全量 node 中与本次相关的子集，并复核 `--scene r1-startup` 不再进入 `setup_host` 生产分支。

---

复核人：独立复核（只读）　日期：2026-12-23
