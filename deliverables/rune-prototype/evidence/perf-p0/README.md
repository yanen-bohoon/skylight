# P0 Host 性能隔离：慢 WS 消费者 / 落盘积压不反向暂停无流控串口采集

日期：2026-12-22（WSL2，Node v24.15.0，Linux 6.18.40.1-microsoft-standard-WSL2）
基线：`605c5f3`；分支：`yanen-bohoon/rune-perf-host`（未合并 `main`，未触碰 Rune `app/src/*.rs`）
边界：全部为模拟传输层 / 假 WebSocket / 模拟写盘（隔离临时目录）；未接真实硬件、真实串口、SSH 或桌面进程；未重启/杀掉任何运行中 Host。

## 1. 结论

- 删除旧「源头停读」整条链路：`host/read-backpressure.js` 及其闸门、安全窗口、串口 `pauseReading`/`resumeReading`、会话 `holdReading`/`releaseReading`/`getReadBackpressure`、服务 `setConsumerBackpressure`、归档/raw 的 `onBackpressure`/`onRawBackpressure`/`noteStreamLoss` 全部移除。生产代码中不再存在 WS 消费者 → 串口读取的暂停调用链。
- 慢 WS 消费者改为**每连接有界显示待发队列 + 合帧 + 显式缺口计数**：socket `bufferedAmount` 到达 1 MiB 即停止继续 `send`；待发 data 上限 8000 行 / 1 MiB，控制帧 128 条 / 256 KiB，快照只保留最新一份；超限按最旧显示行裁剪并记入本连接 `streamDroppedLines` / `streamDroppedFrames`；恢复后定时冲刷，连续 data 合并为每帧 ≤2000 行 / 256 KiB。显示丢弃不进入会话环形缓冲/归档账本，不发归档级 `dropped` 帧。
- 串口采集路径保持同步：`#appendRaw` → `#appendLines`（先同步入有界落盘队列，再环形缓冲，再合帧通知订阅者）。落盘写队列满时**整批/整块明确拒收并记账**，永不反向暂停采集；磁盘恢复后已接纳队列继续有序落盘并 fsync。
- 所有缓冲有界：环形缓冲（`maxLines`/`maxBytes`）、行写队列 8 MiB/会话、raw 写队列 8 MiB/会话、显示待发队列 8000 行/1 MiB + 控制 128 条/256 KiB、单帧 2000 行/256 KiB。
- Agent 读取源未改：`serial_read` / `serial_wait` / tail 快照读会话环形缓冲，raw 读取读 `/raw.bin`；显示慢或落盘慢都不影响这些路径的数据完整性，缺口继续通过既有 `dropped` / `droppedLines` / `archivedLines` / `lostBytes` / `gaps` / `stream*` 显式上报。
- 验证结果：新增隔离回归 4/4；相关测试 143/143；编码/架构守卫 37/37；全量 `npm test` 2051 条中 2032 通过、9 失败、10 跳过；9 条失败在基线 `605c5f3` 同文件复跑同名同因复现（`527168d` 上复现其中 7 条同名同因），无新增红。所有对比基准为模拟环境，未验证真实硬件。

## 2. 设计

### 2.1 显示流隔离（`host/stream.js`）

```
串口 transport (无流控推送)
  → SerialSession.#handleData
      ├─ #appendRaw(chunk) ──→ RawLogWriter.append（有界 8 MiB；满则整块拒收并记 lostBytes/lostChunks/gaps）
      ├─ LineAssembler.push
      └─ #appendLines(lines)
            ├─ persistLines（SessionLogWriter.appendLines 同步入有界队列；满则整批拒收并记账）
            ├─ LogRingBuffer.append（有界行/字节；挤出计 archived/dropped）
            └─ 33 ms/上限合帧 → 每连接 accept(frame)
                                   ├─ streamSeq/streamLines/streamLedger 计数
                                   ├─ bufferedAmount < 1 MiB：直接 send（正常速率路径，帧型/字段同旧）
                                   └─ bufferedAmount >= 1 MiB：进入本连接 pending 队列
                                          ├─ data 条目：8000 行 / 1 MiB 上限，超限裁最旧行，缺口进 streamLedger
                                          ├─ control 条目：128 条 / 256 KiB 上限，裁最旧帧
                                          ├─ snapshot：只保留最新一份（旧快照丢弃计帧）
                                          └─ 20 ms 轮询冲刷：连续 data 合并 ≤2000 行/256 KiB；
                                                每帧带累计 streamSeq/streamLines/streamDroppedFrames/streamDroppedLines
```

- 新增常量：`DISPLAY_SOCKET_HIGH_WATERMARK_BYTES = 1 MiB`，`DISPLAY_PENDING_MAX_LINES = 8000`，`DISPLAY_PENDING_MAX_BYTES = 1 MiB`，`DISPLAY_CONTROL_MAX_ENTRIES = 128`，`DISPLAY_CONTROL_MAX_BYTES = 256 KiB`，`DISPLAY_FLUSH_POLL_MS = 20`。
- 连接关闭/出错时清理待发队列与定时器、退订、释放升级准入；发送异常只置 `sendBroken` 并清空本连接队列，不影响会话/其他订阅者/其他会话。
- 缓存空引用：裁剪行时把 `lines[index]` 置 `undefined` 并扣减字节，避免旧行对象滞留。
- 正常速率（未越 socket 高水位）仍逐帧立即发送，不额外发帧；仅慢消费者进入有界队列，按协议上限合并/裁剪。
- 既有关键语义保留：`data`/`snapshot`/`stats` 继续携带 `streamSeq`/`streamLines`/`streamDroppedFrames`/`streamDroppedLines`；`state`/`event`/`error`/`dropped` 不占序号；客户端 `#trackStreamAccounting` 未改，缺口 = `streamLines` 之差 − 本帧行数。

### 2.2 落盘积压隔离

- `SessionLogWriter.appendLines`（`host/log-archive.js`）：同步入队；`queuedBytes + batchBytes > MAX_PERSIST_QUEUE_BYTES (8 MiB)` 时整批拒收，`this.#ledger.lose(lines.length)`，首次溢出上报一次 `onFailure({code:'logs/queue-overflow', lostLines: 当时未落盘+已拒})`，后续拒收由会话按 `reported:false` 补齐；`stats()` 提供 `linesAccepted/linesPersisted/linesDurable/linesRejected/linesLost/queuedBytes/maxQueuedBytes/durabilityLag/inFlightBytes`。队列满不触碰会话读取。
- `RawLogWriter.append`（`host/raw-log.js`）：同一套有界队列（`RAW_QUEUE_MAX_BYTES = 8 MiB`）；`queuedBytes + chunk.length > maxQueueBytes` 时整块拒收，记录 `lostBytes`、`lostChunks`、连续 `gaps {streamOffset, bytes}`，后续块仍按逻辑流偏移继续；`stats()` 新增暴露 `maxQueuedBytes` 并保持 `streamBytes = persistedBytes + queuedBytes + lostBytes`（未截断时）。
- 既有磁盘满/写失败错误码与事件保留：`logs/write-failed`、`logs/fsync-failed`、`logs/target-missing`、`logs/meta-failed`、`logs/close-failed`、`logs/open-failed`、`logs/queue-overflow`、`logs/drain-timeout` 等由既有测试覆盖；`close()`/`flush()` 仍按 `logDrainTimeoutMs` 排空并 fsync，失败时明确报 `logs/drain-timeout` 并把未写成的行计入丢失。
- 失败后隔离不变：raw 不可用只返回 `available:false`/`reason` 与 `serial_raw_read` 的 `logs/raw-unavailable`；不影响文本行、会话打开与其他采集。

### 2.3 Agent 读取路径

- `serial_read`：`SerialSession.getStats()/getSnapshot()` 读环形缓冲，按 `maxLines/maxBytes` 裁剪，`dropped` = 请求起点早于窗口的行数（真丢）；归档可用时行日志与 raw 独立提供完整证据。落盘慢/满不影响快照内容（见隔离测试 2、4）。
- `serial_wait`：等待新行/连接状态，走同一会话状态；隔离测试验证在线等待正常。
- raw 读取：`session.getRawStatus()` 读活跃 raw 摘要；`runSerialRawRead` 从 raw 文件/归档分页读取；`lostBytes`/`gaps` 显式，未丢时与输入逐字节相等。
- tail/面板快照：`getSnapshot()` 读环形缓冲，不经过 WS 待发队列；慢消费者不影响其内容。

### 2.4 协议兼容

- 既有帧类型/字段语义保留；`streamSeq`/`streamLines`/`streamDroppedFrames`/`streamDroppedLines` 仍为"本连接累计提供/裁剪"口径；`dropped` 帧继续只表达归档/环形缓冲真丢。
- 显示层裁剪只进入连接 `DroppedLineLedger`，不写会话 `droppedLines`/`archivedLines`，也不触发 `dropped` 帧；客户端断开/重载/清空语义未改（`test/stream-gap-client.test.mjs` / `test/dropped-ledger-client.test.mjs` 保持通过）。
- 新增字段只有 `raw status.stats().maxQueuedBytes` 此类诊断字段（附加），不改变既有字段。

## 3. 新入口点清单（文件 / 函数 / 数据流）

| 位置 | 入口/数据 | 作用 |
|---|---|---|
| `host/stream.js` | `registerSerialLogStream({..., flushPollMs})` → 每连接 `accept(frame)` / `enqueueData` / `enqueueControl` / `trimPendingData` / `dropDataLines` / `trimPendingControls` / `flushPending` / `scheduleFlush` / `cleanup` / `accountingOf` | 每连接有界显示队列、合帧、裁剪、定时冲刷、连接账本；无串口回压调用 |
| `host/stream.js` | 导出常量 `DISPLAY_*` | 待发/高水位/控制/轮询上限 |
| `host/serial-session.js` | `#handleData` → `#appendRaw` → `#appendLines` → `#persistLines`/`#appendBuffer`/`#emit`；`setLinePersister` / `setRawPersister` / `notePersistFailure` / `getStats` / `getSnapshot` / `getPersistenceStats` / `getRawStatus` | 采集持续；落盘积压只留队列；失败/溢出显式记账；快照读取不受显示影响 |
| `host/log-archive.js` | `SessionLogWriter.appendLines` 溢出拒绝分支；`rawSummary` / `rawPersisterOf`（去除 `noteStreamLoss`）；`openSession` 不再接收 `onBackpressure`/`onRawBackpressure` | 行落盘队列有界、显式 lost/rejected、保留失败契约 |
| `host/raw-log.js` | `RawLogWriter.append` 溢出拒绝分支；`stats()` 的 `maxQueuedBytes`；去除回压钩子 | raw 队列有界、gaps/lost 显式 |
| `host/log-persister.js` | `attachLogPersister` 只转发 `onFailure` → `session.notePersistFailure`；不再传 `onBackpressure`/`onRawBackpressure` | 挂接唯一路径 |
| `host/serial-transport.js` | 基类/`SerialPortTransport` 仅保留打开/关闭/读写/丢字节恢复；无 `pauseReading`/`resumeReading` | 传输层没有暂停读取接口 |
| `host/serial-service.js` | `subscribe` / `close` 既有作用域接口；无 `setConsumerBackpressure` | 服务层不再暴露强制消费者暂停入口 |
| `test/consumer-isolation.test.mjs` | 4 条端到端隔离回归（显示慢消费者、行写队列卡住、raw 写队列卡住、无流控有界环形缓冲） | 验收项 1–4 自动化 |
| `test/stream-backpressure.test.mjs` | 4 条显示待发队列/合帧/裁剪/控制上限回归 | 合帧与显式缺口 |
| `scripts/bench-serial-read-backpressure.mjs` | 改造为隔离基准（真 `SerialSession` + `SerialLogArchive` + `host/stream.js`，无旧闸门引用） | 输出采集/归档/显示对账数据 |

## 4. 删除内容清单与旧逻辑残留审计

删除/移除：
- 文件：`host/read-backpressure.js`（`ReadBackpressureGate`、`PAUSED_READ_CAPACITY_BYTES`、`READ_SAFE_WINDOW_RELEASE_MS`、`readBackpressureTransition`、`readBytesPerSecond`、`safeReadPauseMs`、`PAUSED_READ_HIGH/LOW` 等整文件）；`test/source-backpressure.test.mjs`；`test/serial-transport-pause.test.mjs`；`scripts/bench-safe-window-release.mjs`。
- `host/serial-session.js`：`#readBackpressure`、`#receivedBytes`、`#accountedEpisodeId`、`#statsLastReceivedBytes`、`#observedBytesPerSecond`、`#bytesPerSecondAtPause`、`PAUSED_DISCARD_LABELS`、`holdReading`、`releaseReading`、`getReadBackpressure`、`#pauseTransportReading`、`#resumeTransportReading`、`#reportReadOverflow`、`#accountPausedDiscard`、`#estimateBytesPerSecond`、`#averageLineBytes`、`#linesForBytes`，以及 `suspendForFlash`/`close`/`#detachTransport`/`#handleClose`/`#handleTransportLoss`/`#beginReconnect`/`#setState`/`#startStats`/`#emitStats` 中的暂停/恢复/吞吐跟踪调用。
- `host/serial-transport.js`：基类与 `SerialPortTransport` 的 `pauseReading`/`resumeReading`/`#readingPaused` 及 `close()` 的恢复调用。
- `host/serial-service.js`：`setConsumerBackpressure`。
- `host/log-archive.js`：`PERSIST_QUEUE_HIGH_WATERMARK_BYTES`、`PERSIST_QUEUE_LOW_WATERMARK_BYTES`、`#onBackpressure`、`#backpressured`、`#maybeReleaseBackpressure`、`stats().backpressured`、`openSession` 的 `onBackpressure`/`onRawBackpressure` 参数与转发；写入溢出改为明确拒收记账。
- `host/raw-log.js`：`RAW_QUEUE_HIGH_WATERMARK_BYTES`、`RAW_QUEUE_LOW_WATERMARK_BYTES`、`#onBackpressure`、`#backpressured`、`#maybeHoldReading`、`#maybeReleaseReading`、`#releaseReading`、`noteStreamLoss` 及所有暂停/恢复调用；`RAW_QUEUE_MAX_BYTES` 8 MiB 硬上限保留。
- `host/log-persister.js`：`persistToken`、`onBackpressure`、`onRawBackpressure` 参数/转发。
- `host/stream.js`：旧 `watermarkPollMs`/水位轮询与从 WS 到会话的暂停调用、旧 `checkWatermark`/`pushBackpressure` 逻辑；由每连接有界待发队列替代。
- 测试与脚本：删除/改写旧的暂停断言；`test/dropped-ledger.test.mjs` 移除 FakeTransport 暂停方法与两条旧暂停溢出/关闭用例；`test/log-persist.test.mjs` 移除 wait/pause 断言并验证旧选项不存在；`test/raw-bytes.test.mjs` 以 raw 队列硬上限 gap 用例替换旧 noteStreamLoss 用例；runtime fixtures 去掉假 `pauseReading`/`resumeReading`/paused/pending 状态；`scripts/bench-serial-frame-rate.mjs` 补齐 `GLOBAL_SCOPE` 作用域参数以可运行；`scripts/bench-stream-backpressure.mjs`/`bench-serial-read-backpressure.mjs` 适配新隔离语义。
- 文档：`README.md`（背压章节/raw 章节/高码率物理边界）、`docs/architecture/evidence/源码架构审计.md` 更新为当前隔离设计；`shell/frame-flow.js` 注释去除对已删源头回压模块的错误引用（保留独立 Electron 桥背压实现与测试）。

残留审计（`audit-grep.txt`，命令见下）：
- 生产目录 `host/ app/ mcp/ shell/ client-src/ scripts/` 中旧闸门/旧入口符号无实现；命中仅为：README 说明已删除、docs 引用保留的基准脚本文件名、以及测试/基准中的**否定断言**（`typeof ... === 'undefined'`）验证旧 API 不存在。
- 关键 greps：`ReadBackpressureGate`、`PAUSED_READ_CAPACITY_BYTES`、`READ_SAFE_WINDOW_RELEASE_MS`、`readBackpressureTransition`、`getReadBackpressure`、`releaseReading`、`resumeReading`、`noteStreamLoss`、`PERSIST_QUEUE_*_WATERMARK_BYTES`、`RAW_QUEUE_*_WATERMARK_BYTES`、`read-paused-overflow`、`close-while-paused`、`suspend-while-paused`、`lost-while-paused`、`watermarkPollMs`、`checkWatermark`、`pushBackpressure` 均无生产实现；`holdReading`/`pauseReading`/`setConsumerBackpressure`/`onBackpressure`/`onRawBackpressure` 仅存在于否定断言/说明。
- 运行路径确认：`SerialSession.#handleData` 不再调用任何传输暂停方法；`host/stream.js` 只操作每连接 pending 与自身 `ws.bufferedAmount`，不引用 session/transport；`serial-service` 不再有 `setConsumerBackpressure`；`log-persister` 只挂 `onFailure` 与 persister 对象。

重跑审计：
```bash
grep -rnE 'ReadBackpressureGate|holdReading|releaseReading|pauseReading|resumeReading|setConsumerBackpressure|onBackpressure|onRawBackpressure|read-paused-overflow|noteStreamLoss|watermarkPollMs' host app mcp shell client-src scripts test docs README.md
```
完整输出见 `audit-grep.txt`。

## 5. 验证命令与结果

环境：WSL2 Linux 6.18.40.1-microsoft-standard-WSL2，Node v24.15.0；全部 temp 目录/模拟对象，无真实串口/WS/磁盘，无桌面进程操作。

| 命令 | 结果 | 证据 |
|---|---|---|
| `node --test --test-isolation=none test/consumer-isolation.test.mjs` | 4/4 pass | `after/consumer-isolation.txt` |
| `node --test --test-isolation=none test/stream.test.mjs test/stream-backpressure.test.mjs test/stream-gap-client.test.mjs test/dropped-ledger-client.test.mjs test/consumer-isolation.test.mjs test/dropped-ledger.test.mjs test/log-persist.test.mjs test/raw-bytes.test.mjs test/log-durability.test.mjs test/project-isolation.test.mjs` | 143/143 pass | `after/relevant-tests.txt` |
| `node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs` | 37/37 pass（72.1s） | `after/encoding-architecture.txt` |
| `npm test` | tests 2051 / pass 2032 / fail 9 / skipped 10 / cancelled 0（394.0s） | `after/npm-test.txt` |
| 基线 `605c5f3` 同 5 个失败文件复跑 | 49 tests / 39 pass / 9 fail / 1 skip，9 条同名同因 | `before/baseline-failing-tests.txt` |
| 基线主线 `527168d` 同 5 个失败文件复跑 | 42 tests / 34 pass / 7 fail / 1 skip，7 条同名同因 | `before/main-527168d-failing-tests.txt` |

全量 `npm test` 的 9 条失败（均基线既有环境/文档夹具差异，无新增）：
1. `test/ensure-electron.test.mjs` 4 条（`版本一致...`、`dist/version 缺失...`、`已装 45.7.0...`、`重装后版本仍不对...`）：Linux/WSL 无 `npm.cmd`/electron 安装环境；
2. `test/host-composition.test.mjs` 2 条（`every registered action reaches...`、`profiles, guard and log settings are real files...`）：基线既有 composition 夹具缺口；
3. `test/host-isolation.test.mjs` 1 条（`createMainHost: 隔离实例照常拿锁...`）：WSL 下 `.p4.sock` 路径；
4. `test/intermittent-tools.test.mjs` 1 条（`serial_session open forwards...`）：基线既有参数差异；
5. `test/manifest.test.mjs` 1 条（`icon.svg is a small...`）：基线图标尺寸 256 vs 测试预期 36。

`consumer-isolation.test.mjs` 覆盖的验收点：
- 用例 1：无流控 30,000 行 / 2,460,000 raw 字节推送 + WS `bufferedAmount=2 MiB` 停摆：传输层无 `pauseReading`，`deliveredChunks=60`、`deliveredBytes=2,460,000`、`sessionTotalLines=30000`；行归档 `accepted=persisted=durable=30000`、raw `persistedBytes=2,460,000`、`lostBytes=0`、`gaps=[]` 且文件逐字节等于输入；`serial_read` 得 30000 行 `dropped=0`、`serial_wait` 正常、raw 读取完整；显示恢复后仅送出 8000 行（4 个 data 帧，每帧 ≤2000 行）、`reportedDroppedLines=22000` 与客户端累计缺口 22000 严格相等、无 `dropped` 归档帧、会话 `droppedLines=0/archivedLines=0`。
- 用例 2：行日志首次写盘挂起：8 MiB 队列满后拒绝 2000 行/后续批次，采集 16000 行仍全部读完；队列 `queuedBytes ≤ MAX_PERSIST_QUEUE_BYTES`，`logs/queue-overflow` 与一次 `dropped(cause=persist-failed)` 可读，会话快照/`serial_read` 仍得 16000 行；解除挂起后 `linesPersisted=linesAccepted`、`linesDurable=linesAccepted`、`linesLost=linesRejected`。
- 用例 3：raw 首次写盘挂起：9 MB 输入中 8 MiB 排队、超限块拒收；`lostBytes>0`、`lostChunks>0`、`gaps` 累计等于 `lostBytes`、`streamBytes = persistedBytes + queuedBytes + lostBytes`；采集未停、会话与 raw 摘要一致；解除后已接纳字节落盘且 gap 偏移/字节不变。
- 用例 4：无流控 1000 行进入 `maxLines=100/maxBytes=10240` 有界环：环形缓冲保持 ≤100 行/≤10 KiB；接受归档时被挤出 900 行 `archivedLines=900`、`droppedLines=0`；写盘拒绝时 1000 行全部 `droppedLines=1000`（每条只记一次）。
- `stream-backpressure.test.mjs`：慢消费者停摆进入有界队列并合帧、行上限/字节上限裁剪与客户端缺口一致、控制帧/快照有界、正常速率字段不多发帧。

## 6. 前后对比数据（均模拟，非真机）

### 6.1 基准命令与环境

- 命令：
  - `node scripts/bench-serial-frame-rate.mjs 6 2`
  - `node scripts/bench-stream-backpressure.mjs`
  - `node scripts/bench-serial-read-backpressure.mjs`（改后隔离基准；改前基线执行原脚本并用 `--baud 115200` 档 `node scripts/bench-serial-read-backpressure.mjs 115200 4194304`）
- 基线对比在 `/tmp/rune-perf-before-full`（`git archive 605c5f3`）运行，仅对基线脚本补最小 harness 作用域/路由键修正（`GLOBAL_SCOPE` 订阅/关闭、client `sessions.list` 键），不改基线 Host 代码；改后脚本已提交。
- 环境同一台 WSL2、Node 24.15.0；所有传输/WS/写盘均为模拟；结果受机器负载与事件循环定时器影响，绝对值仅作同环境参考。

### 6.2 结果

| 基准 | 改前基线 | 改后 |
|---|---|---|
| `bench-serial-frame-rate.mjs 6 2` | frames 341 / 57 fps / lines 376,544 / wire 25,609,792 B (4.07 MB/s) / maxLag 8 ms / close 2.33 ms | frames 341 / 57 fps / lines 375,888 / wire 25,565,184 B (4.06 MB/s) / maxLag 13 ms / close 1.24 ms（同量级，正常速率路径无额外帧） |
| `bench-stream-backpressure.mjs` 第一段停摆→恢复 | 首次丢帧 9,865 ms（越过 8 MiB，buffered 8.0 MiB）；offeredLines 86,878，delivered 71,874，host/client dropped 15,004；内部 droppedFrames 62 | 1,259 ms 到 1 MiB 高水位进入有界队列；offeredLines 24,200，delivered 16,954，host/client gap 7,246，内部 droppedFrames 29；恢复后 4 个合帧/控制帧（`framesSent=5` 含快照） |
| 同上 normalRate | 91 data 帧 / 637 行（定时器实测 ~211 行/s），sent 93，buffered 0.08 MiB，notices 0 | 91 data 帧 / 637 行，sent 93，buffered 0.08 MiB，notices 0（正常速率帧型/字段不变） |
| 同上 permanentSilence | 3 s 未收帧在 4,019 ms 报中断，恢复后 host/client dropped 6,050 行相等 | 3,023 ms 报中断；恢复后 host/client dropped 10,200 行相等（更大帧负载下仍显式） |
| `bench-serial-read-backpressure.mjs` | 旧脚本：写入/接收 19,000 行，`readPaused=true` 两次（暂停于 buffered 1,030.4 KiB / 379 ms，恢复 840 ms，pausedMs 446 ms），暂停期间读出 0 字节；旧脚本自身 `pauseCount===1` 断言因 2 次暂停失败 | 30,000 行 / 2,460,000 raw 字节：采集 60 块/2,460,000 字节全收，无暂停 API；行/raw 归档完整 durable、`lostBytes=0`；显示裁剪 22,000 行只记连接账；`archive.archivedFileMatchesSequence=true`、`rawFileMatchesInput=true` |
| `bench-serial-read-backpressure.mjs` 内存 | 旧实现 8 MiB socket 兜底 + 源头暂停链 | 模拟 JS heap baseline 6.2 MB → burst 后 31.6 MB（含测试夹具/文件读取），会话环形缓冲保留 2.4 MB；显示待发上限 8000 行/1 MiB 源码常量可核 |

> 说明：基线的 `bench-stream-backpressure.mjs` 先改路由键才可运行；基线的 `bench-serial-read-backpressure.mjs` 在新环境下记录到 2 次旧闸门周期（脚本原断言要求 1 次），这正好证明旧链路会真实调用 `pauseReading/resumeReading`；改后完全无该路径。所有数字以 `before/`、`after/` 目录原始输出为准，不修饰失败输出。

## 7. 边界与剩余风险

- 未验证真实硬件、真实串口驱动缓冲/真实 WS 网络、真实磁盘满/慢盘；本卡全部结论来自模拟传输、假 WS、模拟文件系统与隔离临时目录。
- 未修改 Rune 客户端/`deliverables/rune-prototype/app/src/*.rs`；仅依赖既有客户端计数协议（`streamSeq/streamLines/streamDroppedLines`/`dropped`），客户端测试保持通过。
- `queue-overflow` 的 `lostLines` 保持既有"截至告警时刻未落盘 + 已拒绝"快照口径（README 既有说明）；后续拒收由会话 `reported:false` 补记，最终总数以 `persistence.lostLines`/`droppedLines` 为准。若外部消费者把它当永久总数使用，仍应按既有契约取最终汇总。
- 每会话落盘队列/raw 队列 8 MiB 与每连接显示队列上限相乘随会话/连接数线性增长；整体进程内存仍受会话/连接数量影响，本卡保证单队列有界而非全局固定上限。
- 显示待发队列中 data 字节估算采用行文本 UTF-8 字节（控制帧用 JSON 文本字节），JSON 序列化开销与 JS 对象头不完全等于实际 RSS；因此源码上限是队列预算，不是 RSS 硬上限。
- 旧 `scripts/bench-serial-read-backpressure.mjs` 文件名沿用既有基准名，脚本内容已改为新隔离基准；`bench-safe-window-release.mjs` 随旧闸门删除。`docs/architecture/evidence/源码架构审计.md` 是历史审计文档，已更新其中过期设计引用，仍保留历史语境。
