# P1 性能改造证据（Rune 侧，含独立复核返工）

- 分支：`rune-recon`；基线：`605c5f3`；P1 原实现：`1507618`；独立复核记录：`2414b00`（`REVIEW-p1.md` 未修改）；第二次返工复核：`e6c50c4`（`REVIEW-p1-r2.md` 未修改）。
- 当前树：基于 `e6c50c4` 的第二次返工提交（新 SHA 见 `git log -1` / `worker_done` 交付）。
- 范围：仅 `deliverables/rune-prototype/app/src/*.rs`、`app/README.md`、`evidence/perf-p1/**` 证据文本；未改 `host/**`、`test/**`、`mcp/**`，未改 `Cargo.toml`（无新依赖），未改任何 REVIEW 文件。
- 约束：构建/测试均显式 `--offline --target-dir D:\rune-target`；不接真实串口/SSH/硬件；不安装/重启/杀桌面明窗或宿主进程；不截图；r2 临时运行目录 `D:\rune-p1-r2-b4e8f0` 取证后已删除（前次 `D:\rune-p1-rework-389b48` 已删除）。
- 本文已按 `REVIEW-p1.md` 与 `REVIEW-p1-r2.md` 返工更新；**第 9 节**对应 F1–F4/N1–N9，**第 10 节**对应 r2（R-F1/R-F2 与非阻塞项）的修复与验证。

## 1. 设计摘要

### 1.1 每会话独立有界队列 + 公平调度 + 代次重置（`src/event_hub.rs`）

- 取代基线共享 `sync_channel(256)` `host_rx` 与 `take_host_events` 每轮固定 64 条：
  - `EventHub`（`event_hub.rs:210`）按 `session_key`（`event_hub.rs:222`）把日志订阅/状态/追加、SSH 终端帧、Pty 帧路由到**每会话独立 `SessionQueue`**；其余（Host 状态、会话列表、串口 RPC 回执、错误等）进入**控制队列**。
  - 单会话双上限：事件 `SESSION_QUEUE_MAX_EVENTS=256`、日志行 `SESSION_QUEUE_MAX_LINES=4096`；控制队列 `CONTROL_QUEUE_MAX_EVENTS=256`。
  - 发布侧对同会话连续、同代次同连接的 `LogAppend` 做尾部合并，按 `SESSION_APPEND_COALESCE_LINES=256` 行分块；单帧超过 `MAX_SNAPSHOT_LINES=2000` 的尾部保留、截断行数显式计入该会话 `dropped_lines`。
  - 队列满丢最旧事件并累计 `QueueDrops { dropped_events, dropped_lines }`；控制队列同样独立记账。
  - **N1**：`publish` 收到 `Subscription{Some(id)}`、`Unsubscribed{id}` 时清空该会话旧事件和旧 drop 账本；`Subscription{None}`（端点切换）清空全部会话队列/游标、控制队列与控制 drop 账本；UI 侧 `host_adapter` 同步清 `host_queue_drops`、`host_control_drops` 与旧 SSH 溢出 note/串口控制溢出 note/error。SSH 会话不依赖日志订阅：`ssh::sync` 切走/切回/重连时对旧/新 id 调用 `EventHub::reset_session` 并移除 `host_queue_drops`，新代次不再重现旧溢出 note。
  - **N2**：`drain`（`event_hub.rs:425`）结束后回收「无事件且无 drop 账本」的 `SessionQueue`，按旧索引换算并修正 `rr_cursor`；有未展示 drop 账本的会话保留。
  - `drain` 控制队列先取至多 `control_events`；会话按轮转游标公平分配（单会话配额 + 总预算双约束）；空批允许单个大事件越过总行预算一次；`has_remaining` 决定后续泵送时刻。`QueueDepth` 已删除未使用的 `sessions_with_backlog`。
- **F3 可见性**：`State::apply_queue_drops` 把累计值按 `max` 合并进 `host_queue_drops`、活动/缓冲 `LogStatus.queue_dropped_events/lines`；控制队列溢出同样进入 `host_control_drops` 并触发 `display::host_stream_banner_state` 的「控制队列溢出 N 事件/M 行」；SSH 会话队列溢出即使没有日志 `host_subscriptions` 订阅，也通过 `host_queue_drops`/`host_status` 进入状态条，并由 `ssh::note_queue_overflow` 写入 SSH 终端 note。`serial::recover_from_control_drops` 在活动串口 VT 的控制队列溢出时作废当前 Raw token、复位可能丢失回执的 `serial.busy` 并显式报错重试；串口 VT 的 note/error（超时、解析失败、队列满、控制溢出）在 `serial_vt_pane` 底部提示行以既有终端提示样式可见。

### 1.2 脏区域局部刷新（实际边界如实记录）

- `region` 位仍定义 `TOPBAR/SIDEBAR/LOG/SPLIT/TERMINAL/STATUS/SEND/OVERLAY/OBSERVE`；`State::mark_dirty`（`main.rs:438`）只累积 `pending_dirty` 标签；`poll` 以 `pending_dirty`/数据版本/定时器决定是否提交一帧。**已删除**只写不读的 `dirty_bits` 与未接入 memo 的 `region_rev`，不再宣称它们驱动局部刷新。
- 事件投影只标记相关区域：活动 `LogAppend` 标 `LOG|SPLIT|STATUS`，后台会话只推进该会话缓冲 `revision`（仅分栏时标 `SPLIT`），不递增活动 `log_revision`；`Pty` 标 `TERMINAL|STATUS`；SSH/串口 RPC、状态、会话列表各有对应位。
- 当前**实际**按数据版本 memo 的区域：
  - `log_viewport` 按 `log_revision/可见行数/总行数/wrap/HEX/解析/时间/等级/选中/搜索/主题/滚动跟随` 等版本 memo，根 key 保持 `"log"`；行级 `log-row-{seq}`。
  - `split_pane` 按副栏缓冲 `revision+1/行数/是否 SSH/主题` memo。
  - `serial_vt_pane` 按 `VtSnapshot` 的 `revision/generation/rows/cols/alternate/主题/vt 目标` 及 `serial.note`/`host_action_error` memo（note 变化也刷新可见提示行）。
  - `ssh_terminal` 终端网格按 `generation/snapshot revision/generation/rows/cols/主题` memo。
- **未完成边界（P2）**：侧栏/顶栏/状态栏仍随提交整树重建，未做区域级 memo；本文件与 `app/README.md` 均不再声称全部区域已 memo。
- **N4**：`HostEvent::ProjectsList` 响应不再把 `host_projects_requested` 置 false；`poll` 仅在启动/重连/创建后发一次并 latch，发送失败才释放 latch；响应仅在列表变化（或对话框可见错误）时标脏。`ProjectCreated` 成功刷新请求保持 latch，失败仅在请求号匹配时显示对话框错误；两条路径均有状态机单测。r2 fake Host 复跑 `renders=27/240`（r1 返工 `29/240`，修复前 `183/240`），`projects.list` 1 次。

### 1.3 后台 VT 解析移出 UI 前台（`src/vt.rs`）

- `VtWorker`（`vt.rs:267`）懒启动每面板独立后台线程（`vt_worker_loop`，`vt.rs:508`），Drop 时置 shutdown 并 join；共享队列有界：命令数 `128`、字节数 `512 KiB`。
- UI 不再持有 `vt100::Parser`：`serial::Panel` 与 `ssh::Panel` 用 `vt_worker: VtWorker + screen: Arc<VtSnapshot>`；快照是不可变 `VtSnapshot`，行按同样式单元格预分组为 `VtRun`（`snapshot_from_screen`，`vt.rs:134`）；`hide_cursor` 只作为计算反色样式的局部变量，不再暴露为字段。
- **F1 代次/快照**：`VtSnapshot` 含 `generation` 与全局单调 `revision`；`VtSnapshot::blank(generation, rows, cols)` 也通过全局原子取唯一 revision（不再用 0 当跨代次哨兵）。`VtWorker::reset` 同步清空旧队列/旧结果、更新 `inner.generation`，并以新 generation/新 revision 立即发布空快照；后台发布快照/结果前校验 `inner.generation == current_generation`，reset 期间旧批次的快照/结果被丢弃。`take_new_snapshot(seen_revision, expected_generation)` 只返回 `generation` 匹配且 `revision > seen_revision` 的快照。**R-F1**：SSH `Panel` 分离 Host 流代次 `generation` 与 VT epoch `vt_generation`；`ssh::sync` 重连/切换同时推进两者；`Frame::Bytes`/`resize`/`screen_snapshot`/`poll_worker` 全部使用 VT epoch，`frame()` 所有权过滤仍使用 Host 代次；Host `type:"screen"` 回放推进 `vt_generation`、reset worker（丢弃回放前在途的旧 epoch 快照/命令）并以新 epoch 空白替换本地屏幕。UI `serial::poll_worker` 仅在 active（`serial::target(s) == vt`）且代次匹配时写回，SSH `poll_worker` 仅在 `ssh.id` 存在且 VT epoch 匹配时写回。
- **F2 锁与投递**：`vt_worker_loop` 只在弹出批次/追加结果时短锁；`parser.process`、`snapshot_from_screen`（含大尺寸样式构建）全部在锁外执行，完成后再短锁发布。全部 UI 投递（`send_bytes`/`screen_snapshot`/`resize`/`send_serial_raw`）走 `try_push` 非阻塞：队列满/关闭立即返回 `false`，不等待、不静默丢字节；调用方显式置错误状态（SSH `connected=false` + note，可由 screen 快照恢复；串口 raw 进错误/重试）。`take_new_snapshot`/`take_outcomes` 使用 `try_lock`，后台解析/发布期间 UI poll 不会被锁阻塞。
- 串口 raw 路径：`serial::receive` 只把原始 `Result<Json,String>` 交给 `send_serial_raw`，后台完成 base64 解码、32 KiB/offset 校验、`lostBytes` 解析与 `parser.process`，产出 `SerialRawOutcome`；worker 对重试窗口内重复 offset 页不二次解析；UI `serial::poll_worker` 按 `session/generation/offset` 校验后推进 offset/note/error，错误显式 `host_action_error` 并关闭 VT。**R-F2**：`serial::Op::Raw { offset, generation, token }` 携带 VT 代次与单调请求 token，Host 回执原样回传；`Panel` 保存唯一 `raw_in_flight` token，`receive` 只接受当前活动会话/当前代次/当前 offset/当前 token 且 busy 的回执，旧 token/旧代次迟到回执直接忽略（不计错误、不改 busy/offset/不投递 worker）；reset/切换/控制溢出均使旧 token 失效，重试必须分配新 token。
- **F3 Raw 回执恢复**：`serial` 记录 `busy_since` 与当前 token；等待回执超过 `raw_timeout_s`（初始 1.0s，连续超时指数延长至 2/4/8s 上限）时作废旧 token、复位 `busy`、写显式 note/error 并以新 token 重试；控制队列溢出同样触发 `recover_from_control_drops` 作废旧 token 并重试；串口 raw 慢 Host 残余风险见 §7。
- **F4 清理**：SSH 仍使用 `VtWorker::resize` 真实用户路径；基线 dead 的 `display::serial_tools` 与串口 `serial::resize`（含清 note 问题 N5）已整体删除；`VtCommand::Shutdown`、未读 `dropped_stale_commands`/`processed_commands`、`is_started`/`lock_shared`/`processed_commands_for_test`、快照 `hide_cursor` 字段均已删除。`LogEmitter` 薄包装已删除，`host_source` 直接调用 `EventSink::publish`。

### 1.4 负载自适应合帧与到达率（N7）

- `adaptive_limits`（`event_hub.rs:77`）按队列深度、行数、到达率、上一帧 apply 耗时给出 `Pressure::{Low,Medium,High}` 与 `DrainLimits`（Low 96 事件/1536 行总预算、每会话 16/512、合并 256、即时；Medium 合并 512、30Hz；High 72 事件/1536 行、每会话 12/384、合并 1024、20Hz）。
- `poll` 在未到 `next_pump_at` 且压力非 Low 时只做轻量闸门轮询，`wake_at(next_pump_at)` 延后。到达率时间窗下限由 `0.001s` 改为 `1/60s`，相邻帧 1 个事件不再被算成 1000/s 假尖峰（`adjacent_one_event_polls_do_not_spike_arrival_pressure`）。

### 1.5 隐藏/最小化暂停绘制、恢复同步

- `App::on_visibility(window_visibility)` + `poll` 中 `Tx::window_visible()` 兜底同步；`State::set_window_visible`（`main.rs:444`）：
  - 隐藏：清 `hidden_dirty`；`poll` 继续收事件/投影/解析但不提交绘制（返回 false，`pending_dirty` 累积到 `hidden_dirty`）。
  - 恢复：`hidden_dirty | ALL` 标脏、`next_pump_at=0`，`tx.instant(); tx.request_poll()` 触发一次对齐重绘。
  - 隐藏期间队列仍按同一有界策略运行；溢出通过 `apply_queue_drops` 进入状态并在显示后可见（`hidden_overflow_is_accounted_and_reported_after_show`）。

### 1.6 兼容性

- 现有 UI 风格/交互/文本未改动；既有 stream/缺口字段语义沿用；Host 协议解析未改；`Cargo.toml` 无变更（`vt100`/`base64` 仍在后台 `vt.rs` 使用）。

## 2. 入口索引（当前树）

| 入口 | 位置 | 说明 |
|---|---|---|
| `event_hub::EventHub` / `EventSink` | `src/event_hub.rs:210` / `:259` | 每会话+控制有界队列、发布合并、唤醒合并、代次重置 |
| `event_hub::session_key` | `src/event_hub.rs:222` | 事件归属路由 |
| `event_hub::adaptive_limits` | `src/event_hub.rs:77` | 负载分档与预算/节流参数 |
| `EventHub::drain` | `src/event_hub.rs:425` | 轮转公平批取 + 取出侧合帧 + 累计缺口 + 空队列回收 |
| `vt::VtWorker` | `src/vt.rs:267` | 每面板后台 VT 线程/有界队列/非阻塞投递/代次校验 |
| `vt::snapshot_from_screen` | `src/vt.rs:134` | 锁外把 `vt100::Screen` 转成预分组 run 快照 |
| `VtWorker::reset` / `try_push` / `take_new_snapshot` | `src/vt.rs:336` / `:403` / `:428` | 新代次空快照/非阻塞入队/短锁轮询 |
| `vt_worker_loop` / `send_bytes` / `send_serial_raw` | `src/vt.rs:508` / `:380` / `:388` | 后台解析循环、SSH 字节/串口 raw 投递 |
| `serial::poll_worker` / `recover_from_control_drops` | `src/serial.rs:227` / `:316` | UI 消费串口快照/结果、溢出复位重试 |
| `ssh::poll_worker` / `note_queue_overflow` | `src/ssh.rs:378` / `:398` | UI 消费 SSH 快照、SSH 队列溢出 note |
| `State::mark_dirty` / `set_window_visible` / `apply_queue_drops` | `src/main.rs:438` / `:444` / `:466` | 待刷新标签、可见性切换、缺口记账 |
| `poll` / `log_p1_metrics` | `src/main.rs:1892` / `:2201` | EventHub 泵送、自适应闸门、隐藏暂停、VT 结果消费、指标 |
| `display::host_stream_banner_state` | `src/display.rs:2314` | 日志/SSH/控制队列溢出与连接异常横幅 |
| `display::log_viewport` / `split_pane` / `serial_vt_pane` / `ssh_terminal` memo | `src/display.rs` | 实际局部重算边界 |
| `SKYLIGHT_P1_METRICS` | `src/main.rs:2201` | 可选 stderr `P1_METRICS ...`（默认关闭） |

## 3. 删除/替换清单（基线 `605c5f3` + 返工清理）

| 删除/替换项 | 位置/原状 | 替代/结果 |
|---|---|---|
| 共享 `sync_channel(256)` `host_rx`、固定 64 片 `take_host_events`、`HOST_EVENT_QUEUE`/`MAX_HOST_EVENTS_PER_POLL` | 基线 main/host_adapter | `EventHub` 每会话/控制队列 + `adaptive_limits` + `drain` |
| `HostEvent::Pty(u64, Frame)` 无会话归属 | host_source | `HostEvent::Pty(String, u64, Frame)` 按会话路由 |
| 旧全局队列溢出补发 `status_with_queue` 等 | host_source | `EventHub`/`apply_queue_drops` 按会话与控制队列记账；横幅/SSH note 可见 |
| `LogEmitter` 薄包装（`send` 返回值曾被忽略） | host_source | 直接调用 `EventSink::publish`（返工已删除包装） |
| 前台 `serial::Panel.parser` / `ssh::Panel.parser` 与 `parser.process` | serial/ssh | `vt_worker + screen: Arc<VtSnapshot>`，解析仅在 `vt.rs` 后台 |
| `dirty_bits` / `region_rev` 未接入状态 | main.rs | 删除；仅保留 `pending_dirty` 标签与实际数据版 memo |
| `VtCommand::Shutdown`、`dropped_stale_commands`、`processed_commands*`、`is_started`、`lock_shared`、快照 `hide_cursor` 字段 | vt.rs | 删除；`generation` 保留并用于快照发布/代次校验 |
| `display::serial_tools` + 不可达 `serial::resize`（含清 note） | display/serial | 删除基线 dead UI 与死路径（N5 随之消除）；SSH `VtWorker::resize` 保留为真实用户路径 |
| `QueueDepth.sessions_with_backlog` | event_hub.rs | 删除 |
| 无条件事件驱动 `tx.instant()` + `changed=true` 主路径 | 基线 poll | 仅保留 `set_window_visible(true)` 的一次 `tx.instant()` |
| `ProjectsList` 每帧重发/无条件标脏 | host_adapter/main | 单次请求 latch；列表变化才标脏（N4） |
| 旧测试 `poll_batch_limits_host_events` 等 | 基线 | 迁移/扩充到 `event_hub`、`vt`、`serial`、`ssh`、`main` 新测试 |

Grep 证明见 [`grep-proof.txt`](grep-proof.txt)：旧共享队列/64 切片/前台 parser/旧符号当前源码 0 命中；`vt100::Parser`/`parser.process` 仅 `vt.rs` 后台；`tx.instant()` 仅可见性恢复；F4 清理符号无代码残留。

## 4. 测试命令与结果

### Rust（当前最终树，离线，target 在 D 盘）

```text
cd deliverables/rune-prototype/app
cargo test --offline --target-dir D:\rune-target
# r2: 143 passed; 0 failed; 1 ignored (既有 live Host 只读测试)
cargo build --offline --target-dir D:\rune-target
# exit 0；rune-skylight-prototype 47 warnings（返工前 52）
# 无 P1/返工新增 dead_code/unused 告警：vt.rs/event_hub.rs/serial_tools/serial::resize/LogEmitter 告警已随清理消失
```

P1/返工直接相关测试（完整清单见 [`rust-test-summary.txt`](rust-test-summary.txt)）覆盖：

- `event_hub::tests::*`（13 项）：隔离与轮转公平、洪泛不饿死、发布合并/内存有界、按会话溢出记账、单帧截断记账、控制队列上限、单事件超总行预算不丢、自适应分档、取出侧合并、Subscription 代次/Unsubscribed/None 清空旧队列与 drop（None 同时清控制队列/控制 drop）、SSH `reset_session` 清非订阅会话队列/账本、空队列回收与游标公平。
- `vt::tests::*`（10 项）：分块字节/样式 run、CJK 跨块、alt-screen/光标/应用光标键、reset 代次门控旧字节、reset 期间旧代次不重发、串口 raw 解码/offset/lost/错误、重复 offset 不二次解析、非阻塞投递/队列满显式拒绝/poll 有界、大尺寸 400×1000 快照锁外构建、快照构建期间并行 `send_bytes`/`take_outcomes`/`take_new_snapshot` 不阻塞（`set_snapshot_build_delay_for_test`）、blank 唯一 revision/generation。
- `serial::tests::*`（9 项）：发送编码、reset/开关/目标不一致非激活 poll 不显示旧画面、sync_draft 切换新代次空白、raw 成功推进 offset 与错误显式停用、reset 后旧 `Op::Raw(0)` 迟到回执忽略、watchdog 超时换新 token 且旧回执忽略、慢 Host >1s 退避不堆积/不误改状态、raw 队列满显式错误并用新 token 恢复、控制队列溢出复位 busy 换 token 重试。
- `ssh::tests::*`（8 项）：代次过滤/所有权、reset/重连/screen 回放不显示旧内容、**worker 正忙旧 Bytes 时 screen 回放推进 epoch 且任何 poll 不见旧内容**、队列满显式错误与 screen 恢复、stale generation 快照拒绝（旧快照 revision 大于 blank 的直接断言隔离 generation 谓词）、SSH 队列溢出 note 可见、错误码/脱敏。
- `tests::*`（main.rs，含新增）：EventHub 公平与背景不重绘活动日志、按会话溢出横幅、隐藏暂停/恢复对齐、隐藏溢出恢复后可见、自适应闸门与单轮预算、分栏只标 SPLIT、控制队列溢出横幅+串口 busy 恢复、SSH 无日志订阅时溢出横幅/note、SSH 切走/切回清旧 drop 账本/队列/note、UI drop 映射代次/退订清理、Subscription None 清控制 drop UI 状态、ProjectsList 单次请求与无变化不脏、ProjectCreated 成功刷新/失败对话框错误（含旧请求号忽略）、相邻帧 1 事件无到达率尖峰、主机路径既有测试。

### JS 护栏

```text
node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs
# tests 37 / pass 37 / fail 0
```

（原始输出见 [`js-guard-summary.txt`](js-guard-summary.txt)。）

## 5. 运行时路径与回归数据（隔离、非截图）

### 5.1 隔离 fake Host + 真实 debug 可执行文件 headless（r2 复跑）

- 环境：2026-12-22 在本机 `D:\rune-p1-r2-b4e8f0` 独立临时目录；Windows Node `C:\Program Files\nodejs\node.exe` 启动既有 `scripts/b2-fake-host.mjs --home D:\rune-p1-r2-b4e8f0\host-home --instance r2`（仅 loopback，不接串口/SSH/硬件；fake PID 31960 取证后按精确 PID 停止，未碰桌面宿主；临时目录已删除）。
- 运行：`D:\rune-target\debug\rune-skylight-prototype.exe`，环境 `SKYLIGHT_SOURCE=host`、`SKYLIGHT_HOME=D:\rune-p1-r2-b4e8f0\host-home`、`SKYLIGHT_INSTANCE=r2`、`SKYLIGHT_P1_METRICS=1`，参数 `--frames 240 --size 1280x820 --scale 1 --trace D:\rune-p1-r2-b4e8f0\trace-host.json`。
- 退出码 0；stderr 原始记录见 [`runtime-host-headless.log`](runtime-host-headless.log)：

| 指标 | 首次采样 (now=0) | now=1.017 | now=2.033 | 末次采样 (now=3.050) | 说明 |
|---|---:|---:|---:|---:|---|
| `drains` | 1 | 62 | 123 | 184 | 空闲帧仍按定时器轻量泵送 |
| `events` / `lines` | 16 / 43 | 33 / 63 | 45 / 75 | 57 / 87 | fake Host snapshot + 400ms tick（本次运行周期略短，计数与 r1 同量级） |
| `drained_last` / `lines_last` | 16 / 43 | 0 / 0 | 0 / 0 | 0 / 0 | 空闲轮无事件不标脏 |
| `backlog_max` | 16/43 | 16/43 | 16/43 | 16/43 | 低负载无积压 |
| `backlog_last` | 16 | 0 | 0 | 0 | 当轮清空 |
| `pressure` / `gated_polls` | Low / 0 | Low / 0 | Low / 0 | Low / 0 | 无节流 |
| `apply_ms` | 0.149 | 0.012 | 0.012 | 0.024 | 首次含 snapshot |
| `renders` | 0 | 11 | 19 | 27 | **240 帧仅 27 次重绘**（修复 ProjectsList 回环前 183/240） |
| `queue_drops` | 0/0 | 0/0 | 0/0 | 0/0 | 无溢出 |
| `arrival_s` | 0.0 | 18.2 | 26.4 | 4.4 | 1/60s 下限后的平滑到达率，未出现邻帧假尖峰 |

- N4 验证：fake Host `actions.log` 仅 `projects.list` **1 次**（`devices.list` 8 次、`host.status`/`sessions.list` 各 2 次），无 ProjectsList 回环；空闲轮 `drained_last=0`。
- 当前 debug 首帧日志含 Rune 框架告警 `poll blocked 1057 ms (CPU 13 ms) on the main thread... (debug builds only)`；对照静态场景也有同类告警（见下），属本次环境 debug 首帧 GPU 初始化/驱动等待的框架提示，已原样保留在日志中（未用 `RUNE_PERF_WARN=0` 掩盖）；不是 P1 事件循环持续阻塞。

### 5.2 静态场景 headless（空闲不重绘）

- `SKYLIGHT_P1_METRICS=1` 运行 `--scene log-2000 --frames 60 --size 1280x820 --scale 1 --trace D:\rune-p1-r2-b4e8f0\trace-static.json`；退出码 0；[`runtime-static-headless.log`](runtime-static-headless.log)：两次采样均 `renders=0`、`drains=0`、`events=0`、`queue_drops=0/0`、`pressure=Low`。日志同样保留一条 debug 首帧 `poll blocked 1182 ms (CPU 13 ms)` 框架告警（首帧 GPU 初始化等待；非持续空闲轮询）。

### 5.3 度量边界

- 以上为 **debug/headless 离屏** 运行（Rune 虚拟时钟），不是真实窗口帧间隔，也不作为 CPU/帧耗时提升的度量；`--frames` 强制离屏绘制，CPU/帧耗时不具代表性。本证据仅用于验证**运行时路径、事件批取、局部重绘与缺口统计路径**不崩溃且按预期计数。
- 真实 Windows 最小化/遮挡的 OS 可见性回调、真实串口/SSH、真实 release 性能收益未在本次运行中验证（详见第 6 节）。

## 6. 模拟/真实、已测/未测边界

| 范围 | 已测（模拟/单测/隔离 headless） | 未测/边界 |
|---|---|---|
| Host 事件总线/公平/预算/溢出 | `event_hub` + `main` 集成单测；fake Host headless 低负载实跑；控制队列/SSH 溢出单测 | 真实多会话洪泛与极端到达率长稳压测未做；溢出/重启用注入事件验证 |
| N1/N2 代次清理/队列回收 | `event_hub` 代次重置/回收/游标公平测试；`main` UI drop 映射清理测试 | 真实 Host 重连长链路未单独实跑 |
| N4 ProjectsList 回环 | `projects_list_requests_once...`、`projects_created_refreshes_and_failure_keeps_dialog_error` 单测；fake Host 复跑 `renders=27/240`、`projects.list=1` | fake Host 仅两个 serial 会话，未覆盖项目创建对话框交互实跑 |
| N7 到达率尖峰 | `adjacent_one_event_polls_do_not_spike_arrival_pressure` 单测 | 隐藏窗口下真实 OS 回调时序未实测 |
| 局部刷新 | 单测验证后台缓冲不推进活动日志版本、分栏 SPLIT 标签、静态 `renders=0`；headless 无 memo 根 key 警告 | 未做真实滚动/选择/悬浮的像素或帧耗时对比（按规则不截图）；侧栏/顶栏/状态栏未 memo（P2） |
| 后台 VT | `vt` 单测覆盖锁外解析、非阻塞入队/队列满显式拒绝、大尺寸 400×1000 快照、构建期间并行 UI 调用、代次重置、raw 解码/offset/lost/错误/重复页；`ssh` 独立 VT epoch/screen 回放竞态；`serial` Raw token/旧回执/慢 Host/队列满恢复单测 | 真实串口 raw RPC/真实 SSH PTY 未接；未做持续数秒高频 PTY 压力实跑；测试用 cfg(test) 延迟钩子（parse/snapshot build）确定性验证锁外/背压 |
| F3 溢出可见性/Raw 恢复 | 控制队列溢出横幅+串口 busy 复位/新 token 重试、SSH 无订阅溢出横幅/note、SSH sync 清旧账本、Subscription None 清控制队列/UI、串口 note 在 VT 面板可见（`serial-vt-note`）、慢 Host 退避/旧 token 忽略测试 | 真实 Host 控制通道丢失/重放、真实 >1s 慢 Host 时序未实跑 |
| 隐藏/最小化 | 单测覆盖隐藏继续应用事件、不返回重绘、恢复 `instant+request_poll` 对齐、隐藏溢出恢复后可见 | 未在真实 Windows 最小化/整窗遮挡 OS 回调下采集时序；未调用真实桌面窗口脚本 |
| 兼容性/回归 | Rust 143 项（1 ignored 既有 live Host）与 JS 37 项全过；Host 分段 gzip/raw 索引读取源码未改 | 与 Host P0 合并后的联合运行、真实 Host 多进程拉起/生命周期未本轮验证 |

## 7. 剩余风险与 P2 建议

1. **局部重建边界（N3/P2）**：日志视口/分栏/串口 VT/SSH 网格已 memo；侧栏、顶栏、状态栏仍随每次提交构建（元素量小），P2 可再做区域 memo 并做真实交互树/性能复测。
2. **真实环境压测与观测（N9）**：真实 Windows 最小化/遮挡 OS 可见性回调、真实串口/SSH、release 性能收益、与 Host P0 合并后的联合运行均未在本次验证；P2 建议在隔离 fake Host 上补高到达率长稳与 release 采样，并保持不截图。
3. **VT 压力边界**：UI 投递已非阻塞且队列满显式错误；但真实 Host 高频 PTY 长稳下的重同步策略（例如自动请求 screen 快照而非等待用户/重连）可在后续 Host/P2 协同中完善；本次以显式 `connected=false` + note + screen 快照恢复测试覆盖。
4. **串口 raw 轮询**：仍保持 150ms 轮询节奏与 `byteOffset` 语义；若 Host 侧支持推送可减少空轮询（属 Host/P2 协同项）。
5. **串口 raw 慢 Host 残余风险**：watchdog 初始超时 1.0s；若 Host 回执持续慢于 1s，首次超时立即换新 token 重试一次，之后超时按 2/4/8s 指数延长（上限 8s），旧 token 迟到回执一律忽略且不会二次解析/误改 offset。极端持续 >8s 时仍会每约 8s 产生一次新 token 重试，Host 命令通道可能积累少量排队请求（受现有命令队列上限约束）；该行为为显式退避而非消除慢 Host 本身，需真实 Host 慢回执压测进一步评估。
6. **debug 首帧框架告警**：当前环境 debug 首帧 GPU 初始化产生一条 `poll blocked` 框架提示（CPU 13ms），已在证据日志保留；不代表 release/持续帧表现，需在 release/真实窗口复测时对照。

## 8. 文件索引

- 实现：`deliverables/rune-prototype/app/src/event_hub.rs`、`vt.rs`、`main.rs`、`host_source.rs`、`host_adapter.rs`、`serial.rs`、`ssh.rs`、`display.rs`。
- 文档：`deliverables/rune-prototype/app/README.md`（P1 模块/说明）、`deliverables/rune-prototype/README.md`（证据索引）。
- 证据：`runtime-host-headless.log`、`runtime-static-headless.log`、`rust-test-summary.txt`、`js-guard-summary.txt`、`grep-proof.txt`、`REVIEW-p1.md`（只读复核记录，未改）、本文件。

## 9. 复核返工处置（F1–F4 / N1–N9）

| 项 | 处置 | 验证/证据 |
|---|---|---|
| **F1** VT reset 旧快照/跨代泄漏（r2 由 R-F1 补全） | `VtSnapshot` 含 `generation`/全局唯一 revision；`reset` 同步发布新 generation/revision 空快照并清队列/结果；worker 发布前校验 generation；`take_new_snapshot(seen_rev, expected_gen)` 校验代次+revision；**SSH 分离 Host 流代次 `generation` 与 VT epoch `vt_generation`，`ssh::sync` 与 `screen` 回放推进 VT epoch 并 reset worker/清旧命令，Bytes/resize/snapshot/poll_worker 用 VT epoch，所有权过滤仍用 Host 代次**；串口 `poll_worker` active 定义为 `serial::target(s) == vt`；串口 reset 推进代次并作废旧 Raw token | `vt::tests::reset_message_and_generation_gate_drop_stale_bytes`、`reset_during_background_parse_never_republishes_old_generation`、`blank_snapshot...`；`ssh::tests::reset_reconnect_and_screen_replay_never_show_old_content`、`screen_replay_while_worker_busy_advances_epoch_and_never_shows_old_bytes`、`poll_worker_ignores_stale_generation_snapshot`；`serial::tests::reset_switch_and_inactive_poll_never_show_stale_screen`、`sync_draft_switch_starts_new_generation_blank` |
| **F2** VT 持锁 + UI 5s 阻塞 | worker 仅取批/发布短锁，`parser.process`/`snapshot_from_screen` 锁外；`try_push` 非阻塞，队列满/关闭返回 false，SSH 置 `connected=false`+note 可被 screen 快照恢复，串口置显式错误；`take_new_snapshot`/`take_outcomes` 用 `try_lock`；无 `push_blocking`/5s 等待 | `vt::tests::ui_poll_and_enqueue_never_wait_for_background_parse_and_queue_rejects_explicitly`、`large_surface_snapshot_is_built_off_lock_so_poll_stays_bounded`；`ssh::tests::queue_overflow_sets_explicit_error_and_screen_recovers` |
| **F3** 控制/SSH 溢出不可见 + Raw 卡死（r2 由 R-F2 补全） | 控制队列累计进入 `host_stream_banner_state`（「控制队列溢出 N 事件/M 行」）并触发串口 recovery；SSH 会话溢出不依赖 `host_subscriptions`，由 `host_queue_drops`/`host_status` 进横幅 + `ssh::note_queue_overflow` 写 SSH note；**串口 `Op::Raw` 携带 offset+generation+token，`receive` 只接受当前 token，reset/超时/控制溢出作废旧 token，watchdog 换新 token 重试并将超时指数延长 1→2→4→8s，旧回执忽略；串口 VT note/error 在 `serial_vt_pane` 以既有提示样式可见**；SSH 队列满显式错误并支持 screen 恢复 | `tests::control_overflow_is_visible_and_recovers_serial_busy`、`tests::ssh_overflow_is_visible_without_log_subscription`、`tests::per_session_overflow_is_accounted_and_visible_in_banner`；`serial::tests::reset_then_late_old_raw_zero_response_is_ignored`、`watchdog_retry_issues_new_token_and_ignores_old_response`、`slow_host_over_one_second_does_not_pile_up_raw_requests`、`raw_queue_full_reports_explicit_error_and_recovers_with_new_token`、`control_queue_overflow_resets_busy_and_retries`；`ssh::tests::queue_overflow_sets_explicit_error_and_screen_recovers` |
| **F4** 死状态/死代码/文档失真 | 删除 `dirty_bits`、`region_rev`、未用 `QueueDepth.sessions_with_backlog`；删除 `VtCommand::Shutdown`、未读计数、`is_started`/`lock_shared`/`processed_commands_for_test`、快照 `hide_cursor` 字段（generation 保留并实际用于发布/查询校验）；删除 `display::serial_tools` 与 `serial::resize`；删除 `LogEmitter` 直接 `EventSink::publish`；更新 `app/README.md` 行数/测试数/实际 memo 边界与 `evidence/perf-p1` 全部旧声明 | `cargo build` 47 warnings（前 52）无 P1 新增 dead_code/unused；`grep-proof.txt` 无 F4 代码残留；`app/README.md` 模块行数/验证更新；`tests::split_session_changes_are_marked_only_for_split_region` 改为验证 `pending_dirty` 标签；`rust-test-summary.txt` |
| **N1** 溢出计数按订阅代次重置（r2 补齐 SSH/端点切换） | EventHub `Subscription{Some}`/`Unsubscribed` 清该会话队列与 drop；`Subscription{None}` 清全部会话队列/游标、控制队列与控制 drop；UI `host_adapter` 清 `host_queue_drops`/`host_control_drops` 与旧 SSH/串口溢出 note/error；**`ssh::sync` 对旧/新 id 调 `EventHub::reset_session` 并移除 `host_queue_drops`**；`serial::poll_worker` active 判定为 `target(s)==vt`，非激活/目标不一致不写回 | `event_hub::tests::subscription_generation_reset_and_unsubscribe_clear_old_queue_and_drops`、`subscription_none_clears_all_session_queues_and_drops`、`reset_session_clears_non_subscribed_ssh_queue_and_drops`；`tests::ui_drop_map_clears_on_subscription_generation_and_unsubscribe`、`ssh_sync_switch_clears_old_drop_ledger_and_overflow_note`、`subscription_none_clears_control_drop_ui_state`；`serial::tests::reset_switch_and_inactive_poll_never_show_stale_screen` |
| **N2** 空 SessionQueue 回收 | `drain` 后移除非空/有 drop 之外的会话；按旧游标换算保留队列游标，不破坏公平轮转 | `event_hub::tests::empty_session_queues_are_reclaimed_and_rr_cursor_stays_fair` |
| **N3** 侧栏/顶栏/状态栏未 memo | 如实记录边界：只有日志/分栏/串口 VT/SSH 网格按版本 memo；侧栏/顶栏/状态栏整树重建留 P2；删除误导性 `region_rev` 声明 | 见本文 §1.2、§6、§7；`app/README.md` 同步 |
| **N4** ProjectsList 回环污染 | 请求 latch 仅启动/重连/创建后发一次；响应不再清 latch，仅在列表变化/对话框错误时标脏；ProjectCreated 刷新成功保持 latch、失败仅在请求号匹配时显示对话框错误（均有状态机测试） | `tests::projects_list_requests_once_and_same_response_does_not_mark_dirty`、`tests::projects_created_refreshes_and_failure_keeps_dialog_error`；r2 复跑指标 `renders=27/240`（r1 29/240，修复前 183/240）、`projects.list=1` |
| **N5** serial resize 清 note | `serial::resize` 与唯一 dead 调用 `serial_tools` 已删除，清 note 路径不存在；SSH resize 失败仅置 note 不清归档缺失 | `grep-proof.txt` 无 `serial::resize`/`serial_tools`；见 §3 删除清单 |
| **N6** `poll_worker` 非激活覆盖 screen | 串口 `poll_worker` active 定义为 `serial::target(s) == vt`（与 `serial::poll` 一致），非激活/目标不一致/代次不匹配快照被忽略 | `serial::tests::reset_switch_and_inactive_poll_never_show_stale_screen`（含目标不一致用例） |
| **N7** 到达率短窗口尖峰 | `elapsed.max(1.0/60.0)`；避免邻帧 1 事件变 1000/s | `tests::adjacent_one_event_polls_do_not_spike_arrival_pressure` |
| **N8** 测试缺口 | 补 F1/F2/F3、raw offset/error/timeout、控制/SSH 可见性、N1/N2/N4/N7、1000 列大尺寸/队列满显式失败、R-F1/R-F2 竞态、ProjectsList 创建路径、SSH sync/Subscription None 清理、快照构建期间并行 UI 调用 | 见 §4 与 §9/§10 测试名；r2 143 passed / 0 failed / 1 ignored |
| **N9** 未验证边界 | 如实保留：真实 Windows 最小化/遮挡 OS 回调、真实串口/SSH/硬件、release 性能收益、与 Host P0 合并后联合运行均未实测；见 §6、§7 | 本文件 §6/§7；`rust-test-summary.txt`/`runtime-*.log` 仅 debug/离屏/模拟 |


## 10. 第二次返工处置（REVIEW-p1-r2：R-F1 / R-F2 + 非阻塞项）

> 复核对象 `e6c50c4`（`REVIEW-p1-r2.md` 未改）；本节记录在 `e6c50c4` 之后新提交的修复，测试/构建/JS/运行时结果均在本树重新执行。

### 10.1 阻塞项

| 项 | 修复 | 确定性测试 |
|---|---|---|
| **R-F1** SSH screen 回放未推进新代次/VT epoch | `ssh::Panel` 分离 Host PTY 流代次 `generation` 与 VT 屏幕 epoch `vt_generation`：`ssh::sync` 重连/切会话推进两者并重置两者；`Frame::Bytes`/`resize`/`screen_snapshot`/`poll_worker` 使用 VT epoch；`frame()` 的 Host 所有权过滤仍用 Host `generation`。`type:"screen"` 回放推进 `vt_generation`、`vt_worker.reset(new_vt, rows, cols)`（清旧命令/丢弃在途旧 epoch 结果并发布新 epoch 空白）后再入队 replay snapshot，本地屏幕置新 epoch 空白；`poll_worker` 以 `vt_generation` 校验快照 generation/revision。 | `ssh::tests::screen_replay_while_worker_busy_advances_epoch_and_never_shows_old_bytes`（解析延迟 150ms 保留到 replay 批次，循环断言任何 `poll_worker` 都不得看到 `old-content`，旧实现必红）；`ssh::tests::poll_worker_ignores_stale_generation_snapshot`（先让旧 worker 快照完成、取得比新 blank 更大的全局 revision，直接断言 `take_new_snapshot(blank_rev, 2)` 为 None 且 `poll_worker` 保持空白，隔离 generation 谓词） |
| **R-F2** 串口 Raw 回执无 token/代次校验 | `Op::Raw { offset, generation, token }` 携带 VT 代次与单调请求 token；Host 回执原样回传同一 op；`Panel` 保存唯一 `raw_in_flight` token；`receive` 仅接受 active 会话+当前代次+当前 offset+当前 token+busy，先消费 token 再交 worker；旧 token/旧代次/旧 offset 迟到回执直接忽略（不改 busy/offset、不投递 worker、不报错）。`reset_vt`/`sync_draft`/目标切换/`recover_from_control_drops`/超时均作废旧 token；超时重试与恢复重试分配新 token。串口 VT note/error 在 `serial_vt_pane` 以既有终端提示样式（danger/普通 text2）可见，并纳入 memo key；复位/端点切换清理旧串口 action error。 | `serial::tests::reset_then_late_old_raw_zero_response_is_ignored`、`watchdog_retry_issues_new_token_and_ignores_old_response`、`slow_host_over_one_second_does_not_pile_up_raw_requests`、`raw_queue_full_reports_explicit_error_and_recovers_with_new_token`、`control_queue_overflow_resets_busy_and_retries`、`reset_switch_and_inactive_poll_never_show_stale_screen` |
| **慢 Host watchdog 退避** | watchdog 仅在当前 token 在途时生效；首次 1.0s 超时立即换新 token 重试一次，之后超时按 2/4/8s 指数延长（上限 8s），成功 outcome 复位为 1.0s；旧 token 回执（含 >1s 慢回执）忽略且不误改当前 busy/offset/屏幕。残余风险：Host 持续 >8s 时仍约每 8s 重试一次，可能排队少量重复 Raw（不二次解析），已在 §7.5 记录。 | `slow_host_over_one_second_does_not_pile_up_raw_requests`（旧回执 1.6s 才到、重试后 1.5s 内无新增 RPC/超时，最终当前 token 正常推进 offset=7）；`watchdog_retry...`（首次超时后超时变 2s） |

### 10.2 非阻塞项

- **N1 残余/端点切换**：`ssh::sync` 在切走/切回同一 id 时清理旧/新 id 的 `host_queue_drops` 与 EventHub 会话队列（新增 `EventHub::reset_session`），测试 `tests::ssh_sync_switch_clears_old_drop_ledger_and_overflow_note`、`event_hub::tests::reset_session_clears_non_subscribed_ssh_queue_and_drops`。`Subscription{None}` 在 EventHub 清空全部会话队列/游标、控制队列与控制 drop，UI 清 `host_control_drops` 与旧串口控制溢出 note/error；测试 `event_hub::tests::subscription_none_clears_all_session_queues_and_drops`、`tests::subscription_none_clears_control_drop_ui_state`。
- **ProjectsList 测试缺口**：新增 `tests::projects_created_refreshes_and_failure_keeps_dialog_error`，覆盖创建成功关闭对话框/追加列表/发送新 ProjectsList/保持 latch，以及失败仅请求号匹配时显示对话框错误、旧请求号迟到失败不覆盖。
- **串口 active 判定**：`serial::poll_worker`/`recover_from_control_drops` 的 active 统一为 `serial::target(s) == vt`；测试扩展 `reset_switch_and_inactive_poll_never_show_stale_screen` 校验目标不一致不写回、恢复目标后接纳。
- **测试加强**：新增 `vt::tests::large_snapshot_build_does_not_block_send_bytes_or_take_outcomes`（`set_snapshot_build_delay_for_test` 模拟大表面快照构建，期间 `take_new_snapshot`/`take_outcomes`/`send_bytes` 均 <50ms 且状态不丢）。
- **文档**：修正本文件 §1/§4/§5/§6/§7/§9 与实际不符处（SSH 回放新 epoch、串口 note 可见出口、watchdog token/退避与风险、端点切换清 control、SSH 非订阅清理、测试/指标计数），并同步 `app/README.md` 行数/测试数与行为说明。

### 10.3 重新验证（本树实测）

- `cargo test --offline --target-dir D:\rune-target`：exit 0；**143 passed / 0 failed / 1 ignored**（新增 9 项，见 [`rust-test-summary.txt`](rust-test-summary.txt)）。
- `cargo build --offline --target-dir D:\rune-target`：exit 0；**47 warnings**（不高于返工前 47，无新增 dead_code/unused；剩余为既有旧路径/display 告警）。
- `node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs`（仓库根）：exit 0；**37 pass / 0 fail**（[`js-guard-summary.txt`](js-guard-summary.txt)）。
- 隔离 fake Host headless（独立临时目录 `D:\rune-p1-r2-b4e8f0`，已清理）：exit 0；`renders=27/240`、`events 16→57`、`lines 43→87`、`drains 1→184`、`pressure=Low`、`queue_drops=0/0`、`backlog_max=16/43`、`projects.list=1`；静态 `log-2000` headless：exit 0，`renders=0/drains=0/events=0/queue_drops=0/0`；原始日志见 `runtime-host-headless.log`/`runtime-static-headless.log`。
- 未验证项不变并如实保留：真实 Windows 最小化/遮挡 OS 回调、真实串口/SSH/硬件、真实 Host 慢 >1s 回执压测、release 性能收益、与 Host P0 合并后联合运行；不截图、不碰桌面宿主。
