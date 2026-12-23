# 明窗 Host/Rune 性能优化合并树最终独立复核（item 156，done-means ④）

- 复核对象：`rune-recon` 分支 HEAD `7d6b338375c9881e879ca2a5f9a6ff64270c91e4`（复核前工作树干净）；合并基线 `605c5f3`；本次只新增本报告与 `deliverables/rune-prototype/README.md` 证据索引一行，未改任何产品代码/测试/脚本/配置，未 push、未合并 main、未改历史、未删已有 REVIEW 文件。
- 复核身份：独立复核者（未参与 P0/P1/P2 实现与前置复核）。
- 复核方式：只读源码/证据/复核报告审计 + 独立全仓 grep + 独立复跑（`npm test`、JS 护栏、`cargo test`/`cargo build` 及基线 warnings 独立对比、隔离 headless static/fake Host、真实 Host + 合并 Rune 生产路径联合运行）；不截图；临时目录、日志与本人启动的进程已清理。
- **结论：通过**（阻塞问题 **0** 项）。非阻塞文档瑕疵与未验证边界见 §4–§5。
- 环境：WSL2 Linux 6.18.40.1-microsoft-standard-WSL2，Node v24.15.0，Windows `cargo 1.100.1`（`--offline --target-dir D:\rune-target`），同一台机器；Rust 二进制为 debug 构建。

---

## 1. 交付链与前置复核闭合性（A）

### 1.1 祖先链与 merge 完整性

独立执行：

```bash
for c in 9f954e4 751dac8 840898f 1507618 0199967 9275027 731cc2a 8aabe77 69ca8ca 4f6540f 8abc25c 7d6b338; do
  git merge-base --is-ancestor $c HEAD && echo "$c ok"
done
# 全部 ok（12/12）；605c5f3 亦为 HEAD 祖先
git diff --stat yanen-bohoon/rune-perf-host rune-recon -- host test scripts demo shell client-src client.js docs README.md
# 空输出（无差异）
```

- 合并 `8aabe77`（第一父 `731cc2a`，第二父 `840898f`）后，`yanen-bohoon/rune-perf-host` 的 Host P0 内容完整进入 `rune-recon`：上述生产/测试/脚本/文档路径与 HEAD 逐字无差异。
- README 索引冲突解决正确：`deliverables/rune-prototype/README.md:68-70` 同时保留 `evidence/perf-p0/`、`evidence/perf-p1/`、`evidence/perf-p2/` 三行。
- 复核后代码未再改动：`git diff --stat 7d6b338..HEAD` 为空（本次报告提交前）；`git diff --stat 840898f..HEAD -- host test scripts demo shell client-src client.js docs README.md` 为空（P0 最终复核后 Host/JS 侧零改动）；`git diff --name-status 731cc2a..HEAD -- deliverables/rune-prototype/app/src` 仅 P2 的 `display.rs/host_adapter.rs/log_model.rs/main.rs/vt.rs` 修改与 `rows.rs` 新增（另有 P0 的 host/test 变更来自 merge `8aabe77`）。

### 1.2 三份复核最终结论与修复落地

- `evidence/perf-p0/REVIEW-host-p0-r2.md:6`：**通过**（阻塞 0）；`evidence/perf-p1/REVIEW-p1-r3.md:5`：**通过**（阻塞 0）；`evidence/perf-p2/REVIEW-p2-r2.md:5`：**通过**（阻塞 0）。三份最终复核提交（`840898f`、`731cc2a`、`7d6b338`）各自只新增 REVIEW 文件（`git show --stat` 分别 1 file / 203、114、117 insertions），未改产品代码。
- 被复核修复确实在 HEAD 树中（非仅报告）：
  - P0：`host/stream.js:254,373,494` 有 `streamDroppedControlFrames` 记账/下发；`host/log-archive.js:716,829-831` 有 `pendingLines` 与 `logs/queue-overflow` 的确认拒收口径；`demo/agent-loop/rig.mjs` 无 `#paused`/暂停调用；三个 runtime fixture 仅保留 harness 兼容方法（`scripts/runtime-perf/fixture.mjs:59,73-74` 等）；`scripts/runtime-*` 之外无暂停接口。
  - P1：`app/src/ssh.rs:71,151-162,336-340` 分离 `vt_generation` 与 Host `generation`、回放推进 epoch/reset worker；`app/src/serial.rs:22,265,380,407` 为 `Op::Raw{offset,generation,token}` 与 `recover_from_control_drops`；`event_hub.rs:210,437`、`vt.rs:324,395,439,447,462,576`、`main.rs:444,461,474,483` 均在位。
  - P2：`display.rs:3428,3450` 为 `split_wheel_noop` + `.on_wheel`、`:4559` 为 `virtual_row_heights_version((parse_on, hex_view, wrap_cols, key_revision))`；`rows.rs:273,338,439,566` 为 `LruMap`/`get_touch`/`RowCache`/`VtRowCache`；`main.rs:233,573` 为 `log_key_revision`/`lines_revision`；`SessionBuffer.revision` 已无残留。

---

## 2. 合并树旧逻辑残留与硬性验收（B）

### 2.1 Host P0 旧链（独立 grep）

范围：`host/ app/ mcp/ scripts/ shell/ client-src/ client.js demo/ deliverables/rune-prototype/app/src/`（排除 `evidence/**`，测试否定断言单列）。

- 旧链正则 `ReadBackpressureGate|PAUSED_READ_CAPACITY_BYTES|READ_SAFE_WINDOW_RELEASE_MS|readBackpressureTransition|getReadBackpressure|holdReading|releaseReading|pauseReading|resumeReading|setConsumerBackpressure|onBackpressure|onRawBackpressure|noteStreamLoss|PAUSED_DISCARD_LABELS|checkWatermark|pushBackpressure|read-paused-overflow|close-while-paused|suspend-while-paused|lost-while-paused|PERSIST_QUEUE_(HIGH|LOW)_WATERMARK_BYTES|RAW_QUEUE_(HIGH|LOW)_WATERMARK_BYTES` 在生产路径命中仅：
  - `scripts/runtime-perf/fixture.mjs:59,73-74`、`scripts/runtime-main-retest/fixture.mjs:48,62-63`、`scripts/runtime-gpu-log-viewport/fixture-log-viewport.mjs:88,102-103`（仅测试 harness 的兼容 `Device` 方法，生产无调用；返工已恢复为基线一致）；
  - `scripts/bench-serial-read-backpressure.mjs:148,220`（`pauseReading === undefined` / `holdReading` 取值为 undefined 的否定对照）。
  - `host/`、`app/`、`mcp/`、`shell/`、`client-src/`、`client.js`、`demo/`、Rune `app/src/` 均 **0 命中生产实现**。
- 被删文件确认不存在：`host/read-backpressure.js`、`test/serial-transport-pause.test.mjs`、`test/source-backpressure.test.mjs`、`scripts/bench-safe-window-release.mjs` 均 `absent`。
- 新入口：`host/stream.js:20-31,179,439`（每连接有界待发队列/合帧/显式缺口）；`host/log-archive.js:120,716,816-833`（8 MiB 行写队列显式拒收与 `pendingLines`）；`host/raw-log.js:33,239`（8 MiB raw 队列显式 `lostBytes/gaps`）；`host/serial-session.js:491,533`（`getPersistenceStats`/`notePersistFailure`）；`host/serial-transport.js` 基类/`SerialPortTransport` 无暂停读取方法；`host/serial-service.js` 无 `setConsumerBackpressure`；`host/log-persister.js` 只挂 `onFailure`。
- 兼容层/开关检查：`process.env` 命中仅 `log-archive.js`/`raw-log.js` 既有配置解析（保留期/fsync/开关/上限），无新旧渲染或回压切换开关；`legacy` 命中均为既有项目注册表/SSH line-log/存储路径等无关代码。`client-src/model/serial-log-model.js:1632-1652` 仅在旧 Host 无 `streamDroppedControlFrames` 时退回既有 stale 判据，属新增线协议字段的旧 Host 兼容判据，不是被替代的暂停回压旧链（REVIEW-host-p0-r2 §3.2 已接受）。

### 2.2 Rune P1 旧链（独立 grep）

- `HOST_EVENT_QUEUE|MAX_HOST_EVENTS_PER_POLL|take_host_events|State\.host_rx|status_with_queue|LogEmitter|sync_channel\(256\)|push_blocking|dirty_bits|region_rev|serial_tools|sessions_with_backlog|VtCommand::Shutdown|processed_commands_for_test|is_started|lock_shared`：全仓 `app/src` **0 命中**。
- `vt100::Parser`/`parser.process`：仅 `vt.rs:252-253,578,624,636-637,652,736,762`（后台 worker；UI 线程无解析）。
- `tx.instant()`：仅 `main.rs:474`（`set_window_visible(true)` 恢复显示同步重绘分支）。
- 新入口均在位：`event_hub.rs:77,210,437`（自适应分档/EventHub/drain）、`vt.rs:174,324,395,439,447,462,576`、`serial.rs:13,22,265,380`、`ssh.rs:71,129,151-162,336-340`、`main.rs:444,461,483`。
- `display::serial_tools`、`serial::resize`、快照 `hide_cursor` 字段无残留（`hide_cursor` 仅 `vt.rs:177,185` 局部变量）；`EventHub`/`QueueDrops` 仅在预期实现/测试使用。

### 2.3 Rune P2 旧链（独立 grep）

- 旧路径正则 `rendered_log_text|log-extra|format!\("log-row-|buffer\.revision`：`app/src` **0 命中**（`split-line-`/`split-rows-` 是保留/新增的 key 语义，见 `display.rs:3142,3149,3469,3473`）。
- 旧逐行 memo 与旧副栏循环已删除：`split_pane_inner`（`display.rs:3434-3513`）使用 `virtual_rows_key_with` + `log_row_el(RowScope::Split)` + 共用 `RowCache`；主日志 `display.rs:4521` 同用 `virtual_rows_key_with`；共用行入口 `display.rs:3173 log_row_el`；`SessionBuffer.revision` 已无（`main.rs:573` 为 `lines_revision`，仅行集合/顺序变化推进）；`log_model.rs:35` 行文本为 `Rc<str>` 零拷贝共享，`log_key_revision` 在溢出/重置/切换/清空推进。
- 旧 `SessionBuffer.revision` 删除后新字段 `lines_revision` 与 `log_key_revision` 串联 `virtual_rows_version`/`virtual_row_heights_version`；`LruMap` 为哈希索引 + 侵入式双向链表 O(1)（`rows.rs:273-422`），无 `next_tick`/`min_by_key` 残留；树中无旧 `row().key(format!("log-row-..."))`。
- 开关/并行新旧渲染路径：无；`RowCache`/`VtRowCache`/`virtual_rows` 命中均为新实现本身，非并存旧路径。`Cargo.toml`/`Cargo.lock`/`package.json`/`package-lock.json` 相对 `605c5f3` 无差异（无新依赖）。

### 2.4 构建警告与死代码

独立构建 HEAD 与基线（`git archive 8aabe77` 解包到仓外临时目录，均 `cargo build --offline --target-dir 'D:\rune-target'`）：

- HEAD：exit 0，**47 warnings**（`rune-skylight-prototype` bin）；基线 8aabe77：exit 0，**47 warnings**；两次可执行文件哈希不同（基线 `c0add5cc…`，HEAD `95f452b1…`，独立重编确认目标未误命中）。
- 对本 crate 47 条警告按消息文本做多重集比较：**diff = 0（完全一致）**；均为基线既有 `display/main/history/observe/projects/serial/ssh/host_adapter/host_lifecycle/host_source/icons/tokens` 告警，无新增 `dead_code`/`unused`（P0/P1/P2 新增代码均无告警）。

### 2.5 保留项与公共契约

- 归档格式/读取未改：`git diff 605c5f3..HEAD -- host/log-archive.js host/raw-log.js` 中无触及 gzip/分段/raw 索引/读取路径的增删行（差异仅队列上限/拒收记账/暂停调用删除/统计字段）；`deliverables/rune-prototype/app/src/history.rs` diff 为空；Rune `log_model.rs` 仅 `Rc<String>`→`Rc<str>` 与 `log_key_revision`。
- ASCII 专用绘制未引入（diff 无 `ascii_only/asciiOnly` 相关新增）。
- `mcp/**`、`host/actions.js`、`host/protocol.js`、`host/host-server.js`、`app/**` 相对基线零改动；`host/actions.js:853` 等冻结动作结构未动。`host/stream.js` 字段为附加（`streamDroppedControlFrames`），既有字段语义不变；`host/raw-log.js` 新增 `maxQueuedBytes`、`host/log-archive.js` 新增 `pendingLines`，被删 `stats().backpressured` 无生产消费者残留（全仓 grep 仅 SSH 无关注释/测试）。
- `scripts/runtime-perf/fixture.mjs`、`runtime-main-retest/fixture.mjs`、`runtime-gpu-log-viewport/fixture-log-viewport.mjs` 相对基线各 +2 行注释（harness 兼容），不进入生产运行路径。

### 2.6 文档/证据与 HEAD 一致性

- 模块行数与 `wc -l` 一致：`display.rs 9250`、`rows.rs 995`、`main.rs 3997`、`log_model.rs 451`、`vt.rs 1154`、`host_adapter.rs 965`、`event_hub.rs 1062`、`serial.rs 1013`、`ssh.rs 770`（`deliverables/rune-prototype/app/README.md:211-219`）。
- 当前 HEAD 数字与 README 一致：cargo `158 passed / 0 failed / 1 ignored`、build `47 warnings`、JS 护栏 `37/37`（`app/README.md:222,250`；`perf-p2/README.md:14,70,88,102`）；全量 `npm test` 当前树 `2056 / 2037 / 9 / 10`（`perf-p0/README.md:213`）。
- 旧版口径正确：`app/README.md:249` 与 `perf-p2/README.md:187` 写明「旧 Electron 前端副栏按完整 visibleLines 自滚（client-src/ui/terminal-view.js:951、log-view.js:691-710、panel-css.js:1003）；Rune 基线只显示最新 120 行且不滚，P2 保持 Rune 基线交互」。
- P0/P1 历史数字标注：P0 初版 `9f954e4` 的 `2051/2032/9/10` 明确标注初版提交（`perf-p0/README.md:14`），返工后 `2056/2037` 在「返工后验证」（`:213`）；P1 的 `143 passed` 属 P1 r2 历史（`perf-p1/README.md:107,233`），P2 的 `158 passed` 属当前树（`perf-p2/README.md:14`）。存在下列非阻塞文档瑕疵（不阻塞验收）：
  1. `perf-p0/README.md:200` 写 `streamDroppedControlFrames`「随所有计数帧（data/snapshot/stats）及其它控制帧下发」不准确：实际只随计数帧携带（非计数控制帧原样发送不带该字段），根 `README.md:305,337` 表述准确，客户端仅消费计数帧，无功能影响（REVIEW-host-p0-r2 §3.3 已列为非阻塞）。
  2. `perf-p1/README.md:4` 与 `perf-p2/README.md:3` 使用「新 SHA 见 `git log -1` / `worker_done`」占位，未写死最终实现 SHA（实际分别为 `9275027`、`4f6540f`）；P1 README 的「当前树」标题仍指 `e6c50c4` 之后、未随 P2 后的 HEAD 更新（P2 README 与 `app/README.md` 已更新当前数字 158）。
  3. `perf-p2/README.md` 证据表中的静态/分栏/滚动/伪 Host 数据为调试 headless 实测值，未标注本机复核复跑（本次 static 结构指标一致，见 §3）；历史性数字均可追溯到各自提交/报告，无掩盖或夸大。

---

## 3. 合并树全量复跑（C）

### 3.1 JS 全量测试与守卫（独立执行）

| 命令（仓库根） | 结果 |
|---|---|
| `npm test` | exit 1（预期基线既有红）；**tests 2056 / pass 2037 / fail 9 / skipped 10 / cancelled 0 / todo 0**，duration `380.9s` |
| `node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs` | exit 0；**tests 37 / pass 37 / fail 0 / skipped 0**（`74.5s`） |

9 条失败与 `evidence/perf-p0/before/baseline-failing-tests.txt` **同名同因**：`ensure-electron.test.mjs` 4（版本一致+二进制在、dist/version 缺失、已装 45.7.0/固定 44.12.2、重装后版本仍不对）、`host-composition.test.mjs` 2（every registered action reaches a real dependency、profiles, guard and log settings are real files）、`host-isolation.test.mjs` 1（createMainHost 隔离实例拿锁）、`intermittent-tools.test.mjs` 1（serial_session open forwards presence options）、`manifest.test.mjs` 1（icon.svg 256 vs expected 36）。**无额外红**，无前次环境偶发红。

### 3.2 Rust 测试/构建与 warnings 基线对比

| 命令（`deliverables/rune-prototype/app`） | 结果 |
|---|---|
| `cargo test --offline --target-dir 'D:\rune-target'` | exit 0；**158 passed / 0 failed / 1 ignored**（159 tests，0.70s） |
| `cargo build --offline --target-dir 'D:\rune-target'`（HEAD） | exit 0；**47 warnings**（bin `rune-skylight-prototype`），无新增 `dead_code`/`unused` |
| 基线 `8aabe77` 独立归档构建（同 target，临时源码目录） | exit 0；**47 warnings**；与本 crate 47 条警告消息多重集 **完全一致（diff 0）** |

### 3.3 隔离 headless：static `log-2000` 与 fake Host 240 帧（合并二进制）

临时目录 `D:\rune-final-verify`（取证后删除）；不接真实串口/SSH/硬件，未碰桌面 Host/进程。

- **static**：`SKYLIGHT_P1_METRICS=1 rune-skylight-prototype.exe --scene log-2000 --frames 60 --size 1280x820 --scale 1 --trace ...` → exit 0；两次采样 `renders=0 drains=0 events=0 queue_drops=0/0 pressure=Low`；`P2_METRICS log_rows=63/37/100 main_rows=63/37 content=100/2000 log_cache_len=37/2000 log_evict=0/0`；`layout nodes 240, glyphs 1991`。与 `evidence/perf-p2` static 证据（`63/37/100`、240/1991、renders=0）**逐项一致**；本机 debug 强制绘制 CPU 计时与证据不同（约 29ms vs 0.855ms，受环境/GPU 状态影响），结构/计数一致，不作性能口径。
- **fake Host**：Windows Node 启动 `b2-fake-host.mjs --home D:\rune-final-verify\fake-home --instance finalfake`（loopback；PID 32160，取证后按精确 PID `taskkill /F`，已确认无残留），合并二进制以 `SKYLIGHT_SOURCE=host SKYLIGHT_HOME=... SKYLIGHT_INSTANCE=finalfake SKYLIGHT_P1_METRICS=1` 运行 `--frames 240 --size 1280x820 --scale 1 --trace ...` → exit 0，无 panic；`P1_METRICS` 末次采样 `drains=184 events=52 lines=111 renders=24/240 queue_drops=0/0 pressure=Low backlog_max=14/75`；`actions.log` 计数 `projects.list=1`、`devices.list=7`、`host.status=2`、`sessions.list=2`。与 P1 证据（`renders=27/240`、`events 16→57`、`lines 43→87`、`drains 1→184`、`projects.list=1`）差异仅来自 fake Host 实时 tick 相位/启动时序，`projects.list=1`、无回环、无队列丢弃一致。

### 3.4 跨端真实 Host + 合并 Rune 联合验证（生产路径，隔离 home，无真实设备）

- 方式：在隔离空目录 `D:\rune-final-verify\prod-home`（无任何串口/SSH 配置、无真实硬件）直接运行合并 debug 可执行文件，走 **生产入口**（`SKYLIGHT_HOME` 指向隔离目录、不设 `SKYLIGHT_SOURCE`、`--frames 240 --size 1280x820 --scale 1 --trace ...`）：Rune 经 `host_lifecycle` 以开发期 Node 拉起真实 `node app/main.mjs --shell=never`，经命名管道 hello + `/health` + discovery 附着，并以 `/events?client=shell&...` 连接真实 Host。同步用 Windows Node 客户端（仅 loopback）对真实 Host 验证 HTTP/WS；结束后等待 Host 自行空闲退出并按 PID 核对已退出；未触碰桌面 Host 或任何既有进程。
- 结果（真实 Host PID 1404，`http://127.0.0.1:52820`）：
  - `GET /health` → 200 `{"ok":true,"pid":1404,"state":"running","protocol":2,"version":"0.4.0"}`；
  - `POST /rpc`（root token）：`host.status` → 200，`host.state=running`、`host.shell.attached=true`、`windowOpen=true`；`sessions.list` → `{sessions:[]}`；`projects.list` → `{projects:[]}`；无 token → `401 host/unauthorized`（P0 集成后公共 RPC 契约正常）；
  - `/serialLog/stream`：坏 token → HTTP **401** 拒绝；有效 token + 不存在的 `sessionId=NOPE` → WS 关闭 `1008 "session not found"`（P0 新流挂载/鉴权/未知会话路径正常；P0 数据流慢消费者行为已在 Host 单元/集成测试覆盖，真实 Host 无真实串口会话，未在此联合运行中产生实际串口 data 帧）；
  - `/events` 以 `client=shell&shellPid=1404&window=open` 连接并模拟慢消费者（暂停底层 socket 1.2s 后恢复）：连接保持、收到首帧 `sessions.reset`（`seq=1`），未断连/崩溃；
  - 合并 Rune 退出码 **0**、无 panic；`P1_METRICS` 末次采样 `drains=184 events=8 lines=0 renders=2 queue_drops=0/0 pressure=Low`（空 Host 无会话）；退出后真实 Host PID 1404 已自行退出，隔离 `skylight` 目录清理干净（无残留 discovery/lock）。
- 未联合实测部分（如实）：真实串口/硬件数据流经慢 WS 消费者与落盘卡顿的端到端真机行为（无硬件/不接真实串口）、真实 SSH/PTY、真实磁盘满/慢盘、真实 Windows 最小化/遮挡 OS 回调、release/真实窗口帧耗时。上述以外，合并后 Host P0 + Rune P1/P2 在真实 Host 进程、真实发现/附着/事件订阅协议上的集成运行通过。

---

## 4. 交付清单汇总表（D）

| done-means / 硬性验收项 | 新入口 | 删除/替代内容 | 引用与运行路径核查 | 回归结果（独立复跑） | 模拟/真机与实测/未验证边界 |
|---|---|---|---|---|---|
| **① Host P0**：慢 WS 消费者/落盘积压隔离，不暂停无流控串口采集 | `host/stream.js:20-31,179,439`（每连接有界待发队列/合帧/显式缺口）、`host/log-archive.js:120,716,816-833`（8 MiB 写队列/`pendingLines`）、`host/raw-log.js:33,239`（8 MiB raw 队列/`lostBytes,gaps`）、`host/serial-session.js:491,533`、`host/log-persister.js`（只挂 `onFailure`） | 删 `host/read-backpressure.js` 整文件；删 `test/source-backpressure.test.mjs`、`test/serial-transport-pause.test.mjs`、`scripts/bench-safe-window-release.mjs`；删 `serial-session` 的 `holdReading/releaseReading/getReadBackpressure/#reportReadOverflow/...`、`serial-transport` 的 `pauseReading/resumeReading`、`serial-service.setConsumerBackpressure`、`log-archive`/`raw-log` 的 `onBackpressure/onRawBackpressure/noteStreamLoss/高低水位` 与 `stream.js` 水位轮询/`pushBackpressure`；`demo/agent-loop/rig.mjs` 删死暂停状态；docs/README/bench 清理旧口径 | 独立 grep：生产目录旧链 0 实现（仅 runtime fixture harness 兼容与 bench 否定检查）；`SerialSession.#handleData`（`serial-session.js:1343`）不调用暂停；`stream.js` 不引用 session/transport；`log-persister.js` 只挂 `onFailure` | `npm test` 2056/2037/9 fail（基线同名同因 9，含新增/迁移的 `test/consumer-isolation.test.mjs` 6 条、`stream-backpressure` 等）；`cargo test` 不涉及 JS P0；`node --check` fixture 已在 P0 复核且本树 grep 确认；JS 护栏 37/37 | 模拟传输层/假 WS/模拟写盘/隔离临时目录实测；**未验证**真实串口驱动缓冲、真实 WS 网络、真实慢盘/磁盘满；P0 初版与返工 `runtime-main-retest`/`runtime-gpu-log-viewport` 完整 Electron 轮次未跑（共享 fixture 仅语法/契约核对） |
| **② Rune P1**：分会话独立排队/公平调度/局部刷新、VT 离线解析、自适应合帧、隐藏暂停绘制与恢复 | `event_hub.rs:77,210,437`；`vt.rs:174,324,395,439,447,462,576`；`serial.rs:13,22,265,380`；`ssh.rs:71,129,151-162,336-340`；`main.rs:444,461,483`；`display::host_stream_banner_state`/串口 note 可见 | 删共享 `sync_channel(256)`/`take_host_events`/`HOST_EVENT_QUEUE`/`MAX_HOST_EVENTS_PER_POLL`、`status_with_queue`/`LogEmitter`；删前台 `parser.process`/`vt100::Parser`（仅后台 `vt.rs`）、`dirty_bits`/`region_rev`/`serial_tools`/`serial::resize`/`VtCommand::Shutdown`/`is_started`/`lock_shared`/`processed_commands_for_test`/`sessions_with_backlog`；`tx.instant()` 仅恢复显示分支；删旧无 token `Op::Raw` 等 | 独立 grep：上述旧符号 `app/src` 全 0 命中；`vt100::Parser`/`parser.process` 仅 `vt.rs`；`tx.instant()` 仅 `main.rs:474`；P1 核心测试（event_hub/vt/serial/ssh/main）随 `cargo test` 全过 | `cargo test` **158 passed / 0 failed / 1 ignored**；build 47 warnings 且与基线消息多重集一致；隔离 fake Host headless（合并树）240 帧 `queue_drops=0/0`、`projects.list=1`、无 panic；真实 Host+Rune 生产路径 `events=8`、附着正常 | 单测 + 隔离 fake Host debug/headless 实测；**未验证**真实 Windows 最小化/遮挡 OS 回调、真实串口/SSH、release 真实窗口性能、与 Host P0 合并前的单独联合（本次已验证合并后联合）；残留性能风险（raw 慢 Host >8s 退避重试等）见 P1 README |
| **③ Rune P2**：主副栏共用行渲染管线/共享行渲染（非功能对等：副栏仍限 120 行、滚轮 no-op、SSH 占位；Rc/共用 memo/虚拟行/行缓存；保留 gzip 与 raw 索引；暂缓 ASCII 专用绘制） | `rows.rs:89,273,338,439,566`（`RowContent`/O(1) `LruMap`/`RowCache`/`VtRowCache`）；`display.rs:3173 log_row_el`、`:3428,3450` 副栏滚轮 no-op 视口、`:4521,4559,4561` 主栏虚拟行与高度版本；`main.rs:233,573` key 版本；`log_model.rs:35` `Rc<str>` | 删 `rendered_log_text`/`log-extra-`/旧逐行 `memo(format!("log-row-..."))`/旧副栏直接循环 `text(line.text.to_string())`/`SessionBuffer.revision`；新 `VtRowCache` 替代每次直建；`split-log` 保留 `.scroll()` 但滚轮/拖拽 no-op、无新增滚动条 | 独立 grep：旧路径 0 命中；`SessionBuffer.revision` 无残留；旧 `LruMap` tick 算法无残留；归档/raw 索引/读取实现 diff 0；无 ASCII-only 新增；`Cargo.toml` 无新依赖 | `cargo test` 158 passed/1 ignored（含 15 个 P2 用例）；static headless `log_rows=63/37/100`、renders=0、nodes 240 与证据一致；构建 47 warnings 与基线一致；P2 复核报告 `REVIEW-p2-r2.md` 在 `7d6b338`（HEAD 树即受核树） | debug/headless 模拟实测；**未验证** release/真实窗口收益、400×1000 真实窗口绘制（仅合成快照单测）、OS 剪贴板/真实鼠标键盘；**A2 极端 400 行/s 墙钟仍为回归**（96.98s vs 62.05s，p95 改善但未宣称加速，已在 app/README:251 与 perf-p2 README §7.4 披露）；侧栏/顶栏/状态栏未 memo；ASCII 专用绘制延后 |
| **④ 合并树最终独立复核（硬性验收）** | 本报告；`deliverables/rune-prototype/README.md` 索引 | 无产品改动（只读+独立复跑） | 祖先链 12/12；host 分支与 rune-recon 生产路径 diff 空；review 后无代码改动；旧逻辑 grep 全部无生产残留；保留项/契约/文档核对完成 | `npm test` 2056/2037/9/10（9 基线同名同因）；守卫 37/37；cargo 158/1 ignored；warnings 47=基线 47（多重集一致）；static + fake Host + 真实 Host+Rune 联合均正常 | 模拟/隔离已实测；真机/真实硬件/release/真实窗口与 OS 回调未验证（见 §5）；不截图，结论基于源码、测试、headless 指标与协议实测 |

### 硬性验收逐条对照

1. **直接替代、单一有效实现、禁止新旧并存/套层/开关**：通过。三部分均只保留一套入口（P0 每连接有界队列+显式拒收；P1 EventHub/VtWorker/token/epoch+真实 memo；P2 共用 `RowCache`/`VtRowCache`/`log_row_el`/虚拟行）；无环境开关/legacy 分支/并行渲染路径；旧符号与旧文件独立 grep 无生产残留。
2. **彻底删除被替代旧分支/旧入口/调用链/冗余兼容层/回退/无用状态依赖**：通过。P0 暂停回压整链删除（含 `host/read-backpressure.js` 与旧测试/脚本）；P1 共享队列、前台 parser、死状态/死工具删除；P2 旧逐行路径/旧副栏循环/`SessionBuffer.revision`/旧 O(n) LRU 删除。保留的 runtime fixture `pauseReading`/`resumeReading` 仅为测试 harness 兼容（基线已有、生产无调用），`client-src` 旧 Host 回退判据为附加协议字段的跨版本读取兼容，均非被替代逻辑。
3. **清理失效配置/文档、迁移有效回归测试、保留独立功能/异常处理/数据保护**：通过。旧文档/注释/bench 口径已更新；新增/迁移测试（consumer-isolation、stream-backpressure、stream-gap-client、serial-session、P1/P2 Rust 用例）全量通过且既有基线红未扩大；归档/raw 索引、既有错误码（write-failed/drain-timeout 等）、SSH/终端能力、Host/MCP/CLI 契约保留。
4. **核查引用和运行路径、确认旧逻辑无残留、报告回归结果并区分模拟/真机与实测/未验证**：通过。见 §2 grep/引用/路径核查、§3 复跑与联合运行、§5 未验证边界；报告未把模拟/headless 结论冒充真机/release 性能。

---

## 5. 未验证与残留风险汇总（以现有报告为准）

- **真实环境未验证**：真实串口硬件驱动缓冲/真实 WS 网络/真实慢盘或磁盘满（P0 全部为模拟传输/假 WS/模拟写盘）；真实 SSH/PTY 与真实串口 raw RPC；真实 Windows 最小化/整窗遮挡 OS 可见性回调；release/真实窗口的帧耗时与性能收益（P1/P2 全部为 debug/headless 强制绘制，`--frames` 不等同真实窗口调度）；真实 Electron 桌面窗口与 OS 剪贴板/真实键鼠；`runtime-main-retest`/`runtime-gpu-log-viewport` 完整 Electron 轮次。
- **P2 已知非阻塞边界**：极端 400 行/s 双栏洪泛墙钟仍高于基线（返工 96.98s / mean 541ms vs 基线 62.05s / 346ms；p95 有改善；根因是副栏最新 120 行窗口整窗替换 + headless 强制重绘 + 真实时间 fake Host，不宣称加速、不隐藏）；侧栏/顶栏/状态栏未纳入 P2 memo；过滤器浮层仍为本地草稿、搜索仅高亮不筛选；VT 400×1000 仅合成快照单测，未在真实窗口以 400×1000 运行；ASCII-only 绘制按要求延后；`LruMap` 测试验证语义/淘汰顺序与结构 O(1)，不测常数时间曲线；`.scroll` + `clips:true` + `split-rows-*` 是虚拟行布局的必要结构差异，已由树对齐证明可见行/交互 1:1。
- **P1/P0 既有非阻塞残余**（均已在复核报告/README 记录，不阻塞）：串口 `receive` 以 `vt == Some(id)` 判会话而非 `active(s)`（无可见旧屏泄漏路径）；`poll_worker` outcome 未校验 token/in-flight（控制溢出与等待交叠可能多发一次 Raw/提前清 busy，无二次解析）；超时 enqueue 失败未立即复位 `raw_timeout_s=1.0`；Host 持续 >8s 时约每 8s 重试并可能排队少量 Raw；RX 解析失败后 `vt=None` 时 note 可见出口有限；writer `stats().pendingLines` 在确定性失败后语义仍为 `accepted - persisted`（文档已提示）；queue-overflow 后再确定性失败时 `getPersistenceStats().failure` 保留首次 `logs/queue-overflow` code/message（既有首次失败语义）；每会话/每连接有界上限随数量线性增长（单队列有界，非全进程 RSS 硬上限）；显示待发字节采用行文本/JSON 估算，非 RSS 精确值。
- **本次复核自身未做**：真实串口会话下的 `/serialLog/stream` 慢消费者端到端真机运行（无硬件；该行为由 `test/consumer-isolation.test.mjs` 与 `test/stream-backpressure.test.mjs` 的模拟传输/Host 模块集成测试覆盖）；未重跑 P2 的 m25/x400 双栏洪泛矩阵（保留 P2 返工证据与 `REVIEW-p2-r2.md` 的独立复跑结论；HEAD 树相对 `4f6540f` 仅多交复核报告 `7d6b338`，无代码差异）。

---

## 6. 非阻塞文档瑕疵（不影响通过，建议后续顺手修正）

1. `evidence/perf-p0/README.md:200`：「随所有计数帧（`data`/`snapshot`/`stats`）及其它控制帧下发」不准确；实际仅计数帧携带 `streamDroppedControlFrames`（非计数控制帧原样发送，不带该字段）。根 `README.md:305,337` 表述正确，客户端只消费计数帧，无行为影响。
2. `evidence/perf-p1/README.md:4`、`evidence/perf-p2/README.md:3` 使用「新 SHA 见 `git log -1` / `worker_done`」占位，未写死最终实现提交（实际 P1 为 `9275027`、P2 为 `4f6540f`）；P1 README 标题「当前树」停留在 P1 r2 语境（其 `143 passed` 为 P1 历史数，HEAD 合并 P2 后为 158；后者在 P2 README 与 `app/README.md:222` 已正确写明）。
3. `evidence/perf-p0/README.md` 的返工数字（2056/2037/9/10）未显式标注对应提交 `751dac8`（但其「复核返工」章节与 REVIEW 报告可追溯）；初版数字已标注 `9f954e4`。
4. `evidence/perf-p1/README.md` §5.1 fake Host 指标「renders=27/240」为 P1 r2 历史运行；本次合并树复跑为 24/240（时序差，已在 §3 记录），两者不矛盾。

---

## 7. 复核命令摘要（可重现）

```bash
# A. 交付链/闭合
git merge-base --is-ancestor <sha> HEAD      # 12 个交付/复核提交全部 ok
git diff --stat yanen-bohoon/rune-perf-host rune-recon -- host test scripts demo shell client-src client.js docs README.md  # 空
git diff --stat 7d6b338..HEAD                # 空（提交本报告前）
git show --stat 840898f 731cc2a 7d6b338      # 各仅新增一份 REVIEW

# B. 旧逻辑残留（独立 grep，范围见 §2；命中仅 harness 兼容/否定断言/说明）
grep -rnE 'ReadBackpressureGate|holdReading|releaseReading|pauseReading|resumeReading|setConsumerBackpressure|onBackpressure|onRawBackpressure|watermarkPollMs|noteStreamLoss|PERSIST_QUEUE_(HIGH|LOW)_WATERMARK_BYTES|RAW_QUEUE_(HIGH|LOW)_WATERMARK_BYTES|read-paused-overflow|close-while-paused|suspend-while-paused|lost-while-paused' host app mcp scripts shell client-src client.js demo deliverables/rune-prototype/app/src
grep -rnE 'HOST_EVENT_QUEUE|MAX_HOST_EVENTS_PER_POLL|take_host_events|State\.host_rx|status_with_queue|LogEmitter|sync_channel\(256\)|push_blocking|dirty_bits|region_rev|serial_tools|sessions_with_backlog|VtCommand::Shutdown|processed_commands_for_test|is_started|lock_shared' deliverables/rune-prototype/app/src
grep -rnE 'vt100::Parser|parser\.process|tx\.instant\(\)' deliverables/rune-prototype/app/src
grep -rnE 'rendered_log_text|log-extra|format!\("log-row-|buffer\.revision|SessionBuffer.*revision' deliverables/rune-prototype/app/src
for f in host/read-backpressure.js test/serial-transport-pause.test.mjs test/source-backpressure.test.mjs scripts/bench-safe-window-release.mjs; do test -e "$f" && echo EXISTS || echo absent; done

# C. 复跑
npm test                                                        # 2056 / 2037 / 9 fail / 10 skip（9 条基线同名同因）
node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs   # 37/37
cd deliverables/rune-prototype/app
PATH="/mnt/c/Users/Administrator/.cargo/bin:$PATH" cargo.exe test  --offline --target-dir 'D:\rune-target'   # 158 passed / 0 failed / 1 ignored
PATH="/mnt/c/Users/Administrator/.cargo/bin:$PATH" cargo.exe build --offline --target-dir 'D:\rune-target'   # exit 0, 47 warnings
# 基线 8aabe77 归档独立构建（仓外临时目录，随后清理）：47 warnings，与 HEAD 消息多重集 diff 0
# static headless：--scene log-2000 --frames 60 --size 1280x820 --scale 1（SKYLIGHT_P1_METRICS=1）→ renders=0, log_rows=63/37/100
# fake Host headless：b2-fake-host.mjs --home <隔离> --instance <隔离> + rune --frames 240 ...（SKYLIGHT_SOURCE=host, SKYLIGHT_HOME/INSTANCE/P1_METRICS）→ renders=24/240, queue_drops=0/0, projects.list=1
# 真实 Host+Rune 生产路径联合：隔离 SKYLIGHT_HOME + rune --frames 240（不设 SKYLIGHT_SOURCE）→ Rune 自拉起 node app/main.mjs --shell=never；
#   同步客户端验证 /health 200、/rpc host.status/sessions.list/projects.list 200、无 token 401、
#   /serialLog/stream 坏 token 401/未知会话 close 1008、/events?client=shell 慢 socket 保持并收 sessions.reset；
#   Rune exit 0（events=8, renders=2, queue_drops=0/0）；Host 之后自行空闲退出。
# 清理：D:\rune-final-verify、D:\rune-final-base 与本次 /tmp 日志已删除；按 PID 停止 fake Host 并确认无残留；未碰桌面进程。
```

后续跟进：[`followup-a2.md`](followup-a2.md)（专家意见跟进一-A：A2 现有记录核对与固定输入对照，结论：现有记录不足、固定输入对照非阻塞）。
后续跟进：[`followup-official.md`](followup-official.md)（专家意见跟进二：正式包安装版 8513788 真实窗口/授权 Mac SSH 短联合验证；用户中途要求停止弹窗，按中断前落盘证据整理，最小化/SSH 部分已验证，慢显示/重连/串口等未验证）。
正式包重建与覆盖安装：[`package-install-2.md`](package-install-2.md)（界面修正与会话编辑/项目原地改名正式包重建与覆盖安装，sourceHead 65a8c1d；仅打包/安装/静态核对，运行验证未做，待 owner 手动打开验证）。
专家意见跟进（三）：[`followup-merge.md`](followup-merge.md)（合并候选正常入口直接启动 Rune/无旧前端回退核对、9 条既有 npm test 失败同因复核、P2 措辞修正）。
