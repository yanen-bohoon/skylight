# 启动体验返工复核报告（r2）

- 复核对象：`321adc4`（基线 `ced95f6`，工作区 `rune-recon`，分支 `rune-recon`）
- 复核方式：只读代码走查 + 定向单测 + 全量 diff 核对（未启动真实窗口、未截图、未接真机；未改产品代码/测试/脚本/配置）
- 测试环境：WSL2 Linux（node v24.15.0）；Rune 使用 Windows `cargo.exe --offline --target-dir D:\rune-target`（输出写 `/mnt/d/rune-review-r2-tmp`，复核后已清理）
- 最终结论：**🟢 通过**（B1、B2 均已正确修复并有针对性测试；N2–N11 抽查均确认修复，未发现阻塞性新回归；仅余 3 条非阻塞观察）

## 结论摘要

| 复核项 | 结论 | 摘要 |
| --- | --- | --- |
| B1 `r1-startup` 夹具隔离 | 🟢 已修复 | `host_preview` + `should_setup_host` + `settle_ready_host` + `retry_host` 守卫；场景不建通道/线程，不读布局，`--settle` 立即 ready，测试覆盖 |
| B2 未确认保留恢复选中 | 🟢 已修复 | `Subscription{None}` 仅在 `confirmed` 时按 `active_present` 清理；未确认保留 `host_selected/selected/tab_open/分栏`；测试覆盖 `s2 → Subscription{None} → Sessions` 仍选 `s2` |
| N2 布局夹具隔离 | 🟢 已修复 | `layout::enabled` 纯谓词，`initial_window_size(layout_enabled)` 未启用直接回默认；单测覆盖 |
| N3 保活计时从 running 起算 | 🟢 已修复 | `unoccupiedSince` 初始 null + `markRunning()` 在 running 转换处重置；虚拟时钟测试覆盖 60s 慢启动 |
| N4 action error 可见与输入保留 | 🟢 已修复 | `host_action_error_bar` 在两分支渲染；内联/模态改名、项目改名、SSH 失败保留输入；测试覆盖 |
| N5 指标开关仅 `=1` | 🟢 已修复 | `metrics_flag` 仅 trim 后 `"1"`；单测覆盖 `"false"/"true"/"2"` 等 |
| N6 重试通道与 SharedWake | 🟢 已修复 | `sync_channel(1)`+`try_send` 合并重试；`SharedWake` epoch+shutdown 立即中止 WS 读；并发竞态分析通过；单测覆盖 |
| N7 `<1s` 不显示提示 | 🟢 已修复 | `HintLevel::None` 一律 `None`（含诊断打开）；单测覆盖 |
| N8 发现文件归属与 idlePoll | 🟢 已修复 | `isOwnDiscoveryFile` 校验 `host-<pid>-*.json`；信号/退出测试断言本进程删、他人留；空闲退出成功 `clearInterval(idlePoll)` |
| N9 测试全局竞态 | 🟢 已修复 | `SYSTEM_DARK_TEST_LOCK` 同时覆盖 `render_view` 与 theme 测试；两遍全量 cargo 均 173/173 通过 |
| N10 未确认不发设备 RPC | 🟢 已修复 | `shared_confirmed` 由数据面在 Status running + Sessions 成功后置真，`device_poll_allowed` 门控；单测覆盖 |
| N11 临时文件唯一 | 🟢 已修复 | pid+原子序号唯一临时名；4 线程并发写测试通过并回读有效布局 |
| 新增回归抽查 | 🟢 未发现阻塞 | 入口模式/外观隔离、错误条、调用方返回值、线程/TDZ/锁与守卫覆盖均已核对；残余 3 条非阻塞观察见 §4 |

---

## 1. 阻塞项复核

### B1：`--scene r1-startup` 不再走任何 Host 生命周期/spawn/等待，确定性且无副作用

**结论：修复正确。**

核对结果：

- 场景标记：`r1-startup` 显式设置 `host_preview=true`（`deliverables/rune-prototype/app/src/main.rs:1426-1436`），默认 `host_preview=false`（`main.rs:486, 1050`）。
- 纯谓词：`should_setup_host = host_mode && !host_running && !host_preview`（`deliverables/rune-prototype/app/src/host_adapter.rs:15-19`）；`setup_host` 以该谓词提前返回，返回位置在任何 `EventHub`/`sync_channel`/`spawn_shared`/线程创建之前（`host_adapter.rs:21-32`），因此不会建 `host_hub/host_cmd/host_retry/host_control`，不启生命周期线程与数据面，不写锁/发现文件、不发 RPC。
- `--settle` 谓词：`settle_ready_host = !host_mode || host_preview || confirmed || host_error || host_stopped`（`main.rs:2525-2533`），并注册到 `.settle_ready(Duration::from_secs(20), settle_ready_host)`（`main.rs:2600-2603`）；场景立即 ready，不等 Host。
- 重试守卫：`retry_host` 对 `!host_mode || host_preview` 直接返回（`host_adapter.rs:110-113`），场景点击/调用重试无计数、无令牌、无副作用。
- 夹具隔离联动：`entry_mode()`/`entry_mode_from`（`main.rs:818-844`）统一入口判定；`--scene` 下 `host_mode=false` → `layout::enabled(...)=false`（`main.rs:857, 2550-2552`）；`persisted_appearance` 仅在 `host_mode && !cfg!(test)` 时读取（`main.rs:857-865`），场景不再读取用户外观/布局文件；`initial_window_size(false)` 直接返回默认尺寸（`layout.rs:253-258`）。
- 保留路径：静态夹具场景（`host_running=true`）仍跳过；`host_legacy` 不设 `host_preview`，`should_setup_host` 仍为 true（`host_adapter.rs:33+`）；生产入口一致。
- 测试：`r1_startup_preview_skips_host_lifecycle_and_renders_unknown_first_frame`（`main.rs:4800-4855`）实际调用 `setup_host` 并断言 `host_hub/host_cmd/host_retry/host_control` 全为 None、`retry_host` 不增计数、`render_view` 首帧包含 `sh-topbar/sh-sidebar/tree-skeleton/content-skeleton/tabs-skeleton/log-skeleton`、无等待页/空态/「已连接」、显示「恢复中」、`new-session` disabled；同时断言生产态仍 `should_setup_host=true` 且 `settle_ready_host=false`、失败后 ready、legacy 仍 setup。
- 与基线对照：`b9dac62` 场景依赖 `host_mode=false` 的默认值；现在即使 `SKYLIGHT_SOURCE=host` 与 `--scene r1-startup` 同用，`host_preview` 仍使 `should_setup_host=false`。不存在绕过路径（`host_control` 只在 `setup_host` 产生；`poll` 的 `ProjectsList/PortsList` 因 `host_cmd=None` 不发；`on_close` 仅 `host_control.take()` 为 None）。

### B2：未确认窗口收到 `HostEvent::Subscription{session_id: None}` 保留恢复的选中/tab_open/分栏

**结论：修复正确。**

核对结果：

- 修复点：`Subscription{None}` 分支中 `confirmed` 在分支开头计算（`host_adapter.rs:943-944`），清理条件改为 `if confirmed && !active_present { … }`（`host_adapter.rs:968-978`）；未确认时不再清空 `host_selected/selected/tab_open`，`host_tabs` 本就不在该分支清理。
- 已确认行为不变：确认后端点变化仍按旧规则清 `host_buffers`、`clear_host_log` 并清理不存在的选中（`host_adapter.rs:946-978`）。
- 与 `apply_sessions` 对账衔接：`previous = host_selected` 保留，首份 `Sessions` 到达时若恢复选中仍在则继续选中（`host_adapter.rs:581, 613-625`）；确认后 `note_startup_confirmed` 正常触发。
- 测试：`unconfirmed_subscription_none_keeps_restored_selection_until_reconcile`（`main.rs:4857-4891`）覆盖：恢复选中 `s2`/tabs `[s1,s2,s3]`/split `s3` → `host_running=true` 但 `sessions_loaded=false`（未确认）→ `Subscription{None,generation:3}` → 断言 `host_selected=Some("s2")`、`selected && tab_open`、tabs 不变、`host_split=Some("s3")`、无 RPC 令牌；随后 `Sessions([s1,s2,s4])` → 确认、仍选 `s2`、tabs `[s1,s2,s4]`（s3 剔除、s4 追加）、`normalize_split` 将失效的 s3 落到 s1、无 RPC。
- 边界核对：`HostEvent::Unsubscribed{id}` 分支（`host_adapter.rs:982+`）只在真实退订时清理对应 tab，与恢复未确认路径不冲突；`apply_host_event` 的 Error/HostStopped 分支只置错误/停止标志并保留内容，未触碰选中（`host_adapter.rs:1208-1230`）。

---

## 2. 非阻塞项 N2–N11 抽查

- **N2 布局夹具隔离 — 已修复**：`layout::enabled(host_mode, host_legacy, test)`（`layout.rs:221-225`）被 `State::default`（`main.rs:857`）与 `main()`（`main.rs:2550-2552`）共用；`initial_window_size(layout_enabled)` 未启用直接返回 `DEFAULT_WINDOW`（`layout.rs:253-260`）。测试 `layout_isolation_predicate_and_initial_window_size`（`layout.rs:421-428`）与 `entry_mode_and_layout_enabled_isolate_scenes_fixtures_and_legacy`（`main.rs:4775-4798`）覆盖生产/测试/legacy/场景/夹具/性能夹具。附带改进：`cfg(test)` 及非 Host 模式不再读取持久化外观（`main.rs:857-865`）；生产行为不变。
- **N3 `markRunning` — 已修复**：`unoccupiedSince` 初始为 `null`（`host/host-liveness.js:54`）；`snapshot` 首个无占用快照起算，`markRunning()` 将起点重置为当前时刻（`host-liveness.js:226-228`），`createMainHost` 在 `host.state='running'` 后立即调用（`app/main.mjs:833-835`）。虚拟时钟测试（`test/host-liveness.test.mjs:302-317`）验证构造→推进 60s→markRunning→首拍不 idle→满 45s 才 idle；原 45s 保活/重开复用用例仍通过。确认 `createHostLiveness` 全仓仅此一处构造、`state='running'` 仅此一处转换（grep）。
- **N4 `host_action_error` 可见与输入保留 — 已修复**：新增 `host_action_error_bar`（`display.rs:3453-3479`）在 `selected||tab_open` 与骨架两分支均渲染（`display.rs:3498-3500, 3586-3588`，含 `role("alert")`）；内联改名改为发送成功才关编辑（`display.rs:1520-1565`），模态改名/项目改名失败保留编辑（`host_adapter.rs:325-352, 454-504`）；`ssh::open` 先 enqueue 成功再清密码/错误并置 connecting（`ssh.rs:225-235`），失败保留输入且由 `host_action_error` 提示。测试：`action_error_is_visible_and_failed_rename_keeps_user_input`（`main.rs:4893-4950`）、`open_failure_keeps_password_and_sets_visible_error`（`ssh.rs:772-786`）。调用方核对：`host_submit_project_rename` 的 Enter/失焦/外点三处（`display.rs:1810, 1823, 1831`）均在成功时清编辑，失败保留；成功路径编辑已清，不会二次发送。
- **N5 指标开关 — 已修复**：`metrics_flag(raw) = matches!(raw.map(str::trim), Some("1"))`（`startup.rs:118-121`），`metrics_enabled` 使用之（`:123-126`）；测试 `metrics_flag_accepts_only_one`（`:323-330`）覆盖 None/空/0/false/true/2 均关。
- **N6 重试通道与 SharedWake — 已修复（并发核对通过）**：
  - 重试通道：`sync_channel::<()>(1)`（`host_adapter.rs:44`），`retry_host` 用 `try_send`（`:133`）不阻塞 UI、连点合并；生命周期成功 `while try_recv().is_ok(){}` 吸收、失败 `try_recv` 后立即重试（`host_adapter.rs:70-84` 原逻辑）与容量 1 语义吻合；测试 `retry_channel_is_bounded_and_coalesces_requests`（`main.rs:4733-4745`）。
  - SharedWake：`abort()` 先递增 epoch 再取流并 `shutdown(Both)`（`host_source.rs:1913-1920`），生命周期每轮清共享发现后调用（`host_adapter.rs:53-55`）；`register()` 在持流锁后校验 epoch，不匹配即关闭克隆句柄并拒绝（`host_source.rs:1923-1936`）；`run` 连接前记录 epoch、连接后登记（`host_source.rs:1246, 1259-1263`），内层结束 `clear(epoch)`（`:1331-1333`）。竞态核对：epoch 递增发生在取锁之前、register 在持锁后读 epoch，任一交错均要么被 abort 关闭、要么被 register 拒绝；只有数据面单线程 register/clear，不会误清新句柄；`try_clone` 失败的 return false 仅导致 1s 后重连。测试 `shared_wake_abort_unblocks_active_ws_and_rejects_stale_epoch`（`host_source.rs:3938-3958`）在 Windows loopback 上验证 abort 后 200ms 读在 <150ms 返回且旧 epoch 登记被拒。
  - `shared_confirmed` 生命周期：endpoint 变化/清除、status 失败/running=false、fetch 失败、ws 连接失败、HostStopped、内层循环退出均置 false（`host_source.rs:1139, 1159, 1182, 1201-1207, 1226, 1230, 1248-1250, 1282-1301, 1320-1323, 1334`）；状态 true 来自 `host.status` running=true 且 `fetch_sessions` 成功（`:1226, 1320`），与 Rune `confirmed` 口径一致。
- **N7 `<1s` 无提示 — 已修复**：`startup_banner_state` 在 `HintLevel::None` 直接 `return None`（`display.rs:2909-2921`），不再因 `startup_diag_open` 提前显示轻提示；诊断开关仍保留在状态中，≥1s 后随 Light 提示展示（`banner.diagnostics` 或 `s.startup_diag_open`）；测试 `startup_banner_stays_hidden_before_one_second_even_with_diagnostics_open`（`main.rs:4952-4961`）。
- **N8 发现文件归属与 idlePoll — 已修复**：`cleanupOwnHostFilesSync` 仅当 `isOwnDiscoveryFile(announcementFile, pid)` 才删发现文件（`app/main.mjs:1026, 1038-1041`），校验 basename 前缀 `host-<pid>-` 与 `.json`，与生产命名 `host-<pid>-<token8>.json`（`app/main.mjs:273-278`）一致；锁仍校验 JSON pid。空闲退出成功后 `clearInterval(idlePoll)`（`app/main.mjs:934`）。测试（`test/host-liveness.test.mjs:624-676`）新增外来发现文件保留断言、本进程锁+发现文件删除断言，以及信号 handler 后文件实际删除/外来文件保留断言；18/18 通过（原用例把发现文件改为 `host-<pid>-abc.json`）。
- **N9 测试全局竞态 — 已修复**：`SYSTEM_DARK_TEST_LOCK`（`theme.rs:18-20`）由 `render_view`（`main.rs:4303-4307`）与 theme 测试（`theme.rs:141-143`）共同持锁；全仓仅 `render_view` 在测试中调用 `display::view`（grep 确认），无其他读写 `SYSTEM_DARK` 的测试路径。两遍 cargo 全量均 173/173 通过（见 §5）。
- **N10 未确认不发设备 RPC — 已修复**：`device_poll_allowed(endpoint_present, confirmed) = endpoint_present && confirmed`（`host_source.rs:2376-2378`），`device_poll_loop` 在 endpoint 判空之后再加该检查，未确认时 250ms 重试等待（`host_source.rs:2383-2403`）；`shared_confirmed` 在 Sessions 成功且 status running 后置真，见 N6。测试 `device_poll_waits_for_endpoint_and_confirmation`（`host_source.rs:3930-3935`）。遗留极小窗口见 §4 O2。
- **N11 临时文件唯一 — 已修复**：`TMP_SEQ` 原子序号拼入临时名 `<name>.tmp-<pid>-<seq>`（`layout.rs:239-241`），回退/清理逻辑不变；4 线程并发写测试回读有效布局（`layout.rs:431-450`）。

---

## 3. 新回归抽查

- **`host_submit_project_rename` 返回值与语义变化**：返回 `bool`，校验失败返回 false 保留编辑、`project.name == name` 时关闭并返回 true、发送成功清编辑返回 true（`host_adapter.rs:454-504`）。三处调用点（`display.rs:1810, 1823, 1831`）忽略返回值但逻辑自洽：成功清空编辑 → 失焦回调看到 `is_none()` 不再重复；失败保留编辑并显示 `host_action_error`。旧测试仍通过（cargo 全量）。
- **`host_submit_rename` / `commit_inline_rename`**：未确认/空名/超长/发送失败均保留编辑并置 `host_action_error`，成功才关编辑（`host_adapter.rs:325-352`、`display.rs:1520-1565`）；F2 入口仍走 `commit_inline_rename`（`display.rs:1894-1898`），Esc/外点取消逻辑未变。
- **错误条渲染位置**：`selected||tab_open` 分支放在 `tabs` 与启动提示之后、流/presence 提示之前（`display.rs:3493-3508`），骨架分支放在启动提示之后（`display.rs:3582-3588`）；未确认且无恢复选中时也能显示。不改变未确认骨架/空态判定。
- **`entry_mode` / 外观隔离**：`entry_mode()` 与 `State::default` 共用同一判定（`main.rs:826-855`），`SKYLIGHT_SOURCE=host` 仍 legacy+host；`persisted_appearance` 仅在 `host_mode && !cfg!(test)` 读取（`:857-865`），生产不变、测试/夹具更干净。
- **`host_preview` 其他入口**：`retry_host` 守卫（`host_adapter.rs:110-113`）、`setup_host`、`settle_ready_host` 三处闭合；场景下 `host_cmd` 为 None，`poll` 的 `ProjectsList/PortsList` 无法发送；`on_close` 仅 `host_control.take()` 为 None。场景仍为未确认态（`confirmed=false`），骨架/「恢复中」/禁用操作行为不变（测试断言）。
- **`markRunning` 与 `clearInterval(idlePoll)`**：`clearInterval(idlePoll)` 在 `host.shutdown.run(...).then` 回调内（`app/main.mjs:930-935`），`idlePoll` 为函数内稍后声明的 `const`（`:965`）；核对 833→965 之间没有顶层 `await`，`evaluateIdle` 也不会在该区间被触发（`events.publish` 包装在 `:955-962` 才安装，`onOccupancyChange` 仅登记回调），无 TDZ 风险。`host.dispose/runShutdown` 原有清理（`:971-983`）保留。
- **共享发现清除与 `shared_sessions`**：endpoint 变化时清 `shared_sessions` 并置 `shared_confirmed=false`（`host_source.rs:1150-1184` 区域），避免设备轮询使用旧会话映射；Sessions 成功后重填。
- **未改动越界**：`321adc4` 仅涉及 11 个文件（`app/main.mjs`、`host/host-liveness.js`、`test/host-liveness.test.mjs`、`deliverables/rune-prototype/app/src/{display,host_adapter,host_source,layout,main,ssh,startup,theme}.rs`），无 `shell/`、无脚本/配置/证据文档改动；未 push、未合 main。

---

## 4. 残余非阻塞观察（不影响通过）

- **O1 成功操作后 `host_action_error` 可能残留**：错误条现在直接渲染 `host_action_error`（`display.rs:3455-3479`），但成功路径并非都清除它——`send_command` 成功不清（`host_adapter.rs:234-250`）、内联/模态改名成功不清（`display.rs:1543-1546`、`host_adapter.rs:346-351`）、`ssh::open`/`serial` 成功不清（`ssh.rs:228-235`、`serial.rs`）；目前依赖 `apply_sessions`（`host_adapter.rs:643`）、重试（`:121`）、项目改名成功（`:494`）、溢出清理（`:953-957`）或打开会话编辑（`:369`）清除。若队列满/校验错误后用户随即成功执行下一个命令且没有新的 `Sessions` 事件，旧错误条会短暂/持续残留。建议在 `send_command` 成功与各提交成功路径清除 `host_action_error`（或统一在用户新动作入口清除）。
- **O2 `host.stopping` 到 `host.stopped` 之间仍可能有一次只读设备轮询**：`shared_confirmed` 在 `host.stopped` 事件处置 false（`host_source.rs:1282-1286`），`host.stopping` 分支（`:1271-1277`）未置 false；关机受理到停止完成之间若恰逢 `device_poll_loop` 250ms 拍，可能发一次 `devices.list`（Host 侧应拒/忽略）。影响极小；可在 `host.stopping` 同置 false。
- **O3 项目改名目标已不在列表时无提示**：`host_submit_project_rename` 找不到 `project` 时返回 false 并保留编辑（`host_adapter.rs:471-473`），未设置 `host_action_error`；属于极端并发（列表刷新导致项目消失），可接受。

---

## 5. 测试核对结果

| 套件 | 结果 | 说明 |
| --- | --- | --- |
| Rune `cargo test --offline --target-dir D:\rune-target`（两遍） | 第 1 遍 **173 passed, 0 failed, 1 ignored**；第 2 遍 **173 passed, 0 failed, 1 ignored** | 上轮 161 → 本轮 173（新增 12 个用例：main 6、layout 2、startup 1、ssh 1、host_source 2；host-liveness 侧另计）；两遍稳定无偶发 |
| Host 定向 `node --test test/host-liveness.test.mjs` | **18/18 pass** | 含新增「慢启动超过保活期…」与信号清理扩展用例 |
| 相关 Host/壳定向（`client-registry`、`host-events-snapshot`、`host-lock`、`shell-window-show`、`skylight-migration`、`storage-root-migration`、`shell-shutdown`、`shell-shutdown-window`、`shell-close-cleanup`、`host-entry`） | **160 pass / 0 fail / 5 skipped**（共 165） | 覆盖 `createMainHost`/cleanup/markRunning 相关路径 |
| 守卫 `node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs` | **37/37 pass** | — |

- 本轮未重跑全量 node：`321adc4` 的 Node 侧改动仅 `app/main.mjs`、`host/host-liveness.js` 及 `test/host-liveness.test.mjs`，上表已覆盖相关模块与信号/锁清理；Rune 侧由 cargo 全量覆盖。
- 临时输出 `/mnt/d/rune-review-r2-tmp` 已清理；未启动真实窗口、未截图、未接真机。

---

## 6. 报告与提交

- 本报告：`deliverables/rune-prototype/evidence/startup-exp/REVIEW-r2.md`（仅本文件随复核提交，docs-only）。
- 返工提交 `321adc4` 范围与实现相符（B1/B2 + N2–N11 清理与测试），基线 `ced95f6` 与工作区初始状态干净。
- 报告提交后工作树干净；未 push、未合 main。

复核人：独立复核（只读）　日期：2026-12-23
