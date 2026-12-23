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
- 验证结果（初版 `9f954e4`；返工后的最终验证见文末「复核返工」）：新增隔离回归 4/4；相关测试 143/143；编码/架构守卫 37/37；全量 `npm test` 2051 条中 2032 通过、9 失败、10 跳过；9 条失败在基线 `605c5f3` 同文件复跑同名同因复现（`527168d` 上复现其中 7 条同名同因），无新增红。所有对比基准为模拟环境，未验证真实硬件。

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
                                                每帧带累计 streamSeq/streamLines/streamDroppedFrames/streamDroppedLines/streamDroppedControlFrames
```

- 新增常量：`DISPLAY_SOCKET_HIGH_WATERMARK_BYTES = 1 MiB`，`DISPLAY_PENDING_MAX_LINES = 8000`，`DISPLAY_PENDING_MAX_BYTES = 1 MiB`，`DISPLAY_CONTROL_MAX_ENTRIES = 128`，`DISPLAY_CONTROL_MAX_BYTES = 256 KiB`，`DISPLAY_FLUSH_POLL_MS = 20`。
- 连接关闭/出错时清理待发队列与定时器、退订、释放升级准入；发送异常只置 `sendBroken` 并清空本连接队列，不影响会话/其他订阅者/其他会话。
- 缓存空引用：裁剪行时把 `lines[index]` 置 `undefined` 并扣减字节，避免旧行对象滞留。
- 正常速率（未越 socket 高水位）仍逐帧立即发送，不额外发帧；仅慢消费者进入有界队列，按协议上限合并/裁剪。
- 既有关键语义保留：`data`/`snapshot`/`stats` 继续携带 `streamSeq`/`streamLines`/`streamDroppedFrames`/`streamDroppedLines`；`state`/`event`/`error`/`dropped` 不占序号；初版客户端 `#trackStreamAccounting` 未改，缺口 = `streamLines` 之差 − 本帧行数。返工新增附加字段 `streamDroppedControlFrames`（不占序号的非计数控制帧被裁数），客户端优先用它判断 `streamStateStale`，避免合帧跳号掩盖控制帧丢弃；旧 Host 无该字段时保留旧判据（见「复核返工」）。

### 2.2 落盘积压隔离

- `SessionLogWriter.appendLines`（`host/log-archive.js`）：同步入队；`queuedBytes + batchBytes > MAX_PERSIST_QUEUE_BYTES (8 MiB)` 时整批拒收，`this.#ledger.lose(lines.length)`，首次溢出上报一次 `onFailure({code:'logs/queue-overflow', lostLines: 已确认拒收量, pendingLines: 仍在队列可落盘的待写量})`，后续拒收由会话按 `reported:false` 补齐；`stats()` 提供 `linesAccepted/linesPersisted/linesDurable/linesRejected/pendingLines/linesLost/queuedBytes/maxQueuedBytes/durabilityLag/inFlightBytes`。队列满不触碰会话读取。返工修正：`lostLines` 只含确认拒收（`ledger.dropped`），pending 单列，不再提前计入会话单调 `persistLost`；仅确定性写失败/排空超时/关闭失败才把待写行计入永久丢失（见「复核返工」）。
- `RawLogWriter.append`（`host/raw-log.js`）：同一套有界队列（`RAW_QUEUE_MAX_BYTES = 8 MiB`）；`queuedBytes + chunk.length > maxQueueBytes` 时整块拒收，记录 `lostBytes`、`lostChunks`、连续 `gaps {streamOffset, bytes}`，后续块仍按逻辑流偏移继续；`stats()` 新增暴露 `maxQueuedBytes` 并保持 `streamBytes = persistedBytes + queuedBytes + lostBytes`（未截断时）。
- 既有磁盘满/写失败错误码与事件保留：`logs/write-failed`、`logs/fsync-failed`、`logs/target-missing`、`logs/meta-failed`、`logs/close-failed`、`logs/open-failed`、`logs/queue-overflow`、`logs/drain-timeout` 等由既有测试覆盖；`close()`/`flush()` 仍按 `logDrainTimeoutMs` 排空并 fsync，失败时明确报 `logs/drain-timeout` 并把未写成的行计入丢失。
- 失败后隔离不变：raw 不可用只返回 `available:false`/`reason` 与 `serial_raw_read` 的 `logs/raw-unavailable`；不影响文本行、会话打开与其他采集。

### 2.3 Agent 读取路径

- `serial_read`：`SerialSession.getStats()/getSnapshot()` 读环形缓冲，按 `maxLines/maxBytes` 裁剪，`dropped` = 请求起点早于窗口的行数（真丢）；归档可用时行日志与 raw 独立提供完整证据。落盘慢/满不影响快照内容（见隔离测试 2、4）。
- `serial_wait`：等待新行/连接状态，走同一会话状态；隔离测试验证在线等待正常。
- raw 读取：`session.getRawStatus()` 读活跃 raw 摘要；`runSerialRawRead` 从 raw 文件/归档分页读取；`lostBytes`/`gaps` 显式，未丢时与输入逐字节相等。
- tail/面板快照：`getSnapshot()` 读环形缓冲，不经过 WS 待发队列；慢消费者不影响其内容。

### 2.4 协议兼容

- 既有帧类型/字段语义保留；`streamSeq`/`streamLines`/`streamDroppedFrames`/`streamDroppedLines` 仍为"本连接累计提供/裁剪"口径；返工新增附加字段 `streamDroppedControlFrames`（只计不占序号的非计数控制帧）并更新客户端 stale 判据；`dropped` 帧继续只表达归档/环形缓冲真丢。
- 显示层裁剪只进入连接 `DroppedLineLedger`，不写会话 `droppedLines`/`archivedLines`，也不触发 `dropped` 帧；客户端断开/重载/清空语义未改（`test/stream-gap-client.test.mjs` / `test/dropped-ledger-client.test.mjs` 保持通过）。
- 新增字段只有 `raw status.stats().maxQueuedBytes`、`streamDroppedControlFrames`、writer `pendingLines` 此类附加诊断字段，不改变既有字段。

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
- 测试与脚本：删除/改写旧的暂停断言；`test/dropped-ledger.test.mjs` 移除 FakeTransport 暂停方法与两条旧暂停溢出/关闭用例；`test/log-persist.test.mjs` 移除 wait/pause 断言并验证旧选项不存在；`test/raw-bytes.test.mjs` 以 raw 队列硬上限 gap 用例替换旧 noteStreamLoss 用例；runtime fixtures 恢复仅测试 harness 的 Device 兼容（`pending`/`paused`/`pauseReading`/`resumeReading` 与 `queuedChunks`/`paused` 口径，返工后与基线 `605c5f3` 一致，生产代码仍无暂停接口；见「复核返工」）；`scripts/bench-serial-frame-rate.mjs` 补齐 `GLOBAL_SCOPE` 作用域参数以可运行；`scripts/bench-stream-backpressure.mjs`/`bench-serial-read-backpressure.mjs` 适配新隔离语义。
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

`consumer-isolation.test.mjs`（初版 4 条）覆盖的验收点：
- 用例 1：无流控 30,000 行 / 2,460,000 raw 字节推送 + WS `bufferedAmount=2 MiB` 停摆：传输层无 `pauseReading`，`deliveredChunks=60`、`deliveredBytes=2,460,000`、`sessionTotalLines=30000`；行归档 `accepted=persisted=durable=30000`、raw `persistedBytes=2,460,000`、`lostBytes=0`、`gaps=[]` 且文件逐字节等于输入；`serial_read` 得 30000 行 `dropped=0`、`serial_wait` 正常、raw 读取完整；显示恢复后仅送出 8000 行（4 个 data 帧，每帧 ≤2000 行）、`reportedDroppedLines=22000` 与客户端累计缺口 22000 严格相等、无 `dropped` 归档帧、会话 `droppedLines=0/archivedLines=0`。
- 用例 2：行日志首次写盘挂起：按 1000 行/批共 16 批（16000 行）注入，8 MiB 队列容纳 13 批（13000 行）、其余 3 批（3000 行）明确拒收；采集 16000 行仍全部读完；队列 `queuedBytes ≤ MAX_PERSIST_QUEUE_BYTES`，`logs/queue-overflow` 与一次 `dropped(cause=persist-failed)` 可读，会话快照/`serial_read` 仍得 16000 行；解除挂起并 flush 后 `linesAccepted=linesPersisted=linesDurable=13000`、`linesRejected=3000`、`linesLost=linesRejected`。初版会话 `droppedLines`/`persistence.rejectedLines` 恢复后永久停在 16000，返工修正为 3000 并补断言（见「复核返工」）。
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
| `bench-serial-read-backpressure.mjs` 内存 | 旧实现 8 MiB socket 兜底 + 源头暂停链（未在本行直接对比堆值） | 模拟 JS heap `baselineHeapMB=6.24` → `afterBurstHeapMB=30.55`，`deltaHeapMB=24.31`（含测试夹具/文件读取；复核独立复跑 burst 后 29.83 MB），会话环形缓冲保留 2.4 MB；显示待发上限 8000 行/1 MiB 源码常量可核 |

> 说明：基线的 `bench-stream-backpressure.mjs` 先改路由键才可运行；基线的 `bench-serial-read-backpressure.mjs` 在新环境下记录到 2 次旧闸门周期（脚本原断言要求 1 次），这正好证明旧链路会真实调用 `pauseReading/resumeReading`；改后完全无该路径。**改前/改后的 `bench-serial-read-backpressure.mjs` 口径不同**（旧脚本测旧暂停链的停顿/恢复，新脚本测无暂停采集+归档+显示裁剪），两列仅用于说明机制差异，**不可做数值对比**；`bench-stream-backpressure.mjs` 改前/改后同为停摆→恢复观测但负载/触发机制不同，也不直接比较数值。所有数字以 `before/`、`after/` 目录原始输出为准，不修饰失败输出。

## 7. 边界与剩余风险

- 未验证真实硬件、真实串口驱动缓冲/真实 WS 网络、真实磁盘满/慢盘；本卡全部结论来自模拟传输、假 WS、模拟文件系统与隔离临时目录。
- 未修改 Rune 客户端/`deliverables/rune-prototype/app/src/*.rs`；仅依赖既有客户端计数协议（`streamSeq/streamLines/streamDroppedLines`/`dropped`），客户端测试保持通过。
- 返工后 `queue-overflow` 的 `onFailure.lostLines` 只报已确认拒收量（`ledger.dropped`），另带 `pendingLines` 表示仍可继续落盘的在队风险量；pending 不计入会话单调 `droppedLines`/`persistence.rejectedLines`，仅确定性写失败/排空超时/关闭失败时计入永久丢失。最终总数取会话 `getStats().droppedLines` / `getPersistenceStats().rejectedLines` / writer `stats().linesRejected`（恢复排空后三者相等），不存在 `persistence.lostLines` 字段。
- 每会话落盘队列/raw 队列 8 MiB 与每连接显示队列上限相乘随会话/连接数线性增长；整体进程内存仍受会话/连接数量影响，本卡保证单队列有界而非全局固定上限。
- 显示待发队列中 data 字节估算采用行文本 UTF-8 字节（控制帧用 JSON 文本字节），JSON 序列化开销与 JS 对象头不完全等于实际 RSS；因此源码上限是队列预算，不是 RSS 硬上限。
- 旧 `scripts/bench-serial-read-backpressure.mjs` 文件名沿用既有基准名，脚本内容已改为新隔离基准；`bench-safe-window-release.mjs` 随旧闸门删除。`docs/architecture/evidence/源码架构审计.md` 是历史审计文档，已更新其中过期设计引用，仍保留历史语境。


## 复核返工（对应 REVIEW-host-p0.md 阻塞 1/2 与非阻塞 1–4）

返工基线：`650fb37`（复核报告未修改）；本段记录在其后新增的返工提交。生产代码仍只有一套实现，无新旧并存/开关/兼容层；runtime fixtures 的暂停接口只存在于测试 harness，生产 `host/serial-transport.js`、`host/serial-session.js` 仍无暂停读取入口。

### 阻塞 1：runtime fixtures 恢复仅 harness 的 Device 兼容（选项 a）

- 三个 fixture（`scripts/runtime-perf/fixture.mjs`、`scripts/runtime-main-retest/fixture.mjs`、`scripts/runtime-gpu-log-viewport/fixture-log-viewport.mjs`）的 `Device` 恢复 `paused`/`pending`/`pauseReading()`/`resumeReading()` 与 `feed` 队列语义，`stats` 恢复 `queuedChunks`/`paused` 字段；与基线 `605c5f3` 相比三份文件各只多 2 行说明注释（`git diff 605c5f3 --stat`：3 files, 6 insertions）。旧 A/B 源码快照（A=`ce1a8b4`、B=`f1630e0`）可继续通过源码里的暂停接口驱动该 Device；新 Host 不调用这些方法，`paused` 恒 `false`、`pending` 恒空，`stats` 口径不变。
- 验证：
  - 三份 fixture `node --check` 全通过；从三份源码提取 `Device` 做契约单测（open/feed/暂停入 pending/恢复顺序/`queuedChunks`/`paused`）全通过；证据 `after-rework/fixture-check.txt`。
  - `runtime-perf` smoke（Windows Node 24.15.0 + Electron 44.12.2，命令 `node scripts/runtime-perf/run.mjs --profile smoke --out <临时目录>`）退出码 0：A/B 两轮均 `valid`、`validation.ok=true`、`failures=[]`、无 `round.errors`；六场景 `feed` 返回 `queuedChunks=0`、`stats.device.queuedChunks=0`/`paused=false`、`deviceQueueDrainedAtEnd=true`；离线套件 `validate/summarize/negatives/recompute/report/manifest` 退出码均 0。摘录见 `after-rework/runtime-perf-smoke.txt`。临时输出目录已删，仓库只留小文本。
  - `runtime-main-retest` 与 `runtime-gpu-log-viewport` 未跑完整 Windows Electron 轮次（改动仅在共享 Device harness，且与 runtime-perf 同源）：已完成三份 fixture 语法检查、Device 契约单测与基线 diff 核对（`after-rework/fixture-check.txt`）；其完整脚本运行未验证。

### 阻塞 2：队列溢出后 pending 不再计入永久丢失

- `host/log-archive.js`：`logs/queue-overflow` 的 `onFailure` 改为 `lostLines: this.#ledger.dropped`（只含已确认拒收），另附 `pendingLines = accepted - persisted` 作为独立风险/待写字段；`stats()` 新增 `pendingLines`。`linesLost = pendingLines + linesRejected` 仍作为 writer 风险口径，恢复排空后 `linesLost === linesRejected`。确定性失败路径（`logs/write-failed`、`logs/drain-timeout`、close 失败等）保持原语义：把待写行计入永久丢失。`host/serial-session.js` 的 queue-overflow 文案改为「日志写队列已满，新行被明确拒收（已收下的行仍继续排空落盘）：…」，不再误报「已停止写盘」；`host/dropped-ledger.js` 注释统一为确认丢失口径。
- 回归与前后数字：
  - `test/consumer-isolation.test.mjs` 用例 2（1000 行/批 × 16 批 = 16000 行，gated write）：挂起期间 `linesAccepted=13000`、`linesRejected=3000`、`pendingLines=13000`、`linesLost=17000`（风险口径），会话 `droppedLines=3000`、`persistence.rejectedLines=3000`；释放并 `flush()` 后 `linesAccepted=linesPersisted=linesDurable=13000`、`pendingLines=0`、`linesRejected=linesLost=3000`，`session.getStats().droppedLines === writer.stats().linesRejected === getPersistenceStats().rejectedLines === 3000`，`persistedLines === acceptedLines`。**修复前**恢复后会话/诊断永久停在 16000（真实丢失只有 3000，多报 13000）。
  - 新增独立复现「队列溢出后恢复（B2 独立复现）」（`test/consumer-isolation.test.mjs`，1000 行/批 × 17 批 = 17000 行，gated write）：挂起时 `accepted=13000`、`rejected=4000`、`pending=13000`、writer `linesLost=17000`，会话 `droppedLines=4000`、`persistence.rejectedLines=4000`；释放后 `accepted=persisted=durable=13000`、`pending=0`、`rejected=lost=4000`，会话 `droppedLines=4000`、`persistence.rejectedLines=4000`、`persistedLines=acceptedLines`，归档文件 13000 行。**修复前**该场景恢复后会永久报 17000。
  - `test/log-persist.test.mjs` 总账一致场景补断言：`persistence.rejectedLines === stats.linesRejected`、`session.droppedLines === stats.linesRejected`、`stats.linesLost === stats.pendingLines + stats.linesRejected`。

### 非阻塞 1：补回回归测试契约

- `test/serial-session.test.mjs` 新增：单个 chunk 一次 10000 行按 2000 行/256 KiB 硬上限切分（≥5 帧、每帧 ≤2000 行且 ≤256 KiB、总行数/顺序一致）；另加 1000 条长行按 256 KiB 切分验证。
- `test/consumer-isolation.test.mjs` 新增：多订阅者/多会话隔离——会话 A/B 各自归档，A 上一个 `bufferedAmount=2 MiB` 的慢 WS 停摆时，A 的快 WS、直连订阅者、B 的 WS/直连订阅者/归档/Agent 读取均完整；慢 WS 恢复后仅本连接按显示上限裁剪（8000 行送达、4000 行走连接账），A/B 会话 `droppedLines=0`、归档 `accepted=persisted=durable=100%`，不污染其他连接/会话。

### 非阻塞 2：过期暂停语义/死状态清理

- `demo/agent-loop/rig.mjs`：删除 `#paused`、`pauseReading`/`resumeReading` 与 `emitData` 暂停判断，更新 transport 接缝说明。
- `host/dropped-ledger.js`、`host/raw-log.js`、`host/log-archive.js`、`host/serial-session.js`、`scripts/bench-stream-backpressure.mjs`、`scripts/bench-serial-read-backpressure.mjs`、`README.md`、`test/dropped-ledger.test.mjs` 清理旧暂停/旧闸门表述与测试名；`scripts/bench-stream-backpressure.mjs` 注释改为高水位+每连接待发队列语义。`shell/frame-flow.js` 的独立 Electron 桥背压与 `host/debug-*` 的 CPU halt/pause 语义与本任务无关，保留。
- 返工后 grep 审计见 `audit-grep.txt`（已重新生成）：生产代码无 `pauseReading/resumeReading/holdReading/releaseReading/getReadBackpressure/setConsumerBackpressure/read-paused-overflow/noteStreamLoss/watermarkPollMs`；命中仅为说明已删除、否定断言、基准/测试的 `undefined` 检查，以及 runtime fixtures 的测试 harness 兼容方法。`git grep` 结果与历史 `audit-grep.txt` 一致更新。

### 非阻塞 3：合帧 + 裁控制帧下的 stale 判据

- `host/stream.js` 新增附加字段 `streamDroppedControlFrames`：只累计被裁掉的**不占 `streamSeq`** 的控制帧（`state`/`event`/`error`/`dropped`），不计 `stats`/快照替换，随所有计数帧（`data`/`snapshot`/`stats`）及其它控制帧下发；既有 4 个字段语义不变。
- `client-src/model/serial-log-model.js`（及重建 `client.js`）：`#trackStreamAccounting` 在新 Host 携带该字段时直接比较其累计增量置位 `streamStateStale`，不再依赖会被合帧跳号干扰的 `seq - prevSeq - 1`；快照重定基/重载时清基线与旧字段。旧 Host 无该字段时保留旧判据（`streamDroppedFrames` 增量大于 `streamSeq` 缺口），保证旧 Electron 客户端/Host 兼容。
- 测试：`test/stream-backpressure.test.mjs` 新增「合帧与控制帧裁剪并存时 streamDroppedControlFrames 独立计数」（5 个 data 合 1 帧 + 129 个 state 裁 1，data 合帧跳号同时 `streamDroppedFrames=1`、`streamDroppedControlFrames=1`）；`test/stream-gap-client.test.mjs` 新增「合帧让 streamSeq 跳号时仍用 streamDroppedControlFrames 识别 stale」（合帧跳号 + 裁行 500 + 裁控制帧 1：`streamGapLines=500`、`streamStateStale=true`、界面 `dsl-presence-stream-stale` 出现）。原旧 Host 回退用例保持通过。
- `README.md` 字段表、stale 判据说明与 `reloadStream` 基线字段同步更新。

### 非阻塞 4：报告/数字修正

- `evidence/perf-p0/README.md` 6.2 堆值改为证据原值：`baselineHeapMB=6.24`、`afterBurstHeapMB=30.55`、`deltaHeapMB=24.31`（复核复跑 burst 后 29.83 MB）；用例 2 批大小改为 1000 行/批（16 批，accepted 13000/rejected 3000）；补充 `bench-serial-read-backpressure.mjs` 改前/改后口径不同、不可直接数值对比；删除不存在的 `persistence.lostLines` 引用，统一为会话 `droppedLines` / `persistence.rejectedLines` / writer `linesRejected`。
- 根 `README.md` 同步：新增字段表补 `streamDroppedControlFrames`、stale 判据说明、统计口径与 queue-overflow 告警/pending/最终汇总说明（第 464 行已修正）。

### 返工后验证

- 定向测试（13 个相关测试文件）：227/227 通过，含全部新增用例（`after-rework/targeted-tests.txt`）。
- 全量 `npm test`：2056 tests / 2037 pass / 9 fail / 10 skipped / 0 cancelled；9 条失败与基线 `605c5f3` 复跑同名同因（ensure-electron 4、host-composition 2、host-isolation 1、intermittent-tools 1、manifest 1），无新增红（摘要 `after-rework/npm-test-summary.txt`）。
- 编码/架构守卫：`node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs` 37/37 通过。
- 未验证边界：未接真实硬件/串口/WS/磁盘，未跑 `runtime-main-retest` 与 `runtime-gpu-log-viewport` 的完整 Electron 轮次，未修改 Rune Rust 或桌面运行中进程。
