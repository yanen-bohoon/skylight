# P1 返工复核（r2）

- 复核对象：`0199967`（基于 `2414b00`，`REVIEW-p1.md` 未被修改；`rune-recon` 工作树复核前干净）
- 复核基线：`2414b00`（P1 独立复核报告，需返工）及原始验收 spec
- 结论：**需返工**（阻塞问题 **2** 项；另列非阻塞残余与测试缺口）

> 复核方式：只读审阅 `0199967` 的全部源码/测试/证据差异，独立执行 grep、`cargo test`、`cargo build`、JS 护栏、隔离静态 headless 与隔离 fake Host headless；未修改工作树，未截图。

---

## 1. 重点 ①：F1 代次/revision/reset/SSH screen 回放

### 已确认修复的部分

- `VtSnapshot` 已带 `generation`（`vt.rs:68-78`）；`blank()` 通过 `NEXT_SNAPSHOT_REVISION.fetch_add(1)` 生成全局唯一 revision（`vt.rs:81-103`），不再使用 revision 0 作为跨代次哨兵；`snapshot_from_screen` 也在构建完成后分配新 revision（`vt.rs:190-191`）。
- `VtWorker::reset` 同步清空旧队列/旧 outcomes、更新 `inner.generation`，并用新 generation/新 revision 发布空快照（`vt.rs:336-350`）；`vt_worker_loop` 发布前校验 `inner.generation == current_generation`，不匹配时丢弃旧批次快照与 outcomes（`vt.rs:621-636`）。
- `take_new_snapshot(seen_revision, expected_generation)` 同时检查 generation 与 revision（`vt.rs:428-447`）。
- 串口 `reset_vt` / `sync_draft` 递增 `vt_generation` 并置新代次空白（`serial.rs:155-166`、`207-216`）；`poll_worker` 仅在 `s.serial.vt.is_some()` 时取快照，outcome 再次校验 session/generation/offset（`serial.rs:227-273`）。
- SSH `sync` 递增 generation 并 reset worker/screen（`ssh.rs:124-160`）；`poll_worker` 仅在 `ssh.id.is_some()` 时取快照并校验 generation（`ssh.rs:378-394`）。
- 相关测试确实覆盖了核心代次门控：`vt::reset_message_and_generation_gate_drop_stale_bytes` 明确校验旧 generation 取不到新快照、`reset_during_background_parse_never_republishes_old_generation` 用 `parse_delay` 覆盖后台解析期间 reset、`serial::reset_switch_and_inactive_poll_never_show_stale_screen`、`ssh::reset_reconnect_and_screen_replay_never_show_old_content`、`ssh::poll_worker_ignores_stale_generation_snapshot` 均能在旧实现（blank revision 0 / reset 不清 worker 快照 / 无 generation 过滤）下转红；**但** `ssh::poll_worker_ignores_stale_generation_snapshot` 单独隔离 generation 谓词的能力较弱（它构造的 blank(2) 拥有比旧快照更大的全局 revision，即使删掉 generation 检查也仍会靠 revision 通过，见第 8 节）。

### 阻塞 R-F1：SSH `screen` 回放没有使用新代次，仍存在同代次在途旧快照覆盖新空白屏的竞态

- 位置：`ssh.rs:319-351`（`screen` 回放分支只做 `p.vt_worker.screen_snapshot(generation, ...)` 与 `p.screen = Arc::new(VtSnapshot::blank(generation, rows, cols))`，**没有推进 `p.generation`，也没有为回放建立新的 VT epoch/清空旧命令**）；`vt.rs:134-200`/`vt.rs:620-630`（快照 revision 在构建完成时分配，worker 仅比较 generation，不拒绝同代次在途旧解析）；`ssh.rs:378-394`（UI 接受任意 `generation` 相同且 `revision > seen` 的快照）。
- 触发序列（真实且不需要异常输入）：
  1. 当前 SSH generation = G，worker 已经在锁外处理一批旧的 `Bytes(G, old)`（或大尺寸回放/长解析，耗时 >一帧）。
  2. UI 在同一代次 G 收到 Host `type:"screen"` 回放：`screen_snapshot(G, rows, cols, replay)` 入队（排在旧批次之后），`ssh::frame` 立即把 `p.screen` 置为 `blank(G, ...)`，其 revision 为 `R_blank`。
  3. worker 完成第 1 步旧批次，调用 `snapshot_from_screen(..., G)`，因函数在构建结束才 `fetch_add`，得到 `R_old > R_blank`；发布时 `inner.generation == current_generation == G`，`accepted == true`，写入旧屏幕快照。
  4. 下一次 `ssh::poll_worker` 以 `(seen=R_blank, expected_generation=G)` 恰好接受 `R_old`，旧内容重新覆盖刚清空的屏幕，直到 worker 处理排在其后的 `Snapshot` 命令、生成 `R_replay > R_old` 才恢复。
- 影响：违反硬性验收/F1「SSH screen 回放使用新代次」「回放先清空、旧画面不得泄漏」；用户在网络重同步/缺口恢复时可看到一次或数帧旧屏幕内容（若旧批次解析较慢，窗口更长）。
- 证据/文档不一致：`evidence/perf-p1/README.md` §9 行 195 声称「SSH screen 回放先置新代次空白」，但实现仅使用当前 generation 创建 blank，没有新代次；§1.1 行 39 的描述「用当前代次新空白快照替换」反而更接近实际，暴露了该处修复没有真正完成。
- 现有测试为何没捕获：`ssh::tests::reset_reconnect_and_screen_replay_never_show_old_content`（`ssh.rs:547-594`）在回放前 worker 已空闲，且回放后只做了一次立即 `poll_worker` 再 `wait_idle`，没有构造「回放时 worker 正在处理旧批次」的状态；即使 worker 空闲，上述同代次竞态也需要在回放后旧快照先于 replay snapshot 完成才出现，测试的时序恰好避开了它。
- 最小修复方向：把「Host PTY 流代次」与「VT 屏幕 epoch」分开（例如给 `ssh::Panel` 增加独立 `vt_generation`/epoch，`screen` 回放推进该 epoch 并 reset worker；`Frame::Bytes`/`resize` 使用当前 VT epoch，而 `frame()` 的 Host 所有权过滤继续用 Host generation），或在 worker 增加回放 barrier，使回放开始前已开始构建的所有同代次快照一律被拒绝/作废；补「worker 正处理旧 Bytes 时收到 screen 回放」的确定性测试（复用 `set_parse_delay_for_test`/`wait_busy_for_test`），断言任何一次 `poll_worker` 都不得看到旧内容。

### 阻塞 R-F2：串口迟到 Raw 回执无代次/请求身份校验，reset 后同 offset(0) 旧回执可进入新代次并写入旧页

- 位置：`serial.rs:339-363`（`receive` 仅检查 `s.serial.vt.as_ref() == Some(&id)` 与 `s.serial.offset == offset`；`Op::Raw(offset)` 本身不携带 generation/请求序号）；`serial.rs:155-166`（`reset_vt` 递增 `vt_generation` 并把 `offset` 重置为 0）；`vt.rs:586-617`/`vt.rs:653-695`（worker 只按传入 generation 解析，不校验该 Raw 结果属于当前已发出的请求）。
- 触发序列：
  1. 串口 VT 激活、generation = g1、offset = 0，发出 `Op::Raw(0)` 且 Host 回执仍在途（本地 Host 慢或用户快速操作）。
  2. 用户关闭再打开 VT（或 `sync_draft` 切换后重新打开同一串口），`reset_vt` 把 `vt_generation` 推进到 g2、`offset = 0`、`busy = false`、屏幕置空。
  3. 旧 `Op::Raw(0)` 回执到达 `receive`：id 与 offset 都为 0，条件通过；`send_serial_raw` 使用**新** `s.serial.vt_generation = g2` 把旧页交给后台；`s.serial.busy = true`、`busy_since = s.now`（`serial.rs:350-362`）。
  4. worker 在 g2 下把旧页字节 `parser.process` 并发布 g2 快照；`poll_worker` 以 g2/offset=0 接受 outcome，推进 offset 并清 busy。旧内容进入了新代次，且当前没有任何属于 g2 的实际 Raw 请求。
- 影响：F1 要求的跨代次隔离没有覆盖 Raw RPC 回执路径；同时「迟到回执不误清/不误改当前 busy」只覆盖了 offset 不同的迟到回执，同 offset=0 的旧回执仍会改写新代次的 busy/offset/屏幕；无对应测试（`serial::raw_timeout...` 只验证超时重试，`vt::duplicate_serial_raw_page...` 只验证 worker 重复页，不会覆盖 UI 的 reset 后旧回执注入）。
- 最小修复方向：给 `Op::Raw` 增加请求 token/代次（随 HostCommand 传递，Host 回执按同一 op 回传，`receive` 校验 generation + 请求序号；或在 `Panel` 保存当前 in-flight token 并在 generation 变化时失效），并对 `busy`/`offset` 只接受当前 token 的回执；补「reset 后旧 `Op::Raw(0)` 迟到」测试，断言不写新屏幕、不改新代次 busy/offset。

### 其余 F1 观察

- 串口 `poll_worker` 的写回条件已从「总是写」改为仅 `vt.is_some()` + generation 匹配（`serial.rs:229-243`），但未检查 `s.serial.vt == target(s)`；`serial::poll` 随后在 `281-288` 发现 target 不一致会关闭 vt 并标脏，最终状态不会保留旧屏幕，且 test 覆盖 vt=None 路径；按现有调用顺序不构成阻塞，但建议将「active」定义为 `serial::target(s) == vt` 以与注释一致。
- SSH `poll_worker` 的 `s.ssh.id.is_some()` 是当前 active 判定的替代；当 `Frame::Offline` 后 id 仍在，worker 仍可能把离线前快照写回（是否期望保留最后屏幕未说明），不单独列为阻塞。

---

## 2. 重点 ②：F2 后台 VT 非阻塞/短锁/队列满错误与恢复

### 已确认成立

- `vt_worker_loop` 只在锁内弹出 batch / 追加 snapshot+outcomes / 读 delay，`parser.process` 与 `snapshot_from_screen` 都在锁外（`vt.rs:514-536`、`538-620`、`621-649`）；reset 在锁内发布 blank，但只构造固定 24×80 的 blank（`vt.rs:339-345`），不构成长时间持锁。
- `try_push`（`vt.rs:403-424`）对命令数 128 和字节数 512 KiB 双上限非阻塞拒绝，队列满/关闭返回 `false`；`send_bytes`/`screen_snapshot`/`resize`/`send_serial_raw` 全部走 `try_push`，无 `push_blocking`/5 秒 `wait_timeout` 生产路径（`grep` 复核无命中；`wait_busy_for_test`/`wait_idle_for_test` 仅 `#[cfg(test)]`）。
- `take_new_snapshot` 与 `take_outcomes` 使用 `try_lock`，`WouldBlock` 时返回 `None`/`Vec::new()` 且不消费状态（`vt.rs:428-461`）；下一次 poll 或 worker waker 会重试，不会丢失 outcomes（outcomes 仅在成功取得锁时 `drain`）。
- 队列满/恢复路径：
  - SSH `Frame::Bytes` 失败置 `connected=false` + note；`type:"screen"` 成功入队时恢复 connected/清 note；`resize` 失败置 note（`ssh.rs:299-356`）。
  - 串口 `receive` 的 `send_serial_raw` 失败置显式 note/error、清 busy 并重试（`serial.rs:347-359`）；`serial::poll` 队列满发送失败也保留显式 note 并重试（`300-308`）。
- 测试：`vt::parses_chunked_bytes_off_ui_thread_and_publishes_styled_runs`、`alternate_screen...`、`reset_message...`、`reset_during...`、`serial_raw...`、`duplicate_serial_raw_page...`、`ui_poll_and_enqueue_never_wait_for_background_parse_and_queue_rejects_explicitly`（用 `parse_delay` 120ms、队列满拒绝、<80ms 有界断言）、`large_surface_snapshot_is_built_off_lock_so_poll_stays_bounded`（400×1000，<50ms）、`ssh::queue_overflow_sets_explicit_error_and_screen_recovers`（队列满 → connected=false/note → screen 恢复）均通过；我没有看到断言放宽或测试被删。

### 非阻塞观察

- `try_push` 本身仍用 `lock.lock()`（短临界区，不是 `try_lock`）；由于 worker 只在取批/发布短锁，UI 实际阻塞风险已很小；若要求严格「UI 投递永不等 mutex」，可改 `try_lock` 失败直接返回 false，但当前可接受。
- `VtWorker::send_serial_raw` 队列满的 UI 分支（`serial.rs:347-359`）没有单独测试（`ui_poll...` 只测 `send_bytes` 队列满）；SSH 队列满测试用 LogAppend 路径或 Bytes 路径均有代表，但串口 raw 队列满恢复仍建议补一条。
- `large_surface_snapshot_is_built_off_lock_so_poll_stays_bounded` 主要在 `parse_delay` 睡眠期间调用 `take_new_snapshot` 验证锁外；代码层面 `snapshot_from_screen` 确实在锁外，但测试可再加「构建大快照期间并行 `send_bytes`/`take_outcomes` 不阻塞」以更直接覆盖样式 run 构建耗时。
- 当前无 `push_blocking`/无 5 秒等待，F2 的核心改造成立。

---

## 3. 重点 ③：F3 控制/SSH 溢出可见性与串口 busy watchdog

### 已确认成立

- 控制队列溢出：`EventHub` 累计 `control_drops`（`event_hub.rs:381-394`），`State::apply_queue_drops` 合并进 `host_control_drops`、累加 perf 指标，并调用 `serial::recover_from_control_drops`、标脏（`main.rs:466-523`）；`display::host_stream_banner_state` 明确生成「控制队列溢出 N 事件/M 行」并对 Host 错误/未运行/无 active 情况也保留（`display.rs:2314-2438`）。
- SSH 会话队列溢出：`apply_queue_drops` 对 `host_queue_drops` 调用 `ssh::note_queue_overflow`（仅要求活跃 SSH id，不依赖 `host_subscriptions`）；横幅单独走 `ssh_active` 分支（`display.rs:2341-2349`、`2418-2433`）；`host_adapter` 在 Subscription/Unsubscribed/None 清理旧 drop 与 SSH 旧溢出 note（`host_adapter.rs:700-751`）。测试：`tests::control_overflow_is_visible_and_recovers_serial_busy`、`tests::ssh_overflow_is_visible_without_log_subscription`、`tests::ui_drop_map_clears_on_subscription_generation_and_unsubscribe`、`ssh::note_queue_overflow_is_visible_for_active_ssh`、`ssh::queue_overflow...` 均通过。
- 串口 raw 恢复：`SERIAL_RAW_TIMEOUT_S=1.0`，`serial::poll` 在 `busy && now-busy_since >= 1.0` 时复位 busy/next、写 note/error 并同一轮重试（`serial.rs:289-311`）；`recover_from_control_drops` 在控制队列溢出且 VT 活跃时复位 busy 并重试（`serial.rs:316-338`）；`poll_worker` 对 outcome 严格核对 `(vt session_id, vt_generation, offset)`（`serial.rs:244-250`），`receive` 对 `Op::Raw` 先核对 vt id 和 offset（`serial.rs:339-344`），因此**不同 offset 的迟到回执不会清错当前 busy**；worker `offset < raw_next_offset` 分支不二次解析（`vt.rs:592-603`）。测试 `raw_outcome_advances_offset_and_reports_explicit_error`、`raw_timeout_resets_busy_and_retries_with_visible_error`、`control_queue_overflow_resets_busy_and_retries` 通过。

### 非阻塞/风险观察（不改变 F3 可见性结论，但需记录）

1. **>1s 慢 Host/大页的回执会触发 watchdog 误判重发，但不造成二次解析**：当前超时逻辑在 1.0s 时即清 busy、写「串口 RX 回执超时，重试中」并立即在同一 poll 发第二个 `Op::Raw(offset)`；若 Host 回执 >1s（慢 Host/负载、32 KiB 页传输等），原请求仍在 Host 命令线程中，会产生重复 Raw RPC（每超时周期重试，极端情况下堆积直到命令通道 32 满）、note/error 抖动与 `busy_since` 被迟到回执重置。由于 `vt::duplicate_serial_raw_page_is_not_parsed_twice` 的 worker `raw_next_offset` 去重、以及 `poll_worker`/`receive` 的 offset 校验，**不会二次解析**；但当前没有「Host 回执 >1s」的测试，也没有退避/按请求 token 关联，建议至少提高/自适应该超时、或用请求序号区分重试并在 README 记录风险。若真实 Host 出现 >1s 回执，用户会看到持续超时 note/重试抖动，属可改进的残余风险。
2. **串口 `serial.note` 当前不进入任何 UI 渲染**：`display.rs` 已无 `serial.note` 渲染点（删除 `serial_tools` 后仅 SSH 终端有 `p.note` 渲染 `display.rs:8482`，serial VT pane 只画屏幕），而 watchdog 超时/串口 RX 解析失败只写 `serial.note` 与 `host_action_error`（两者均无可见渲染点）。控制队列溢出仍有横幅可见，故 F3 的「控制溢出可见」达标；但串口超时/解析错误对用户不可见，建议补状态条/终端 note 展示（或不要宣称其为「可见错误」）。这是既有 note 路径遗留与文档表述问题，未列为阻塞。
3. **同 offset=0 的 reset 后旧 Raw 回执** 见阻塞 R-F2；这是比「不误清 busy」更严格的代次/请求身份问题。

---

## 4. 重点 ④：F4 死代码/死状态/文档

### 独立 grep 复核（不引用实现者 grep 结果）

- 代码中以下符号 0 命中：`dirty_bits`、`region_rev`、`sessions_with_backlog`、`serial_tools`、`serial::resize`、`VtCommand::Shutdown`、`dropped_stale_commands`、`processed_commands_for_test`、`fn is_started`、`fn lock_shared`、`push_blocking`、`struct LogEmitter`、`LogEmitter::new`、`emitter.send`、`HOST_EVENT_QUEUE`、`MAX_HOST_EVENTS_PER_POLL`、`take_host_events`、`host_rx`、`status_with_queue`、`sync_channel(256)`；`vt100::Parser`/`parser.process` 仅在 `vt.rs`；`tx.instant()` 仅在 `main.rs:457` 可见性恢复；`hide_cursor` 只在 `vt.rs:137/145` 作为局部反色计算变量，不再是 `VtSnapshot` 字段；`sync_channel` 仅剩既有 Host 命令/RPC 通道与测试通道。与 `grep-proof.txt` 结论一致。
- `VtShared.generation` 已用于发布前校验与 `reset`，不是死字段；`VtSnapshot.generation` 已用于 UI 写回校验，但 SSH screen 回放未推进（见 R-F1）。
- 构建独立复跑：exit 0，**47 warnings**（与返工证据一致，较返工前 52 降 5）；核对 warning 位置，无 `vt.rs`/`event_hub.rs`/`serial::resize`/`LogEmitter` 告警；剩余为既有 `display.rs`/`main.rs`/`ssh.rs`/`host_source.rs`/`tokens.rs` 等未用项（`serial.rs:33 path/baud`、`serial.rs:88 open`、`serial.rs:12 Op::Open` 是删除 dead `serial_tools` 后仍存在的旧 HTTP/UI 遗留路径告警，总数仍低于返工前）。证据 README 的「47 warnings、无 P1/返工新增 dead_code/unused」基本成立，但建议不要把 `serial::open` 路径误认为可由现有 UI 打开。
- `app/README.md` 模块行数实测与表中一致（`main.rs 3658`、`display.rs 8625`、`log_model.rs 449`、`event_hub.rs 1020`、`vt.rs 1003`、`host_adapter.rs 943`、`host_source.rs 3915`）；测试数 134/1 ignored、JS 37/37 与复跑一致；局部刷新边界明确承认只有日志/分栏/串口 VT/SSH 网格按数据版本 memo，侧栏/顶栏/状态栏留 P2，之前 `region_rev` 驱动 memo 的失真声明已清理。
- 文档仍有 2 处不准确（非阻塞）：
  1. `evidence/perf-p1/README.md` §9 行 195 称「SSH screen 回放先置新代次空白」不实（仅同代次 blank，见 R-F1）；
  2. `event_hub.rs` 模块注释/README §1.1 称「Host 端点切换会清空旧队列与旧 drop 记账」，但 `HostEvent::Subscription { session_id: None }` 分支只清 `inner.sessions`（`event_hub.rs:314-317`），不清 `inner.control` 与 `inner.control_drops`；UI 对应分支也只清 `host_queue_drops` 不清 `host_control_drops`（`host_adapter.rs:723-739`），若发生端点切换，旧控制事件/控制 drop 仍可能残留（见第 5 节 N1）。

---

## 5. 重点 ⑤：N1/N2/N4/N5/N6/N7 实现与测试

- **N1 订阅代次重置**：`Subscription{Some}`/`Unsubscribed` 在 `publish` 前清对应 SessionQueue 与旧 drops（`event_hub.rs:294-320`、`197-207`），UI `apply_host_event` 清 `host_queue_drops` 与旧 SSH 溢出 note（`host_adapter.rs:700-751`）；`Subscription{None}` 清全部 session 队列；测试 `event_hub::subscription_generation_reset...`、`subscription_none_clears_all...`、`tests::ui_drop_map_clears_on_subscription_generation_and_unsubscribe` 通过。
  - **残余缺口（非阻塞，建议本轮顺手补）**：SSH 会话不在 `plan_subscriptions`（仅 serial，`host_source.rs:1237-1242`），不会收到 `Subscription`/`Unsubscribed`；`ssh::sync` 切换代次时也不会清 `host_queue_drops`/对应 EventHub SessionQueue。因此 SSH 会话队列曾溢出后，切走再切回同一 id 会在新 `ssh::sync` 代次里继续读取旧 `host_queue_drops` 并把旧「终端队列溢出」写入 note（`ssh.rs:138-158`），EventHub 旧 drop 账本也不重置；无测试覆盖。另 `Subscription{None}` 未清 control 队列/control_drops，与 README 的「端点切换清空旧队列与旧 drop」不完全一致。
- **N2 空队列回收/轮转游标**：`drain` 末尾回收 `events.is_empty() && drops==0` 的队列，按旧索引换算 `rr_cursor`（`event_hub.rs:530-552`）；测试 `empty_session_queues_are_reclaimed_and_rr_cursor_stays_fair` 验证 A/B/C 顺序与保留 drop 账本；通过。逻辑上 `old_cursor.saturating_sub(removed_before) % len` 对游标位于末尾/被删位置均能回到有效索引，未见明显不公平。
- **N4 ProjectsList 回环/创建后刷新/对话框错误**：`poll` 仅在 `!host_projects_requested` 且 `try_send` 成功后置 latch（`main.rs:2062-2076`）；`ProjectsList` 响应不再清 latch，仅在列表变化或对话框可见错误时标脏（`host_adapter.rs:854-882`）；`ProjectCreated Ok` 将新项目 push、关闭对话框，并以 `projects_seq+1` 发送新的 ProjectsList，成功保持 latch/失败释放 latch 等下一 poll 重试（`host_adapter.rs:883-900`）；失败分支按 `last_request` 校验并置 `project_dialog.error`/标脏（`902-911`）。测试 `projects_list_requests_once_and_same_response_does_not_mark_dirty` 通过；隔离 fake Host 的 `actions.log` 独立复跑只有 **1 次 `projects.list`**（见第 6 节），回环已消除。**测试缺口**：该单测只覆盖启动 latch/同列表/变化列表，不覆盖 `ProjectCreated` 成功刷新与失败对话框错误路径（README 也承认 fake Host 未做对话框交互）；建议补状态机测试验证创建快照刷新请求/错误显示。
- **N5**：`serial::resize` 与 dead `serial_tools` 整体删除，清 note 路径不存在；SSH `VtWorker::resize` 失败仅置 note 不清归档缺失；grep 与测试确认。
- **N6**：串口 `poll_worker` 仅在 `vt.is_some()` 写回并校验 generation；`serial::reset_switch_and_inactive_poll_never_show_stale_screen` 覆盖非激活不写回；通过（`translator` 的 target 一致性建议见第 1 节）。
- **N7**：到达率时间窗下限改为 `1.0/60.0`（`main.rs:1994-1999`）；`adjacent_one_event_polls_do_not_spike_arrival_pressure` 断言 <=65/s 且 Pressure::Low，通过；无假尖峰。另保留 `next_pump` 的 `max(1/60)` 节流下限，未见回归。
- **N3/N8/N9**：N3 局部边界已在 README/证据如实说明；N8 补了大量单测但仍有上述 N1 SSH/ProjectsList 创建路径/慢 Host watchdog 等缺口；N9 未验证边界（真实 Windows 最小化/遮挡、真实串口/SSH/硬件、release 性能、与 Host P0 联合运行）仍在 README §6/§7 明确列出，表述诚实。

---

## 6. 独立复跑结果与证据对照

| 项目 | 命令/环境 | 独立结果 | 与证据对照 |
|---|---|---|---|
| Cargo test | `PATH=...cargo.exe test --offline --target-dir 'D:\rune-target'`，cwd `deliverables/rune-prototype/app` | exit 0；**134 passed / 0 failed / 1 ignored**（0.69s） | 与 `rust-test-summary.txt` 134/1 一致；无新增红 |
| Cargo build | `cargo.exe build --offline --target-dir 'D:\rune-target'` | exit 0；**47 warnings**（`rune-skylight-prototype`）；无 vt/event_hub/serial::resize/LogEmitter 告警 | 与证据 47 一致（返工前 52）；剩余为既有/旧 dead UI 路径告警 |
| JS 守卫 | `node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs`（仓库根） | exit 0；**37 pass / 0 fail**（约 74s） | 与 `js-guard-summary.txt` 37/37 一致 |
| 静态 headless | `SKYLIGHT_P1_METRICS=1 ... --scene log-2000 --frames 60 --size 1280x820 --scale 1`，独立临时目录 | exit 0；now=0 与 now=0.017 两次采样 `drains=0 events=0 lines=0 renders=0 queue_drops=0/0 pressure=Low`；本次未出现 debug 首帧 `poll blocked` 告警（GPU init 约 262ms，环境时序差异） | 与 `runtime-static-headless.log` 的 renders=0/0、drains/events=0 一致 |
| 隔离 fake Host headless | 独立临时 home/instance，Windows Node 启动 `scripts/b2-fake-host.mjs`（loopback），`WSLENV` 传入 `SKYLIGHT_SOURCE/HOME/INSTANCE/P1_METRICS`，`--frames 240 --size 1280x820 --scale 1`，运行后按精确 PID `taskkill /PID 37952 /F` | exit 0；P1_METRICS：`drains 1→184`、`events 15→52`、`lines 43→78`、`renders 0→25`、`queue_drops=0/0`、`pressure=Low`、`coalesced=0`、`backlog_max=15/43`；`actions.log`：`projects.list` **1 次**、`devices.list` 7 次，无 ProjectsList 回环 | 证据为 `events 17→61`、`lines 45→91`、`renders 0→29`、`drains 1→184`；差异来自 fake Host 400ms 实时 tick 数量/启动时序（本次启动后立即运行，证据为更长预热），计数路径、无溢出/无回环与低重绘比例一致（25/240 vs 29/240 同量级）；未发现回归 |
| 工作树/临时 | `git status --short` | 复核前/过程中仓库干净；临时目录 `/mnt/d/rune-r2-review` 与 fake Host PID 已清理（无 review fake Host 存活） | 未修改任何文件，未截图、未碰桌面宿主、未 push/merge |

---

## 7. 阻塞问题清单

1. **R-F1（F1 未闭合，阻塞）**：`ssh::frame` 的 `type:"screen"` 回放只创建同代次空白快照并排入 `Snapshot` 命令，没有推进 VT generation/epoch（`ssh.rs:319-351`）；worker 发布前只比较 generation，而旧批次在回放后完成时 `snapshot_from_screen` 才分配更大的 revision，`ssh::poll_worker` 会接受该同代次旧快照并覆盖刚清空的屏幕（`vt.rs:190-191/620-630`、`ssh.rs:378-394`）。需新增代次/epoch 隔离（与 Host PTY generation 分离）或回放 barrier，并补「旧 Bytes 在途 + screen 回放」确定性测试。
2. **R-F2（跨代次 Raw 回执，阻塞）**：`serial::Op::Raw(offset)` 与 `serial::receive` 没有 generation/请求 token 校验（`serial.rs:339-363`）；reset（toggle 关闭再打开/切回）后旧 `Op::Raw(0)` 迟到回执满足 id+offset==0，会以新 generation 交给后台并写入旧页、重置 `busy`/`busy_since`（`serial.rs:155-166/350-362`），与 F1 跨代次隔离及「迟到回执不误改当前 busy」要求冲突。需把 generation/请求序号纳入 Raw 请求回执校验并补 reset 后迟到回执测试。

> 两项均可由代码路径直接推出，且 `cargo test` 现有 134 项未覆盖上述时序；R-F1 的验收重点「SSH screen 回放使用新代次」在 0199967 中未实现，R-F2 是同一 F1 代次隔离的遗漏路径。

---

## 8. 非阻塞残余与建议

- **N1 SSH 溢出账本未按 SSH 代次清理 / Subscription{None} 未清 control**（见第 5 节）：`ssh::sync` 切换/重连后 `host_queue_drops` 与 EventHub SSH SessionQueue 的 drops 仍旧保留，旧溢出 note 可能在新代次重现；无测试。建议在 `ssh::sync` 代次变化时删除/清理该 id 的 drop 账本并在 EventHub 提供按 id 清理接口（或让 SSH Watch 也发 Subscription/Unsubscribed），并补测试；同时明确 `Subscription{None}` 是否应清 control 队列/控制 drop。
- **串口 watchdog 慢 Host 误重发**：见第 3 节；当前 1.0s 超时在真实 >1s 回执下会误报超时并重复发 Raw（无二次解析但有额外 RPC/note 抖动）；当前测试未覆盖。建议按请求 token 去重/退避并补慢 Host 测试。
- **串口 note/错误无 UI 渲染**：`serial.note`/`host_action_error` 当前无 display 渲染点（serial_tools 删除后仅 SSH note 可见）；如果要求「显式错误」对用户可见，应补状态条/串口终端底部 note，或修正 README 措辞。控制溢出横幅仍可见，不改变 F3 主验收。
- **测试强度/缺口**：
  - `ssh::poll_worker_ignores_stale_generation_snapshot` 依赖全局唯一 revision 使 blank(2) 的 revision 大于旧快照，无法单独证明 generation 检查；建议构造 `expected_generation` 不匹配但 `revision > seen` 的合成/worker 场景（例如在回放竞态修复测试中直接断言）。
  - `projects_list_requests_once...` 未覆盖 `ProjectCreated` 成功后的刷新请求与失败对话框 error 保留/清除；建议补 host_adapter 状态机测试。
  - `serial` raw 队列满分支、`take_outcomes` `try_lock` 失败重试、慢 Host >1s 无测试。
- **文档需更正**：`evidence/perf-p1/README.md` §9 F1 行的「SSH screen 回放先置新代次空白」应改为实际行为（或随 R-F1 修复后再保留结论）；`event_hub.rs` 模块注释/README 对 Subscription None 清 control 的描述应与实现对齐；`app/README.md` 中「串口 raw 回执超时或控制队列溢出会复位 busy 并显式报错重试」应注明串口 note 当前没有渲染出口（或补渲染）。

## 9. 复跑/核对结论

- 134 passed / 0 failed / 1 ignored；JS 37/37；build 47 warnings；静态 headless renders=0；隔离 fake Host renders=25/240（证据 29/240，同一无回环低重绘路径）、`projects.list=1`、queue_drops=0/0、pressure=Low。
- 无新增测试红、未见断言放宽（`split_session` 由 `region_rev` 断言改为 `pending_dirty` 标签断言属于随删除死状态的合理迁移，保留了「只标 SPLIT、不标 OBSERVE」的约束）；`REVIEW-p1.md` 未被修改。
- 但因 R-F1（SSH screen 回放未用新代次且存在同代次旧快照覆盖竞态）与 R-F2（reset 后同 offset 迟到 Raw 回执可写入新代次），整体结论仍为 **需返工**；建议修复两项并补齐对应确定性测试后再次复核。
