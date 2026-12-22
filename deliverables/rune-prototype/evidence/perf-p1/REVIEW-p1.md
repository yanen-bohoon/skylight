# P1 性能优化独立复核报告（commit `1507618`，`rune-recon`）

- 复核对象：`150761861ff89eef6c0fbb964a369dbe7541153f`（基线 `605c5f3`），工作树干净。
- 复核方式：只读审阅 + 独立复跑（未改产品代码）；对照原始 spec `rune-perf-p1-rune.md`、`evidence/perf-p1/README.md`、实现提交 `git show 1507618`；并用 `git show 9f954e4:host/stream.js` 只读对照 Host P0 显示流协议。
- 复核日期：2026-12-22。

## 结论：`需返工`（阻塞问题 4 项，非阻塞 8 项）

主路径的旧实现删除、113 项 Rust 测试、37 项 JS 护栏与静态无事件零重绘均成立；但 VT 生命周期存在可复现的跨代次旧快照泄漏，VT 背压会阻塞 UI 线程，队列溢出可见性对控制队列与 SSH 会话不成立，且 P1 新增了无用状态/死代码并留下与新实现矛盾的文档声明，违反硬性清理要求。修复后建议再复核一次。

---

## A. 删除与无残留（硬性验收）

### A1. 结论：旧主链路删除成立；新增死状态/残留未清理干净（阻塞 F4）

已核对（我自行 grep，不引用实现者 grep 结果）：

- `HOST_EVENT_QUEUE`、`MAX_HOST_EVENTS_PER_POLL`、`take_host_events`、`State.host_rx`、`status_with_queue`、`sync_channel(256)`、`LogEmitter.dropped_events/dropped_lines` 与全局 `try_send`：`app/src/**`、`app/README.md`、`scripts/**`、`README.md` 中 0 命中。
- 前台 VT：`parser: vt100::Parser` / `parser.process` 在 `serial.rs`、`ssh.rs` 中 0 命中；`vt100` 仅存在于 `vt.rs` 后台线程（`vt.rs:494/529/540/541/556/635`）。
- `tx.instant()` 仅剩 `main.rs:469`（恢复显示分支），无其它无条件全量重绘调用（另 `tx.request_poll()` 同处 `main.rs:470`）；`main.rs:2128-2129` 的 `serial::poll`/`ssh::poll_worker` 返回值仅作诊断，实际脏标记走 `mark_dirty`。
- 其余 `sync_channel` 仅是有界命令/RPC 通道（`host_adapter.rs:22` 及 `host_source.rs:561/567/577/586/595`），不承载 Host 事件总线。
- `Cargo.toml` 无变更（无新依赖）；`host/**`、`test/**`、`mcp/**` 未改；工作区无 `evidence/perf-p1/**` 之外的临时产物。

但硬性要求中的「无用状态及依赖」「清理失效文档」未完成：

1. `main.rs:362` `dirty_bits` 只写不读（`mark_dirty` 写入、`poll` 清零），是死状态；`main.rs:366` `region_rev` 仅在测试 `main.rs:3440-3451` 读取，生产视图的 memo 版本全部使用数据版本（`log_revision`、`buffer.revision`、`snapshot.revision`），**并未接入 `region_rev`**，而 `evidence/perf-p1/README.md` 声称「供局部刷新 memo 版本」不准确。
2. `vt.rs:235` `VtCommand::Shutdown` 从未构造；`vt.rs:252` `VtShared.generation` 只写不读；`vt.rs:257` `dropped_stale_commands` 只写不读；`vt.rs:327-335` `is_started`/`lock_shared` 仅服务于从未被调用的 `vt.rs:487-489` `processed_commands_for_test`；`vt.rs:69` `hide_cursor` 仅测试读取。
3. `serial.rs:169` `serial::resize` 的唯一调用点是 `display.rs:7929` `serial_tools`，而该函数在基线 `605c5f3` 中就已经没有调用者（dead UI）；因此 P1 新增的尺寸切换实现实际不可达。构建告警也新增了这些项（见 C 节），与证据 `rust-test-summary.txt` 的「无新增 P1 告警」不符。
4. `event_hub.rs:42/184-196` `QueueDepth.sessions_with_backlog` 生产不使用；`host_source.rs:1503-1515` `LogEmitter` 已退化为 `EventSink.publish` 的一层薄包装（`send` 返回值也被忽略），属于可清理的冗余层。
5. `app/README.md` 的模块表/测试数仍是旧数字（如「cargo test ... 30 passed」、`main.rs 982` 等），与当前 113 测试及实际行数不一致；P1 小节称「poll 仅在脏区域/定时器/输入变化时返回重绘」，但侧栏/顶栏/状态栏仍随每次提交整树重建（`display.rs:2906-2969`，`content()` 未 memo），文档未说明仅为部分 memo。

### A2. 测试迁移：未发现「删旧不补」

- 当前 `cargo test` 独立复跑：`113 passed; 0 failed; 1 ignored`（与实现者一致）。
- 被删除的旧测试仅 4 个（diff 核实）并均有等价契约覆盖：
  - `main.rs::poll_batch_limits_host_events` → `event_hub::tests::*` 9 项（配额/预算/轮转/单事件越界）+ `main.rs::adaptive_pacing_gates_backlog_and_bounds_work_per_pump`。
  - `host_source.rs::bounded_queue_counts_overflow_events_and_lines` → `event_hub::tests::per_session_overflow_is_accounted_explicitly` + `control_events_are_bounded_and_accounted` + `main.rs::per_session_overflow_is_accounted_and_visible_in_banner`。
  - `host_source.rs::queued_append_retains_bounded_tail_and_accounts_discarded_prefix` → `event_hub::tests::log_frame_truncation_is_accounted_against_snapshot_limit`。
  - `serial.rs::vt_chunks_and_alt` → `vt::tests::parses_chunked_bytes_off_ui_thread_and_publishes_styled_runs` + `alternate_screen_cursor_and_application_mode_survive_snapshot`（外加 `ssh::tests::stream_generation_and_ownership` 保留并适配异步 worker）。
- 原有断言（多会话隔离/溢出显式/VT 状态/隐藏恢复）均仍有覆盖；但新增关键路径缺测试：VT `reset` 后旧快照泄漏、VT 背压/锁竞争、`serial::poll_worker` 的 offset/error 消费、控制队列/SSH 溢出可见性、同 session 重新订阅的计数重置均无单测（见 B）。

---

## B. 新实现正确性

### B3. EventHub（`event_hub.rs` 846 行）：主体正确，溢出可见性有缺口（阻塞 F3；非阻塞 N1/N2）

- **公平性/无饥饿**：`drain`（`event_hub.rs:395-512`）按 `rr_cursor` 轮转，单会话受 `per_session_events/lines`、总预算受 `max_total_events/lines`，大事件空批可越过总行预算一次后留待下轮（`event_hub.rs:439-444`），游标更新使预算截断时下一轮从下一会话开始；算法层面不会饿死安静会话。测试 `session_queues_are_isolated_and_fair_round_robin`、`flood_session_never_starves_other_and_drains_progressively` 覆盖；仅剩 `inner.sessions` 空队列永不回收、`SessionQueue.drops` 永不重置的长期累积（见 N1）。
- **顺序与计数**：同会话 FIFO；发布侧仅对尾部连续同代次同连接 `LogAppend` 合并（`event_hub.rs:305-332`，上限 256 行）；取出侧按 `coalesce_lines` 合并（`event_hub.rs:449-478`）；`source_events`、`lines`、`queued_lines`、`total_lines` 累加一致；测试 `publish_coalesces_tail_appends_and_bounds_memory`、`drain_merges_publish_chunks_up_to_adaptive_coalesce_limit` 验证行数精确、内存双上限。单帧 >2000 行保留尾部并计入 `dropped_lines`（`event_hub.rs:236-246`，测试通过）。
- **控制事件**：独立队列 256（`event_hub.rs:27`、`:351-365`），`drain` 优先取控制事件（`event_hub.rs:401-407`），不被日志洪泛挤占；测试覆盖上限与丢最旧。
- **溢出显式可见**：串口会话的 `drops` 经 `main.rs:478-528` `apply_queue_drops` 合并进 `host_status.queue_dropped_*`，`display.rs:2370-2374` 横幅显示「队列溢出 N 事件/M 行」，测试 `per_session_overflow_is_accounted_and_visible_in_banner`、`hidden_overflow_...` 通过。**但**：
  - 控制队列溢出（`main.rs:508-523`）只更新 `host_control_drops` 与 `PerfMetrics`（仅 `SKYLIGHT_P1_METRICS` 环境变量下写 stderr，不参与界面），没有进入任何用户可见的横幅/状态；被丢掉的可能是 `Sessions`/`Status`/`Error`/`Serial`/`Ssh` RPC 结果（`event_hub.rs:213-225` 把这些都归控制队列），其中 `Serial` 的 `Op::Raw` 回执一旦被丢，`serial.busy` 会保持 `true` 直到手动切换 VT（`serial.rs:285-289` / `serial.rs:234-271`），属于静默丢失 + 潜在卡死。
  - SSH 会话的 `Pty` 事件按 `session_id` 分队列（`event_hub.rs:222`），溢出经 `apply_queue_drops` 写入 `host_status`，但 `plan_subscriptions` 只订阅串口（`host_source.rs:1237-1242`），`host_stream_banner_state` 在 `!host_subscriptions.contains_key(active_id)` 时直接 `return None`（`display.rs:2324`），因此 SSH 终端字节溢出对用户不可见；同时 `ssh::frame` 也没有针对 EventHub 丢帧的 note。
  - 同 session id 重新订阅/重连不重置：`EventHub` 的 `SessionQueue` 永久保留（`event_hub.rs:293-299`）、UI `host_queue_drops` 在 `Subscription`/`Unsubscribed`（`host_adapter.rs:700-756`）与 `reset_buffer`/`clear_host_log`（`host_adapter.rs:269-277`、`main.rs:260-266`）都不清理，旧溢出横幅会在新订阅上继续显示且掩盖/混入新代次计数（基线 `LogEmitter` 是每订阅线程一份、重连会从 0 重新累计）。实现者已在 README §7 承认为 P2 风险，但与「按会话显式记账」的语义有偏差，建议随本次修复一并按 generation 重置。
- **锁/唤醒/有界**：`publish` 在锁外 `wake()`、`wake_pending` 合并唤醒、`clear_wake` 在 drain 前（`main.rs:1999`）逻辑正确；`poll` 在压力闸门期间 `tx.wake_at(next_pump_at)`，hidden 下仍按同一有界节奏泵送；发布侧不阻塞（`EventHub::publish` 永不阻塞）。未发现丢唤醒/忙等路径。

### B4. 局部刷新（`display.rs` 200 行、`main.rs`）：主要路径成立，边界与度量需修正（非阻塞 N3/N4）

- 脏区域/`mark_dirty`（`main.rs:441-451`）记录 `pending_dirty`；`poll` 仅在本轮或上次标记脏、定时器/鼠标/输入变化时返回 true，事件驱动不再无条件 `tx.instant()`；隐藏时 `hidden_dirty` 累积并返回 false。
- 背景会话日志只更新 `buffer.revision` 且仅当该会话在分栏时标 `region::SPLIT`（`host_adapter.rs:546-565`），测试 `host_event_hub_fair_and_background_updates_do_not_redraw_active_log` 断言活动 `log_revision` 不变、返回 false；分栏测试断言只推进 SPLIT。
- memo key 核对：
  - `log_viewport`（`display.rs:3968-3996`）包含 `log_revision/visible/total_rows/wrap/hex/parse/timestamps/levels/pin_bottom/log_selected/dark/search_term/auto_scroll/follow_suspended/host_mode`，与 `log_viewport_inner` 实际读取（`display.rs:3998-4373`，闭包内状态按调用时读取）一致；`copy_snapshot` 随 `log_revision` 失效；`paused/pending_count` 会同时递增 `log_revision`（`log_model.rs:174-230`、`display.rs:3681/3698`）。
  - `split_pane`（`display.rs:3009-3021`）key 为 `(buffer.revision+1, line_count, is_ssh, dark)`，`split_pane_inner` 只渲染缓冲行与 SSH 空态文案，key 足够；缺 buffer 用 0 区分。
  - `serial_vt_pane`（`display.rs:3812-3823`）key 含 `screen.revision/rows/cols/alternate_screen/dark/vt`；`ssh_terminal` 网格（`display.rs:8484-8493`）key 含 `generation/screen.revision/rows/cols/dark`；VT 快照每次后台重建都会递增全局 revision（`vt.rs:28/186`），光标/内容变化都会换 key。
- 问题：
  - 侧栏/顶栏/状态条/tabs 仍随每次提交整树重建（`content()` 与 `view()` 未 memo，`display.rs:2860-2969`），`region_rev` 未接入；「只重算脏区域」目前只覆盖日志/分栏/两个终端网格，侧栏/顶栏未完成（实现者在 README §7.3 记为 P2；不阻塞，但文档不应宣称已全部完成）。
  - 错误横幅/状态条未做 memo，但只要有 `pending_dirty` 就会重建，未发现漏标导致的陈旧显示；需注意 `poll` 中 `changed` 仍由各分支显式置位，因此即使漏标 dirty 也不会漏 redraw（只是失去局部性）。`apply_host_event` 所有变体均已检查并标了对应区域（`host_adapter.rs:684-906`），未发现可见状态漏标。
  - 运行证据 `runtime-host-headless.log` 的 `renders=183/240` 不是「事件才脏」的证据：`HostEvent::ProjectsList` 响应每次把 `host_projects_requested=false`（`host_adapter.rs:839`，基线已有）并在 `poll` 中立刻再次下发 `ProjectsList`（`main.rs:2070-2074`），控制事件每帧进入并标脏（`host_adapter.rs:852`），导致空闲时也几乎每帧重绘；这是基线遗留的回环，P1 证据把它当作局部刷新指标不准确（静态 `log-2000` 的 `renders=0` 才是有效证据）。

### B5. VT 离前台（`vt.rs` 790 行、`serial.rs`、`ssh.rs`）：存在阻塞问题 F1、F2

- 结构：每面板懒启动 `VtWorker`（`vt.rs:295-325`、`492-600`）后台线程，有界队列 128 命令 + 512 KiB 字节（`vt.rs:20-22`、`420-448`），`Reset/Snapshot/Resize` 带 generation 顺序执行，UI 只消费不可变 `VtSnapshot`（预分组 `VtRun`）。串口 raw 轮询仍 150ms 一页、offset 由 `poll_worker` 校验后才推进（`serial.rs:234-271`、`292-309`）；SSH PTY 字节/屏幕/resize 投递给后台（`ssh.rs:289-338`）。前台无 base64 解码/vt100 解析；错误路径有显式 `host_action_error`/note，未发现静默吞错。
- **阻塞 F1：跨代次/重置后的旧快照泄漏（错误屏幕内容）**。`VtWorker::reset` 清队列/`outcomes`/字节计数，但**不清 `inner.snapshot`、不推进空快照 revision**（`vt.rs:338-357`）。UI 在 `ssh::sync`（`ssh.rs:146-147`）与 `serial::reset_vt`/`sync_draft`（`serial.rs:150-155`、`218-219`）把 `screen` 设为 `VtSnapshot::blank(..)`，而 `blank` 的 revision 恒为 0（`vt.rs:76-99`）。`poll` 在 `ssh::sync` 后同一轮就调用 `ssh::poll_worker`（`main.rs:2110-2129`），`take_new_snapshot(screen.revision=0)` 会把 worker 里上一代次的旧快照（revision≥1）取回（`vt.rs:451-460`、`ssh.rs:361-368`、`serial.rs:236-247`）；若 worker 正忙，旧屏幕（可能来自另一个 SSH/串口会话）会持续显示到 worker 处理完 `Reset` 产生新的空快照为止。`screen_snapshot`（`ssh.rs:316-324`）与 `serial::resize`（`serial.rs:174-176`）同样用 blank rev0 + 旧 worker 快照，必然触发短暂的旧内容重现。现有 SSH 测试从 `blank` rev0 初始状态启动，未覆盖「已有快照后再 reset」，因此测试全绿。违反 P1 #3「切换会话、重连后 VT 状态保持一致」与不显示旧画面要求。
- **阻塞 F2：VT 背压与锁把解析成本带回 UI 线程**。`vt_worker_loop` 在解析批处理期间**始终持有 `MutexGuard`**（`vt.rs:497-599`：取批、`parser.process`、`snapshot_from_screen` 全部在 `inner` 锁内，直到 `drop(inner)` 才释放）；`snapshot_from_screen` 每行对每个单元格多次调用 `style_at`（`vt.rs:136-182`），大尺寸（SSH rows/cols 可到 1000）或 512 KiB 输入会长时间持锁。与此同时：
  - UI 每次 `poll` 的 `serial::poll_worker`/`ssh::poll_worker` 调 `take_new_snapshot`（`vt.rs:451-455`）做无超时 `lock.lock()`，会被后台解析阻塞；
  - UI 在 `apply_host_event` 里调用 `ssh::frame`（`ssh.rs:289-338`）执行 `send_bytes`/`screen_snapshot`/`resize`，走 `push_blocking`（`vt.rs:420-448`），队列满时在 UI 线程上 `wait_timeout(5s)`，超时返回 false 才报错，之后同一帧/后续帧仍可能继续阻塞；串口 `serial::resize` 同样走该路径（`serial.rs:172-175`）。SSH 高频输出或大屏快照下，UI 线程可被阻塞数十毫秒到 5 秒（且锁等待不受 5 秒上限约束），另一栏/输入/滚动都无法流畅更新，直接违背 P1 #3「VT 解析移出前台，前台只消费解析好的快照」和双栏刷屏「另一栏流畅」目标。现有测试只在 `wait_idle_for_test` 后取快照，不覆盖背压/锁竞争。
  - 另有细节：`serial::resize` 成功时 `s.serial.note.clear()`（`serial.rs:177`）会丢失「归档缺失 N B」提示，属非阻塞回归（N5）；`serial::poll_worker` 即使 `vt` 为 None 也把快照写回 `screen`（`serial.rs:236-247`），会加剧 F1 的旧内容污染（N6）。

### B6. 自适应合帧/降频：成立（非阻塞 N7）

- `adaptive_limits`（`event_hub.rs:76-127`）按队列深度/行数/到达率/上一帧 `apply_ms` 分 Low/Medium/High：Low 即时、每会话 16 事件/512 行；Medium 30Hz；High 50ms、72 总事件/1536 行/每会话 12/384、合并 1024；预算严格有界，单大事件仅允许空批越界一次（`event_hub.rs:439-444`）。
- `poll` 在 High/Medium 且未到 `next_pump_at` 时仅计数 + `wake_at` 闸门（`main.rs:1986-1993`），到达后继续泵送（`main.rs:2058-2061`）；`next_pump_at` 仅在 `has_remaining` 时设置，低负载无额外延迟。测试 `adaptive_policy_scales_with_pressure`、`adaptive_pacing_gates_backlog_and_bounds_work_per_pump` 覆盖。
- 注意：`refresh_interval` 为 `1/60` 下限（`main.rs:2059`），所以 Low 档仍有 >16 事件的单会话需要下一帧（~16.7ms）才继续，属可接受延迟；真实 release 帧率收益仍未被测量（实现者已列未验证）。`arrival_rate` 用实际 `now - last_drain_at` 且最小 0.001，紧邻两次 poll（同一时间戳）会产生虚高瞬时速率并触发短暂 Medium/High，建议后续做平滑下限/N8。

### B7. 隐藏/最小化：状态机成立，真实 OS 事件未验证（非阻塞 N9）

- Rune 的 `on_visibility` 语义（`rune-host/src/app/hooks.rs:71-77`、`window/state/sight.rs:1-11`、`tx/window.rs:645-659`）：覆盖隐藏、最小化，以及系统报告的整窗遮挡；失焦不会误触发（`on_focus` 独立）；`Tx::window_visible()` 在 `poll` 中兜底同步（`main.rs:1902-1905`）。Rune 本身对不可见窗口不绘制，`poll`/定时器/输入仍通过 `hidden_wake` 运行（`rune-runtime/src/runtime/frame/hidden.rs:1-70`），因此 `poll` 返回 false 的语义正确。
- 隐藏时 `poll` 仍应用 EventHub 事件（`hidden_events_applied` 计数）、继续 `serial::poll`/VT worker 消费与归档/网络线程；不调用 `tx` 请求重绘、不返回 true、不执行 `pending_bottom` 滚动（`main.rs:2175-2182`）。恢复时 `set_window_visible(true)` 标 `ALL`、`next_pump_at=0`、一次 `tx.instant()+request_poll()`（`main.rs:456-475`）；隐藏期间溢出经 `apply_queue_drops` 进入 `host_status`，恢复后横幅可见（测试 `hidden_window_pauses_redraw_keeps_applying_and_resyncs_on_show`、`hidden_overflow_is_accounted_and_reported_after_show`）。
- 未覆盖：真实 Windows 最小化/遮挡的 OS 回调时序、真实窗口下隐藏期间是否仍空转 `textures/redraw`（按 Rune 文档不应绘制，但未实测）；隐藏时 `serial::poll` 的 150ms `wake_at` 是否在真实 Windows 隐藏窗口持续触发未实测（Rune hidden timer 文档支持）；建议补充一项隔离窗口脚本（最小化→收事件→恢复）或至少用 Rune hidden_wake 单测驱动一次。未见隐藏时忙等/CPU 自旋代码（gate 有 `wake_at`，无事件不循环）。

### B8. 回归风险与文档：主界面文本/样式未改；发现 F2/N5 与非阻塞文档问题

- 逐文件 diff 审阅：`display.rs` 的 200 行改动集中在 `split_pane`/`log_area`/`log_viewport`/`serial_vt_pane`/`ssh_terminal` 的 memo 包装与 `vt_row` 改读 `VtSnapshot`（`vt_color` 映射保持不变），未见文案/布局/样式改动；`main.rs` 680 行为新状态、dirty、可见性与 poll 改造及测试；`serial.rs`/`ssh.rs` 为 VT worker 接入；`host_adapter.rs`/`host_source.rs` 为事件路由/记账。SSH/烧录/历史/Debug/项目对话框/新建卡/主题/快捷键路径未见行为文案变更（新增 `mark_dirty` 不影响呈现；仅 N5 清空 note 与 F1 旧屏幕属行为回归）。
- 证据 README / `app/README.md`：`app/README.md` P1 小节与证据 README 的「无新增 P1 告警」不成立（见 C）；模块表旧数字/`event_hub.rs —`/`region_rev 供 memo` 说法需修正；证据索引行已更新且 `evidence/perf-p1/` 文件齐全，无其它残留产物。

### B9. 与 Host P0（`9f954e4`）合并后的协议兼容：兼容，缺口计算正确（附注）

- Host P0 `stream.js` 在计数帧（`data`/`snapshot`/`stats`）附带累计 `streamSeq`/`streamLines`/`streamDroppedFrames`/`streamDroppedLines`（`9f954e4:host/stream.js:240-254`、`:459-486`）；合并 data 帧保留所有剩余行，`streamSeq/streamLines` 取最后一个合并 entry 的值（`last.seq/last.linesTotal`），而 `streamLines` 统计的是**已提供（发送+裁剪）**的行数；裁剪行计入 `streamLedger.dropped` 并经 `streamDroppedLines` 带出（`:330-366`、`:425-486`）。
- Rune `StreamTracker`（`host_source.rs:1357-1379`、`:1453-1491`）只依赖 `streamLines` 与 `streamDroppedLines`：`snapshot` 重置基线 `received_data_lines = streamLines`（不把快照行计入新行），后续 `data` 累加 `rows.len()`，当 `streamLines > received_data_lines` 时差值计入 `gap_lines`，`streamDroppedLines` 取 max 进 `server_dropped_lines`；`stats` 也走 `apply_stream_accounting`，因此即使 Host 裁剪后只剩控制/统计帧也能在一个统计周期内显式带出缺口。合并/裁剪后行数差 = 被裁剪行数，不会重复计算（合并帧行数=各 entry 剩余行之和；`streamLines`=最后 entry 的总提供行数）；`max 2000` 帧行数上限与 Rune `MAX_SNAPSHOT_LINES=2000` 对齐。
- Rune 未解析 `streamSeq`/`streamDroppedFrames`（基线也未用），因此 Host 仅丢弃控制帧（不计行）时 Rune 不会显示「丢帧」，只通过 `streamDroppedLines`/`gap_lines` 覆盖丢行；`gap_lines`/横幅「缺口 N 行」「服务端丢行 N」在合并后仍正确显示，未发现误报/漏报行的协议冲突。若 P2 要求显示控制帧丢弃，需要另加字段消费（不属于 P1 兼容阻塞）。
- 附注：P1 自身的 SessionQueue 溢出与 Host 的 streamDroppedLines 是两套独立口径；串口横幅同时展示二者（「队列溢出 …」「服务端丢行 …」），不冲突，但控制队列/SSH 的可见性缺口见 F3。

---

## C. 复跑验证（独立执行，不引用实现者结论）

环境：WSL 调用 Windows `cargo.exe`（`PATH=/mnt/c/Users/Administrator/.cargo/bin:$PATH`），显式 `--target-dir 'D:\rune-target'`；运行 Windows exe 时环境通过 `WSLENV=...` 传递（直接 Linux env 不会传给 Windows 进程）。

| 项目 | 命令 | 结果 |
|---|---|---|
| Rust 测试 | `cargo.exe test --offline --target-dir 'D:\rune-target'`（app 目录） | exit 0；`test result: ok. 113 passed; 0 failed; 1 ignored`（ignored 为既有的 live Host 只读测试） |
| Rust 构建 | `cargo.exe build --offline --target-dir 'D:\rune-target'` | exit 0；52 warnings。**含 P1 新增 dead_code 告警**：`vt.rs:69 hide_cursor`、`vt.rs:235 VtCommand::Shutdown`、`vt.rs:327 is_started/lock_shared`、`serial.rs:169 resize`（与证据「无新增 P1 告警」不符）；未跑 release（任务允许，debug 用例已覆盖运行路径） |
| JS 护栏 | `node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs` | 37 tests / 37 pass / 0 fail（与证据一致） |
| 静态场景 | `WSLENV=SKYLIGHT_P1_METRICS SKYLIGHT_P1_METRICS=1 rune-skylight-prototype.exe --scene log-2000 --frames 60 --size 1280x820 --scale 1 --trace ...` | exit 0；两次采样均 `renders=0 drains=0 events=0 queue_drops=0/0`，与 `runtime-static-headless.log` 一致；无 idle-poll 告警 |
| 隔离 fake Host | 启动 `b2-fake-host.mjs --home D:\rune-p1-review\host-home --instance review2`（Windows node.exe，独立临时 home），`SKYLIGHT_SOURCE=host SKYLIGHT_HOME=... SKYLIGHT_INSTANCE=review2 SKYLIGHT_P1_METRICS=1` 运行 `rune-skylight-prototype.exe --frames 240 --size 1280x820 --scale 1 --trace ...` | exit 0；输出 `P1_METRICS`：`drains=1→184`、`events=14→251`、`lines=55→108`、`gated=0`、`hides/shows=0`、`backlog_max=14/55`、`pressure=Low`、`renders=0→183`、`queue_drops=0/0`、`arrival_s≈71–100`。与 `runtime-host-headless.log` 结构/计数路径一致；首次事件行数 14/55 vs 证据 14/67 是 fake Host 启动后累计 tick 时序差异（静态与路径一致，非实现差异）。运行后按精确 PID `taskkill /PID <fake pid> /F` 并删除临时目录；未截屏、未动桌面宿主。 |

复跑时另观察到 `runtime-host` 的 `renders` 几乎每帧增长，根因见 B4 的既有 `ProjectsList` 请求回环（`host_adapter.rs:839` + `main.rs:2070-2074`）；这也会让 `P1_METRICS renders` 不能作为局部刷新效率的干净度量，建议修复该回环或在使用说明中扣除该噪声。

---

## D. 需返工问题清单

### 阻塞（必须修复后再验收）

**F1（VT 旧快照泄漏/跨会话画面）**
- 位置：`vt.rs:338-357`（reset 不清 snapshot）、`vt.rs:76-99`（blank revision 恒 0）、`vt.rs:451-460`、`ssh.rs:146-147, 316-324, 361-368`、`serial.rs:150-155, 174-176, 236-247`、`main.rs:2110-2129`。
- 触发：已有任意 VT 输出（worker snapshot revision≥1）后切换会话、重连、`ssh::sync`、SSH `screen` 回放、串口 VT 开关/尺寸切换。`poll_worker` 会先取回旧代次快照（上一个会话/上一个屏幕），在 worker 处理 `Reset` 前渲染错误内容（可能是另一会话的敏感输出）；若 worker 正忙则旧画面持续时间更长。
- 违反：P1 #3「输入、轮询与 VT 状态在 resize、切换会话、重连后保持一致」；「恢复后不出现旧画面」；用户可见正确性。
- 最小修复方向：`reset` 用新的 revision 发布空/新代次快照（或清空 snapshot 并让 `take_new_snapshot` 按 generation 校验）；`VtSnapshot` 增加 generation 字段并在 UI 侧拒绝旧代次快照；`blank` 不要复用 revision 0 作为跨代次哨兵；为「已有快照后 reset」补单测（SSH 与串口各一）。同时修正 `serial::poll_worker` 在 vt 未激活时也覆盖 screen 的行为。

**F2（VT 背压/锁阻塞 UI 线程）**
- 位置：`vt.rs:497-599`（解析/快照构建全程持锁）、`vt.rs:451-455`（take_new_snapshot 无超时锁）、`vt.rs:420-448`（push_blocking UI 线程 5s 等待）、`ssh.rs:289-338`、`serial.rs:172-180`。
- 触发：SSH 高频 PTY 字节流或大尺寸 `screen`/resize 使 worker 队列接近上限/解析耗时长；`apply_host_event` 在 UI 线程调用 `send_bytes`/`screen_snapshot`/`resize` 阻塞最多 5s，且每次 `poll` 的 `take_new_snapshot` 可能被持锁解析拖住（无上限）；单帧工作不再是 UI 有界。
- 违反：P1 #3「VT 解析移出前台…前台只消费已解析好的屏幕/行快照并绘制」；P1 #1/#4 单轮 UI 工作量有界；双栏一侧刷屏另一栏流畅更新。
- 最小修复方向：`vt_worker_loop` 在锁内仅弹出 batch/追加结果，解析与 `snapshot_from_screen` 在锁外执行后再短锁发布；UI 投递改为非阻塞（队列满时显式失败/丢弃并记明确状态或由 Host 线程投递，避免在 UI 线程等待 5s）；`take_new_snapshot` 保持短锁；补背压/大输入回归测试（验证 poll 耗时有界、显式错误状态）。另移除 `Shutdown` 等死代码见 F4。

**F3（队列溢出可见性不完整：控制队列与 SSH 会话）**
- 位置：`main.rs:508-523`（`host_control_drops` 只进内部/指标，无 UI 出口）、`event_hub.rs:213-225`（控制事件含 `Sessions/Status/Error/Serial/Ssh`）、`display.rs:2312-2374`（横幅只读 `host_status.queue_dropped_*` 且 `2324` 对非订阅会话直接返回 None）、`host_source.rs:1237-1242`（仅串口进 `host_subscriptions`）、`event_hub.rs:222`（`Pty` 按会话出队）。
- 触发：控制事件突发超过 256（含 `Serial` raw 回执、`Sessions/Error` 等）或 SSH PTY 会话队列超过 256（`Pty` 帧被丢，SSH 不在 `host_subscriptions`，横幅直接隐藏）；`Serial Op::Raw` 回执丢失还会使 `serial.busy` 永久为 true（`serial.rs:285-289` 不再发下一 Raw），只能手动重建 VT。
- 违反：spec #1「队列溢出必须按会话显式记账并让用户可见…不得静默丢」；硬性验收「保留必要异常处理与数据保护」。
- 最小修复方向：把控制队列溢出累积值（至少事件数）合并进可见状态/横幅或状态条，并在丢 `Serial` raw 响应时复位 `serial.busy`/报显式错误；对 SSH 会话的 SessionQueue 溢出在 SSH 终端 note/状态条显示（不能依赖串口 `host_subscriptions` 判断）；为这两条路径补可见性测试。

**F4（硬性清理未完成：新增无用状态/死代码 + 文档与证据失真）**
- 位置：`main.rs:362/366/445-451/2187`（`dirty_bits` 写而不读；`region_rev` 仅测试读取，未接入任何 memo）、`vt.rs:69/235/252/257/327-335/487-489`、`event_hub.rs:42/184-196`；`serial.rs:169`（唯一调用者 `display.rs:7929 serial_tools` 本身是基线遗留 dead 函数）；`host_source.rs:1503-1515`（薄 `LogEmitter` 包装）；`evidence/perf-p1/README.md` §1.2/§4/app/README.md（称 `region_rev` 供 memo、称无新增 P1 告警、旧测试数/行数）。
- 违反：硬性验收「彻底删除…冗余兼容层…无用状态及依赖」「清理失效配置和文档」；实测构建新增 P1 dead_code 告警。
- 最小修复方向：删除 `dirty_bits`/把 `region_rev` 接入 memo 或删除并改文档；删除未构造的 `Shutdown`、未读的 `generation/dropped_stale_commands/processed_commands/processed_commands_for_test/is_started/lock_shared`、未用的 `hide_cursor`（或将其用于渲染/仅测试保留并注明）；清理 `serial_tools` 与不可达 `serial::resize`（或恢复可达入口）；简化 `LogEmitter`；更新 README 与证据告警声明。

### 非阻塞（建议随返工或 P2 处理）

- **N1 溢出计数不按订阅代次重置**（`event_hub.rs:155-171`、`host_adapter.rs:269-277/700-756`、`main.rs:478-528`）：重连/重新订阅同 id 会继续显示旧溢出计数（基线按订阅线程从 0 计），且旧 `SessionQueue` 事件会占用新代次队列预算；建议在 `Subscription` 新 generation/`Unsubscribed` 时清理该会话 drops 与旧代次队列，并补测试。
- **N2 EventHub 长期持有空 SessionQueue**（`event_hub.rs:173-198, 293-299`）：会话 id 很久不回收，`drain/depth` 每次 O(总会话数)；建议空队列+无 drops 时移除并处理游标。
- **N3 侧栏/顶栏/状态条未 memo**（`display.rs:2860-2969`）：P1「只重算/重绘脏区域」只覆盖日志/分栏/VT/SSH 网格；`region_rev` 未使用；实现者已列为 P2，但应在交付说明中明确为未完成边界。
- **N4 `ProjectsList` 回环污染运行指标**（`host_adapter.rs:839/852`、`main.rs:2070-2074`）：基线遗留，每轮 poll 反复请求并标脏，使 `renders≈每帧`；建议修复回环并仅在项目列表变化时标脏，重取一份干净的 host runtime 指标。
- **N5 `serial::resize` 清空 `note`**（`serial.rs:177`）：丢失「归档缺失 N B」提示；resize 不应清 note。
- **N6 `serial::poll_worker` 在 `vt=None` 时也写回旧快照**（`serial.rs:236-247`）：即使不在 VT 视图也覆盖 `screen`，切回时配合 F1 显示旧内容；仅在 active 或 generation 匹配时更新 screen。
- **N7 自适应到达率短窗口尖峰**（`main.rs:2007-2018`）：`elapsed.max(0.001)` 在邻帧 poll 时会把 1 个事件算成 1000/s，可能短暂进入 High/Medium；建议用更长窗口/下限（如 1/60s）并补充隐藏期间压力行为测试。
- **N8 测试缺口**：补充 F1（已有快照后 reset）、F2（背压/锁有界）、`serial::poll_worker` offset/error 消费、F3（控制/SSH 溢出可见性）、N1（重连重置）、`serial::resize` 可达性回归；现有测试未做真实窗口最小化/遮挡实测（仅单测状态机）。
- **N9 未验证边界（如实记录）**：真实 Windows 最小化/整窗遮挡 OS 回调、真实串口/SSH、真实 release 性能收益、Host P0 合并后联合运行的双进程契约未在本次实测；Host P0 协议静态对照为兼容（见 B9）。

### 关键证据索引

- 旧逻辑删除：`grep -rnE "HOST_EVENT_QUEUE|MAX_HOST_EVENTS_PER_POLL|take_host_events|host_rx|status_with_queue|sync_channel\(256\)" deliverables/rune-prototype/app/src deliverables/rune-prototype/app/README.md scripts README.md` → 0；`grep -rn "tx.instant()" app/src` → 仅 `main.rs:469`；`grep -rnE "vt100::Parser|parser\.process" app/src` → 仅 `vt.rs`。
- 复跑测试：Rust `113 passed / 0 failed / 1 ignored`；JS `37/37`；debug build exit 0（52 warnings，含 P1 新增 `vt.rs:69/235/327`、`serial.rs:169`）；静态 headless `renders=0`；隔离 fake Host headless `drains 1→184`、`renders 0→183`、`queue_drops=0/0`、`pressure=Low`（路径匹配证据，行数首值 14/55 为 fake Host 时序差异）。
