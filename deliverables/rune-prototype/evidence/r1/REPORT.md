# R1 整改报告：S4 会话一致性与连接状态 + S5 中文/隔离边界 + 隔离脚本归属

日期：2026-12-18（WSL + Windows 工具链：Node v24.15.0 / cargo 1.100.1 / PowerShell 5.1）
工作区：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/rune-recon`，分支 `rune-recon`，基线 `main 73120cf` / 整改前 HEAD `8f05439`。
范围：只做 S4、S5 与隔离脚本精确归属；S1 性能、S2/S3 视觉交互、Standards 拆分留后续批。
所有 cargo 命令显式 `--target-dir "D:\rune-target"`；隔离校验测试只用 `std::env::temp_dir()` 临时目录；
未合 main、未替换安装、未接真实设备/私钥/生产数据、未重启生产 Host。

证据索引：本目录 `deliverables/rune-prototype/evidence/r1/`。

| 证据文件 | 内容 |
|---|---|
| `cargo-all.txt` | `cargo test --target-dir "D:\rune-target" --bin rune-skylight-prototype`：**22 passed / 0 failed** |
| `cargo-readonly.txt` | `... readonly`：**4 passed / 0 failed**（只读白名单守卫保持） |
| `cargo-overflow.txt` | `... overflow_keeps_stable_line_keys`：**1 passed / 0 failed** |
| `fixture-replay.txt` | `... r1_pure_event_fixture_replay -- --nocapture`：TEMP 纯事件夹具 6 条 `FIXTURE_R1` 回放记录 |
| `expert-before-test.txt` / `expert-after-test.txt` | 专家离线反例（独立 TEMP rustc harness）：整改前 **0 passed / 2 failed**（emoji 实际 `Some("")`；`split_url("http://192.0.2.1:1234")` 未 Err）→ 整改后 **2 passed / 0 failed** |
| `node-host-instance-isolation.txt` | `node --test test\host-instance.test.mjs test\host-isolation.test.mjs`：**10 passed / 0 failed**（含新 PowerShell 纯字符串单测） |
| `node-host-lock-rpc.txt` | `node --test test\host-lock.test.mjs test\host-rpc.test.mjs`：**50 passed / 0 failed** |
| `node-encoding.txt` | `node --test test\encoding.test.mjs`：**6 passed / 0 failed** |
| `node-host-entry-architecture-mutations.txt` | `node --test test\host-entry.test.mjs test\architecture.test.mjs test\architecture-guard-mutations.test.mjs`：**65 passed / 0 failed** |
| `script-selftest.txt` | `host-isolated.ps1 -Action selftest`：`SELFTEST_OK 10`（p4 vs p4-other、空格形式、路径整项等，不启 Host） |
| `script-prevalidation.txt` | `stop -Clean` 三种不匹配/失配场景：均 `REFUSE_STOP`、`exit=1`、`keep.txt present: YES`，零动作 |
| `npm-test.txt` | 全量 `npm test` 结果（见第 6 节） |

## 1. S4 会话一致性与连接状态

### S4-1 禁选未订阅会话 / 源 ID 一致

- **复核记录原文**：`host_source.rs:125–135 只启动首个 serial，log_started永不清除…main.rs:780 点击只改 host_selected。日志事件 HostEvent::LogReset/LogAppend 无 sessionId/连接代次（:396、:412）。于是点击B/SSH后设备卡/标签为B，正文仍A；A被关闭/新建也不重新订阅。` / 整改要求：`最小安全原型可禁选未订阅会话并显式标出源ID`。
- **处理**：
  - `host_source.rs` 新增纯函数 `plan_subscription` 与 `maybe_subscribe`：每次会话列表刷新都重新计算「首个串口会话」；关闭/重建/切换时递增订阅代次 `generation`，取消旧日志线程（`Arc<AtomicU64> active`），不再有 `log_started` 永不清除。
  - `HostEvent` 改为 `Subscription { session_id: Option<String>, generation }` + 带 `session_id / generation / connection` 的 `LogState` / `LogReset` / `LogAppend`；`main.rs` 只接受「当前订阅源 + 当前订阅代次 + 当前连接代次」的事件，旧源/旧代次/旧连接一律丢弃并累计 `host_stale_discarded`。
  - 会话行 `host_session_row`：非订阅会话 `.disabled(true)` + `.focusable(false)` + 文案 `· 未订阅`，`select_host_session` 兜底拒绝；订阅会话显示 `· 已订阅`。`host_selected` 只跟随订阅源，设备卡/标签/日志同源。
  - `host_stream_banner` 常显 `订阅源 <session_id> · 日志流：…`；设备卡副标题追加 `· 源 <session_id>`。
- **证据**：
  - `cargo-all.txt`：`tests::unsubscribed_sessions_cannot_be_selected_and_close_rebuild_clears_log`（B/SSH 不可选、A 关闭清空并显示未订阅、A 重建新代次恢复）。
  - `cargo-all.txt`：`tests::host_events_bind_source_and_generation`（旧订阅/错源/旧连接事件丢弃）。
  - `fixture-replay.txt`：`FIXTURE_R1 A/B/SSH: 首个串口=A…`、`点击/刷新 B/SSH: 仍订阅 A，不换源`、`A 关闭…`、`串口全关: 未订阅…`、`A 重建…`。
- **保留边界**：仍固定订阅「当前列表首个串口会话」，不提供多会话切换/SSH 终端流；未做窗口实拍（S2/S3 后续批）。

### S4-2 事件绑来源与代次

- **复核记录原文**：`日志事件 HostEvent::LogReset/LogAppend 无 sessionId/连接代次（:396、:412）` / `完整方案用sessionId+generation贯穿事件、取消旧订阅`。
- **处理**：`LogState/LogReset/LogAppend` 均携带 `session_id`、`generation`（订阅代次）、`connection`（每次 ws 连接尝试递增）。`main.rs::host_event_is_current` 校验三者；`LogState` 只接受不倒退的连接代次，`LogReset/LogAppend` 必须 ≥ 当前连接代次；旧订阅线程在连接/读取/发送前检查 `active`，取消后退出。
- **证据**：`cargo-all.txt` → `host_events_bind_source_and_generation`（断言 gen0 / B 源 / conn0 / conn1 在重连后均被丢弃，`host_stale_discarded=4`）；`r1_pure_event_fixture_replay`。
- **保留边界**：UI 用单线程顺序应用事件；未做并发压力 soak。

### S4-3 断线/缺口可见

- **复核记录原文**：`host_source.rs:203 连接错误和:249读失败只sleep重连，没有日志流状态…:214 丢弃 snapshot/data之外类型，未报告丢弃/缺口；:243 只max next_seq不检查重复/跳号；重连不传since。main.rs:405 snapshot强制恢复追尾；:417 客户端丢最旧行无累计丢行显示。` / 整改要求：`断线标stale、seq去重/缺口提示、since或明确snapshot截断`。
- **处理**：
  - `StreamTracker`：
    - 连接/读取失败或关闭 → `LogStreamState::Reconnecting` + 原因 + `reconnects` 计数；`LogState` 推送；UI 药丸显示 `HOST 重连中`，横幅显示 `日志流：重连中（stale）` 与原因。
    - 非 `snapshot/data` 帧（含 `stats/state/dropped`、缺失类型、非法 JSON）不再静默：累计 `ignored_frames` 与 `last_ignored_type`，随 `LogState` 上报，横幅显示 `忽略帧 N（类型）`。
    - `data` 帧按行 `seq` 做重复/跳号检测：`seq <= last` 丢弃并计入 `duplicate_seq`；`seq > last+1` 计入 `gap_lines`；无 seq 时保持顺序递增。同时消费服务端流记账字段 `streamSeq/streamLines/streamDroppedLines`，把服务端丢帧造成的行缺口计入 `gap_lines` 与 `server_dropped_lines`（真实 Host 行不带 seq，这一路保证缺口仍可见）。
    - 重连后 Host `/serialLog/stream` 不提供 `since` 游标（已核对 `host/stream.js`），因此明确标记 `snapshot_rebaseline=true` 与 `snapshot_truncated_lines`（`droppedLines` + 客户端 2000 行裁剪）与 `snapshot_archived_lines`；横幅显示 `snapshot 重新基线（无 since 回放）` / `snapshot 截断 X 行/归档 Y 行`。
    - `LogReset` 先裁到 2000 行；`apply_host_event` 客户端因 2000 行上限丢最旧行累计到 `host_dropped_lines`（`LogReset` 与 `LogAppend` 都计），横幅显示 `客户端丢行 N`。
  - `LogStatus` 通过 `LogState` 在状态/计数变化时推送，避免静默。
- **证据**：
  - `cargo-all.txt`：`stream_snapshot_truncates_to_limit_and_reports_rebaseline`、`stream_reports_ignored_frames_and_duplicate_or_gap_sequences`（dup=2/gap=4/ignored=4）、`stream_reports_server_side_dropped_lines_from_frame_accounting`（gap=2/server_dropped=2）、`log_reset_trims_to_max_lines_and_counts_client_drops`（5→+3=8）。
  - `fixture-replay.txt`：`断线/重复/跳号/忽略: dup=1 gap=2 ignored=1 reconnects=1 snapshot_truncated=5 rebaseline=true`。
- **保留边界**：未改 Host 协议，`since` 回放需 Host 侧另立契约；本次采用明确的 snapshot 重新基线/截断标记。

### S4-4 LogReset 裁到 2000；队列预算

- **复核记录原文**：`main.rs:358用无界mpsc，:433一次collect所有待处理事件；模型2000行上限不等于全链路字节预算，LogReset也不裁到2000。` / 要求：`增加队列字节/批量预算、取消和stale状态`。
- **处理**：
  - `main.rs::setup_host` 改 `sync_channel(HOST_EVENT_QUEUE=256)` 有界队列；`poll` 经 `take_host_events` 每次最多取 `MAX_HOST_EVENTS_PER_POLL=64` 条，取满时 `tx.wake_at(now+1/60)` 继续下一帧处理，不再一次 `try_iter().collect()` 全部。
  - `StreamTracker` 的 snapshot 进入事件前裁到 2000 行；`main.rs::LogReset` 再防御性裁到 2000 并计入客户端丢行。
  - 日志线程 `LogEmitter` 用 `try_send`；队列满/断开时累计 `queue_dropped_events` / `queue_dropped_lines`，下一次成功 `LogState` 带出，横幅显示 `队列溢出 X 事件/Y 行`。控制事件（订阅/状态/会话/错误）走阻塞 `send`，避免静默丢订阅。
- **证据**：`cargo-all.txt` → `bounded_queue_counts_overflow_events_and_lines`（cap=1：丢弃 2 事件/5 行，状态携带计数）、`log_reset_trims_to_max_lines_and_counts_client_drops`、`poll_batch_limits_host_events`（64+5 分两批）。
- **保留边界**：未以字节为单位限制队列（按事件数 256 + 单事件最多 2000 行约束）；未做长时间 soak。

### S4-5 snapshot 不打断查看

- **复核记录原文**：`main.rs:405 snapshot强制恢复追尾`。
- **处理**：`apply_host_event` 的 `LogReset` 仅在跟随态（`auto_scroll && pin_bottom`）设置 `pending_bottom` 并吸底；滚离状态保持 `auto_scroll/pin_bottom/first_visible/last_visible/thumb_top` 不变。
- **证据**：`cargo-all.txt` → `snapshot_does_not_interrupt_scrolled_view`（滚离保持 7/20/123；跟随态才 `pending_bottom=true`）。
- **保留边界**：手动滚动与 `auto_scroll` 的同步属 S3，未改。

### S4-6 验证（TEMP 纯事件夹具）

- **复核记录原文**：`TEMP纯事件夹具复验A/B/SSH、关闭重建、断线、重复和跳号后再获授权运行隔离协议测试`。
- **处理**：`host_source.rs` 的 `r1_pure_event_fixture_replay` 不启窗口、不启 Host、不连网络，串联真实 `plan_subscription`/`StreamTracker` 复验六场景并打印 `FIXTURE_R1`；`main.rs` 的 `apply_host_event` 测试用构造事件复验状态机。
- **证据**：`fixture-replay.txt`；`cargo-all.txt`。
- **保留边界**：纯事件夹具覆盖事件模型；未另起真实双会话 Host 做 WebSocket 协议复验（隔离 discovery 校验以 TEMP 目录单测覆盖）。

## 2. S5 中文与隔离边界

### S5-7 UTF-16 代理对

- **复核记录原文**：`host_source.rs:712–722 逐个\uXXXX调用char::from_u32，未组合UTF-16代理对…断言 parse_json(带转义代理对的😀).as_str()==Some("😀") 失败，实际 Some("")。` / 要求：`实现代理对组合/非法代理拒绝，补原始中文、emoji、转义与混排`。
- **处理**：`Parser::hex4` + `Parser::string`：高代理 `D800–DBFF` 必须紧跟 `\u` 低代理 `DC00–DFFF` 并按 `0x10000 + ((hi-D800)<<10 | (lo-DC00))` 组合；孤立高/低代理、错误低代理、非法 hex 一律 `Err`；原始 UTF-8 中文/emoji 路径保持。
- **证据**：
  - 专家离线反例：`expert-before-test.txt` 显示 `unicode_surrogate_pair` 失败 `left: Some("") right: Some("😀")`；`expert-after-test.txt` 显示 `2 passed / 0 failed`（emoji 与 loopback 均转绿）。
  - `cargo-all.txt` → `json_raw_chinese_emoji_and_surrogate_pairs`（原始中文、原始 emoji、`\uD83D\uDE00`、小写 `\ud83d\ude00`、混排、BMP 转义）、`json_rejects_lone_or_broken_surrogates`（7 个非法例）。
- **保留边界**：无。

### S5-8 回环强制

- **复核记录原文**：`host_source.rs:317 的“只支持127.0.0.1”只是报错文案，实际split_url接受任意主机。纯函数测试 split_url("http://192.0.2.1:1234").is_err() 失败` / 要求：`校验回环地址…错误文案与行为一致`。
- **处理**：`split_url` 只接受 `http://127.0.0.1:PORT`、`http://[::1]:PORT`（端口非 0）；统一报错文案 `LOOPBACK_URL_HINT = "Host URL 必须是回环地址 http://127.0.0.1:端口 或 http://[::1]:端口"`，拒绝 192.0.2.1、localhost、0.0.0.0、https、缺端口等；HTTP/WS 的 `Host` 头统一走 `host_authority`（IPv6 加方括号）。
- **证据**：`expert-after-test.txt` → `loopback_only_url ... ok`（整改前失败见 `expert-before-test.txt`）；`cargo-all.txt` → `split_url_accepts_only_loopback`（7 个拒绝例 + 文案含「回环」）。
- **保留边界**：无。

### S5-9 discovery 校验

- **复核记录原文**：`host_source.rs:280 接受任意显式discovery…没有强制实例/回环/标记匹配` / 要求：`校验约定的隔离标记/实例名（与隔离 Host 启动约定对齐：SKYLIGHT_HOME 下的发现文件、--instance），不匹配拒绝；不得只取「最新 discovery」`。
- **处理**：
  - `load_discovery` 必须同时有 `SKYLIGHT_HOME` 与 `SKYLIGHT_INSTANCE`；读取 `$SKYLIGHT_HOME/.host-isolated.json`，校验 `tool == host-isolated.ps1`、`instance == SKYLIGHT_INSTANCE`（合法实例名规则）、`hostHome` 规范化后等于 `SKYLIGHT_HOME`、`hostEntry` 非空、`pid > 0`。
  - discovery 文件：
    - 显式 `SKYLIGHT_DISCOVERY` 必须规范化后位于 `$SKYLIGHT_HOME/skylight` 直接子级，文件名 `host-<pid>-<token8>.json` 的 pid 必须等于标记 pid；
    - 未显式指定时按标记 pid 精确匹配 `host-<pid>-*.json`：0 份报错、>1 份拒绝（明确不按 mtime 取最新），其它 pid 的文件忽略；
    - discovery 内容 `pid` 必须等于标记 pid，文件名 token 后缀必须等于 `token` 推导后缀，`url` 必须通过 `split_url` 回环校验。
  - 标记文件兼容 Windows PowerShell 5.1 `Set-Content -Encoding UTF8` 写入的 UTF-8 BOM（`strip_bom`）；脚本新写入的标记改为无 BOM UTF-8。
  - 文档同步：`FINAL-DELIVERY.md`、`README.md` 的 host 模式示例更新为 `SKYLIGHT_HOME + SKYLIGHT_INSTANCE`。
- **证据**：`cargo-all.txt` → `discovery_accepts_only_isolated_marker_home_instance_and_pid`、`discovery_rejects_missing_marker_wrong_instance_and_wrong_home`、`discovery_rejects_outside_path_pid_mismatch_token_mismatch_and_ambiguous`、`discovery_ignores_other_pid_even_if_newer_and_rejects_non_loopback`（6 个测试，全部用 `std::env::temp_dir()` 临时 home，不启 Host）。
- **保留边界**：不兼容「手工直接启动、未经过 `host-isolated.ps1 start` 写标记」的 Host；这是有意的隔离收紧。

### S5-10 只读与隔离分别测试

- **复核记录原文**：`只读权限与隔离是两件事，需分别测试`。
- **处理**：第五批 `readonly_guard` 4 条保持并复跑；新增 `r1_review_fixes` 的 6 条连接层隔离/发现校验测试与 6 条流/编码测试；只读守卫仍只允许 `host.status` / `sessions.list` 两个 RPC，新增代码未出现禁用写 token。
- **证据**：`cargo-readonly.txt`（4 passed）、`cargo-all.txt`（隔离相关 6 条 + 流/编码 12 条通过）。
- **保留边界**：只读守卫是静态+RPC 参数白名单；本次没有发起任何 Host 写动作。

## 3. 隔离脚本精确归属（`host-isolated.ps1`）

- **复核记录原文**：`host-isolated.ps1:64–65用子串识别命令行，p4会匹配p4-other…:169 所有权清理校验在shutdown/kill之后，拒绝Clean并不撤回先前动作。建议先验标记/精确argv及home，再发任何关闭；用纯字符串单测p4/p4-other，无需启动进程。`
- **处理**：
  - 新增 `Get-Argv`（Windows 引号/反斜杠解析）与 `Test-OwnedArgv`：入口路径必须是完整 argv 项（`Get-FullPath` 规范化后整项相等，拒绝 `main.mjs.bak` 等）；实例只认 `--instance=NAME` 精确等于或 `--instance NAME` 两项精确相等，`p4` 不再匹配 `p4-other`/`p4x`。
  - `Get-MarkerDiscovery` 按标记 pid 精确查找 `host-<pid>-*.json`（多份拒绝，不取最新），内容 pid 必须等于标记 pid。
  - `stop` 流程改为：**先** `Assert-OwnedHome`（tool / instance / hostHome / pid）→ **再** 校验 discovery pid 与进程 argv、pid 文件 pid 与 argv、`-Clean` 标记 → 全部通过后才发 shutdown / Stop-Process / 删除目录；任一不匹配输出 `REFUSE_STOP`、`exit=1`、零动作。进程不存在但 discovery 残留时标记 `STALE_DISCOVERY` 跳过 shutdown（不会误杀无关进程）。
  - 新增 `-Action selftest` 纯字符串单测（不启任何进程）；`test/host-instance.test.mjs` 调用它（缺口：p4 vs p4-other、空格形式、前缀、路径后缀、带空格入口等 10 例）。
- **证据**：
  - `script-selftest.txt`：`SELFTEST_OK 10`。
  - `node-host-instance-isolation.txt`：**10 passed / 0 failed**，含 `host-isolated.ps1 纯字符串单测：p4 与 p4-other 精确匹配（不启 Host 进程）`。
  - `script-prevalidation.txt`：缺标记 / 标记 `p4-other` vs `-Instance p4` / 非 node pid 三种场景 `stop -Clean` 全部 `REFUSE_STOP`、`exit=1`、`keep.txt present: YES`，无 `SHUTDOWN_REQUESTED`/`KILLED`/`CLEANED`。
- **保留边界**：`status` 仍只读显示 latest discovery（无破坏动作）；未在本次重跑完整在线 start→status→stop -Clean（隔离脚本行为已有 p5 历史实测，本次新增纯字符串与前置拒绝证据；过程中一次误触发的隔离 p4 实例已用加固后脚本 `stop -Clean` 干净关闭并删除其 home，未触碰生产 Host）。

## 4. 新增/扩展测试清单

Rust（`host_source.rs`）：
1. `r1_review_fixes::json_raw_chinese_emoji_and_surrogate_pairs`
2. `r1_review_fixes::json_rejects_lone_or_broken_surrogates`
3. `r1_review_fixes::split_url_accepts_only_loopback`
4. `r1_review_fixes::discovery_accepts_only_isolated_marker_home_instance_and_pid`
5. `r1_review_fixes::discovery_rejects_missing_marker_wrong_instance_and_wrong_home`
6. `r1_review_fixes::discovery_rejects_outside_path_pid_mismatch_token_mismatch_and_ambiguous`
7. `r1_review_fixes::discovery_ignores_other_pid_even_if_newer_and_rejects_non_loopback`
8. `r1_review_fixes::stream_snapshot_truncates_to_limit_and_reports_rebaseline`
9. `r1_review_fixes::stream_reports_ignored_frames_and_duplicate_or_gap_sequences`
10. `r1_review_fixes::stream_reports_server_side_dropped_lines_from_frame_accounting`
11. `r1_review_fixes::bounded_queue_counts_overflow_events_and_lines`
12. `r1_review_fixes::r1_pure_event_fixture_replay`

Rust（`main.rs`）：
13. `tests::host_events_bind_source_and_generation`
14. `tests::unsubscribed_sessions_cannot_be_selected_and_close_rebuild_clears_log`
15. `tests::log_reset_trims_to_max_lines_and_counts_client_drops`
16. `tests::snapshot_does_not_interrupt_scrolled_view`
17. `tests::poll_batch_limits_host_events`

Node：
18. `test/host-instance.test.mjs`：`host-isolated.ps1 纯字符串单测：p4 与 p4-other 精确匹配（不启 Host 进程）`

PowerShell 内置：
19. `host-isolated.ps1 -Action selftest`（10 条 argv 归属字符串用例）

既有守卫复跑：`readonly_guard` 4 条、`overflow_keeps_stable_line_keys` 1 条。

## 5. 专家离线反例前后对照

- 整改前（HEAD `8f05439` 的 `host_source.rs`）：`expert-before-test.txt`
  - `independent_review::unicode_surrogate_pair` FAILED：`left: Some("") right: Some("😀")`
  - `independent_review::loopback_only_url` FAILED：`split_url("http://192.0.2.1:1234")` 未报错
  - 结果：`0 passed; 2 failed`
- 整改后：`expert-after-test.txt`
  - `independent_review::unicode_surrogate_pair ... ok`
  - `independent_review::loopback_only_url ... ok`
  - 结果：`2 passed; 0 failed`
- 复现方法：与评审 `rune-review-72916-audit.py` 相同——复制 `host_source.rs` 到 `TEMP/rune-r1-audit/{before,after}`，将 `use rune::Waker;` 替换为 `type Waker = std::sync::Arc<dyn Fn() + Send + Sync>;` 并追加相同 `independent_review` 测试，`rustc --edition=2024 --test` 编译后只运行 `independent_review` 过滤。

## 6. 验证命令与结果

| 命令 | 结果 | 证据 |
|---|---|---|
| `node --test test\host-instance.test.mjs test\host-isolation.test.mjs`（Windows Node） | 10 pass / 0 fail | `node-host-instance-isolation.txt` |
| `node --test test\host-lock.test.mjs test\host-rpc.test.mjs`（Windows Node） | 50 pass / 0 fail（72.6s） | `node-host-lock-rpc.txt` |
| `node --test test\encoding.test.mjs`（Windows Node） | 6 pass / 0 fail | `node-encoding.txt` |
| `node --test test\host-entry.test.mjs test\architecture.test.mjs test\architecture-guard-mutations.test.mjs`（Windows Node） | 65 pass / 0 fail | `node-host-entry-architecture-mutations.txt` |
| `cargo test --target-dir "D:\rune-target" --bin rune-skylight-prototype readonly`（在 `deliverables/rune-prototype/app`） | 4 pass / 0 fail | `cargo-readonly.txt` |
| `cargo test --target-dir "D:\rune-target" --bin rune-skylight-prototype overflow_keeps_stable_line_keys` | 1 pass / 0 fail | `cargo-overflow.txt` |
| `cargo test --target-dir "D:\rune-target" --bin rune-skylight-prototype` | 22 pass / 0 fail | `cargo-all.txt` |
| `cargo test ... r1_pure_event_fixture_replay -- --nocapture` | 1 pass，6 条 `FIXTURE_R1` | `fixture-replay.txt` |
| `npm test`（全量，Windows） | 1882 tests / **1874 pass / 4 fail / 4 skipped**（293.4s）。4 红均为 p5 基线既有：`host-composition`、`intermittent-tools`（serial_session open）、`skylight-migration`（userData locked shell merge）、`storage-root-migration`（concurrency dead lock）；p5 另有的 `userdata-migration-electron` 本次通过。**无新增红**，测试总数 +1 = 新增 PowerShell 单测 | `npm-test.txt` |

注：WSL Linux Node 直接跑 `host-isolation.test.mjs` 会因 `host.paths.pipe` 平台命名差异（`.p4.sock` 结尾）出现 1 条既有平台差异红；Windows Node 跑为 10/10 通过，报告采用任务指定的 Windows 工具链结果。

## 7. 未做 / 延期 / 保留边界

- S1（性能负载口径/复测）、S2（视觉残差）、S3（搜索/复制/暂停/清空/追尾交互）、Standards（模块拆分/状态投影）按任务约定留后续批，本批未越界。
- 未改 Host 侧协议/服务；`/serialLog/stream` 无 `since` 参数，因此重连选择显式 snapshot 重新基线与截断/归档/丢行标记，而非 since 回放。
- 未进行真实 Host 多会话 WebSocket 端到端/断网注入测试；本次验证为 TEMP 纯事件夹具 + Rust 单元测试 + Windows Node 既有回归。隔离 discovery 校验用 TEMP 目录单测，未启动新的隔离 Host 长期运行。
- 未重拍原型窗口截图/未做 S2 像素比对；新增 UI 状态横幅与行禁用仅由编译与状态机单测验证。
- 只读守卫保持（仅 `host.status` / `sessions.list` 以及只读 WS 流）；脚本 `stop` 的 shutdown/kill 只会在隔离脚本所有权校验全部通过后作用于隔离实例。
- 未合 main、未替换安装、未连接真实设备或生产 Host。
