# P1 性能改造证据（Rune 侧）

- 分支：`rune-recon`；基线：`605c5f3`。
- 范围：仅 `deliverables/rune-prototype/app/src/*.rs`、`app/README.md`、`README.md` 证据索引、`evidence/perf-p1/**`；未改 `host/**`、`test/**`、`mcp/**`，未改 `Cargo.toml`（无新依赖）。
- 约束：构建/测试均显式 `--offline --target-dir D:\rune-target`；不接真实串口/SSH/硬件；不安装/重启/杀桌面明窗或宿主进程；不截图；临时运行目录位于 `D:\rune-p1-runtime` 并在取证后删除。

## 1. 设计摘要

### 1.1 每会话独立有界队列 + 公平调度（`src/event_hub.rs`）

- 取代基线共享 `sync_channel(256)` `host_rx` 与 `take_host_events` 每轮固定 64 条：
  - `EventHub`（`event_hub.rs:201`）内部按 `session_key`（`event_hub.rs:213`）把日志订阅/状态/追加、SSH 终端帧、Pty 帧路由到**每会话独立 `SessionQueue`**；其余（Host 状态、会话列表、串口 RPC 回执、错误等）进入**控制队列**。
  - 单会话双上限：事件 `SESSION_QUEUE_MAX_EVENTS=256`、日志行 `SESSION_QUEUE_MAX_LINES=4096`；控制队列 `CONTROL_QUEUE_MAX_EVENTS=256`。
  - 发布侧对同会话连续、同代次同连接的 `LogAppend` 做尾部合并，按 `SESSION_APPEND_COALESCE_LINES=256` 行分块（`event_hub.rs:282`）；单帧超过 `MAX_SNAPSHOT_LINES=2000` 的尾部保留、截断行数显式计入该会话 `dropped_lines`。
  - 队列满时丢最旧事件并累计到该会话 `QueueDrops { dropped_events, dropped_lines }`；控制队列同样独立记账。
  - `drain`（`event_hub.rs:395`）：控制队列先取至多 `control_events`；会话按轮转游标公平分配，每会话受 `per_session_events/lines` 与总预算 `max_total_*` 双重约束；单个大事件在空批时允许越过总行预算一次并留在下一轮，避免饿死；超出预算的积压留给下一轮，`has_remaining` 决定后续泵送时刻。
  - 唤醒合并：`EventHub.wake()` 用 `wake_pending` 原子标记，洪泛发布只触发一次 UI 唤醒；`poll` 泵送前 `clear_wake`。
- 显式缺口对用户可见：`State::apply_queue_drops`（`main.rs:478`）把累计值按 `max` 合并进 `host_queue_drops`、活动/缓冲 `LogStatus.queue_dropped_events/lines`，并标记 `STATUS/SIDEBAR/LOG/SPLIT/TOPBAR`；既有 `host_stream_banner_state` 显示「队列溢出 N 事件/M 行」并置 warn（测试 `per_session_overflow_is_accounted_and_visible_in_banner`）。

### 1.2 脏区域局部刷新

- `region` 位定义（`main.rs:590` 起）：`TOPBAR/SIDEBAR/LOG/SPLIT/TERMINAL/STATUS/SEND/OVERLAY/OBSERVE`；`State::mark_dirty`（`main.rs:441`）累加 `dirty_bits`/`pending_dirty` 并推进按区域 `region_rev`。
- 事件投影只标记相关区域：例如 `LogAppend` 活动会话只标 `LOG|SPLIT|STATUS`，后台会话只推进该会话缓冲 `revision`（仅当该会话在分栏时标 `SPLIT`），不再递增活动 `log_revision`；`Pty` 只标 `TERMINAL|STATUS`；`SSH RPC`、串口 RPC、状态、会话列表各有对应位（`host_adapter.rs` `apply_host_event` / `apply_buffer_*`）。
- `poll` 仅在 `pending_dirty`、定时器/交互变化或本区域数据版本变化时返回 `true`；动作/后台缓冲更新不再产生无条件 `changed`。
- view 层按重区域 memo：
  - `log_viewport`（`display.rs:3968`）按 `log_revision/可见行数/总行数/wrap/HEX/解析/时间/等级/选中/搜索/主题/滚动跟随等` 版本 memo，根 key 保持 `"log"`；行级已有 `log-row-{seq}` memo。
  - `split_pane`（`display.rs:3009`）按副栏缓冲 `revision+1/行数/是否 SSH/主题` memo，不再每帧重建最多 120 行。
  - `serial_vt_pane`（`display.rs:3780`）按 `VtSnapshot` 的 `revision/rows/cols/alternate/主题/vt 目标` memo。
  - `ssh_terminal`（`display.rs:8425`）终端网格按 `generation/snapshot revision/rows/cols/主题` memo。

### 1.3 VT 解析移出 UI 前台（`src/vt.rs`）

- `VtWorker`（`vt.rs:261`）懒启动每面板独立后台线程（`vt_worker_loop`，`vt.rs:492`），Drop 时发 shutdown 并 join；共享队列有界：命令数 `128`、字节数 `512 KiB`。
- UI 不再持有 `vt100::Parser`：`serial::Panel`（`serial.rs:37`）与 `ssh::Panel`（`ssh.rs:59`）改为 `vt_worker: VtWorker + screen: Arc<VtSnapshot>`；快照是不可变 `VtSnapshot`，行按同样式单元格预分组为 `VtRun`（`snapshot_from_screen`，`vt.rs:129`），光标/反色/粗体/CJK 宽度在后台完成；`contents()` 保留测试/诊断语义。
- 串口 raw 路径：`serial::receive` 只把原始 `Result<Json,String>` 交给 `send_serial_raw`（`vt.rs:392`）；worker 内完成 base64 解码、32 KiB/offset 校验、`lostBytes` 解析与 `parser.process`，产出 `SerialRawOutcome`；UI `serial::poll_worker`（`serial.rs:234`）按 `session/generation/offset` 校验后推进 offset/note/error，错误显式 `host_action_error` 并关闭 VT。
- SSH 路径：`ssh::frame` 把 `Bytes` 交给 `send_bytes`（`vt.rs:384`）、屏幕重建交给 `screen_snapshot`、resize 交给 `resize`；后台按代次顺序执行，旧代次字节在 `Reset` 清队列/代次门控丢弃并计数；`ssh::poll_worker`（`ssh.rs:361`）只搬运新快照。
- 不静默丢字节：`send_bytes/screen_snapshot/resize` 队列满时有界等待（条件变量背压）；等待超时/后台不可用时返回 `false`，调用方把状态置为显式错误/note（`terminal 解析队列不可用…`）并标记脏区域，而不是静默丢字节。单个命令大于字节上限时允许在空队列中通过，避免自我阻塞（队列总内存仍有界）。
- 会话切换/重连：`serial::reset_vt`（`serial.rs:150`）与 `ssh::sync` 推进 generation，`VtWorker::reset` 清空旧命令/结果并插入 `Reset`；`serial::sync_draft` 切换 owner 时重置面板。

### 1.4 负载自适应合帧

- `adaptive_limits`（`event_hub.rs:76`）按队列深度、行数、到达率、上一帧 apply 耗时给出 `Pressure::{Low,Medium,High}` 与 `DrainLimits`：
  - Low：96 事件/1536 行总预算、每会话 16/512、合并 256、`refresh_interval=0`（即时）；
  - Medium：同量级预算但合并 512、刷新间隔 `1/30s`；
  - High：72 事件/1536 行总预算、每会话 12/384、合并 1024、刷新间隔 `50ms`。
- `poll` 在未到 `next_pump_at` 且压力非 Low 时只做轻量闸门轮询（`gated_polls`），`wake_at(next_pump_at)` 延后；到达后继续推进积压（`adaptive_pacing_gates_backlog_and_bounds_work_per_pump`）。发布侧分块 + 取出侧自适应合并共同限制单事件大小/事件数，内存受双上限约束。

### 1.5 隐藏/最小化暂停绘制、恢复同步

- `App::on_visibility(window_visibility)` + `poll` 中 `Tx::window_visible()` 兜底同步；`State::set_window_visible`（`main.rs:456`）：
  - 隐藏：`hide_count++`，清 `hidden_dirty`；`poll` 继续收事件、应用投影（含后台缓冲/VT worker 结果，`hidden_events_applied` 计数），但不提交绘制（`poll` 返回 `false`，`pending_dirty` 累积到 `hidden_dirty`）。
  - 恢复：`show_count++`，把 `hidden_dirty | ALL` 标脏、`next_pump_at=0`，`tx.instant(); tx.request_poll()` 触发一次对齐当前缓冲/快照的全量重绘；`poll` 把 pending 并入 changed。
  - 隐藏期间队列仍按同一有界策略运行；溢出通过 `apply_queue_drops` 进入 `host_status`，显示时横幅可见（`hidden_overflow_is_accounted_and_reported_after_show`）。

### 1.6 兼容性

- 现有 UI 风格/交互/文本未改动；`streamSeq/streamLines/streamDroppedLines/dropped/gap_lines/queue_dropped_events/queue_dropped_lines` 字段语义沿用；Host 分段 gzip/raw 索引读取路径与协议解析未动（`host_source.rs` 仅做事件生产签名/唤醒调用替换与旧 emitter 删除）；`Cargo.toml` 无变更（`vt100`/`base64` 仍在后台 `vt.rs` 使用）。

## 2. 新增入口

| 入口 | 位置 | 说明 |
|---|---|---|
| `event_hub::EventHub` / `EventSink` | `src/event_hub.rs:201` / `:250` | 每会话+控制有界队列、发布合并、唤醒合并 |
| `event_hub::session_key` | `src/event_hub.rs:213` | 事件归属路由 |
| `event_hub::adaptive_limits` | `src/event_hub.rs:76` | 负载分档与预算/节流参数 |
| `EventHub::drain` | `src/event_hub.rs:395` | 轮转公平批取 + 取出侧合帧 + 累计缺口 |
| `vt::VtWorker` | `src/vt.rs:261` | 每面板后台 VT 线程/有界队列/背压/代次重置 |
| `vt::snapshot_from_screen` | `src/vt.rs:129` | 后台把 `vt100::Screen` 转为预分组 run 的不可变快照 |
| `vt_worker_loop` / `send_bytes` / `send_serial_raw` | `src/vt.rs:492` / `:384` / `:392` | 后台解析循环、SSH 字节/串口 raw 投递 |
| `serial::poll_worker` / `serial::resize` | `src/serial.rs:234` / `:169` | UI 消费串口快照/结果、VT 尺寸切换 |
| `ssh::poll_worker` | `src/ssh.rs:361` | UI 消费 SSH 快照 |
| `State::mark_dirty` / `set_window_visible` / `apply_queue_drops` | `src/main.rs:441` / `:456` / `:478` | 区域脏标记、可见性切换、缺口记账 |
| `window_visibility` 钩子 | `src/main.rs:1895` | 注册到 `App::on_visibility` |
| `poll` | `src/main.rs:1899` | EventHub 泵送、自适应闸门、隐藏暂停、VT 结果消费 |
| `display::log_viewport` / `split_pane` / `serial_vt_pane` / `ssh_terminal` memo | `src/display.rs:3968` / `:3009` / `:3780` / `:8425` | 局部重算边界 |
| `SKYLIGHT_P1_METRICS` 指标日志 | `src/main.rs:2194` / `:2202` | 可选 stderr `P1_METRICS ...`（默认关闭，不参与渲染） |

## 3. 删除/替换清单（基线 `605c5f3`）

| 删除项 | 基线位置 | 替代 |
|---|---|---|
| `HOST_EVENT_QUEUE = 256` 共享通道 | `main.rs:463`, `host_adapter.rs:18` | `EventHub` 每会话/控制队列 |
| `MAX_HOST_EVENTS_PER_POLL = 64` | `main.rs:464` | `adaptive_limits` 总/单会话预算 |
| `take_host_events` 固定 64 切片 | `host_adapter.rs:837` | `EventHub::drain` 轮转批取 |
| `State.host_rx: Option<Receiver<HostEvent>>` | `main.rs:355` | `State.host_hub: Option<Arc<EventHub>>` + `waker` |
| `HostEvent::Pty(u64, Frame)`（无会话归属） | `host_source.rs` | `HostEvent::Pty(String, u64, Frame)` 按会话路由 |
| `LogEmitter` 全局 `try_send` 丢事件累计 + `status_with_queue` 补发状态 | `host_source.rs:1503-1584` | `LogEmitter { sink: EventSink }` 统一发布；缺口由 `EventHub` 按会话记账，UI `apply_queue_drops` 合并 |
| `send_main` 阻塞 `send`（控制/日志分离口径） | `host_source.rs` | 所有事件统一 `EventSink::publish`（非阻塞、显式记账） |
| 生产线程各自 `(waker)()` 唤醒调用 | `host_source.rs` 全链路 | `EventHub::wake` 合并唤醒 |
| `serial::Panel.parser: vt100::Parser` + 前台 base64/解析/校验 | `serial.rs:36`, `serial.rs:receive` | `vt_worker + screen: Arc<VtSnapshot>`，解码/解析在 `vt.rs` |
| `ssh::Panel.parser: vt100::Parser` + 前台 `parser.process` | `ssh.rs:58`, `ssh.rs:frame` | `vt_worker + screen: Arc<VtSnapshot>` |
| 旧单测：`poll_batch_limits_host_events`、`bounded_queue_counts_overflow_events_and_lines`、`queued_append_retains_bounded_tail_and_accounts_discarded_prefix`、`serial::tests::vt_chunks_and_alt` | `main.rs` / `host_source.rs` / `serial.rs` | 迁移到 `event_hub::tests::*`（9 项）、`vt::tests::*`（5 项）、`ssh::tests::stream_generation_and_ownership` 与 `main.rs` 新集成测试 |
| 旧 `host_adapter` / `host_source` 注释与模块说明中的「有界队列批取」 | `app/README.md:216`, `host_adapter.rs:2` | 更新为 EventHub/脏区域说明 |
| 无条件事件驱动 `tx.instant()` + `changed=true` 主路径 | 基线 `poll` 事件处理 | 仅保留 `set_window_visible(true)` 恢复显示时的一次 `tx.instant()`（`main.rs:469`） |

Grep 证明见 [`grep-proof.txt`](grep-proof.txt)：旧符号当前源码 0 命中；`vt100::Parser`/`parser.process` 仅存在于 `src/vt.rs` 后台 worker；`tx.instant()` 仅出现在 `main.rs:469` 恢复显示分支。剩余 `sync_channel` 仅为既有有界命令/RPC 通道（如 `HostCommand` 32、SSH/烧录/B6 控制队列），不承载 Host 事件总线。

## 4. 测试命令与结果

### Rust（最终树，离线，target 在 D 盘）

```text
cd deliverables/rune-prototype/app
cargo test --offline --target-dir D:\rune-target
# test result: ok. 113 passed; 0 failed; 1 ignored
cargo build --offline --target-dir D:\rune-target
# Finished dev profile ...; exit 0（既有 warnings 52 条均为旧代码未使用项，无新增 P1 告警）
```

P1 直接相关单测 23 项全部通过，清单见 [`rust-test-summary.txt`](rust-test-summary.txt)，覆盖：

- `event_hub::tests::*`：会话隔离与轮转公平、洪泛不饿死安静会话、发布合帧/内存有界、按会话溢出记账、单帧超限截断记账、控制队列上限记账、单事件超总行预算不丢、自适应分档、取出侧自适应合并上限。
- `vt::tests::*`：后台分块字节/样式 run、CJK 跨块、alt-screen/光标/应用光标键、reset 代次门控过时命令、串口 raw 后台解码/offset/lost/错误、空快照。
- `ssh::tests::stream_generation_and_ownership`：SSH 代次过滤/屏幕快照/尺寸。
- `tests::*`（`main.rs`）：EventHub 公平与背景缓冲不重绘活动日志、按会话溢出横幅可见、隐藏暂停/恢复对齐、隐藏溢出恢复后可见、自适应闸门与单轮预算、分栏只标 `SPLIT` 区域。

### JS 护栏

```text
node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs
# tests 37 / pass 37 / fail 0
```

（结果见 [`js-guard-summary.txt`](js-guard-summary.txt)。）

## 5. 运行时路径与回归数据（隔离、非截图）

### 5.1 隔离 fake Host + 真实 debug 可执行文件 headless

- 启动既有 `scripts/b2-fake-host.mjs`（Windows Node；隔离 home `D:\rune-p1-runtime\host-home`，实例 `p1`；仅本机 loopback，不接串口/SSH）。
- 运行 `D:\rune-target\debug\rune-skylight-prototype.exe`（**Host 正式入口路径**：`SKYLIGHT_SOURCE=host` + `SKYLIGHT_HOME` + `SKYLIGHT_INSTANCE`，无 `--scene`），headless 离屏 `--frames 240 --size 1280x820 --scale 1 --trace ...`，`SKYLIGHT_P1_METRICS=1` 输出指标。
- 退出码 0；240 帧；stderr 原始记录见 [`runtime-host-headless.log`](runtime-host-headless.log)：

| 指标 | 首次采样 | 末次采样 | 说明 |
|---|---:|---:|---|
| `drains` | 1 | 184 | 泵送持续运行，fake Host snapshot + 400ms tick 事件均经 EventHub 进入 |
| `events` / `lines` | 14 / 67 | 248 / 117 | 首轮含 A/B snapshot，后续 tick 追加 |
| `backlog_max` (events/lines) | 14/67 | 14/67 | 低负载，无积压 |
| `pressure` | Low | Low | 低负载不额外闸门 |
| `apply_ms` | 0.305 | 0.033 | 首次含 snapshot 应用；后续 0.015–0.033 |
| `renders` | 0 | 183 | 仅在事件让视图变脏时提交重绘（240 帧中非每帧） |
| `queue_drops` (events/lines) | 0/0 | 0/0 | 无溢出，正常数据未丢 |
| `gated_polls` | 0 | 0 | 低负载无节流 |

- 采用 fake Host 以保持「不接真实硬件、不碰桌面宿主」边界；运行结束后按精确 PID 停止 fake Host 并清理 `D:\rune-p1-runtime`。

### 5.2 静态场景 headless（验证空闲不重绘）

- `--scene log-2000 --frames 60 --size 1280x820 --scale 1`（无 Host 事件）；退出码 0；`P1_METRICS` 两次采样均 `renders=0`、`drains=0`、`events=0`、`queue_drops=0/0`（[`runtime-static-headless.log`](runtime-static-headless.log)）。说明无变化时 `poll` 不再无条件要求重绘。

### 5.3 度量边界

- 以上为 **debug/headless 离屏** 运行（Rune 虚拟时钟），不是真实窗口帧间隔，也不作为 CPU/帧耗时提升的度量；`--frames` 强制离屏绘制，CPU/帧耗时不具代表性。本证据仅用于验证**运行时路径、事件批取、局部重绘与缺口统计路径**不崩溃且按预期计数。
- 真实窗口/最小化由 OS 驱动的可见性事件未在本轮 UI 运行中触发；隐藏/恢复行为由单元测试通过 `window_visibility`/`Tx.window_hidden` 与 `poll` 状态机验证。

## 6. 模拟/真实、已测/未测边界

| 范围 | 已测（模拟/单测/隔离 headless） | 未测/边界 |
|---|---|---|
| Host 事件总线/公平/预算/溢出 | `event_hub` + `main` 集成单测；fake Host headless 实跑低负载路径 | 真实多会话洪泛/极端到达率下的真实 Host 长稳压测未做；溢出测试注入模拟事件 |
| 自适应合帧/降频 | 单测验证 High 档闸门、单轮预算、合并块拆分与高负载合并 | 真实 release 窗口高负载帧率/延迟收益未测量；`refresh_interval` 为 50ms 档 |
| 局部刷新 | 单测验证背景缓冲不推进活动 `log_revision`、分栏 `SPLIT` 区域版本独立、无事件静态 `renders=0`；headless 无 memo 根 key 警告 | 未做真实滚动/选择/悬浮交互的像素级或帧耗时对比（按规则不截图）；侧栏/顶栏仍整树重建（备忘在 P2） |
| 后台 VT | `vt` 单测覆盖分块字节、CJK、alt-screen、代次重置、串口 raw 解码/offset/lost/错误；`ssh` 单测代次/快照 | 真实串口 raw RPC/真实 SSH PTY 未接；超过 5s 队列拥堵的显式报错路径仅有代码路径，无长稳压力注入；VT 队列背压可能短暂阻塞调用线程（有 5s 上限并显式失败） |
| 隐藏/最小化 | 单测覆盖隐藏继续应用事件、不返回重绘、恢复 `instant+request_poll` 对齐、隐藏溢出恢复后横幅可见 | 未在真实 Windows 最小化/遮挡事件下采集 OS 可见性回调时序；未调用真实桌面窗口脚本 |
| 兼容性/回归 | 既有 113 项 Rust 测试（含协议投影/只读守卫/overflow/历史观察等）与 JS 37 项护栏全过；Host 分段 gzip/raw 索引读取源码未改 | 真实 Host 多进程拉起/嵌入式宿主生命周期未在本轮运行（按任务不安装/不重启/不杀宿主）；未做 release 性能复测 |

## 7. 剩余风险与 P2 建议

1. **每会话溢出计数为累计值**：同 session id 重新订阅后 `host_queue_drops`/`EventHub SessionQueue.drops` 不按代次重置，可能在新订阅上仍显示历史累计溢出；P2 可在 `Subscription` 新代次时按会话重置（需与缓冲状态同步），并继续保留上一代用户在缓冲区中的历史证据口径确认。
2. **VT 背压位置**：当前 SSH 字节/屏幕命令从 UI `apply_host_event` 投递，队列满时 UI 线程有界等待（5s 超时后显式报错）。P2 可改为 Host 生产线程直接投递到对应 worker（或 UI 侧非阻塞双缓冲 + 显式重同步），把背压从 UI 线程移走。
3. **局部重建边界**：日志视口/分栏/串口 VT/SSH 网格已 memo；侧栏 `host_tree`、顶栏、状态栏仍随每次提交构建（元素量小），P2 可按 `region_rev[SIDEBAR/TOPBAR/STATUS]` 与必要交互/主题状态包 memo，并做真实交互树/性能复测。
4. **真实环境压测与观测**：P2 在隔离 fake Host 上增加高到达率洪泛与隐藏/恢复场景的 release 采样（复用 `perf-p4.ps1` 口径，不截图），对 `P1_METRICS` 指标做基线对比；补充真实 Windows 可见性回调日志。
5. **串口 raw 轮询间隔**：仍保持 150ms 轮询节奏与现有 `byteOffset` 语义；若 Host 侧支持推送可减少空轮询（属 Host/P2 协同项）。

## 8. 文件索引

- 实现：`deliverables/rune-prototype/app/src/event_hub.rs`、`vt.rs`、`main.rs`、`host_source.rs`、`host_adapter.rs`、`serial.rs`、`ssh.rs`、`display.rs`。
- 文档：`deliverables/rune-prototype/app/README.md`（P1 模块/说明）、`deliverables/rune-prototype/README.md`（证据索引）。
- 证据：`runtime-host-headless.log`、`runtime-static-headless.log`、`rust-test-summary.txt`、`js-guard-summary.txt`、`grep-proof.txt`、本文件。
