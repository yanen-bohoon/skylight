# P1 返工复核（r3）

- 复核对象：`9275027`（基于 `e6c50c4`，`REVIEW-p1.md` / `REVIEW-p1-r2.md` 未被修改；复核前 `rune-recon` 工作树干净）
- 复核基线：`e6c50c4`（`REVIEW-p1-r2.md`，需返工）及原始验收 spec
- 结论：**通过**（阻塞问题 **0** 项；保留非阻塞观察与未验证边界）

> 复核方式：只读审阅 `9275027` 的源码、测试、README/证据差异，独立执行 grep、`cargo test`、`cargo build`、JS 护栏、隔离静态 headless 与隔离 fake Host headless；仅新增本报告文件，未截图，临时目录与 fake Host 进程已清理。

---

## 1. 重点 ①：R-F1 SSH Host 代次 / VT epoch 隔离与 screen 回放

### 实现核对

- `ssh::Panel` 已分离 `generation`（Host PTY 流所有权代次）与 `vt_generation`（VT 屏幕 epoch），默认均为 0（`ssh.rs:99-100`）。
- `ssh::sync` 切换/重连时同时推进两者：Host `generation = next`、与 `Op::Watch(next)` 绑定；VT `vt_generation` 递增后 `vt_worker.reset(vt_generation, 24, 80)` 并发布新 epoch 空白屏（`ssh.rs:129-165`）。`frame()` 入口仍以 `p.generation != generation || p.id.is_none()` 做 Host 流所有权过滤（`ssh.rs:292-296`），Host 代次与 VT epoch 不再混用。
- `frame` 的 `Bytes` 投递使用 `p.vt_generation`（`ssh.rs:304-305`），`resize` 使用 `p.vt_generation`（`ssh.rs:362`）。`type:"screen"` 回放（`ssh.rs:333-361`）：
  1. `replay_epoch = p.vt_generation.wrapping_add(1)`，立即更新 `p.vt_generation`；
  2. `p.vt_worker.reset(replay_epoch, rows, cols)` 在 worker 锁内清空旧命令队列/旧 outcomes，更新 `inner.generation` 并同步发布新 epoch 空快照，因此旧 epoch 正在锁外解析的批次完成后因 `inner.generation != current_generation` 被丢弃，旧快照/outcomes 均不能发布（`vt.rs` worker 发布前校验）；
  3. 再入队 `screen_snapshot(replay_epoch, ...)`；
  4. 本地 `p.screen = blank(replay_epoch, rows, cols)`，等待新 epoch 回放快照。
- `ssh::poll_worker` 以 `s.ssh.vt_generation` 作为期望 epoch，调用 `take_new_snapshot(s.ssh.screen.revision, generation)` 并再次校验 `snapshot.generation == generation`（`ssh.rs:388-405`）；旧 epoch 快照即使 revision 更大也不会写回。VT epoch 在多次切换/回放中单调递增（`wrapping_add`），没有复用同一 epoch 的窗口，属于持久隔离。

### 判定结论与测试

- **持久 epoch 隔离成立**：Host 所有权只看 Host `generation`，VT 内容只看 `vt_generation`；screen 回放推进 epoch、重置 worker、换空白屏，旧 epoch 在途结果全部失效；Bytes/resize/snapshot 均绑定 VT epoch，frame 所有权仍绑定 Host 代次。
- `ssh::tests::screen_replay_while_worker_busy_advances_epoch_and_never_shows_old_bytes`（`ssh.rs:688-737`）：用 `parse_delay=150ms` 把旧 `old-content` 留在 worker 锁外解析，同 Host 代次收到 screen 回放后断言 `vt_generation` 递增、Host `generation` 不变、本地屏幕为新 epoch 空白；循环调用 `poll_worker` 断言任何时刻都不得看到 `old-content`，直到 `replayed` 到达。确定性成立；在旧实现（回放不推进 epoch/reset worker，旧快照同 generation 且 revision 更大）下会稳定看到旧内容并变红。
- `ssh::tests::poll_worker_ignores_stale_generation_snapshot`（`ssh.rs:657-686`）：已按 r2 建议加强——先让旧 epoch（1）worker 发布空快照，再开始解析旧字节时为本 epoch（2）创建 blank，使旧快照完成后的全局 revision 大于 blank revision；随后直接断言 `take_new_snapshot(blank_revision, 2)` 为 None 且 `poll_worker` 保持空白。该用例真正隔离了 generation 谓词（若移除 generation 校验而只比 revision 会变红）。
  - 严格说明：若把该测试按旧 API 等价改写回 `e6c50c4`，它本身不会变红，因为旧 `VtWorker::take_new_snapshot` 已有 generation 检查；R-F1 的真实旧缺陷（SSH 回放沿用了同一 Host generation 作为 VT epoch）由上面的 `screen_replay_while_worker_busy...` 用例确定性覆盖并必红。两者互补，不构成功能缺口。

---

## 2. 重点 ②：R-F2 串口 Raw token / 代次 / watchdog 退避

### 实现核对

- `Op::Raw { offset, generation, token }`（`serial.rs`、`host_source.rs:780` 构造 `serial.raw.read` 时只取 `offset`，Host 回执按同一 `op` 原样回传；`host_source.rs:790` HostEvent::Serial 携带 op）。旧无 token 元组 `Op::Raw(...)` 已无命中。
- `Panel` 新增 `raw_seq`、`raw_in_flight: Option<u64>`、`raw_timeout_s: f64`；token 由 `raw_seq.wrapping_add(1).max(1)` 生成，**不随 reset/切换复位**，身份唯一。
- `serial::receive`（`Op::Raw` 分支）：
  - 先要求 `raw_in_flight == Some(expected_token)`，随后校验 `s.serial.vt == Some(id)`、`vt_generation == op_generation`、`offset` 一致、`token == expected_token`、`busy`；任一不符直接忽略，不改 busy/offset/note、不投递 worker。
  - 通过后先消费 `raw_in_flight = None`，再 `send_serial_raw(generation, id, offset, result)`；队列满则复位 busy/next/timeout 并显式 note/error；成功则保持 busy 直到 worker outcome 推进 offset，`busy_since = s.now`、timeout 复位 1.0s。
- token 失效路径：`reset_vt`（toggle/重置）清 `raw_in_flight`、timeout 归 1、busy/next 清零并推进 generation；`sync_draft` 切换同样清 token/timeout 并推进 generation；`serial::poll` 目标不一致清 token/busy/timeout；`recover_from_control_drops` 清 token/timeout 并复位 busy 触发新 token 重试；watchdog 超时清 token 后同轮发新 token。
- watchdog：仅当 `busy && raw_in_flight.is_some()` 时计时；首次 1.0s 超时立即换新 token 重试，之后每次超时 `raw_timeout_s = (raw_timeout_s * 2.0).min(8.0)`，形成 1→2→4→8s（上限 8s）退避；成功 outcome 复位 1.0s。旧 token 迟到回执被 `raw_in_flight`/token 校验拒绝。
- 串口 note/error 已接入 `display::serial_vt_pane`（`display.rs:3835-3903`），复用既有 `text(...).key("serial-vt-note")` 提示样式，danger marker 与普通文本区分，并把 `serial.note`/`host_action_error` 纳入 memo key。

### 新增测试核对

`serial.rs` 5 个 R-F2 测试均存在并通过：
- `reset_then_late_old_raw_zero_response_is_ignored`（`serial.rs:753`）：reset 后旧 `Op::Raw(0)` 迟到回执不写屏幕、不改当前代次 busy/offset。
- `watchdog_retry_issues_new_token_and_ignores_old_response`（`serial.rs:807`）：首次超时后换新 token 并置 `raw_timeout_s=2.0`，旧 token 回执忽略、当前 token 正常推进。
- `slow_host_over_one_second_does_not_pile_up_raw_requests`（`serial.rs:873`）：旧回执 >1s 才到，重试后 1.5s 内无新增 RPC/超时，最终当前 token 推进 offset=7。
- `raw_queue_full_reports_explicit_error_and_recovers_with_new_token`（`serial.rs:930`）：worker 队列满显式报错/note，随后用新 token 恢复。
- `control_queue_overflow_resets_busy_and_retries`（`serial.rs:984`）：控制溢出作废旧 token、复位 busy 并显式提示重试。
- 另有 `reset_switch_and_inactive_poll_never_show_stale_screen`（`serial.rs:640`）覆盖重置/切换/目标不一致不写回。

### 竞态 / 死锁 / 重复解析评估

- 未发现新的死锁：`receive`/`poll` 仅调用 `VtWorker::send_serial_raw`（短锁 `try_push`）；worker 解析/快照构建在锁外；`recover_from_control_drops` 与 `ssh::sync` 不在持有 EventHub/VtWorker 锁的路径中回调 UI。
- 未发现重复解析：UI 端 token/offset/generation/busy 四重校验，worker 端 `offset < raw_next_offset` 直接返回 outcome 不二次解析；旧 token 迟到回执在 `receive` 即被丢弃，不进入 worker。
- 非阻塞残余：
  1. `serial::receive` 校验的是 `s.serial.vt == Some(id)`，未直接调用 `active(s)`（即 `serial::target(s) == vt`）。按主 poll 顺序，队列事件消费早于 `serial::sync_draft`/`serial::poll`：若选中目标已变化，旧回执即使瞬时通过也会在同轮被 `sync_draft` reset 新 generation/清 worker，或由 `poll` 的 target 不一致分支清 vt/token，未找到可见的旧屏泄漏路径；建议后续统一为 `active(s)` 以与 README「active 会话」措辞完全一致。
  2. `poll_worker` 接受 outcome 时校验 session/generation/offset/busy，不校验 token/in-flight；若在等待 worker outcome 期间发生控制溢出恢复，可能多发一次同 offset Raw，旧 outcome 仍因 offset/generation/busy 与 worker 去重而不会二次解析，但可能多一轮 RPC/提前清 busy，属非阻塞性能残余。
  3. 超时路径 enqueue 失败时只写 note/next，未把 `raw_timeout_s` 复位为 1.0（下一次成功后才复位）；影响仅为退避时长。
  4. Host 持续 >8s 时仍约每 8s 重试一次，可能排队少量重复 Raw；README §7.5 已如实记录，不二次解析。
  5. RX 解析失败时 `poll_worker` 会把 `vt=None` 并写 `serial.note`/`host_action_error`；此时 `serial_vt_pane` 不再显示，解析错误 note 的可见出口仍受限（watchdog/控制溢出的 note 在 VT 激活期间可见）。属既有可见性残余，不影响 R-F2 的 token/回退闭环。

---

## 3. 重点 ③：非阻塞返工项核对

- **SSH 切代清 drop/note**：`ssh::sync` 对旧/新 id 删除 `host_queue_drops` 并调用新增的 `EventHub::reset_session(stale)` 清理未订阅 SSH 会话队列与 drops（`ssh.rs:143-150`，`event_hub.rs`），同时 `p.note.clear()`；测试 `ssh_sync_switch_clears_old_drop_ledger_and_overflow_note`、`event_hub::tests::reset_session_clears_non_subscribed_ssh_queue_and_drops` 通过。
- **`Subscription{None}` 清 control**：`EventHub::reset_all` 现清 `inner.sessions`、`rr_cursor`、`inner.control`、`inner.control_drops`；`host_adapter` 对应清 `host_control_drops` 及旧串口控制溢出 note/error；测试 `subscription_none_clears_all_session_queues_and_drops`、`tests::subscription_none_clears_control_drop_ui_state` 通过。
- **ProjectsList 创建/错误测试**：`tests::projects_created_refreshes_and_failure_keeps_dialog_error`（`main.rs:3714`）覆盖成功追加/刷新/保持 latch，以及失败请求号匹配才显示对话框错误、旧请求号迟到失败不覆盖；通过。
- **active 判定**：`serial::poll_worker` 与 `recover_from_control_drops` 统一用 `active(s) = target(s) == vt`；`reset_switch_and_inactive_poll_never_show_stale_screen` 覆盖目标不一致不写回与恢复目标后接纳。`receive` 的 `active` 措辞差异见 §2 残余，非阻塞。
- **大快照并行非阻塞测试**：`vt::tests::large_snapshot_build_does_not_block_send_bytes_or_take_outcomes`（`vt.rs:1015`）以 `set_snapshot_build_delay_for_test(120ms)` 模拟大表面快照构建，期间 `take_new_snapshot`/`take_outcomes`/`send_bytes` 均 <50ms 且最终内容 `headtail`；通过。
- **文档/证据一致性**：`evidence/perf-p1/README.md` §1/§4/§5/§6/§7/§9/§10 已同步本轮改动；§10 逐条映射 R-F1/R-F2/非阻塞项；`grep-proof.txt` 已新增 §8-§12 锚点，抽查测试名/行号/`Op::Raw`/`serial-vt-note` 与实际源码一致；`app/README.md` 模块行数与实测一致（`main.rs 3833`、`display.rs 8646`、`log_model.rs 449`、`event_hub.rs 1062`、`vt.rs 1056`、`host_adapter.rs 953`、`host_source.rs 3915`）。`REVIEW-p1*.md` 未被改动。

---

## 4. 独立复跑结果与证据对照（重点 ④）

| 项目 | 命令/环境 | 独立结果 | 与证据对照 |
|---|---|---|---|
| Cargo test | `PATH="/mnt/c/Users/Administrator/.cargo/bin:$PATH" cargo.exe test --offline --target-dir 'D:\rune-target'`，cwd `deliverables/rune-prototype/app` | exit 0；**143 passed / 0 failed / 1 ignored**（0.69s） | 与 `rust-test-summary.txt`/README 143/1 一致；新增 R-F1/R-F2/非阻塞测试全部通过，无新增红 |
| Cargo build | `cargo.exe build --offline --target-dir 'D:\rune-target'` | exit 0；**47 warnings**（`rune-skylight-prototype`）；无 `vt.rs`/`event_hub.rs`/新 SSH/串口代码告警 | 与证据 47 一致（未高于返工前）；剩余为既有 display/main/history/observe/projects/ssh Changes/host_adapter/host_lifecycle/host_source/icons/tokens 及旧串口 UI 遗留路径告警 |
| JS 守卫 | `node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs`（仓库根） | exit 0；**37 pass / 0 fail**（约 74.8s） | 与 `js-guard-summary.txt` 37/37 一致 |
| 静态 headless | `SKYLIGHT_P1_METRICS=1`，`--scene log-2000 --frames 60 --size 1280x820 --scale 1`，独立临时目录 | exit 0；两次采样均 `renders=0 drains=0 events=0 lines=0 queue_drops=0/0 pressure=Low`；本次未出现 `poll blocked` 告警（GPU init 194ms，时序差异） | 与 `runtime-static-headless.log` 的 renders=0/drains=0/events=0 一致 |
| 隔离 fake Host headless | 全新临时 home/instance（`D:\rune-r3-review`），Windows Node 启动 `scripts/b2-fake-host.mjs`（loopback），`WSLENV` 传入 `SKYLIGHT_SOURCE/HOME/INSTANCE/P1_METRICS`，`--frames 240 --size 1280x820 --scale 1`，结束后按精确 PID 10516 `taskkill /F` | exit 0；`P1_METRICS`：`drains 1→184`、`events 14→50`、`lines 42→76`、`renders 0→24`、`queue_drops=0/0`、`pressure=Low`、`backlog_max=14/42`、`max_batch=30`；`actions.log`：`projects.list=1`、`devices.list=7`，无 ProjectsList 回环 | 证据为 `renders=27/240`、`events 16→57`、`lines 43→87`、`drains 1→184`、`projects.list=1`；本次为全新临时目录且启动后立即运行，fake Host 400ms 实时 tick/预热时序不同导致事件/行/渲染计数略低，计数路径、无溢出/无回环、低重绘比例一致，未发现回归 |
| 死代码/断言 | 独立 grep（`dirty_bits`/`region_rev`/`sessions_with_backlog`/`serial_tools`/`serial::resize`/`VtCommand::Shutdown`/`hide_cursor` 等）+ diff 审阅 | 旧符号 0 命中；`vt100::Parser` 仅在 `vt.rs`；`tx.instant()` 仅 `main.rs:457`；`Op::Raw` 仅预期位置；`split_session` 的 `pending_dirty` 迁移断言保持原约束 | 无新死代码、无断言放宽；`grep-proof.txt` 抽查一致 |
| 工作树/临时 | `git status --short`、进程/临时检查 | 复核前/后工作树干净（提交本报告前）；`D:\rune-r3-review` 与本次 `/tmp/r3-*` 日志已删除；精确 PID 10516 已终止；未触碰其他历史临时目录，未截图、未 push/merge | — |

---

## 5. 阻塞问题清单

**无（0 项）。**

R-F1（SSH screen 回放同代次旧快照覆盖）已通过独立 `vt_generation` epoch + 回放前 reset worker + 新 epoch 空白屏彻底封闭，并有确定性「worker busy + 回放」测试覆盖；R-F2（串口迟到 Raw 回执跨代/同 offset 注入）已通过 `Op::Raw{offset,generation,token}`、唯一 in-flight token 校验/消费与全部失效路径封闭，watchdog 退避、慢 Host 不堆积、队列满恢复、token 隔离均有确定性测试覆盖。

## 6. 非阻塞残余与建议

1. `serial::receive` 以 `vt == Some(id)` 判定会话而非 `active(s)`（`target == vt`）；按当前 poll 顺序/重置路径无可见旧屏泄漏，建议后续统一。
2. `poll_worker` 的 outcome 未校验 token/in-flight；控制溢出恢复与 worker 等待交叠时可能多发一次 Raw/提前清 busy，但无二次解析；`>8s` 慢 Host 残余已在 README §7.5 记录。
3. 超时路径 enqueue 失败未立即复位 `raw_timeout_s=1.0`；RX 解析失败后 `vt=None` 使 `serial_vt_pane` 隐藏，解析错误 note 的可见出口仍有限。
4. `slow_host...` 测试覆盖首次 1s 重试后 1.5s 不堆积，未逐一断言 2/4/8s 后续定时；代码审阅确认退避公式与上限。
5. README §10.1 关于 `receive` 校验 active 的措辞可改为「当前 VT 会话 + 代次 + offset + token + busy」，避免与 `active(s)` 定义混淆。

## 7. 复核结论

- 重点 ① R-F1：通过；持久 Host/VT epoch 分离、在途旧 epoch 结果作废、回放新空白与 `poll_worker` 期望 epoch 均正确，新测试具备确定性且主缺陷用例在旧实现下必红。
- 重点 ② R-F2：通过；token/generation/offset/busy 校验与消费、全路径旧 token 失效、1→2→4→8s 退避、慢 Host 不堆积、队列满恢复、旧回执忽略均成立；无新死锁/重复解析。
- 重点 ③ 非阻塞项：通过；SSH drop/note 清理、Subscription None 清 control、ProjectsList 测试、active 判定、大快照并行测试、文档/证据同步均已落实。
- 重点 ④ 复跑：143 passed / 0 failed / 1 ignored；build 47 warnings 无新增；JS 37/37；静态 headless renders=0；隔离 fake Host renders=24/240（证据 27/240，根因同为时序差异）、`projects.list=1`、`queue_drops=0/0`；无新增红、无断言放宽、无新死代码。
- 总体：**通过**（阻塞 0 项）。
